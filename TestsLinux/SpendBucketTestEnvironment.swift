import Foundation
@testable import CodexBarCore

/// Temp-dir fixture for Spend Bucket scanner tests. Mirrors the macOS-only `CostUsageTestEnvironment`
/// so these tests also run on Linux.
struct SpendBucketTestEnvironment {
    let root: URL
    let cacheRoot: URL
    let codexSessionsRoot: URL
    let claudeProjectsRoot: URL
    let piSessionsRoot: URL

    init() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(
            "codexbar-spend-buckets-\(UUID().uuidString)",
            isDirectory: true)
        self.root = root
        self.cacheRoot = root.appendingPathComponent("cache", isDirectory: true)
        self.codexSessionsRoot = root.appendingPathComponent("codex-home/sessions", isDirectory: true)
        self.claudeProjectsRoot = root.appendingPathComponent("claude-projects", isDirectory: true)
        self.piSessionsRoot = root.appendingPathComponent("pi-sessions", isDirectory: true)
        for dir in [self.cacheRoot, self.codexSessionsRoot, self.claudeProjectsRoot, self.piSessionsRoot] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
    }

    func cleanup() {
        try? FileManager.default.removeItem(at: self.root)
    }

    /// Reads this environment's logs, on every scan.
    func scannerOptions(cacheRoot: URL? = nil) -> CostUsageScanner.Options {
        var options = CostUsageScanner.Options(
            codexSessionsRoot: self.codexSessionsRoot,
            claudeProjectsRoots: [self.claudeProjectsRoot],
            cacheRoot: cacheRoot ?? self.cacheRoot)
        options.refreshMinIntervalSeconds = 0
        return options
    }

    /// Refreshes the Spend Ledger from this environment's logs and reads the buckets back.
    func spendBuckets(
        provider: UsageProvider,
        since: Date,
        until: Date,
        cacheRoot: URL? = nil) throws -> [CostUsageSpendBucket]
    {
        let cacheRoot = cacheRoot ?? self.cacheRoot
        let ledger = SpendLedger(cacheRoot: cacheRoot)
        try ledger.refresh(
            provider: provider,
            since: since,
            until: until,
            now: until,
            scannerOptions: self.scannerOptions(cacheRoot: cacheRoot),
            piOptions: PiSessionCostScanner.Options(
                piSessionsRoot: self.piSessionsRoot,
                refreshMinIntervalSeconds: 0))
        return ledger.buckets(provider: provider, since: since, until: until)
    }

    /// The buckets `rows` should give, added up without the Spend Ledger.
    static func expectedBuckets(_ rows: [CostUsageObservedRow], since: Date, until: Date) -> [CostUsageSpendBucket] {
        func sum(_ values: [Int?]) -> Int? {
            let known = values.compactMap(\.self)
            return known.isEmpty ? nil : known.reduce(0, +)
        }
        let cells = Dictionary(grouping: rows) {
            CostUsageSpendBucket.Key(hourStart: CostUsageSpendBucket.hourStart(of: $0.timestamp), model: $0.model)
        }
        return cells.keys.filter { $0.hourStart >= since && $0.hourStart < until }.sorted().compactMap { key in
            guard let rows = cells[key], let first = rows.first else { return nil }
            let costs = rows.compactMap(\.costUSD)
            let unpriced = rows.map { row -> Int in
                if let count = row.unpricedRequests { return count }
                return row.costUSD == nil ? max(row.requests ?? 1, 1) : 0
            }
            return CostUsageSpendBucket(
                hourStart: key.hourStart,
                provider: first.provider,
                model: key.model,
                costUSD: costs.isEmpty ? nil : costs.reduce(0, +),
                inputTokens: sum(rows.map(\.inputTokens)),
                outputTokens: sum(rows.map(\.outputTokens)),
                cacheReadTokens: sum(rows.map(\.cacheReadTokens)),
                cacheCreationTokens: sum(rows.map(\.cacheCreationTokens)),
                totalTokens: sum(rows.map(\.totalTokens)),
                requests: sum(rows.map(\.requests)),
                unpricedRequests: unpriced.reduce(0, +))
        }
    }

    static func utc(_ year: Int, _ month: Int, _ day: Int, _ hour: Int, _ minute: Int = 0) throws -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let comps = DateComponents(year: year, month: month, day: day, hour: hour, minute: minute)
        guard let date = calendar.date(from: comps) else {
            throw NSError(domain: "SpendBucketTestEnvironment", code: 1)
        }
        return date
    }

    static func iso(_ date: Date) -> String {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime]
        return fmt.string(from: date)
    }

    @discardableResult
    func write(root: URL, relativePath: String, lines: [Any]) throws -> URL {
        let url = root.appendingPathComponent(relativePath, isDirectory: false)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let text = try lines.map { obj in
            let data = try JSONSerialization.data(withJSONObject: obj)
            return String(decoding: data, as: UTF8.self)
        }.joined(separator: "\n") + "\n"
        try text.write(to: url, atomically: true, encoding: .utf8)
        return url
    }

    // MARK: - Log lines

    static func claudeMessage(
        at date: Date,
        model: String = "claude-sonnet-4-20250514",
        messageId: String,
        input: Int = 100,
        cacheCreate: Int = 50,
        cacheRead: Int = 25,
        output: Int = 10) -> [String: Any]
    {
        [
            "type": "assistant",
            "timestamp": self.iso(date),
            "requestId": "req_\(messageId)",
            "message": [
                "id": messageId,
                "model": model,
                "usage": [
                    "input_tokens": input,
                    "cache_creation_input_tokens": cacheCreate,
                    "cache_read_input_tokens": cacheRead,
                    "output_tokens": output,
                ],
            ],
        ]
    }

    static func piMessage(
        at date: Date,
        provider: String = "anthropic",
        model: String = "claude-sonnet-4-6",
        usage: [String: Any] = ["input": 80, "output": 20, "cacheRead": 4, "cacheWrite": 6, "totalTokens": 110])
        -> [String: Any]
    {
        [
            "type": "message",
            "timestamp": self.iso(date),
            "message": [
                "role": "assistant",
                "provider": provider,
                "model": model,
                "timestamp": Int(date.timeIntervalSince1970 * 1000),
                "usage": usage,
            ],
        ]
    }

    /// One `token_count` event; `input`, `cached` and `output` are the session's running totals.
    struct CodexEvent {
        let offset: TimeInterval
        var model = "gpt-5.4"
        let input: Int
        let cached: Int
        let output: Int
    }

    static func codexTokenCount(_ event: CodexEvent, startedAt start: Date) -> [String: Any] {
        [
            "type": "event_msg",
            "timestamp": self.iso(start.addingTimeInterval(event.offset)),
            "payload": [
                "type": "token_count",
                "info": ["total_token_usage": [
                    "input_tokens": event.input,
                    "cached_input_tokens": event.cached,
                    "output_tokens": event.output,
                ]],
            ],
        ]
    }

    @discardableResult
    func writeCodexSession(
        id: String,
        startedAt start: Date,
        events: [CodexEvent]) throws -> URL
    {
        var lines: [[String: Any]] = [[
            "type": "session_meta",
            "timestamp": Self.iso(start),
            "payload": ["id": id],
        ]]
        var currentModel: String?
        for event in events {
            if event.model != currentModel {
                lines.append([
                    "type": "turn_context",
                    "timestamp": Self.iso(start.addingTimeInterval(event.offset)),
                    "payload": ["model": event.model],
                ])
                currentModel = event.model
            }
            lines.append(Self.codexTokenCount(event, startedAt: start))
        }
        let day = Self.iso(start).prefix(10).replacingOccurrences(of: "-", with: "/")
        return try self.write(root: self.codexSessionsRoot, relativePath: "\(day)/rollout-\(id).jsonl", lines: lines)
    }
}
