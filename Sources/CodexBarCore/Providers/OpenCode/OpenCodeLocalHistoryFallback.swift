import Foundation

/// UsageBar's (fork-owned) local-history fallback for OpenCode. Upstream only reads usage from the web.
enum OpenCodeLocalHistoryFallback {
    /// Auto can try local history without a browser, and a manual cookie needs no browser import.
    static let browserSupportExemption: ProviderCLIConfig.BrowserSupportExemption = { sourceMode, _, settings in
        sourceMode == .auto || settings?.opencode?.cookieSource == .manual
    }

    static func strategies(
        web: any ProviderFetchStrategy,
        context: ProviderFetchContext) -> [any ProviderFetchStrategy]
    {
        if context.sourceMode == .web {
            return [web]
        }
        return [
            OpenCodeWebWithLocalFallbackStrategy(web: web),
            OpenCodeLocalUsageFetchStrategy(),
        ]
    }
}

/// Adds the fallback rule around the web strategy, so upstream's strategy stays as upstream wrote it.
private struct OpenCodeWebWithLocalFallbackStrategy: ProviderFetchStrategy {
    let web: any ProviderFetchStrategy

    var id: String {
        self.web.id
    }

    var kind: ProviderFetchKind {
        self.web.kind
    }

    func isAvailable(_ context: ProviderFetchContext) async -> Bool {
        await self.web.isAvailable(context)
    }

    func fetch(_ context: ProviderFetchContext) async throws -> ProviderFetchResult {
        try await self.web.fetch(context)
    }

    func shouldFallback(on error: Error, context: ProviderFetchContext) -> Bool {
        guard context.sourceMode == .auto else { return false }
        return switch error {
        case OpenCodeSettingsError.missingCookie,
             OpenCodeSettingsError.invalidCookie,
             OpenCodeUsageError.invalidCredentials:
            true
        default:
            false
        }
    }

    func diagnostic(forPriorFailure error: Error) -> String? {
        self.web.diagnostic(forPriorFailure: error)
    }
}

struct OpenCodeLocalUsageFetchStrategy: ProviderFetchStrategy {
    let id: String = "opencode.local"
    let kind: ProviderFetchKind = .localProbe

    func isAvailable(_: ProviderFetchContext) async -> Bool {
        true
    }

    func fetch(_ context: ProviderFetchContext) async throws -> ProviderFetchResult {
        let snapshot = try OpenCodeLocalUsageReader().fetch()
        return self.makeResult(
            usage: snapshot.toUsageSnapshot(),
            sourceLabel: "local")
    }

    func shouldFallback(on error: Error, context _: ProviderFetchContext) -> Bool {
        error is OpenCodeLocalUsageError
    }
}
