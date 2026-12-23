import CodexBarCore
import Foundation

// MARK: - UsageBar serve route-extension hook

/// Routes UsageBar adds to upstream's `codexbar serve`. Upstream's `handleServeRequest` carries one call into this
/// file, before its own router, so upstream's route and runtime changes rarely conflict with the fork:
/// - `forkServeResponse` gets first refusal on every request. It answers a fork route (including the
///   405 for a fork path with the wrong method) or returns `nil`, and upstream's router handles the request as if
///   the fork weren't there. `GET /health` is answered here too, with upstream's fields plus the capabilities, and
///   so is `GET /usage?accounts=all` (one row per Provider Account).
extension CodexBarCLI {
    /// `syncEnvironment` is for tests; `nil` means this user's own Machine Sync files.
    static func forkServeResponse(
        _ request: CLILocalHTTPRequest,
        runtime: ServeRuntime,
        syncEnvironment: MachineSyncEnvironment? = nil) async -> CLILocalHTTPResponse?
    {
        // `/health` gains the version halves and capabilities (CLICapabilities.swift). A wrong method falls
        // through to upstream's router and its 405.
        if request.method.uppercased() == "GET", request.path == "/health" {
            return self.forkServeJSON(CLICapabilitiesPayload.health(
                version: runtime.healthVersion,
                accountActions: CLIServeActionGuard.current.isConfigured))
        }
        // `/usage?accounts=all`: one row per Provider Account (CLIServeProviderAccounts.swift). Plain `/usage`
        // falls through to upstream unchanged.
        if self.isProviderAccountUsageRequest(request) {
            return await self.serveProviderAccountUsageRoute(request, runtime: runtime)
        }
        // `POST /accounts/switch`: make a claude-swap slot Claude Code's active account
        // (CLIServeClaudeSwapSwitch.swift).
        if self.isClaudeSwapSwitchRequest(request) {
            return await self.serveClaudeSwapSwitchRoute(request, runtime: runtime)
        }
        // `/accounts/*`: add, rename and remove Provider Accounts (CLIServeProviderAccountActions.swift).
        do {
            if let accountRoute = try CLIServeProviderAccountRoute.route(method: request.method, path: request.path) {
                return await self.serveProviderAccountRoute(accountRoute, request: request, runtime: runtime)
            }
        } catch {
            return self.forkServeError(status: .methodNotAllowed, message: "method not allowed")
        }
        // `/accounts/claude-swap/detect`: find claude-swap and turn it on (CLIServeClaudeSwapSetup.swift, #172).
        do {
            if let setupRoute = try CLIServeClaudeSwapSetupRoute.route(method: request.method, path: request.path) {
                return await self.serveClaudeSwapSetupRoute(setupRoute, request: request, runtime: runtime)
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
        return await self.serveSyncRoute(
            route,
            request: request,
            runtime: runtime,
            environment: syncEnvironment ?? self.serveSyncEnvironment())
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
