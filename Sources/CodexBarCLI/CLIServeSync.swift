import CodexBarCore
import Foundation

/// Runs one Machine Sync refresh and one push at a time for `codexbar serve`. A request that arrives while the
/// same operation is running waits for it and shares its result instead of starting a second one.
actor CLIServeSyncCoordinator {
    /// The one `codexbar serve` uses. It lives here rather than on upstream's `ServeRuntime`, which a serve process
    /// builds once.
    static let shared = CLIServeSyncCoordinator()

    private var refreshTask: Task<Result<MachineSyncSnapshot, any Error>, Never>?
    private var pushTask: Task<Result<MachineSyncPushOutcome, any Error>, Never>?

    /// Opens this Machine's session and reads its Sync Group from the server. A failed read is a snapshot with a
    /// `failure`; the result fails only when there is no session to read with, or on cancellation.
    func refresh(environment: MachineSyncEnvironment) async -> Result<MachineSyncSnapshot, any Error> {
        if let running = self.refreshTask { return await running.value }
        let task = Task {
            await Self.capture {
                try await MachineSyncSnapshot.read(
                    session: MachineSyncSession.open(environment: environment),
                    refresh: true,
                    environment: environment)
            }
        }
        self.refreshTask = task
        let result = await task.value
        self.refreshTask = nil
        return result
    }

    func push(environment: MachineSyncEnvironment) async -> Result<MachineSyncPushOutcome, any Error> {
        if let running = self.pushTask { return await running.value }
        let task = Task { await Self.capture { try await MachineSyncPusher.push(environment: environment) } }
        self.pushTask = task
        let result = await task.value
        self.pushTask = nil
        return result
    }

    private static func capture<T>(_ body: () async throws -> T) async -> Result<T, any Error> {
        do {
            return try await .success(body())
        } catch {
            return .failure(error)
        }
    }
}

/// The `/sync/*` routes `codexbar serve` answers through `forkServeResponse`.
enum CLIServeSyncRoute: Equatable {
    /// This Machine's view of its Sync Group. `refresh` pulls new blobs from the Sync Server first.
    case syncStatus(refresh: Bool)
    /// One Machine Sync push cycle (§8.1).
    case syncPush

    /// `nil` for a path that isn't Machine Sync's. Pushing uploads Spend, so it takes POST; status only reads.
    static func route(method: String, path: String, queryItems: [String: String]) throws -> CLIServeSyncRoute? {
        switch path {
        case "/sync/push":
            guard method.uppercased() == "POST" else { throw CLIServeRouteError.methodNotAllowed }
            return .syncPush
        case "/sync/status":
            guard method.uppercased() == "GET" else { throw CLIServeRouteError.methodNotAllowed }
            return .syncStatus(refresh: ["1", "true"].contains(queryItems["refresh"]?.lowercased() ?? ""))
        default:
            return nil
        }
    }
}

/// `GET /sync/status`: what the Machines view shows.
struct ServeSyncStatusPayload: Encodable {
    /// `false` hides every Machine Sync surface; of the other fields only `reason` is then present.
    let paired: Bool
    /// Built from the decrypted cache. After a failed refresh this is the last good data.
    let status: MachineSyncStatus?
    /// When the cache last read the Sync Server successfully.
    let refreshedAt: Date?
    /// Why this request's refresh failed; `status` is then stale.
    let error: String?
    /// Machine-readable: `not_paired`, or why the refresh failed when that error has a reason.
    let reason: String?

    static let notPaired = ServeSyncStatusPayload(
        paired: false,
        status: nil,
        refreshedAt: nil,
        error: nil,
        reason: MachineSyncError.notPaired.reason)
}

extension ServeSyncStatusPayload {
    init(_ snapshot: MachineSyncSnapshot) {
        self.init(
            paired: true,
            status: snapshot.status,
            refreshedAt: snapshot.refreshedAt,
            error: snapshot.failure?.message,
            reason: snapshot.failure?.reason)
    }
}

