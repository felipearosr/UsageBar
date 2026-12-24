import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

/// serve's `GET /usage?accounts=all` contract. A stub stands in for the provider fetch, so no test reads a real
/// credential or reaches a provider; the token-account store lives in a temporary config file.
struct CLIServeProviderAccountsTests {
    private static let personalID = UUID(uuidString: "6F0C2A9E-1B4D-4C8A-9E2F-0A1B2C3D4E5F")!
    private static let workID = UUID(uuidString: "0D9E8F7A-6B5C-4D3E-8F1A-2B3C4D5E6F70")!
    private static let sideID = UUID(uuidString: "3C2B1A09-8F7E-4D6C-9B5A-4E3D2C1B0A9F")!
    private static let personalAccountID = "token:6f0c2a9e-1b4d-4c8a-9e2f-0a1b2c3d4e5f"
    private static let workAccountID = "token:0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70"
    private static let updatedAt = Date(timeIntervalSince1970: 1_790_000_000)

    private static func account(_ id: UUID, _ label: String) -> ProviderTokenAccount {
        ProviderTokenAccount(id: id, label: label, token: "fake-\(label)", addedAt: 0, lastUsed: nil)
    }

    private static let twoAccounts = [account(personalID, "Personal"), account(workID, "Work")]
    private static let threeAccounts = twoAccounts + [account(sideID, "Side")]

    private static func config(_ accounts: [ProviderTokenAccount], activeIndex: Int = 0) -> CodexBarConfig {
        CodexBarConfig(providers: [ProviderConfig(
            id: UsageProvider.openrouter.instanceID,
            enabled: true,
            tokenAccounts: ProviderTokenAccountData(version: 1, accounts: accounts, activeIndex: activeIndex))])
    }

