import Foundation
import Testing
@testable import CodexBarCore

@Suite
struct SpendLedgerLinuxTests {
    private static let model = "gpt-5.4"
    private static let otherModel = "gpt-5.2-codex"

    // MARK: - Row helpers

    private static func hour(_ offset: Int = 0) throws -> Date {
        try SpendBucketTestEnvironment.utc(2025, 12, 20, 10).addingTimeInterval(Double(offset) * 3600)
    }

    private static func row(
        _ entryID: String?,
        at timestamp: Date,
        provider: UsageProvider = .codex,
        model: String = Self.model,
        tokens: Int = 10,
        cost: Double? = 1) -> CostUsageObservedRow
    {
        CostUsageObservedRow(
            provider: provider,
            model: model,
            timestamp: timestamp,
            inputTokens: tokens,
            totalTokens: tokens,
            costUSD: cost,
            requests: 1,
            entryID: entryID)
    }

    private static func allBuckets(
        _ ledger: SpendLedger,
        provider: UsageProvider = .codex) throws -> [CostUsageSpendBucket]
    {
        try ledger.buckets(provider: provider, since: self.hour(-1000), until: self.hour(1000))
    }

    /// Equal keys and counts, and costs equal up to summing order.
    private static func expectSame(
        _ lhs: [CostUsageSpendBucket],
        _ rhs: [CostUsageSpendBucket],
        sourceLocation: SourceLocation = #_sourceLocation)
    {
        func withoutCost(_ buckets: [CostUsageSpendBucket]) -> [CostUsageSpendBucket] {
            buckets.map { bucket in
                var bucket = bucket
                bucket.costUSD = nil
                return bucket
            }
        }
        #expect(withoutCost(lhs) == withoutCost(rhs), sourceLocation: sourceLocation)
        for (left, right) in zip(lhs, rhs) {
            #expect((left.costUSD == nil) == (right.costUSD == nil), sourceLocation: sourceLocation)
            #expect(abs((left.costUSD ?? 0) - (right.costUSD ?? 0)) < 1e-9, sourceLocation: sourceLocation)
        }
    }

    // MARK: - Codex fixtures

    /// One `token_count` event; `input`, `cached` and `output` are the session's running totals.
    private struct CodexEvent {
        let offset: TimeInterval
        var model = SpendLedgerLinuxTests.model
        let input: Int
        let cached: Int
        let output: Int
    }

    private static func tokenCount(_ event: CodexEvent, startedAt start: Date) -> [String: Any] {
        [
            "type": "event_msg",
            "timestamp": SpendBucketTestEnvironment.iso(start.addingTimeInterval(event.offset)),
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
    private static func writeSession(
        _ env: SpendBucketTestEnvironment,
        id: String,
        startedAt start: Date,
        events: [CodexEvent]) throws -> URL
    {
        var lines: [[String: Any]] = [[
            "type": "session_meta",
            "timestamp": SpendBucketTestEnvironment.iso(start),
            "payload": ["id": id],
        ]]
        var currentModel: String?
        for event in events {
            if event.model != currentModel {
                lines.append([
                    "type": "turn_context",
                    "timestamp": SpendBucketTestEnvironment.iso(start.addingTimeInterval(event.offset)),
                    "payload": ["model": event.model],
                ])
                currentModel = event.model
            }
            lines.append(Self.tokenCount(event, startedAt: start))
        }
        let day = SpendBucketTestEnvironment.iso(start).prefix(10).replacingOccurrences(of: "-", with: "/")
        return try env.write(root: env.codexSessionsRoot, relativePath: "\(day)/rollout-\(id).jsonl", lines: lines)
    }

    private static func options(_ env: SpendBucketTestEnvironment, cacheRoot: URL? = nil) -> CostUsageScanner.Options {
        var options = CostUsageScanner.Options(
            codexSessionsRoot: env.codexSessionsRoot,
            claudeProjectsRoots: nil,
            cacheRoot: cacheRoot ?? env.cacheRoot)
        options.refreshMinIntervalSeconds = 0
        return options
    }

    private static func loadBuckets(
        _ env: SpendBucketTestEnvironment,
        since: Date? = nil,
        cacheRoot: URL? = nil) throws -> [CostUsageSpendBucket]
    {
        try CostUsageScanner.loadSpendBuckets(
            provider: .codex,
            since: since ?? SpendBucketTestEnvironment.utc(2025, 12, 19, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 23, 0),
            now: SpendBucketTestEnvironment.utc(2025, 12, 23, 0),
            options: self.options(env, cacheRoot: cacheRoot),
            checkCancellation: nil)
    }

    /// Refreshes the Codex store, then prices its rows once with an observer attached.
    private static func observeRows(_ env: SpendBucketTestEnvironment) throws -> [CostUsageObservedRow] {
        let options = self.options(env)
        let since = try SpendBucketTestEnvironment.utc(2025, 12, 19, 0)
        let until = try SpendBucketTestEnvironment.utc(2025, 12, 23, 0)
        _ = CostUsageScanner.loadDailyReport(
            provider: .codex,
            since: since,
            until: until,
            now: until,
            options: options)
        let range = CostUsageScanner.CostUsageDayRange(since: since, until: until, calendar: options.calendar)
        let view = CostUsageStore(cacheRoot: env.cacheRoot)
            .syncLoadCodexReadView(calendar: range.calendar, purpose: .report)
            .scoped(to: CostUsageScanner.codexSessionsRoots(options: options))
        var rows: [CostUsageObservedRow] = []
        _ = view.dailyReport(
            range: range,
            cacheRoot: env.cacheRoot,
            rowObserver: CostUsageRowObserver { rows.append($0) })
        return rows
    }

    // MARK: - Codex golden

    @Test
    func `codex buckets from the ledger equal the merged rows`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        try Self.writeSession(
            env,
            id: "session-a",
            startedAt: SpendBucketTestEnvironment.utc(2025, 12, 20, 22, 30),
            events: [
                CodexEvent(offset: 0, input: 1003, cached: 201, output: 57),
                CodexEvent(offset: 600, input: 2517, cached: 903, output: 121),
                CodexEvent(offset: 1200, input: 3301, cached: 1207, output: 190),
                CodexEvent(offset: 3000, model: Self.otherModel, input: 4019, cached: 1511, output: 307),
                CodexEvent(offset: 5700, model: Self.otherModel, input: 5023, cached: 1999, output: 411),
            ])
        try Self.writeSession(
            env,
            id: "session-b",
            startedAt: SpendBucketTestEnvironment.utc(2025, 12, 20, 22, 45),
            events: [
                CodexEvent(offset: 0, input: 707, cached: 101, output: 31),
                CodexEvent(offset: 5400, input: 1409, cached: 503, output: 77),
                CodexEvent(offset: 36000, input: 2203, cached: 907, output: 113),
            ])

        let since = try SpendBucketTestEnvironment.utc(2025, 12, 19, 0)
        let until = try SpendBucketTestEnvironment.utc(2025, 12, 23, 0)
        let rows = try Self.observeRows(env)
        #expect(rows.count == 8)
        #expect(rows.allSatisfy { $0.costUSD != nil })
        #expect(Set(rows.compactMap(\.entryID)).count == rows.count)
        let expected = CostUsageSpendBucket.merged(observed: rows, since: since, until: until)
        #expect(Set(expected.map(\.model)) == [Self.model, Self.otherModel])
        #expect(Set(expected.map(\.hourStart)).count == 4)

        let ledger = SpendLedger(cacheRoot: env.root.appendingPathComponent("ledger-only", isDirectory: true))
        ledger.record(rows)
        #expect(ledger.buckets(provider: .codex, since: since, until: until) == expected)

        try Self.expectSame(Self.loadBuckets(env), expected)
    }

    @Test
    func `identical events in two session files both count`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        for id in ["session-a", "session-b"] {
            try Self.writeSession(env, id: id, startedAt: Self.hour(), events: [
                CodexEvent(offset: 0, input: 1000, cached: 200, output: 50),
            ])
        }

        let rows = try Self.observeRows(env)
        #expect(rows.count == 2)
        #expect(Set(rows.compactMap(\.entryID)).count == 2)
        // A new pass numbers the repeats the same way.
        #expect(try Set(Self.observeRows(env).map(\.entryID)) == Set(rows.map(\.entryID)))

        let buckets = try Self.loadBuckets(env)
        #expect(buckets.map(\.requests) == [2])
        try Self.expectSame(
            buckets,
            CostUsageSpendBucket.merged(observed: rows, since: Self.hour(-10), until: Self.hour(10)))
    }

    @Test
    func `codex identities ignore price and model and keep the two forms apart`() throws {
        func identities(_ rows: [CostUsageScanner.CodexUsageRow], costUSD: Double?) throws -> [String?] {
            var seen: [String?] = []
            let observer = CostUsageRowObserver { seen.append($0.entryID) }
            for row in rows {
                try observer.observeCodex(row, timestamp: Self.hour(), costUSD: costUSD)
            }
            return seen
        }
        func usageRow(model: String, turnID: String?, responseID: String?) -> CostUsageScanner.CodexUsageRow {
            CostUsageScanner.CodexUsageRow(
                day: "2025-12-20",
                model: model,
                turnID: turnID,
                eventIndex: 3,
                timestampUnixMs: 1000,
                input: 10,
                cached: 0,
                output: 1,
                responseID: responseID)
        }

        let first = try identities(
            [
                usageRow(model: Self.model, turnID: "same", responseID: "same"),
                usageRow(model: Self.model, turnID: "same", responseID: ""),
                usageRow(model: Self.model, turnID: "same", responseID: nil),
                usageRow(model: Self.model, turnID: "other", responseID: nil),
            ],
            costUSD: 1)
        let second = try identities(
            [
                usageRow(model: Self.otherModel, turnID: "same", responseID: "same"),
                usageRow(model: Self.otherModel, turnID: "same", responseID: nil),
                usageRow(model: Self.otherModel, turnID: "same", responseID: nil),
                usageRow(model: Self.otherModel, turnID: "other", responseID: nil),
            ],
            costUSD: nil)
        #expect(first == second)
        #expect(Set(first).count == 4)
        #expect(!first.contains(nil))
    }

    @Test
    func `reading one hour leaves the same response in another hour alone`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let hours = try [Self.hour(), Self.hour(5)]
        /// Session files are visited in no fixed order.
        func observed(_ timestamps: [Date]) -> [CostUsageObservedRow] {
            var rows: [CostUsageObservedRow] = []
            let observer = CostUsageRowObserver { rows.append($0) }
            for timestamp in timestamps {
                observer.observeCodex(
                    CostUsageScanner.CodexUsageRow(
                        day: "2025-12-20",
                        model: Self.model,
                        turnID: "turn",
                        eventIndex: 0,
                        timestampUnixMs: Int64(timestamp.timeIntervalSince1970 * 1000),
                        input: 10,
                        cached: 0,
                        output: 1,
                        responseID: "shared"),
                    timestamp: timestamp,
                    costUSD: 1)
            }
            return rows
        }

        ledger.record(observed(hours))
        try ledger.record(observed(hours.reversed()), provider: .codex, since: Self.hour(5), until: Self.hour(6))
        #expect(try Self.allBuckets(ledger).map(\.hourStart) == hours)
    }

