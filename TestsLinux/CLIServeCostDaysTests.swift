import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

struct CLIServeCostDaysTests {
    private final class WallClock: @unchecked Sendable {
        private let lock = NSLock()
        private var date = Date(timeIntervalSince1970: 1000)

        func now() -> Date {
            self.lock.withLock { self.date }
        }

        func advance(by interval: TimeInterval) {
            self.lock.withLock { self.date = self.date.addingTimeInterval(interval) }
        }
    }

    private static func request(_ target: String) throws -> CLILocalHTTPRequest {
        let raw = "GET \(target) HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
        return try CLILocalHTTPRequest.parse(Data(raw.utf8)).get()
    }

    private static func operationKey(_ target: String, provider: String? = nil) throws -> String {
        let kind = try CodexBarCLI.forkServeCostPeriod(self.request(target)).operationKind
        return try CodexBarCLI.serveOperationKey(kind: kind, provider: provider)
    }

    private static func response(_ body: String) -> CLILocalHTTPResponse {
        CLILocalHTTPResponse(status: .ok, body: Data(body.utf8))
    }

    private static func row(_ rows: [[String: Any]], provider: String) -> [String: Any]? {
        rows.first { $0["provider"] as? String == provider }
    }

    @Test
    func `days keeps the cost route and gives a rolling period`() throws {
        let request = try Self.request("/cost?provider=codex&days=90")
        let route = try CLIServeRouter.route(
            method: request.method,
            path: request.path,
            queryItems: request.queryItems)
        #expect(route == .cost(provider: "codex"))
        #expect(CodexBarCLI.forkServeCostPeriod(request).period == .rolling(days: 90))
    }

    @Test
    func `days is clamped to one year`() throws {
        for (days, expected) in [("0", 1), ("-5", 1), ("1", 1), ("365", 365), ("1000", 365)] {
            let request = try Self.request("/cost?days=\(days)")
            #expect(CodexBarCLI.forkServeCostPeriod(request).period == .rolling(days: expected))
        }
    }

    @Test
    func `missing or non-integer days gives the default period`() throws {
        let expected = CodexBarCLI.costReportingPeriodFromDefaults()
        for target in ["/cost", "/cost?days", "/cost?days=", "/cost?days=week", "/cost?days=7.5"] {
            let (period, operationKind) = try CodexBarCLI.forkServeCostPeriod(Self.request(target))
            #expect(period == expected)
            #expect(operationKind == "cost:\(expected.rawValue)")
        }
    }

    @Test
    func `operation kind differs per window`() throws {
        let week = try CodexBarCLI.forkServeCostPeriod(Self.request("/cost?days=7")).operationKind
        let month = try CodexBarCLI.forkServeCostPeriod(Self.request("/cost?days=30")).operationKind
        #expect(week != month)
    }

    @Test
    func `operation key separates windows and providers and keeps the cost prefix`() throws {
        let keys = try [
            Self.operationKey("/cost?days=7"),
            Self.operationKey("/cost?days=30"),
            Self.operationKey("/cost?days=7", provider: "codex"),
            Self.operationKey("/cost?days=30", provider: "codex"),
            Self.operationKey("/cost?days=7", provider: "claude"),
        ]
        #expect(Set(keys).count == keys.count)
        #expect(keys.allSatisfy { $0.hasPrefix("cost:") })
    }

    @Test
    func `rolling window cost key keeps last good provider rows`() async throws {
        let key = try Self.operationKey("/cost?days=7")
        let wallClock = WallClock()
        let cache = CLIServeResponseCache(wallClock: { wallClock.now() })

        _ = await CodexBarCLI.cachedServeResponse(key: key, cache: cache, refreshInterval: 0.01) {
            Self.response(#"[{"provider":"codex","call":1},{"provider":"claude","call":1}]"#)
        }
        wallClock.advance(by: 0.01)

        let partial = await CodexBarCLI.cachedServeResponse(key: key, cache: cache, refreshInterval: 0.01) {
            Self.response("""
            [
              {"provider":"codex","call":2},
              {"provider":"claude","error":{"message":"claude cost refresh timed out"}}
            ]
            """)
        }
        let rows = try #require(JSONSerialization.jsonObject(with: partial.body) as? [[String: Any]])
        #expect(Self.row(rows, provider: "codex")?["call"] as? Int == 2)
        #expect(Self.row(rows, provider: "claude")?["call"] as? Int == 1)
        #expect(rows.allSatisfy { $0["error"] == nil })
    }
}