    private static func runtime(
        config: CodexBarConfig? = nil,
        cache: CLIServeResponseCache = CLIServeResponseCache(),
        operations: CLIServeOperationCoordinator<UsageCommandOutput> = CLIServeOperationCoordinator(),
        requestTimeout: TimeInterval = 30,
        bindHost: String = "127.0.0.1",
        token: String? = nil) throws -> ServeRuntime
    {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("CLIServeProviderAccountsTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let store = CodexBarConfigStore(fileURL: directory.appendingPathComponent("config.json"))
        if let config { try store.save(config) }
        return ServeRuntime(
            configStore: store,
            cache: cache,
            providerOperations: operations,
            costOperations: CLIServeOperationCoordinator(),
            refreshInterval: 60,
            requestTimeout: requestTimeout,
            healthVersion: nil,
            dashboardAuth: CLIServeDashboardAuth(bearer: token),
            bindHost: bindHost)
    }

    private static func request(_ target: String, method: String = "GET") throws -> CLILocalHTTPRequest {
        let raw = "\(method) \(target) HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
        return try CLILocalHTTPRequest.parse(Data(raw.utf8)).get()
    }

    private static func rows(_ response: CLILocalHTTPResponse) throws -> [[String: Any]] {
        try #require(JSONSerialization.jsonObject(with: response.body) as? [[String: Any]])
    }

    /// Same JSON value. Byte order can't be compared: upstream's unsorted JSONEncoder doesn't fix key order on
    /// Linux, so two encodes of one payload may differ in bytes.
    private static func sameJSON(_ lhs: Data, _ rhs: Data) -> Bool {
        guard let lhs = try? JSONSerialization.jsonObject(with: lhs) as? NSArray,
              let rhs = try? JSONSerialization.jsonObject(with: rhs) as? NSArray
        else { return false }
        return lhs.isEqual(rhs)
    }

    /// A row like upstream's fetch returns: usage, or an error when `usedPercent` is nil.
    private static func payload(
        label: String?,
        cacheAccountKey: String?,
        usedPercent: Double?,
        error: String = "OpenRouter rejected the key") -> ProviderPayload
    {
        let usage = usedPercent.map {
            UsageSnapshot(
                primary: RateWindow(usedPercent: $0, windowMinutes: 300, resetsAt: nil, resetDescription: nil),
                secondary: nil,
                updatedAt: Self.updatedAt)
        }
        return ProviderPayload(
            provider: .openrouter,
            account: label,
            cacheAccountKey: cacheAccountKey,
            version: nil,
            source: "api",
            status: nil,
            usage: usage,
            credits: nil,
            antigravityPlanInfo: nil,
            openaiDashboard: nil,
            error: usedPercent == nil ? ProviderErrorPayload(code: 1, message: error, kind: .provider) : nil)
    }

    /// Answers for whichever account the selector names, with a cache key unrelated to any account id (serve must
    /// tag rows itself). `failing` labels error out; `hanging` labels outlast any budget here, and with a `gate`
    /// they also ignore cancellation until the test opens it.
    private static func stubFetch(
        _ accounts: [ProviderTokenAccount],
        failing: Set<String> = [],
        hanging: Set<String> = [],
        gate: HangGate? = nil,
        calls: CallLog = CallLog()) -> CodexBarCLI.ProviderAccountUsageFetch
    {
        { _, selector in
            var output = UsageCommandOutput()
            switch selector {
            case nil:
                await calls.record("default")
                let only = accounts.first
                output.payload.append(Self.payload(
                    label: only?.label,
                    cacheAccountKey: only.map { "upstream-\($0.label)" },
                    usedPercent: 40))
            case let .tokenIndex(index):
                let account = accounts[index]
                await calls.record(account.label)
                if hanging.contains(account.label) {
                    if let gate {
                        await gate.wait()
                    } else {
                        try? await Task.sleep(for: .seconds(30))
                    }
                }
                output.payload.append(Self.payload(
                    label: account.label,
                    cacheAccountKey: "upstream-\(index)",
                    usedPercent: failing.contains(account.label) ? nil : 40))
            case .codexAccount:
                Issue.record("a token-account provider was fetched as a Codex account")
            case .claudeSwapSlot:
                // claude-swap slots are never fetched one by one (CLIServeClaudeSwapTests).
                await calls.record("claude-swap slot")
            }
            return output
        }
    }

    actor CallLog {
        private(set) var calls: [String] = []
        func record(_ label: String) {
            self.calls.append(label)
        }
    }

    /// Holds a fetch until `open()`, whatever happens to its task: a fetch that ignores cancellation.
    actor HangGate {
        private var isOpen = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func wait() async {
            guard !self.isOpen else { return }
            await withCheckedContinuation { self.waiters.append($0) }
        }

        func open() {
            self.isOpen = true
            let waiters = self.waiters
            self.waiters.removeAll()
            for waiter in waiters {
                waiter.resume()
            }
        }
    }

    private final class Locked<Value>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Value

        init(_ value: Value) {
            self.value = value
        }

        func withLock<Result>(_ body: (inout Value) -> Result) -> Result {
            self.lock.withLock { body(&self.value) }
        }
    }

    /// Serve's clock, standing still unless a test moves it: a loaded machine can't time out a healthy fetch. The
    /// deadlines named in `startRefresh` belong to fetches that hang, and are reached as soon as something waits for
    /// them. A `budget` of 120 seconds leaves 114 to share, so two accounts' deadlines are at 57 and 114.
    private final class VirtualClock: Sendable {
        static let budget: Duration = .seconds(120)

        private struct State {
            var now = ContinuousClock().now
            var hungDeadlines: Set<ContinuousClock.Instant> = []
        }

        private let state = Locked(State())

        var now: ContinuousClock.Instant {
            self.state.withLock { $0.now }
        }

        /// Starts a refresh in which the fetches whose deadlines are `hangs` seconds from now hang.
        func startRefresh(hangs: [Int] = []) {
            self.state.withLock { state in
                state.hungDeadlines = Set(hangs.map { state.now.advanced(by: .seconds($0)) })
            }
        }

        func advance(by duration: Duration) {
            self.state.withLock { $0.now = $0.now.advanced(by: duration) }
        }

        func makeOperations() -> CLIServeOperationCoordinator<UsageCommandOutput> {
            CLIServeOperationCoordinator(now: { self.now }, sleepUntil: { try await self.sleep(until: $0) })
        }

        private func sleep(until deadline: ContinuousClock.Instant) async throws {
            // A finished fetch's deadline may equal one of the next refresh's.
            try Task.checkCancellation()
            let isHung = self.state.withLock { state in
                guard state.hungDeadlines.contains(deadline) else { return false }
                state.now = max(state.now, deadline)
                return true
            }
            // Every other fetch finishes and cancels this. The end is only a hang guard.
            if !isHung { try await Task.sleep(for: .seconds(60)) }
        }
    }

