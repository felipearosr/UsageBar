import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

struct CLIServeSyncTests {
    private static let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)

    private static func object(_ response: CLILocalHTTPResponse) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: response.body) as? [String: Any])
    }

    private static func status(
        _ context: MachineSyncTestContext,
        refresh: Bool,
        coordinator: CLIServeSyncCoordinator = CLIServeSyncCoordinator()) async throws -> [String: Any]
    {
        let response = await CodexBarCLI.serveSyncStatus(
            refresh: refresh,
            environment: context.environment,
            coordinator: coordinator)
        #expect(response.status == .ok)
        return try self.object(response)
    }

    private static func runtime(
        bindHost: String = "127.0.0.1",
        token: String? = nil,
        requestTimeout: TimeInterval = 30) -> ServeRuntime
    {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("CLIServeSyncTests-\(UUID().uuidString)", isDirectory: true)
        return ServeRuntime(
            configStore: CodexBarConfigStore(fileURL: directory.appendingPathComponent("config.json")),
            cache: CLIServeResponseCache(),
            providerOperations: CLIServeOperationCoordinator(),
            costOperations: CLIServeOperationCoordinator(),
            refreshInterval: 60,
            requestTimeout: requestTimeout,
            healthVersion: nil,
            dashboardAuth: CLIServeDashboardAuth(bearer: token),
            bindHost: bindHost)
    }

    private static func request(
        _ method: String,
        _ target: String,
        authorization: String? = nil) throws -> CLILocalHTTPRequest
    {
        var raw = "\(method) \(target) HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if let authorization { raw += "Authorization: \(authorization)\r\n" }
        raw += "\r\n"
        return try CLILocalHTTPRequest.parse(Data(raw.utf8)).get()
    }

    @Test
    func `routes sync status and push`() throws {
        #expect(try CLIServeSyncRoute.route(method: "GET", path: "/sync/status", queryItems: [:])
            == .syncStatus(refresh: false))
        #expect(try CLIServeSyncRoute.route(method: "GET", path: "/sync/status", queryItems: ["refresh": "1"])
            == .syncStatus(refresh: true))
        #expect(try CLIServeSyncRoute.route(method: "GET", path: "/sync/status", queryItems: ["refresh": "0"])
            == .syncStatus(refresh: false))
        #expect(try CLIServeSyncRoute.route(method: "post", path: "/sync/push", queryItems: [:]) == .syncPush)
        #expect(throws: CLIServeRouteError.methodNotAllowed) {
            try CLIServeSyncRoute.route(method: "GET", path: "/sync/push", queryItems: [:])
        }
        #expect(throws: CLIServeRouteError.methodNotAllowed) {
            try CLIServeSyncRoute.route(method: "POST", path: "/sync/status", queryItems: [:])
        }
        #expect(try CLIServeSyncRoute.route(method: "GET", path: "/usage", queryItems: [:]) == nil)
        #expect(try CLIServeSyncRoute.route(method: "GET", path: "/sync", queryItems: [:]) == nil)
    }

    @Test
    func `hook passes upstream routes through`() async throws {
        let runtime = Self.runtime()
        for target in ["/", "/usage", "/cost?days=7", "/sync", "/sync/other"] {
            #expect(try await CodexBarCLI.forkServeResponse(Self.request("GET", target), runtime: runtime) == nil)
        }
        #expect(try await CodexBarCLI.forkServeResponse(Self.request("POST", "/usage"), runtime: runtime) == nil)
    }

    @Test
    func `wrong method answers 405 before auth and without no-store`() async throws {
        let runtime = Self.runtime(bindHost: "0.0.0.0", token: "secret")
        for (method, target) in [("GET", "/sync/push"), ("POST", "/sync/status"), ("DELETE", "/sync/push")] {
            let response = try await CodexBarCLI.handleServeRequest(Self.request(method, target), runtime: runtime)
            #expect(response.status == .methodNotAllowed)
            #expect(try Self.object(response)["error"] as? String == "method not allowed")
            #expect(!response.extraHeaders.contains { $0.0 == "Cache-Control" })
        }
    }

    @Test
    func `non-loopback binds require the bearer token`() async throws {
        let runtime = Self.runtime(bindHost: "0.0.0.0", token: "secret")
        for (method, target) in [("GET", "/sync/status"), ("GET", "/sync/status?refresh=1"), ("POST", "/sync/push")] {
            for authorization in [nil, "Bearer wrong"] {
                let response = try await CodexBarCLI.handleServeRequest(
                    Self.request(method, target, authorization: authorization),
                    runtime: runtime)
                #expect(response.status == .unauthorized)
                #expect(response.extraHeaders.contains { $0 == ("WWW-Authenticate", "Bearer") })
                #expect(response.extraHeaders.contains { $0 == ("Cache-Control", "no-store") })
            }
        }
    }

    @Test
    func `upstream router no longer knows sync paths`() {
        #expect(throws: CLIServeRouteError.notFound) {
            try CLIServeRouter.route(method: "GET", path: "/sync/status", queryItems: [:])
        }
    }

    @Test
    func `status says not paired without touching the network`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        let object = try await Self.status(context, refresh: true)
        #expect(object["paired"] as? Bool == false)
        #expect(object["status"] == nil)
        #expect(context.server.requests.isEmpty)
    }

    @Test
    func `push then refresh shows this Machine`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.spend.buckets = [MachineSyncTestContext.bucket(MachineSyncTestContext.utc(2026, 9, 24, 9), cost: 2)]
        try await context.create()

        let coordinator = CLIServeSyncCoordinator()
        let push = await CodexBarCLI.serveSyncPush(environment: context.environment, coordinator: coordinator)
        #expect(push.status == .ok)
        #expect(try Self.object(push)["status"] as? String == "pushed")

        // Paired but never read: no status yet.
        let before = try await Self.status(context, refresh: false, coordinator: coordinator)
        #expect(before["paired"] as? Bool == true)
        #expect(before["status"] == nil)

        let object = try await Self.status(context, refresh: true, coordinator: coordinator)
        #expect(object["paired"] as? Bool == true)
        #expect(object["error"] == nil)
        #expect(object["refreshedAt"] as? String == "2026-09-24T12:30:00Z")
        let status = try #require(object["status"] as? [String: Any])
        let machines = try #require(status["machines"] as? [[String: Any]])
        #expect(machines.count == 1)
        #expect(machines.first?["isThisMachine"] as? Bool == true)
        #expect(machines.first?["active"] as? Bool == true)
        // `daily` passes through unchanged from the `sync status --json` payload.
        let daily = try #require(machines.first?["daily"] as? [[String: Any]])
        #expect(daily.count == 1)
        #expect(daily.first?["totalCost"] as? Double == 2)
        let providers = try #require(daily.first?["providers"] as? [[String: Any]])
        #expect(providers.first?["provider"] as? String == "claude")
        let models = try #require(providers.first?["modelBreakdowns"] as? [[String: Any]])
        #expect(models.first?["modelName"] as? String == "claude-sonnet-4-5")
    }

    @Test
    func `status without refresh reads only the cache`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        _ = try await context.push()
        _ = try await context.refresh()
        let requests = context.server.requests.count

        let object = try await Self.status(context, refresh: false)
        #expect(object["status"] is [String: Any])
        #expect(object["refreshedAt"] as? String == "2026-09-24T12:30:00Z")
        #expect(context.server.requests.count == requests)
    }

    @Test
    func `failed refresh keeps the last good data and says why`() async throws {
        var context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.spend.buckets = [MachineSyncTestContext.bucket(MachineSyncTestContext.utc(2026, 9, 24, 9), cost: 2)]
        try await context.create()
        _ = try await context.push()
        _ = try await context.refresh()

        context.now = Self.now.addingTimeInterval(600)
        context.server.failNextWithNetworkError()
        let object = try await Self.status(context, refresh: true)
        #expect(object["paired"] as? Bool == true)
        #expect((object["error"] as? String)?.contains("Couldn't reach the Sync Server") == true)
        #expect(object["reason"] as? String == "network")
        // Still the time of the last successful read.
        #expect(object["refreshedAt"] as? String == "2026-09-24T12:30:00Z")
        let status = try #require(object["status"] as? [String: Any])
        let total = try #require(status["total"] as? [String: Any])
        let today = try #require(total["today"] as? [String: Any])
        #expect(today["costUSD"] as? Double == 2)
    }

    @Test
    func `the route hook answers a failed refresh with the last good data and its reason`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        _ = try await context.push()
        _ = try await context.refresh()

        context.server.failNextWithNetworkError()
        let response = try #require(try await CodexBarCLI.forkServeResponse(
            Self.request("GET", "/sync/status?refresh=1"),
            runtime: Self.runtime(),
            syncEnvironment: context.environment))
        #expect(response.status == .ok)
        #expect(response.extraHeaders.contains { $0 == ("Cache-Control", "no-store") })
        let object = try Self.object(response)
        #expect(Set(object.keys) == ["paired", "status", "refreshedAt", "error", "reason"])
        #expect(object["reason"] as? String == "network")
    }

    @Test
    func `failed first refresh is paired with only the error`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()

        context.server.failNextWithNetworkError()
        let object = try await Self.status(context, refresh: true)
        #expect(Set(object.keys) == ["paired", "error", "reason"])
        #expect(object["paired"] as? Bool == true)
        #expect(object["reason"] as? String == "network")
    }

    @Test
    func `a broken Pairing Link is a server error with or without refresh`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        var settings = try #require(try context.store.loadSettings())
        settings.pairingLink = "not a link"
        try context.store.saveSettings(settings)
        let requests = context.server.requests.count

        for refresh in [false, true] {
            let response = await CodexBarCLI.serveSyncStatus(
                refresh: refresh,
                environment: context.environment,
                coordinator: CLIServeSyncCoordinator())
            #expect(response.status == .internalServerError)
            #expect(try Self.object(response)["error"] is String)
        }
        #expect(context.server.requests.count == requests)
    }

    @Test
    func `status ignores a cache from another Sync Group`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        try context.store.saveCache(MachineSyncCache(groupID: "AAAAAAAAAAAAAAAAAAAAAA"))

        let object = try await Self.status(context, refresh: false)
        #expect(object["paired"] as? Bool == true)
        #expect(object["status"] == nil)
    }

    @Test
    func `push answers conflict when not paired and bad gateway when the server fails`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let coordinator = CLIServeSyncCoordinator()

        let unpaired = await CodexBarCLI.serveSyncPush(environment: context.environment, coordinator: coordinator)
        #expect(unpaired.status == .conflict)
        #expect(try Self.object(unpaired)["reason"] as? String == "not_paired")

        try await context.create()
        context.server.failNext(FakeSyncServer.Failure(status: 403, code: "machine_limit"))
        let failed = await CodexBarCLI.serveSyncPush(environment: context.environment, coordinator: coordinator)
        #expect(failed.status == .badGateway)
        #expect(try Self.object(failed)["error"] is String)
    }

    @Test
    func `concurrent pushes share one cycle`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.spend.buckets = [MachineSyncTestContext.bucket(MachineSyncTestContext.utc(2026, 9, 24, 9), cost: 2)]
        try await context.create()
        let coordinator = CLIServeSyncCoordinator()
        let environment = context.environment

        context.spend.holdNextScan()
        async let first = coordinator.push(environment: environment)
        await context.spend.waitUntilScanning()
        async let second = coordinator.push(environment: environment)
        // Give the second request time to reach the coordinator before the scan finishes.
        try await Task.sleep(nanoseconds: 50_000_000)
        context.spend.release()

        let outcomes = try await [first.get(), second.get()]
        // Without sharing, the overlapping request would lose the push lock and report `skippedLocked`.
        #expect(!outcomes.contains(.skippedLocked))
        #expect(context.server.putNames.count(where: { $0 == "profile" }) == 1)
    }

    @Test
    func `a push past the request timeout answers 504 and still completes`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.spend.buckets = [MachineSyncTestContext.bucket(MachineSyncTestContext.utc(2026, 9, 24, 9), cost: 2)]
        try await context.create()
        let coordinator = CLIServeSyncCoordinator()

        context.spend.holdNextScan()
        let response = try #require(try await CodexBarCLI.forkServeResponse(
            Self.request("POST", "/sync/push"),
            runtime: Self.runtime(requestTimeout: 0.05),
            syncEnvironment: context.environment,
            syncCoordinator: coordinator))
        #expect(response.status == .gatewayTimeout)
        #expect(response.extraHeaders.contains { $0 == ("Cache-Control", "no-store") })
        #expect(!context.server.putNames.contains("profile"))

        // The 504 may come before the push reaches its scan, and only a scan that is waiting can be released.
        await context.spend.waitUntilScanning()
        context.spend.release()
        // Joins the held push, or runs after it and finds nothing new to upload: one `profile` PUT either way.
        let outcome = try await coordinator.push(environment: context.environment).get()
        guard case .pushed = outcome else {
            Issue.record("expected a finished push, got \(outcome)")
            return
        }
        #expect(context.server.putNames.count(where: { $0 == "profile" }) == 1)
    }

    @Test
    func `request timeout 0 never cuts a push off`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.spend.buckets = [MachineSyncTestContext.bucket(MachineSyncTestContext.utc(2026, 9, 24, 9), cost: 2)]
        try await context.create()
        let coordinator = CLIServeSyncCoordinator()
        let environment = context.environment
        let request = try Self.request("POST", "/sync/push")

        context.spend.holdNextScan()
        let unlimited = Task {
            await CodexBarCLI.forkServeResponse(
                request,
                runtime: Self.runtime(requestTimeout: 0),
                syncEnvironment: environment,
                syncCoordinator: coordinator)
        }
        await context.spend.waitUntilScanning()
        // A limited request sharing the held push times out while the unlimited one goes on waiting.
        let limited = await CodexBarCLI.forkServeResponse(
            request,
            runtime: Self.runtime(requestTimeout: 0.05),
            syncEnvironment: environment,
            syncCoordinator: coordinator)
        #expect(limited?.status == .gatewayTimeout)
        context.spend.release()

        let response = try #require(await unlimited.value)
        #expect(response.status == .ok)
        #expect(try Self.object(response)["status"] as? String == "pushed")
    }

    @Test
    func `a refresh past the request timeout answers with the last good data`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        _ = try await context.push()

        // Without a cache there is nothing to fall back to: the 504 stays.
        #expect(try await Self.timedOutRefresh(context).status == .gatewayTimeout)

        _ = try await context.refresh()
        let response = try await Self.timedOutRefresh(context)
        #expect(response.status == .ok)
        #expect(response.extraHeaders.contains { $0 == ("Cache-Control", "no-store") })
        let object = try Self.object(response)
        #expect(Set(object.keys) == ["paired", "status", "refreshedAt", "error", "reason"])
        #expect(object["reason"] as? String == "network")

        let unauthorized = try await CodexBarCLI.serveSyncTimeoutResponse(
            .syncStatus(refresh: true),
            request: Self.request("GET", "/sync/status?refresh=1"),
            runtime: Self.runtime(bindHost: "0.0.0.0", token: "secret"),
            environment: context.environment)
        #expect(unauthorized == nil)
    }

    /// A refresh the Sync Server fails to answer until after the 504 or fallback went out.
    private static func timedOutRefresh(_ context: MachineSyncTestContext) async throws -> CLILocalHTTPResponse {
        let answered = DispatchSemaphore(value: 0)
        context.server.onRequest = {
            _ = answered.wait(timeout: .now() + 10)
            throw URLError(.timedOut)
        }
        let coordinator = CLIServeSyncCoordinator()
        let response = try await CodexBarCLI.forkServeResponse(
            self.request("GET", "/sync/status?refresh=1"),
            runtime: self.runtime(requestTimeout: 0.05),
            syncEnvironment: context.environment,
            syncCoordinator: coordinator)
        // Enough for every retry; then wait for the held refresh to end before the server is used again.
        for _ in 0..<10 {
            answered.signal()
        }
        _ = await coordinator.refresh(environment: context.environment)
        context.server.onRequest = nil
        return try #require(response)
    }
}
