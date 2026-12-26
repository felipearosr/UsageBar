import Foundation
import Testing
@testable import CodexBarCLI

/// A last good cost row says that the refresh it stands in for failed (#254).
@Suite
struct CLIServeCostRefreshErrorTests {
    private static let start = Date(timeIntervalSince1970: 1_781_524_800)

    private static func complete(
        _ cache: CLIServeResponseCache,
        after seconds: TimeInterval,
        status: CLIHTTPStatus = .ok,
        _ body: String) async throws -> [[String: Any]]
    {
        let response = CLILocalHTTPResponse(status: status, body: Data(body.utf8))
        let delivered = await cache.completeFetch(
            response,
            for: "cost:claude",
            policy: .init(ttl: 60, staleTTL: 600),
            now: self.start.addingTimeInterval(seconds),
            shouldCache: CodexBarCLI.shouldCacheServeResponse(response))
        #expect(delivered.status == .ok)
        return try #require(JSONSerialization.jsonObject(with: delivered.body) as? [[String: Any]])
    }

    private static func refreshError(_ row: [String: Any]?) -> String? {
        (row?["refreshError"] as? [String: Any])?["message"] as? String
    }

    @Test
    func `a last good row carries the error of the failed refresh until one succeeds`() async throws {
        let cache = CLIServeResponseCache()
        let good = #"[{"provider":"claude","call":1}]"#
        #expect(try await Self.complete(cache, after: 0, good).first?["refreshError"] == nil)

        let timedOut = try await Self.complete(
            cache,
            after: 120,
            #"[{"provider":"claude","error":{"code":1,"message":"claude cost refresh timed out"}}]"#)
        #expect(timedOut.first?["call"] as? Int == 1)
        #expect(timedOut.first?["error"] == nil)
        #expect(Self.refreshError(timedOut.first) == "claude cost refresh timed out")

        let gatewayTimeout = try await Self.complete(
            cache,
            after: 240,
            status: .gatewayTimeout,
            #"{"error":"request timed out"}"#)
        #expect(gatewayTimeout.first?["call"] as? Int == 1)
        #expect(Self.refreshError(gatewayTimeout.first) == "request timed out")

        let next = try await Self.complete(cache, after: 360, #"[{"provider":"claude","call":2}]"#)
        #expect(next.first?["call"] as? Int == 2)
        #expect(next.first?["refreshError"] == nil)
    }

    /// `/cost` answers from its last good response and refreshes behind it, so a failure shows in the next answer.
    @Test
    func `a stale answer tells that the refresh before it failed`() async throws {
        let clock = Clock(now: Self.start)
        let cache = CLIServeResponseCache(wallClock: { clock.now })
        let timeout = #"[{"provider":"claude","error":{"message":"claude cost refresh timed out"}}]"#

        /// The row the client gets once the refresh behind the previous answer is done.
        func ask(_ refreshed: String) async throws -> [String: Any] {
            let done = AsyncStream.makeStream(of: Void.self)
            let response = await CodexBarCLI.cachedServeResponse(
                key: "cost:claude",
                cache: cache,
                refreshInterval: 60,
                staleWhileRevalidate: true)
            {
                done.continuation.finish()
                return CLILocalHTTPResponse(status: .ok, body: Data(refreshed.utf8))
            }
            for await _ in done.stream {}
            while await cache.operations.snapshot().operationCount != 0 {
                await Task.yield()
            }
            clock.now += 120
            let rows = try JSONSerialization.jsonObject(with: response.body) as? [[String: Any]]
            return try #require(rows?.first)
        }

        #expect(try await ask(#"[{"provider":"claude","call":1}]"#)["refreshError"] == nil)
        #expect(try await ask(timeout)["refreshError"] == nil)
        for _ in 0..<2 {
            let row = try await ask(timeout)
            #expect(row["call"] as? Int == 1)
            #expect(Self.refreshError(row) == "claude cost refresh timed out")
        }
        #expect(try await Self.refreshError(ask(#"[{"provider":"claude","call":2}]"#)) != nil)
        let recovered = try await ask(#"[{"provider":"claude","call":3}]"#)
        #expect(recovered["call"] as? Int == 2)
        #expect(recovered["refreshError"] == nil)
    }

    private final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Date

        init(now: Date) {
            self.value = now
        }

        var now: Date {
            get { self.lock.withLock { self.value } }
            set { self.lock.withLock { self.value = newValue } }
        }
    }
}