    /// The labels' rows are timeouts, and every other row has usage and no error.
    private static func expectOnlyTimedOut(_ timedOut: Set<String>, in rows: [[String: Any]]) {
        for row in rows {
            let label = row["accountLabel"] as? String ?? ""
            let error = (row["error"] as? [String: Any])?["message"] as? String
            #expect(error == (timedOut.contains(label) ? "openrouter usage timed out" : nil), "\(label)")
            #expect((row["usage"] != nil) == !timedOut.contains(label), "\(label)")
        }
    }

    private static func serve(
        _ config: CodexBarConfig,
        deadline: ContinuousClock.Instant? = nil,
        operations: CLIServeOperationCoordinator<UsageCommandOutput> = CLIServeOperationCoordinator(),
        now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock().now },
        fetch: @escaping CodexBarCLI.ProviderAccountUsageFetch) async throws -> CLILocalHTTPResponse
    {
        let runtime = try Self.runtime(config: config)
        let snapshot = try CodexBarCLI.loadServeConfigSnapshot(configStore: runtime.configStore)
        return await CodexBarCLI.serveProviderAccountUsage(
            provider: "openrouter",
            context: ServeUsageContext(
                config: snapshot.config,
                configFingerprint: snapshot.cacheToken,
                refreshInterval: 60,
                providerTimeout: nil,
                providerDeadline: deadline,
                providerOperations: operations),
            fetch: fetch,
            now: now)
    }

    /// `serve` on `clock`, with its whole budget.
    private static func serve(
        _ config: CodexBarConfig,
        clock: VirtualClock,
        operations: CLIServeOperationCoordinator<UsageCommandOutput>? = nil,
        fetch: @escaping CodexBarCLI.ProviderAccountUsageFetch) async throws -> CLILocalHTTPResponse
    {
        try await self.serve(
            config,
            deadline: clock.now.advanced(by: VirtualClock.budget),
            operations: operations ?? clock.makeOperations(),
            now: { clock.now },
            fetch: fetch)
    }

    @Test
    func `two token accounts get one row each with id, label, active and updatedAt`() async throws {
        let calls = CallLog()
        let response = try await Self.serve(
            Self.config(Self.twoAccounts, activeIndex: 1),
            fetch: Self.stubFetch(Self.twoAccounts, calls: calls))
        #expect(response.status == .ok)
        let rows = try Self.rows(response)
        #expect(rows.map { $0["accountId"] as? String } == [Self.personalAccountID, Self.workAccountID])
        #expect(rows.map { $0["accountSource"] as? String } == ["token", "token"])
        #expect(rows.map { $0["accountLabel"] as? String } == ["Personal", "Work"])
        #expect(rows.map { $0["account"] as? String } == ["Personal", "Work"])
        // Labels the user set carry no default flag.
        #expect(rows.allSatisfy { $0["accountLabelIsDefault"] == nil })
        #expect(rows.map { $0["active"] as? Bool } == [false, true])
        #expect(rows.allSatisfy { $0["updatedAt"] as? String == "2026-09-21T14:13:20Z" })
        #expect(rows.allSatisfy { $0["provider"] as? String == "openrouter" && $0["usage"] != nil })
        // One fetch per account, each selecting only that account.
        #expect(await calls.calls == ["Personal", "Work"])
        // Serve's own tag is the cache key, whatever key the fetch gave the row.
        #expect(response.usageCacheKeys == [Self.personalAccountID, Self.workAccountID])
    }

    @Test
    func `a failing account carries only its own error and no updatedAt`() async throws {
        let rows = try await Self.rows(Self.serve(
            Self.config(Self.twoAccounts),
            fetch: Self.stubFetch(Self.twoAccounts, failing: ["Personal"])))
        #expect(rows.count == 2)
        let failing = try #require(rows.first { $0["accountLabel"] as? String == "Personal" })
        let healthy = try #require(rows.first { $0["accountLabel"] as? String == "Work" })
        #expect((failing["error"] as? [String: Any])?["message"] as? String == "OpenRouter rejected the key")
        #expect(failing["usage"] == nil)
        // updatedAt is the time of the Quota shown; an error row shows none.
        #expect(failing["updatedAt"] == nil)
        #expect(healthy["updatedAt"] as? String == "2026-09-21T14:13:20Z")
        #expect(healthy["error"] == nil)
        let primary = (healthy["usage"] as? [String: Any])?["primary"] as? [String: Any]
        #expect(primary?["usedPercent"] as? Double == 40)
        #expect(failing["active"] as? Bool == true)
        #expect(healthy["active"] as? Bool == false)
    }

    @Test
    func `a timed out provider gets an error row per account that the last good merge restores`() async throws {
        let config = Self.config(Self.twoAccounts, activeIndex: 1)
        let cache = CLIServeResponseCache()
        let key = "usage:openrouter:accounts"
        let policy = CLIServeResponseCache.CachePolicy(ttl: 60, staleTTL: 600)
        let good = try await Self.serve(config, fetch: Self.stubFetch(Self.twoAccounts))
        _ = await cache.completeFetch(good, for: key, policy: policy, now: Date(), shouldCache: true)

        let timedOut = try await Self.serve(
            config,
            deadline: ContinuousClock().now.advanced(by: .milliseconds(200)),
            fetch: Self.stubFetch(Self.twoAccounts, hanging: ["Personal", "Work"]))
        let rows = try Self.rows(timedOut)
        // Every account timed out, each on its own share or all at once on the provider's deadline: either way there
        // is one row per account, tagged and still multi-account.
        #expect(rows.map { $0["accountId"] as? String } == [Self.personalAccountID, Self.workAccountID])
        #expect(rows.map { $0["accountLabel"] as? String } == ["Personal", "Work"])
        #expect(rows.map { $0["active"] as? Bool } == [false, true])
        #expect(rows.allSatisfy { $0["error"] != nil && $0["updatedAt"] == nil })
        #expect(timedOut.usageCacheKeys == [Self.personalAccountID, Self.workAccountID])
        #expect(!CodexBarCLI.shouldCacheServeResponse(timedOut))

        let delivered = await cache.completeFetch(
            timedOut,
            for: key,
            policy: policy,
            now: Date(),
            shouldCache: false)
        let restored = try Self.rows(delivered)
        #expect(restored.map { $0["accountId"] as? String } == [Self.personalAccountID, Self.workAccountID])
        #expect(restored.allSatisfy { $0["error"] == nil && $0["usage"] != nil })
        #expect(restored.allSatisfy { $0["updatedAt"] as? String == "2026-09-21T14:13:20Z" })
    }

    @Test(.timeLimit(.minutes(2)), arguments: ["Personal", "Work"])
    func `an account that hangs and ignores cancellation times out alone on every refresh`(
        hung: String) async throws
    {
        let calls = CallLog()
        let gate = HangGate()
        let clock = VirtualClock()
        let operations = clock.makeOperations()
        let fetch = Self.stubFetch(Self.twoAccounts, hanging: [hung], gate: gate, calls: calls)
        var responses: [CLILocalHTTPResponse] = []
        for _ in 0..<3 {
            clock.startRefresh(hangs: [hung == "Personal" ? 57 : 114])
            try await responses.append(Self.serve(
                Self.config(Self.twoAccounts),
                clock: clock,
                operations: operations,
                fetch: fetch))
        }
        // The timeout may come before the hung fetch's first step.
        while await !calls.calls.contains(hung) {
            try await Task.sleep(for: .milliseconds(10))
        }
        let started = await calls.calls
        await gate.open()

        #expect(responses.count == 3)
        for response in responses {
            let rows = try Self.rows(response)
            #expect(rows.map { $0["accountId"] as? String } == [Self.personalAccountID, Self.workAccountID])
            Self.expectOnlyTimedOut([hung], in: rows)
        }
        // The hung fetch is still running, so no refresh started it again.
        #expect(started.count(where: { $0 == hung }) == 1)
        #expect(started.count(where: { $0 != hung }) == 3)
    }

    @Test
    func `a hang that heeds cancellation costs only its own row`() async throws {
        let clock = VirtualClock()
        clock.startRefresh(hangs: [57])
        let rows = try await Self.rows(Self.serve(
            Self.config(Self.twoAccounts),
            clock: clock,
            fetch: Self.stubFetch(Self.twoAccounts, hanging: ["Personal"])))
        #expect(rows.map { $0["accountId"] as? String } == [Self.personalAccountID, Self.workAccountID])
        Self.expectOnlyTimedOut(["Personal"], in: rows)
    }

    @Test(arguments: ["Personal", "Side"])
    func `two hanging accounts of three leave the healthy one its row`(healthy: String) async throws {
        let hanging = Set(Self.threeAccounts.map(\.label)).subtracting([healthy])
        let clock = VirtualClock()
        // Personal answers at once and leaves its share to the two after it, or it hangs for its own third.
        clock.startRefresh(hangs: healthy == "Personal" ? [57, 114] : [38, 76])
        let rows = try await Self.rows(Self.serve(
            Self.config(Self.threeAccounts),
            clock: clock,
            fetch: Self.stubFetch(Self.threeAccounts, hanging: hanging)))
        #expect(rows.map { $0["accountLabel"] as? String } == ["Personal", "Work", "Side"])
        Self.expectOnlyTimedOut(hanging, in: rows)
    }

    @Test
    func `a slow account may use the time the accounts before it left`() async throws {
        let clock = VirtualClock()
        let stub = Self.stubFetch(Self.threeAccounts)
        let rows = try await Self.rows(Self.serve(
            Self.config(Self.threeAccounts),
            clock: clock,
            fetch: { provider, selector in
                // More than a third of the budget.
                if selector == .tokenIndex(2) { clock.advance(by: .seconds(60)) }
                return await stub(provider, selector)
            }))
        #expect(rows.count == 3)
        Self.expectOnlyTimedOut([], in: rows)
    }

    @Test(.timeLimit(.minutes(2)))
    func `through the route a hung account's sibling keeps moving and its error shows in the end`() async throws {
        let clock = VirtualClock()
        let operations = clock.makeOperations()
        let wallTime = Locked(Date(timeIntervalSince1970: 1_790_000_000))
        let round = Locked(0)
        let workFetches = Locked(0)
        let cache = CLIServeResponseCache(wallClock: { wallTime.withLock { $0 } })
        // Providers get 80% of the request's time: the clock's 120 seconds.
        let runtime = try Self.runtime(
            config: Self.config(Self.twoAccounts),
            cache: cache,
            operations: operations,
            requestTimeout: 150)
        let request = try Self.request("/usage?provider=openrouter&accounts=all")
        // Personal answers the first refresh only; Work's Quota moves with every refresh.
        let fetch: CodexBarCLI.ProviderAccountUsageFetch = { _, selector in
            let current = round.withLock { $0 }
            let isPersonal = selector == .tokenIndex(0)
            if isPersonal, current > 0 { try? await Task.sleep(for: .seconds(30)) }
            var output = UsageCommandOutput()
            output.payload.append(Self.payload(
                label: isPersonal ? "Personal" : "Work",
                cacheAccountKey: nil,
                usedPercent: Double(10 + current)))
            if !isPersonal { workFetches.withLock { $0 += 1 } }
            return output
        }
        /// Each account's used percent, or nil for an error row, after `seconds` more on the wall clock.
        func poll(after seconds: TimeInterval) async throws -> [Double?] {
            wallTime.withLock { $0 += seconds }
            let current = round.withLock { $0 }
            clock.startRefresh(hangs: current > 0 ? [57] : [])
            let response = await CodexBarCLI.serveProviderAccountUsageRoute(
                request,
                runtime: runtime,
                fetch: fetch,
                now: { clock.now })
            // Every poll refreshes once, after a stale answer in the background. Let it and its fetches finish.
            while workFetches.withLock({ $0 }) <= current {
                try await Task.sleep(for: .milliseconds(10))
            }
            while await cache.operations.snapshot().operationCount > 0 {
                try await Task.sleep(for: .milliseconds(10))
            }
            while await operations.snapshot().operationCount > 0 {
                try await Task.sleep(for: .milliseconds(10))
            }
            round.withLock { $0 += 1 }
            return try Self.rows(response).map {
                (($0["usage"] as? [String: Any])?["primary"] as? [String: Any])?["usedPercent"] as? Double
            }
        }
        #expect(try await poll(after: 0) == [10, 10])
        // Stale-while-revalidate: each answer is the refresh before it, Personal's row its last good one.
        #expect(try await poll(after: 61) == [10, 10])
        #expect(try await poll(after: 61) == [10, 11])
        #expect(try await poll(after: 61) == [10, 12])
        // Past the stale limit there is nothing to stand in for Personal.
        #expect(try await poll(after: 700) == [nil, 14])
    }

    /// A body's rows as `<provider or account>:<used percent, or error>`.
    private static func summary(_ response: CLILocalHTTPResponse?) throws -> [String] {
        try self.rows(#require(response)).map { row in
            let name = row["accountId"] as? String ?? row["provider"] as? String ?? ""
            return "\(name):" + ((row["usage"] as? Int).map(String.init) ?? "error")
        }
    }

    /// A `/usage?accounts=all` body with one keyed account row and one row without a cache key; nil is an error.
    private static func body(account: Int?, untagged: Int?) throws -> CLILocalHTTPResponse {
        func row(_ fields: [String: Any], _ usage: Int?) -> [String: Any] {
            fields.merging(usage.map { ["usage": $0] } ?? ["error": ["message": "failed"]]) { first, _ in first }
        }
        return try CLILocalHTTPResponse(
            status: .ok,
            body: JSONSerialization.data(withJSONObject: [
                row(["provider": "openrouter", "accountId": "a"], account),
                row(["provider": "zai"], untagged),
            ]),
            usageCacheKeys: ["a", nil])
    }

    @Test
    func `a failed refresh of an untagged row keeps its last good one while the accounts move on`() async throws {
        let cache = CLIServeResponseCache()
        let start = Date(timeIntervalSince1970: 1_790_000_000)
        func refresh(at seconds: TimeInterval, account: Int?, untagged: Int?) async throws {
            let response = try Self.body(account: account, untagged: untagged)
            _ = await cache.completeFetch(
                response,
                for: "usage:all:accounts",
                policy: CLIServeResponseCache.CachePolicy(ttl: 60, staleTTL: 600),
                now: start.addingTimeInterval(seconds),
                shouldCache: CodexBarCLI.shouldCacheServeResponse(response))
        }
        func stale(at seconds: TimeInterval) async -> CLILocalHTTPResponse? {
            await cache.staleResponseForRevalidation(
                for: "usage:all:accounts",
                staleTTL: 600,
                now: start.addingTimeInterval(seconds))
        }
        try await refresh(at: 0, account: 1, untagged: 1)
        try await refresh(at: 100, account: 2, untagged: nil)
        #expect(try await Self.summary(stale(at: 160)) == ["a:2", "zai:1"])
        // The kept row still ages from its own fetch, so the body expires with it.
        #expect(await stale(at: 601) == nil)
        try await refresh(at: 610, account: 3, untagged: nil)
        #expect(try await Self.summary(stale(at: 670)) == ["a:3", "zai:error"])
    }

    @Test
    func `a restored account row keeps its age in the next stale answer`() async throws {
        let cache = CLIServeResponseCache()
        let start = Date(timeIntervalSince1970: 1_790_000_000)
        let policy = CLIServeResponseCache.CachePolicy(ttl: 60, staleTTL: 600)
        for (seconds, account, untagged) in [(0.0, 1, 1), (590.0, nil, 2)] as [(TimeInterval, Int?, Int?)] {
            let response = try Self.body(account: account, untagged: untagged)
            _ = await cache.completeFetch(
                response,
                for: "usage:all:accounts",
                policy: policy,
                now: start.addingTimeInterval(seconds),
                shouldCache: CodexBarCLI.shouldCacheServeResponse(response))
        }
        let fresh = await cache.staleResponseForRevalidation(
            for: "usage:all:accounts", staleTTL: 600, now: start.addingTimeInterval(595))
        #expect(try Self.summary(fresh) == ["a:1", "zai:2"])
        #expect(await cache.staleResponseForRevalidation(
            for: "usage:all:accounts", staleTTL: 600, now: start.addingTimeInterval(1180)) == nil)
    }

    @Test
    func `a provider with one account keeps the whole budget`() async throws {
        let only = Self.account(Self.personalID, "Personal")
        let clock = VirtualClock()
        let stub = Self.stubFetch([only])
        let rows = try await Self.rows(Self.serve(
            Self.config([only]),
            clock: clock,
            fetch: { provider, selector in
                // More than half the budget.
                clock.advance(by: .seconds(70))
                return await stub(provider, selector)
            }))
        #expect(rows.count == 1)
        #expect(rows.first?["usage"] != nil)
        #expect(rows.first?["error"] == nil)
    }

    @Test
    func `accounts split what the refresh delays leave of the time`() {
        #expect(CodexBarCLI.providerAccountFetchShare(
            remaining: .seconds(2),
            accountCount: 2,
            refreshDelay: nil) == .seconds(1))
        // Three accounts wait twice: 6 seconds, in three parts.
        #expect(CodexBarCLI.providerAccountFetchShare(
            remaining: .seconds(10),
            accountCount: 3,
            refreshDelay: .seconds(2)) == .seconds(2))
        // Delays longer than the budget, or a deadline already past, leave nothing.
        #expect(CodexBarCLI.providerAccountFetchShare(
            remaining: .seconds(1),
            accountCount: 3,
            refreshDelay: .seconds(1)) == .zero)
        #expect(CodexBarCLI.providerAccountFetchShare(
            remaining: .seconds(-1),
            accountCount: 2,
            refreshDelay: nil) == .zero)
    }

    @Test
    func `tagging is all or nothing for a provider with accounts`() {
        let accounts = [
            ProviderAccount(
                fields: ProviderAccountRowFields(source: .token, id: "a", label: "A", active: true),
                selector: .tokenIndex(0)),
            ProviderAccount(
                fields: ProviderAccountRowFields(source: .token, id: "b", label: "B", active: false),
                selector: .tokenIndex(1)),
        ]
        let rows = CodexBarCLI.providerAccountRows(
            [
                Self.payload(label: "A", cacheAccountKey: "token:a", usedPercent: 10),
                Self.payload(label: nil, cacheAccountKey: nil, usedPercent: nil, error: "timed out"),
                Self.payload(label: nil, cacheAccountKey: nil, usedPercent: 99),
            ],
            accountsByProvider: [.openrouter: accounts])
        #expect(rows.map(\.account?.accountID) == ["token:a", "token:b"])
        #expect(rows.map(\.row.cacheAccountKey) == ["token:a", "token:b"])
        #expect(rows[1].row.error?.message == "timed out")
        #expect(rows[1].row.account == "B")

        // A provider without accounts keeps its rows untouched and untagged.
        let plain = CodexBarCLI.providerAccountRows(
            [Self.payload(label: nil, cacheAccountKey: nil, usedPercent: nil)],
            accountsByProvider: [.openrouter: []])
        #expect(plain.map(\.account) == [nil])
    }

    @Test
    func `a provider with one account gets the same row as before`() async throws {
        let only = Self.account(Self.personalID, "Personal")
        let calls = CallLog()
        let response = try await Self.serve(Self.config([only]), fetch: Self.stubFetch([only], calls: calls))
        // Upstream's default selection, and upstream's row for it unchanged.
        #expect(await calls.calls == ["default"])
        let expected = try #require(CodexBarCLI.encodeJSON(
            [Self.payload(label: "Personal", cacheAccountKey: "upstream-Personal", usedPercent: 40)],
            pretty: false))
        #expect(Self.sameJSON(response.body, Data(expected.utf8)))
        #expect(try Self.rows(response).first?["accountId"] == nil)
        #expect(response.usageCacheKeys == ["upstream-Personal"])
    }

    @Test
    func `a provider without accounts answers like plain usage`() async throws {
        // No key anywhere: both routes run the real fetch, which fails before any request. This stays offline only
        // because Scripts/test_environment.sh unsets OPENROUTER_API_KEY (and every other provider key).
        let runtime = try Self.runtime(config: CodexBarConfig(providers: [ProviderConfig(
            id: UsageProvider.openrouter.instanceID,
            enabled: true)]))
        let plain = try await CodexBarCLI.handleServeRequest(
            Self.request("/usage?provider=openrouter"),
            runtime: runtime)
        let accounts = try await CodexBarCLI.handleServeRequest(
            Self.request("/usage?provider=openrouter&accounts=all"),
            runtime: runtime)
        #expect(plain.status == .ok)
        #expect(accounts.status == plain.status)
        #expect(Self.sameJSON(accounts.body, plain.body))
        #expect(try Self.rows(plain).first?["error"] != nil)
        #expect(accounts.extraHeaders.map(\.0) == plain.extraHeaders.map(\.0))
    }

    @Test
    func `encoding without an account is the bare upstream row`() throws {
        let row = Self.payload(label: "Work", cacheAccountKey: nil, usedPercent: 12)
        let wrapped = try #require(CodexBarCLI.encodeJSON(
            [ProviderAccountRowPayload(row: row, account: nil)],
            pretty: false))
        let bare = try #require(CodexBarCLI.encodeJSON([row], pretty: false))
        #expect(Self.sameJSON(Data(wrapped.utf8), Data(bare.utf8)))
    }

    @Test
    func `blank labels read Account N and codex ignores token accounts`() throws {
        let accounts = [Self.account(Self.personalID, "  "), Self.account(Self.workID, "Work")]
        let context = try TokenAccountCLIContext(
            selection: TokenAccountCLISelection(label: nil, index: nil, allAccounts: false),
            config: Self.config(accounts),
            verbose: false,
            baseEnvironment: [:])
        let found = CodexBarCLI.providerAccounts(for: .openrouter, context: context)
        #expect(found.map(\.fields.label) == ["Account 1", "Work"])
        #expect(found.map(\.fields.labelIsDefault) == [true, false])
        #expect(found.map(\.fields.active) == [true, false])
        #expect(found.map(\.selector) == [.tokenIndex(0), .tokenIndex(1)])

        // Codex's accounts are its managed homes (#168), never its token accounts; with none it keeps upstream's rows.
        let empty = FileManager.default.temporaryDirectory
            .appendingPathComponent("CLIServeProviderAccountsTests-\(UUID().uuidString)", isDirectory: true)
        let codex = try TokenAccountCLIContext(
            selection: TokenAccountCLISelection(label: nil, index: nil, allAccounts: false),
            config: CodexBarConfig(providers: [ProviderConfig(
                id: UsageProvider.codex.instanceID,
                tokenAccounts: ProviderTokenAccountData(version: 1, accounts: accounts, activeIndex: 0))]),
            verbose: false,
            baseEnvironment: ["HOME": empty.path, "CODEX_HOME": empty.appendingPathComponent(".codex").path],
            managedCodexAccountStoreURL: empty.appendingPathComponent("managed-codex-accounts.json"))
        #expect(CodexBarCLI.providerAccounts(for: .codex, context: codex).isEmpty)
    }

    @Test
    func `only accounts all reaches the fork and plain usage passes through`() async throws {
        let runtime = try Self.runtime(bindHost: "0.0.0.0", token: "secret")
        for target in ["/usage", "/usage?provider=openrouter", "/usage?accounts=one", "/usage?fresh=1"] {
            #expect(try await CodexBarCLI.forkServeResponse(Self.request(target), runtime: runtime) == nil)
        }
        #expect(try await CodexBarCLI.forkServeResponse(
            Self.request("/usage?accounts=all", method: "POST"),
            runtime: runtime) == nil)
        // Same bearer rule as upstream's /usage on a non-loopback bind, checked before any fetch.
        let response = try await CodexBarCLI.forkServeResponse(Self.request("/usage?accounts=all"), runtime: runtime)
        #expect(response?.status == .unauthorized)
        #expect(response?.extraHeaders.contains { $0 == ("Cache-Control", "no-store") } == true)
    }

    @Test
    func `health advertises provider account rows`() async throws {
        let response = try await CodexBarCLI.handleServeRequest(Self.request("/health"), runtime: Self.runtime())
        let object = try #require(JSONSerialization.jsonObject(with: response.body) as? [String: Any])
        #expect((object["capabilities"] as? [String])?.contains("providerAccountRows") == true)
    }

    @Test
    func `a blank label is sent as Account N flagged as default`() async throws {
        let accounts = [Self.account(Self.personalID, ""), Self.account(Self.workID, "Work")]
        let response = try await Self.serve(
            Self.config(accounts),
            fetch: Self.stubFetch(accounts, calls: CallLog()))
        let rows = try Self.rows(response)
        #expect(rows.map { $0["accountLabel"] as? String } == ["Account 1", "Work"])
        #expect(rows.map { $0["accountLabelIsDefault"] as? Bool } == [true, nil])
    }
}
