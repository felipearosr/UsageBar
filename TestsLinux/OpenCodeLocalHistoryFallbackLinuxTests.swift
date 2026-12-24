import Foundation
import Testing
@testable import CodexBarCore

@Suite
struct OpenCodeLocalHistoryFallbackLinuxTests {
    private static let fallbackErrors: [any Error] = [
        OpenCodeSettingsError.missingCookie,
        OpenCodeSettingsError.invalidCookie,
        OpenCodeUsageError.invalidCredentials,
    ]

    @Test
    func `auto resolves the web strategy then the local strategy`() async {
        let strategies = await self.resolve(self.makeContext(sourceMode: .auto))

        #expect(strategies.map(\.id) == ["opencode.web", "opencode.local"])
        #expect(strategies.map(\.kind) == [.web, .localProbe])
    }

    @Test
    func `web resolves only the web strategy`() async {
        let strategies = await self.resolve(self.makeContext(sourceMode: .web))

        #expect(strategies.map(\.id) == ["opencode.web"])
    }

    @Test
    func `auto falls back from web on missing or rejected cookies only`() async throws {
        let context = self.makeContext(sourceMode: .auto)
        let web = try #require(await self.resolve(context).first)

        for error in Self.fallbackErrors {
            #expect(web.shouldFallback(on: error, context: context), "\(error)")
        }
        #expect(!web.shouldFallback(on: OpenCodeUsageError.networkError("offline"), context: context))
        #expect(!web.shouldFallback(on: URLError(.timedOut), context: context))
    }

    @Test
    func `explicit web mode never falls back`() async throws {
        let context = self.makeContext(sourceMode: .web)
        let web = try #require(await self.resolve(context).first)

        for error in Self.fallbackErrors {
            #expect(!web.shouldFallback(on: error, context: context), "\(error)")
        }
    }

    @Test
    func `wrapped web strategy does not fall back outside auto`() throws {
        let autoContext = self.makeContext(sourceMode: .auto)
        let webContext = self.makeContext(sourceMode: .web)
        let web = try #require(
            OpenCodeLocalHistoryFallback.strategies(web: StubWebStrategy(), context: autoContext).first)

        for error in Self.fallbackErrors {
            #expect(!web.shouldFallback(on: error, context: webContext), "\(error)")
        }
    }

    @Test
    func `local strategy falls back only on local usage errors`() async throws {
        let context = self.makeContext(sourceMode: .auto)
        let local = try #require(await self.resolve(context).last)

        #expect(local.id == "opencode.local")
        #expect(local.shouldFallback(on: OpenCodeLocalUsageError.notDetected, context: context))
        #expect(!local.shouldFallback(on: OpenCodeUsageError.invalidCredentials, context: context))
    }

    @Test
    func `auto forwards everything but the fallback rule to the web strategy`() async throws {
        let context = self.makeContext(sourceMode: .auto, cookieSource: .auto)
        let offContext = self.makeContext(sourceMode: .auto, cookieSource: .off)
        let web = try #require(
            OpenCodeLocalHistoryFallback.strategies(web: StubWebStrategy(), context: context).first)

        #expect(web.id == "stub.web")
        #expect(web.kind == .webDashboard)
        #expect(await web.isAvailable(context))
        #expect(await !web.isAvailable(offContext))
        #expect(web.diagnostic(forPriorFailure: URLError(.timedOut)) == "stub diagnostic")

        let result = try await web.fetch(context)
        #expect(result.sourceLabel == "stub")
        #expect(result.strategyID == "stub.web")
        #expect(result.strategyKind == .webDashboard)
    }

    @Test
    func `real web strategy is unavailable in auto when cookies are off`() async throws {
        let offContext = self.makeContext(sourceMode: .auto, cookieSource: .off)
        let web = try #require(await self.resolve(offContext).first)

        #expect(await !web.isAvailable(offContext))
        #expect(await web.isAvailable(self.makeContext(sourceMode: .auto, cookieSource: .auto)))
    }

    @Test
    func `browser support exemption covers auto and manual cookies`() {
        #expect(self.isExempt(.auto, cookieSource: nil))
        #expect(self.isExempt(.auto, cookieSource: .auto))
        #expect(self.isExempt(.web, cookieSource: .manual))
        #expect(!self.isExempt(.web, cookieSource: .auto))
        #expect(!self.isExempt(.web, cookieSource: nil))
    }

    private func resolve(_ context: ProviderFetchContext) async -> [any ProviderFetchStrategy] {
        await OpenCodeProviderDescriptor.descriptor.fetchPlan.pipeline.resolveStrategies(context)
    }

    private func isExempt(_ sourceMode: ProviderSourceMode, cookieSource: ProviderCookieSource?) -> Bool {
        OpenCodeProviderDescriptor.descriptor.cli.isBrowserSupportExempt(
            sourceMode: sourceMode,
            environment: nil,
            settings: cookieSource.map(Self.makeSettings))
    }

    private static func makeSettings(cookieSource: ProviderCookieSource) -> ProviderSettingsSnapshot {
        ProviderSettingsSnapshot.make(opencode: OpenCodeProviderSettings(
            cookieSource: cookieSource,
            manualCookieHeader: nil,
            workspaceID: nil))
    }

    private func makeContext(
        sourceMode: ProviderSourceMode,
        cookieSource: ProviderCookieSource = .auto) -> ProviderFetchContext
    {
        let browserDetection = BrowserDetection(cacheTTL: 0)
        return ProviderFetchContext(
            runtime: .cli,
            sourceMode: sourceMode,
            includeCredits: false,
            webTimeout: 1,
            webDebugDumpHTML: false,
            verbose: false,
            env: [:],
            settings: Self.makeSettings(cookieSource: cookieSource),
            fetcher: UsageFetcher(environment: [:]),
            claudeFetcher: ClaudeUsageFetcher(browserDetection: browserDetection),
            browserDetection: browserDetection)
    }
}

/// Answers with fixed values no real strategy uses, so forwarding is visible without a network.
private struct StubWebStrategy: ProviderFetchStrategy {
    let id = "stub.web"
    let kind: ProviderFetchKind = .webDashboard

    func isAvailable(_ context: ProviderFetchContext) async -> Bool {
        context.settings?.opencode?.cookieSource != .off
    }

    func fetch(_: ProviderFetchContext) async throws -> ProviderFetchResult {
        self.makeResult(
            usage: UsageSnapshot(primary: nil, secondary: nil, updatedAt: Date(timeIntervalSince1970: 0)),
            sourceLabel: "stub")
    }

    func shouldFallback(on _: Error, context _: ProviderFetchContext) -> Bool {
        false
    }

    func diagnostic(forPriorFailure _: Error) -> String? {
        "stub diagnostic"
    }
}