extension CodexBarCLI {
    /// `/sync/*` behind the same data-route auth as `/usage` and `/cost`, never cached.
    static func serveSyncRoute(
        _ route: CLIServeSyncRoute,
        request: CLILocalHTTPRequest,
        runtime: ServeRuntime,
        environment: MachineSyncEnvironment,
        coordinator: CLIServeSyncCoordinator = .shared) async -> CLILocalHTTPResponse
    {
        guard !runtime.dataRoutesRequireAuth || runtime.dashboardAuth.authorize(request) else {
            return self.serveUnauthorizedResponse()
        }
        switch route {
        case let .syncStatus(refresh):
            return await self.addingNoStore(self.serveSyncStatus(
                refresh: refresh,
                environment: environment,
                coordinator: coordinator))
        case .syncPush:
            return await self.addingNoStore(self.serveSyncPush(environment: environment, coordinator: coordinator))
        }
    }

    /// What a `/sync/*` request that passed `--request-timeout` gets instead of a 504, or `nil` for the 504: a
    /// refresh falls back to the last good data and says why, as after any other failed refresh.
    static func serveSyncTimeoutResponse(
        _ route: CLIServeSyncRoute,
        request: CLILocalHTTPRequest,
        runtime: ServeRuntime,
        environment: MachineSyncEnvironment) async -> CLILocalHTTPResponse?
    {
        guard route == .syncStatus(refresh: true),
              !runtime.dataRoutesRequireAuth || runtime.dashboardAuth.authorize(request),
              let session = try? MachineSyncSession.open(environment: environment),
              let snapshot = try? await MachineSyncSnapshot.read(
                  session: session,
                  refresh: false,
                  environment: environment),
              let status = snapshot.status
        else { return nil }
        return self.addingNoStore(self.forkServeJSON(ServeSyncStatusPayload(
            paired: true,
            status: status,
            refreshedAt: snapshot.refreshedAt,
            error: "The Sync Server didn't answer in time.",
            reason: "network")))
    }

    static func serveSyncEnvironment() -> MachineSyncEnvironment {
        MachineSyncEnvironment(clientVersion: currentVersion() ?? "unknown")
    }

    static func serveSyncStatus(
        refresh: Bool,
        environment: MachineSyncEnvironment,
        coordinator: CLIServeSyncCoordinator) async -> CLILocalHTTPResponse
    {
        do {
            return try await self.forkServeJSON(self.serveSyncStatusPayload(
                refresh: refresh,
                environment: environment,
                coordinator: coordinator))
        } catch {
            return self.serveSyncError(error, status: .internalServerError)
        }
    }

    /// Reads only local files unless `refresh` is set, so surfaces can call it on every poll to learn whether this
    /// Machine is paired.
    static func serveSyncStatusPayload(
        refresh: Bool,
        environment: MachineSyncEnvironment,
        coordinator: CLIServeSyncCoordinator) async throws -> ServeSyncStatusPayload
    {
        do {
            let snapshot = if refresh {
                try await coordinator.refresh(environment: environment).get()
            } else {
                try await MachineSyncSnapshot.read(
                    session: MachineSyncSession.open(environment: environment),
                    refresh: false,
                    environment: environment)
            }
            return ServeSyncStatusPayload(snapshot)
        } catch MachineSyncError.notPaired {
            return .notPaired
        }
    }

    /// `POST /sync/push`: `409` when this Machine isn't paired, `502` when the push failed.
    static func serveSyncPush(
        environment: MachineSyncEnvironment,
        coordinator: CLIServeSyncCoordinator) async -> CLILocalHTTPResponse
    {
        switch await coordinator.push(environment: environment) {
        case let .success(outcome):
            return self.forkServeJSON(SyncPushPayload(outcome))
        case let .failure(error):
            if case MachineSyncError.notPaired = error {
                return self.serveSyncError(error, status: .conflict)
            }
            return self.serveSyncError(error, status: .badGateway)
        }
    }

    private static func serveSyncError(_ error: any Error, status: CLIHTTPStatus) -> CLILocalHTTPResponse {
        self.forkServeError(
            status: status,
            message: self.syncErrorMessage(error),
            reason: self.syncErrorReason(error))
    }
}
