import CodexBarCore
import Foundation

// MARK: - UsageBar serve route-extension hook

/// Routes UsageBar adds to upstream's `codexbar serve`. Upstream's `handleServeRequest` carries one call into this
/// file, before its own router, so upstream's route and runtime changes rarely conflict with the fork:
/// - `forkServeResponse` gets first refusal on every request. It answers a fork route (including the
///   405 for a fork path with the wrong method) or returns `nil`, and upstream's router handles the request as if
///   the fork weren't there. `GET /health` is answered here too, with upstream's own response plus the fork's
///   fields, and so is `GET /usage?accounts=all` (one row per Provider Account).
/// - Fork routes keep to `--request-timeout` as upstream's do: `/usage?accounts=all` through the response cache, the
///   rest through `answerWithinRequestTimeout`. Only `/accounts/switch` has no limit.
extension CodexBarCLI {
    /// `syncEnvironment` and `syncCoordinator` are for tests; a `nil` environment means this user's own Machine Sync
    /// files.
    static func forkServeResponse(
        _ request: CLILocalHTTPRequest,
        runtime: ServeRuntime,
        syncEnvironment: MachineSyncEnvironment? = nil,
        syncCoordinator: CLIServeSyncCoordinator = .shared) async -> CLILocalHTTPResponse?
    {
        // `/health` is upstream's response plus the version halves and capabilities (CLICapabilities.swift). A wrong
        // method falls through to upstream's router and its 405.
        if request.method.uppercased() == "GET", request.path == "/health" {
            return self.addingForkHealthFields(
                CLICapabilitiesPayload(
                    version: runtime.healthVersion,
                    accountActions: CLIServeActionGuard.current.isConfigured),
                to: self.serveHealthResponse(version: runtime.healthVersion))
        }
        // `/usage?accounts=all`: one row per Provider Account (CLIServeProviderAccounts.swift). Plain `/usage`
        // falls through to upstream unchanged. No limit here: `cachedServeResponse` already keeps to the request
        // timeout and may then answer with last-good rows, which a second timer could beat with a 504.
        if self.isProviderAccountUsageRequest(request) {
            return await self.serveProviderAccountUsageRoute(request, runtime: runtime)
        }
        // `POST /accounts/switch`: make a claude-swap slot Claude Code's active account
        // (CLIServeClaudeSwapSwitch.swift). No limit here: the credential transaction is never cancelled, its client
        // waits 600 s for the result on purpose (#171), and a 504 would read as a failed switch.
        if self.isClaudeSwapSwitchRequest(request) {
            return await self.serveClaudeSwapSwitchRoute(request, runtime: runtime)
        }
        // `/accounts/*`: add, rename and remove Provider Accounts (CLIServeProviderAccountActions.swift).
        do {
            if let accountRoute = try CLIServeProviderAccountRoute.route(method: request.method, path: request.path) {
                return await self.answerWithinRequestTimeout(runtime) {
                    await self.serveProviderAccountRoute(accountRoute, request: request, runtime: runtime)
                }
            }
        } catch {
            return self.forkServeError(status: .methodNotAllowed, message: "method not allowed")
        }
        // `/accounts/claude-swap/detect`: find claude-swap and turn it on (CLIServeClaudeSwapSetup.swift, #172).
        do {
            if let setupRoute = try CLIServeClaudeSwapSetupRoute.route(method: request.method, path: request.path) {
                return await self.answerWithinRequestTimeout(runtime) {
                    await self.serveClaudeSwapSetupRoute(setupRoute, request: request, runtime: runtime)
                }
            }
        } catch {
            return self.forkServeError(status: .methodNotAllowed, message: "method not allowed")
        }
        let route: CLIServeSyncRoute?
        do {
            route = try CLIServeSyncRoute.route(
                method: request.method,
                path: request.path,
                queryItems: request.queryItems)
        } catch {
            // Same answer upstream's router gives a wrong method: no auth check, no Cache-Control.
            return self.forkServeError(status: .methodNotAllowed, message: "method not allowed")
        }
        guard let route else { return nil }
        let environment = syncEnvironment ?? self.serveSyncEnvironment()
        return await self.answerWithinRequestTimeout(runtime) {
            await self.serveSyncRoute(
                route,
                request: request,
                runtime: runtime,
                environment: environment,
                coordinator: syncCoordinator)
        } onTimeout: {
            await self.serveSyncTimeoutResponse(route, request: request, runtime: runtime, environment: environment)
        }
    }

