import Foundation
import Testing
@testable import CodexBarCore

/// Fork-owned: lets plugin tests order events themselves instead of racing real clocks on a loaded runner (#247).
extension ProviderPluginContextOptions {
    /// Suspends until the surrounding task is cancelled, then throws.
    static func holdUntilCancelled() async throws {
        let (pending, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        for await _ in pending {}
        try Task.checkCancellation()
    }

    /// Never ends optional collection early: only finished requests, or the overall fetch timeout, end the fetch.
    static var withoutCollectionDeadline: Self {
        Self(
            optionalRequestTimeoutSeconds: nil,
            waitForOptionalDeadline: { _, _ in try await Self.holdUntilCancelled() })
    }
}

struct ProviderPluginOptionalDeadlineTests {
    /// The other optional-request tests replace this wait, so only this one notices if the real one stops ending.
    @Test(.timeLimit(.minutes(1)))
    func `production collection deadline counts from the primary start and then ends`() async throws {
        let wait = ProviderPluginContextOptions.production.waitForOptionalDeadline
        let start = ContinuousClock.now
        try await wait(start, .milliseconds(200))
        #expect(start.duration(to: .now) >= .milliseconds(200))
        // Already spent: a wait that ignored the start would outlast the time limit.
        try await wait(start.advanced(by: .seconds(-600)), .seconds(300))
    }
}
