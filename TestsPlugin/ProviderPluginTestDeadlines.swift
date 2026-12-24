import Foundation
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