    /// `upstream` with the fork's `/health` fields added to its JSON object. Everything else in it stays, so a field
    /// upstream adds later is served too. A body that isn't a JSON object is returned unchanged.
    static func addingForkHealthFields(
        _ fields: CLICapabilitiesPayload,
        to upstream: CLILocalHTTPResponse) -> CLILocalHTTPResponse
    {
        guard var object = try? JSONSerialization.jsonObject(with: upstream.body) as? [String: Any] else {
            return upstream
        }
        if let usagebarVersion = fields.usagebarVersion { object["usagebarVersion"] = usagebarVersion }
        if let upstreamBase = fields.upstreamBase { object["upstreamBase"] = upstreamBase }
        object["capabilities"] = fields.capabilities.map(\.rawValue)
        guard let body = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else {
            return upstream
        }
        return CLILocalHTTPResponse(
            status: upstream.status,
            body: body,
            contentType: upstream.contentType,
            extraHeaders: upstream.extraHeaders,
            usageCacheKeys: upstream.usageCacheKeys)
    }

    /// `answer`, or `onTimeout` (nil: upstream's 504) once `--request-timeout` passes (0 means no limit). The work
    /// isn't cancelled then: it finishes in the background, as upstream's slow builds do. That rules out a task
    /// group, which waits for its children, and `BoundedTaskJoin`, which cancels its source.
    private static func answerWithinRequestTimeout(
        _ runtime: ServeRuntime,
        answer: @escaping @Sendable () async -> CLILocalHTTPResponse,
        onTimeout: (@Sendable () async -> CLILocalHTTPResponse?)? = nil) async -> CLILocalHTTPResponse
    {
        guard let deadline = self.serveRequestDeadline(
            startedAt: ContinuousClock().now,
            requestTimeout: runtime.requestTimeout)
        else {
            return await answer()
        }
        let timeoutResponse = self.addingNoStore(self.serveTimeoutResponse())
        // Keeps the first response only; the loser's is dropped.
        let (responses, continuation) = AsyncStream.makeStream(
            of: CLILocalHTTPResponse.self,
            bufferingPolicy: .bufferingOldest(1))
        // Not detached, so the work keeps the caller's task-local values.
        Task {
            await continuation.yield(answer())
        }
        let timer = Task {
            do {
                try await Task.sleep(until: deadline, clock: .continuous)
            } catch {
                return
            }
            await continuation.yield(onTimeout?() ?? timeoutResponse)
        }
        defer { timer.cancel() }
        for await response in responses {
            return response
        }
        // The stream ends without a response only when the caller was cancelled, so nobody reads this one.
        return timeoutResponse
    }

    /// Upstream's private `serveJSON`, for fork routes: compact JSON with ISO 8601 dates.
    static func forkServeJSON(_ payload: some Encodable, status: CLIHTTPStatus = .ok) -> CLILocalHTTPResponse {
        let json = self.encodeJSON(payload, pretty: false) ?? "{}"
        return CLILocalHTTPResponse(status: status, body: Data(json.utf8))
    }

    /// Upstream's private `serveError`: `{"error": message}`, plus a machine-readable `reason` when there is one.
    static func forkServeError(
        status: CLIHTTPStatus,
        message: String,
        reason: String? = nil) -> CLILocalHTTPResponse
    {
        self.forkServeJSON(ForkServeErrorPayload(error: message, reason: reason), status: status)
    }
}

private struct ForkServeErrorPayload: Encodable {
    let error: String
    /// Absent from the JSON when `nil`.
    let reason: String?
}