    @Test
    func `a push window after a backfill keeps the older hours in the ledger`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeSession(env, id: "session-a", startedAt: Self.hour(), events: [
            CodexEvent(offset: 0, input: 1000, cached: 200, output: 50),
            CodexEvent(offset: 86400, input: 2500, cached: 900, output: 120),
        ])

        let backfill = try Self.loadBuckets(env)
        #expect(try backfill.map(\.hourStart) == [Self.hour(), Self.hour(24)])
        let push = try Self.loadBuckets(env, since: SpendBucketTestEnvironment.utc(2025, 12, 21, 0))
        #expect(push == Array(backfill.suffix(1)))
        #expect(try Self.allBuckets(SpendLedger(cacheRoot: env.cacheRoot)) == backfill)
    }

    @Test
    func `deleted and appended session files leave no stale codex spend`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let deleted = try Self.writeSession(env, id: "session-a", startedAt: Self.hour(), events: [
            CodexEvent(offset: 0, input: 1000, cached: 200, output: 50),
            CodexEvent(offset: 3600, input: 2500, cached: 900, output: 120),
        ])
        let start = try Self.hour().addingTimeInterval(300)
        let appended = try Self.writeSession(env, id: "session-b", startedAt: start, events: [
            CodexEvent(offset: 0, input: 700, cached: 100, output: 30),
        ])
        #expect(try Self.loadBuckets(env).map(\.requests) == [2, 1])

        try FileManager.default.removeItem(at: deleted)
        let afterDelete = try Self.loadBuckets(env)
        #expect(afterDelete.map(\.requests) == [1])
        try Self.expectSame(
            afterDelete,
            Self.loadBuckets(env, cacheRoot: env.root.appendingPathComponent("fresh-1", isDirectory: true)))

        let line = try JSONSerialization.data(withJSONObject: Self.tokenCount(
            CodexEvent(offset: 7200, input: 1400, cached: 500, output: 70),
            startedAt: start))
        let handle = try FileHandle(forWritingTo: appended)
        try handle.seekToEnd()
        try handle.write(contentsOf: line + Data("\n".utf8))
        try handle.close()
        let afterAppend = try Self.loadBuckets(env)
        #expect(afterAppend.map(\.requests) == [1, 1])
        try Self.expectSame(
            afterAppend,
            Self.loadBuckets(env, cacheRoot: env.root.appendingPathComponent("fresh-2", isDirectory: true)))
    }

    // MARK: - Recording

    @Test
    func `the same identity counts once and its latest copy wins`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)

        try ledger.record([Self.row("a", at: Self.hour()), Self.row("b", at: Self.hour(), cost: 2)])
        try ledger.record([Self.row("a", at: Self.hour())])
        #expect(try Self.allBuckets(ledger).map(\.requests) == [2])
        #expect(try Self.allBuckets(ledger).map(\.costUSD) == [3])

        try ledger.record([Self.row("a", at: Self.hour(), tokens: 30, cost: 5)])
        #expect(try Self.allBuckets(ledger).map(\.costUSD) == [7])
        #expect(try Self.allBuckets(ledger).map(\.inputTokens) == [40])

        // Moving to another hour, then to another model, takes the old contribution along.
        try ledger.record([Self.row("a", at: Self.hour(1), cost: 5)])
        #expect(try Self.allBuckets(ledger).map(\.costUSD) == [2, 5])
        try ledger.record([Self.row("a", at: Self.hour(1), model: Self.otherModel, cost: 5)])
        let moved = try Self.allBuckets(ledger)
        #expect(moved.map(\.model) == [Self.model, Self.otherModel])
        #expect(moved.map(\.costUSD) == [2, 5])
        #expect(try moved.map(\.hourStart) == [Self.hour(), Self.hour(1)])
    }

    @Test
    func `rows without an identity always add up`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)

        try ledger.record([Self.row(nil, at: Self.hour()), Self.row(nil, at: Self.hour())])
        try ledger.record([Self.row(nil, at: Self.hour())])
        #expect(try Self.allBuckets(ledger).map(\.requests) == [3])

        // A complete read replaces them, because it holds every row of the hour.
        for _ in 0..<2 {
            try ledger.record(
                [Self.row(nil, at: Self.hour()), Self.row(nil, at: Self.hour())],
                provider: .codex,
                since: Self.hour(),
                until: Self.hour(1))
            #expect(try Self.allBuckets(ledger).map(\.requests) == [2])
        }
    }

    @Test
    func `a complete read drops missing rows inside its window only`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        try ledger.record([
            Self.row("before", at: Self.hour(-1)),
            Self.row("kept", at: Self.hour()),
            Self.row("gone", at: Self.hour()),
            Self.row("gone-hour", at: Self.hour(1)),
            Self.row("after", at: Self.hour(2)),
        ])

        try ledger.record(
            [
                Self.row("kept", at: Self.hour(), cost: 9),
                Self.row("kept", at: Self.hour(), cost: 4),
                Self.row("outside", at: Self.hour(2)),
                Self.row("other-provider", at: Self.hour(), provider: .claude),
            ],
            provider: .codex,
            since: Self.hour(),
            until: Self.hour(2))

        let buckets = try Self.allBuckets(ledger)
        #expect(try buckets.map(\.hourStart) == [Self.hour(-1), Self.hour(), Self.hour(2)])
        #expect(buckets.map(\.requests) == [1, 1, 1])
        #expect(buckets.map(\.costUSD) == [1, 4, 1])
        #expect(try Self.allBuckets(ledger, provider: .claude).isEmpty)
        // The window is half-open when reading too.
        #expect(try ledger.buckets(provider: .codex, since: Self.hour(), until: Self.hour(2)).count == 1)
    }

    @Test
    func `a reversed window is empty`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        try ledger.record([Self.row("a", at: Self.hour())])

        try ledger.record([Self.row("b", at: Self.hour())], provider: .codex, since: Self.hour(5), until: Self.hour(-5))
        #expect(try Self.allBuckets(ledger).map(\.requests) == [1])
        #expect(try ledger.buckets(provider: .codex, since: Self.hour(5), until: Self.hour(-5)).isEmpty)
        #expect(try ledger.buckets(provider: .codex, since: Self.hour(), until: Self.hour()).isEmpty)
    }

    @Test
    func `one unpriced row hides the cost until a priced copy arrives`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)

        try ledger.record([Self.row("a", at: Self.hour()), Self.row("b", at: Self.hour(), cost: nil)])
        let unpriced = try #require(try Self.allBuckets(ledger).first)
        #expect(unpriced.costUSD == nil)
        #expect(unpriced.requests == 2)

        try ledger.record([Self.row("b", at: Self.hour(), cost: 2)])
        #expect(try Self.allBuckets(ledger).map(\.costUSD) == [3])
    }

    @Test
    func `providers do not mix`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        try ledger.record([
            Self.row("same", at: Self.hour(), cost: 1),
            Self.row("same", at: Self.hour(), provider: .claude, model: "claude-sonnet-4-6", cost: 2),
        ])
        try ledger.record([], provider: .claude, since: Self.hour(5), until: Self.hour(6))

        for reader in [ledger, SpendLedger(cacheRoot: env.cacheRoot)] {
            #expect(try Self.allBuckets(reader).map(\.costUSD) == [1])
            #expect(try Self.allBuckets(reader, provider: .claude).map(\.costUSD) == [2])
        }
        try ledger.record([], provider: .codex, since: Self.hour(), until: Self.hour(1))
        #expect(try Self.allBuckets(ledger).isEmpty)
        #expect(try Self.allBuckets(ledger, provider: .claude).count == 1)
    }

    // MARK: - Cache file

    @Test
    func `a second ledger reads back equal buckets and leaves an unchanged file alone`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let costs = [0.1 + 0.2, 1.0 / 3.0, 1e-7, 0.7, 1e16, 2.5e-6 * 1003]
        var rows = try costs.enumerated().map { index, cost in
            try Self.row("row-\(index)", at: Self.hour(), tokens: index + 1, cost: cost)
        }
        try rows.append(Self.row("late", at: Self.hour(1), model: Self.otherModel, cost: 0.1 + 0.2))
        let since = try Self.hour(-1)
        let until = try Self.hour(3)

        let first = SpendLedger(cacheRoot: env.cacheRoot)
        first.record(rows)
        let expected = CostUsageSpendBucket.merged(observed: rows, since: since, until: until)
        #expect(first.buckets(provider: .codex, since: since, until: until) == expected)

        let url = SpendLedger.cacheFileURL(provider: .codex, cacheRoot: env.cacheRoot)
        #expect(url.path.hasSuffix("/cost-usage/spend-ledger-codex.json"))
        let written = try Data(contentsOf: url)
        let second = SpendLedger(cacheRoot: env.cacheRoot)
        #expect(second.buckets(provider: .codex, since: since, until: until) == expected)
        second.record(rows)
        second.record(rows, provider: .codex, since: since, until: until)
        #expect(try Data(contentsOf: url) == written)

        // Adding a row makes the reloaded cell add its rows up again, in their original order.
        let extra = try Self.row("extra", at: Self.hour(), cost: 0.3)
        second.record([extra])
        #expect(second.buckets(provider: .codex, since: since, until: until)
            == CostUsageSpendBucket.merged(observed: rows + [extra], since: since, until: until))
    }

    @Test
    func `an unusable cache file is dropped and rebuilt by the next record`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let row = try Self.row("a", at: Self.hour())
        let url = SpendLedger.cacheFileURL(provider: .codex, cacheRoot: env.cacheRoot)
        SpendLedger(cacheRoot: env.cacheRoot).record([row])
        let valid = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])

        var otherVersion = valid
        otherVersion["version"] = 999
        var otherProvider = valid
        otherProvider["provider"] = "claude"
        let unusable = try [
            JSONSerialization.data(withJSONObject: otherVersion),
            JSONSerialization.data(withJSONObject: otherProvider),
            Data("{not json".utf8),
        ]
        for data in unusable {
            try data.write(to: url)
            let ledger = SpendLedger(cacheRoot: env.cacheRoot)
            #expect(try Self.allBuckets(ledger).isEmpty)
            ledger.record([row])
            #expect(try Self.allBuckets(ledger).map(\.requests) == [1])
            #expect(try Self.allBuckets(SpendLedger(cacheRoot: env.cacheRoot)).map(\.requests) == [1])
        }
    }

    @Test
    func `a failed write keeps the answer in memory`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        // A file where the cache directory should be makes every write fail.
        let blocked = env.root.appendingPathComponent("blocked")
        try Data().write(to: blocked)
        let ledger = SpendLedger(cacheRoot: blocked)
        try ledger.record([Self.row("a", at: Self.hour())])
        #expect(try Self.allBuckets(ledger).map(\.requests) == [1])
    }
}
