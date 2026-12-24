import Foundation
import Testing
@testable import CodexBarCore

/// Spend Ledger rows that come from single log files, and the Pi hour cache that held them before.
@Suite
struct SpendLedgerLogLinuxTests {
    private struct ReadError: Error {}

    // MARK: - Ledger helpers

    /// One log file and what reading it gives; `nil` rows stand for a file that can't be read completely.
    private struct LogFile {
        var log: SpendLedgerLog
        var rows: [CostUsageObservedRow]?
    }

    /// 2025-12-20 10:00 UTC. Hours in these tests are offsets from it.
    private static let start = Date(timeIntervalSince1970: 1_766_224_800)

    private static func hour(_ offset: Int) -> Date {
        self.start.addingTimeInterval(Double(offset) * 3600)
    }

    private static func row(_ entryID: String?, hour: Int = 0, tokens: Int) -> CostUsageObservedRow {
        CostUsageObservedRow(
            provider: .codex, model: "gpt-5.4", timestamp: self.hour(hour).addingTimeInterval(60),
            inputTokens: tokens, totalTokens: tokens, costUSD: 1, requests: 1, entryID: entryID)
    }

    private static func log(
        _ path: String, identity: String = "1:1", mtime: Int64 = 1, size: Int64 = 1,
        pricingKey: String = "prices") -> SpendLedgerLog
    {
        SpendLedgerLog(path: path, fileIdentity: identity, mtimeUnixMs: mtime, size: size, pricingKey: pricingKey)
    }

    private static func file(_ path: String, mtime: Int64 = 1, _ rows: [CostUsageObservedRow]?) -> LogFile {
        LogFile(log: self.log(path, mtime: mtime), rows: rows)
    }

    /// Records `files` as the complete list and returns the paths the ledger read.
    @discardableResult
    private static func record(_ files: [LogFile], in ledger: SpendLedger, since: Int = 0) -> [String] {
        var reads: [String] = []
        ledger.record(logs: files.map(\.log), provider: .codex, since: self.hour(since)) { log in
            reads.append(log.path)
            return files.first { $0.log == log }?.rows
        }
        return reads
    }

    /// Records `rows` as everything the provider's own scanner cache holds.
    private static func recordOwn(_ rows: [CostUsageObservedRow], in ledger: SpendLedger) {
        ledger.record(rows, provider: .codex, since: self.hour(-100), until: self.hour(100))
    }

    private static func buckets(_ ledger: SpendLedger, provider: UsageProvider = .codex) -> [CostUsageSpendBucket] {
        ledger.buckets(provider: provider, since: self.hour(-100), until: self.hour(100))
    }

    /// Total tokens by hour offset.
    private static func tokens(_ buckets: [CostUsageSpendBucket]) -> [Int: Int] {
        Dictionary(
            buckets.map { (Int($0.hourStart.timeIntervalSince(self.start) / 3600), $0.totalTokens ?? 0) },
            uniquingKeysWith: +)
    }

    private static func tokens(_ ledger: SpendLedger) -> [Int: Int] {
        self.tokens(self.buckets(ledger))
    }

    // MARK: - Reading logs

    @Test
    func `only a changed log is read again and its rows replace the old ones`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let original = Self.file("a", [
            Self.row("gone", tokens: 100), Self.row("kept", tokens: 10),
            Self.row(nil, tokens: 5), Self.row(nil, hour: 1, tokens: 7),
        ])
        let changedLogs = [
            Self.log("a", identity: "1:2"), Self.log("a", mtime: 2),
            Self.log("a", size: 2), Self.log("a", pricingKey: "other prices"),
        ]
        for (index, log) in changedLogs.enumerated() {
            let ledger = SpendLedger(cacheRoot: env.root.appendingPathComponent("ledger-\(index)", isDirectory: true))
            #expect(Self.record([original], in: ledger) == ["a"])
            #expect(Self.record([original], in: ledger).isEmpty)
            #expect(Self.tokens(ledger) == [0: 115, 1: 7])

            // One row without an identity is the same as before, the other one is not.
            let changed = LogFile(log: log, rows: [
                Self.row("kept", tokens: 20), Self.row(nil, tokens: 5), Self.row(nil, hour: 1, tokens: 8),
            ])
            #expect(Self.record([changed], in: ledger) == ["a"], "\(log)")
            #expect(Self.tokens(ledger) == [0: 25, 1: 8], "\(log)")
            #expect(Self.buckets(ledger).map(\.requests) == [2, 1], "\(log)")
        }
    }

    @Test
    func `an unchanged log is read again only for an earlier since`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let file = Self.file("a", [
            Self.row("early", hour: -1, tokens: 4), Self.row("middle", tokens: 1), Self.row("late", hour: 1, tokens: 2),
        ])
        #expect(Self.record([file], in: ledger) == ["a"])
        #expect(Self.tokens(ledger) == [0: 1, 1: 2])
        #expect(Self.record([file], in: ledger, since: 1).isEmpty)
        #expect(Self.tokens(ledger) == [0: 1, 1: 2])
        #expect(Self.record([file], in: ledger, since: -1) == ["a"])
        #expect(Self.tokens(ledger) == [-1: 4, 0: 1, 1: 2])
        #expect(Self.record([file], in: ledger).isEmpty)
    }

    @Test
    func `a missing log loses its rows from since on and is read again when it returns`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let file = Self.file("a", [
            Self.row("old", tokens: 1), Self.row(nil, tokens: 2),
            Self.row("new", hour: 1, tokens: 4), Self.row(nil, hour: 2, tokens: 8),
        ])
        Self.record([file], in: ledger)
        #expect(Self.tokens(ledger) == [0: 3, 1: 4, 2: 8])
        #expect(Self.record([], in: ledger, since: 1).isEmpty)
        #expect(Self.tokens(ledger) == [0: 3])
        #expect(Self.record([file], in: ledger, since: 1) == ["a"])
        #expect(Self.tokens(ledger) == [0: 3, 1: 4, 2: 8])
    }

    @Test
    func `an unreadable log keeps its rows and is asked for again`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        Self.record([Self.file("a", [Self.row("entry", tokens: 10)])], in: ledger)
        let unreadable = Self.file("a", mtime: 2, nil)
        #expect(Self.record([unreadable], in: ledger) == ["a"])
        #expect(Self.record([unreadable], in: ledger) == ["a"])
        #expect(Self.tokens(ledger) == [0: 10])
        #expect(throws: ReadError.self) {
            try ledger.record(logs: [unreadable.log], provider: .codex, since: Self.hour(0)) { _ in throw ReadError() }
        }
        #expect(Self.tokens(ledger) == [0: 10])
        #expect(Self.record([Self.file("a", mtime: 2, [Self.row("entry", tokens: 20)])], in: ledger) == ["a"])
        #expect(Self.tokens(ledger) == [0: 20])
    }

    // MARK: - Copies

    @Test
    func `of two logs with the same entry the first path counts`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let first = Self.file("a", [Self.row("shared", tokens: 10)])
        let second = Self.file("b", [Self.row("shared", tokens: 20)])
        // Recorded in the other order, so it is the path that decides.
        #expect(Self.record([second, first], in: ledger) == ["b", "a"])
        #expect(Self.tokens(ledger) == [0: 10])
        #expect(Self.buckets(ledger).map(\.requests) == [1])
        #expect(Self.record([second], in: ledger).isEmpty)
        #expect(Self.tokens(ledger) == [0: 20])
        #expect(Self.buckets(ledger).map(\.requests) == [1])
    }

    @Test
    func `copies in different hours give only the hour of the winner a bucket`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let first = Self.file("a", [Self.row("shared", hour: 1, tokens: 10)])
        let second = Self.file("b", [Self.row("shared", tokens: 20)])
        Self.record([second], in: ledger)
        #expect(Self.tokens(ledger) == [0: 20])
        #expect(Self.record([first, second], in: ledger) == ["a"])
        #expect(Self.tokens(ledger) == [1: 10])
        #expect(Self.record([second], in: ledger).isEmpty)
        #expect(Self.tokens(ledger) == [0: 20])
    }

    @Test
    func `log rows and own rows share a bucket but are replaced separately`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let own = [Self.row("own", tokens: 3), Self.row(nil, tokens: 4)]
        let file = Self.file("a", [Self.row("entry", tokens: 10), Self.row(nil, tokens: 20)])
        Self.recordOwn(own, in: ledger)
        Self.record([file], in: ledger)
        #expect(Self.tokens(ledger) == [0: 37])
        #expect(Self.buckets(ledger).map(\.requests) == [4])
        Self.recordOwn([Self.row("own", tokens: 5)], in: ledger)
        #expect(Self.tokens(ledger) == [0: 35])
        Self.recordOwn([], in: ledger)
        #expect(Self.tokens(ledger) == [0: 30])
        Self.recordOwn(own, in: ledger)
        Self.record([], in: ledger)
        #expect(Self.tokens(ledger) == [0: 7])
    }

    @Test
    func `log rows and copies survive a reload`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let first = Self.file("a", [
            Self.row("shared", tokens: 10), Self.row("moved", hour: 1, tokens: 1), Self.row(nil, tokens: 5),
        ])
        let second = Self.file("b", [Self.row("shared", tokens: 20), Self.row("moved", hour: 2, tokens: 2)])
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        Self.recordOwn([Self.row("own", tokens: 100)], in: ledger)
        Self.record([first, second], in: ledger)
        #expect(Self.tokens(ledger) == [0: 115, 1: 1])
        let reloaded = SpendLedger(cacheRoot: env.cacheRoot)
        #expect(Self.buckets(reloaded) == Self.buckets(ledger))
        #expect(Self.record([first, second], in: reloaded).isEmpty)
        #expect(Self.buckets(reloaded) == Self.buckets(ledger))
        #expect(Self.record([second], in: reloaded).isEmpty)
        #expect(Self.tokens(reloaded) == [0: 120, 2: 2])
        #expect(Self.tokens(SpendLedger(cacheRoot: env.cacheRoot)) == [0: 120, 2: 2])
    }

    @Test
    func `huge token counts do not trap`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let rows = [Self.row("one", tokens: Int.max - 1), Self.row("two", tokens: Int.max - 1)]
        Self.record([Self.file("a", rows)], in: ledger)
        let bucket = try #require(Self.buckets(ledger).first)
        #expect(bucket.inputTokens == Int.max)
        #expect(bucket.totalTokens == Int.max)
        #expect(bucket.requests == 2)
    }

    // MARK: - Former hour cache helpers

    /// One Pi message. The former cache gets other counts than the log, to tell which one was used.
    private struct PiEntry {
        let id: String?
        let provider: UsageProvider
        let logged, cached: Int

        var model: String {
            self.provider == .codex ? "gpt-5.4" : "claude-sonnet-4-6"
        }

        /// The message as a line of the session file.
        var line: [String: Any] {
            var line: [String: Any] = [
                "type": "message",
                "timestamp": SpendBucketTestEnvironment.iso(SpendLedgerLogLinuxTests.start),
                "message": [
                    "role": "assistant", "model": self.model,
                    "provider": self.provider == .codex ? "openai-codex" : "anthropic",
                    "usage": ["input": self.logged, "totalTokens": self.logged],
                ] as [String: Any],
            ]
            if let id = self.id { line["id"] = id }
            return line
        }
    }

    /// What makes a former cache unusable.
    enum CacheDefect: CaseIterable {
        case pricingKey, fileIdentity, mtime, size, notJSON
    }

    private static let sessionName = "2025-12-20T10-00-00-000Z_a.jsonl"
    private static let forkName = "2025-12-20T10-00-00-000Z_b.jsonl"

    private static let entries = [
        PiEntry(id: "c1", provider: .claude, logged: 10, cached: 500),
        PiEntry(id: nil, provider: .claude, logged: 20, cached: 700),
        PiEntry(id: "x1", provider: .codex, logged: 30, cached: 1100),
        PiEntry(id: nil, provider: .codex, logged: 40, cached: 1300),
    ]

    private static func formerCacheURL(_ env: SpendBucketTestEnvironment) -> URL {
        PiSessionCostCacheIO.cacheFileURL(cacheRoot: env.cacheRoot)
            .deletingLastPathComponent()
            .appendingPathComponent("pi-spend-hours-v1.json", isDirectory: false)
    }

    private static func formerCacheExists(_ env: SpendBucketTestEnvironment) -> Bool {
        FileManager.default.fileExists(atPath: self.formerCacheURL(env).path)
    }

    /// Every file gets the same session id, as forks do.
    private static func writeSession(_ env: SpendBucketTestEnvironment, name: String, entries: [PiEntry]) throws {
        let lines: [[String: Any]] = [["type": "session", "id": "pi-session"]] + entries.map(\.line)
        try env.write(root: env.piSessionsRoot, relativePath: "run/\(name)", lines: lines)
    }

    private static func packedUsage(_ entries: [PiEntry]) -> [String: Int] {
        let tokens = entries.map(\.cached).reduce(0, +)
        return [
            "inputTokens": tokens, "cacheReadTokens": 0, "cacheWriteTokens": 0, "outputTokens": 0,
            "totalTokens": tokens,
            // One dollar per token.
            "costNanos": tokens * 1_000_000_000,
            "costSampleCount": entries.count, "usageSampleCount": entries.count,
        ]
    }

    /// Provider → UTC epoch hour → model → usage.
    private static func contributions(_ entries: [PiEntry]) -> [String: [String: [String: [String: Int]]]] {
        var result: [String: [String: [String: [String: Int]]]] = [:]
        for (provider, group) in Dictionary(grouping: entries, by: \.provider) {
            result[provider.rawValue] = [self.epochHour: [group[0].model: self.packedUsage(group)]]
        }
        return result
    }

    private static let epochHour = String(CostUsageSpendBucket.epochHour(of: Self.start))

    /// Writes the session files, lets upstream's cache list them and writes the former hour cache to match.
    private static func writeSessionsAndFormerCache(
        _ env: SpendBucketTestEnvironment,
        sessions: [String: [PiEntry]],
        defect: CacheDefect? = nil) throws
    {
        for (name, entries) in sessions {
            try self.writeSession(env, name: name, entries: entries)
        }
        let since = self.hour(-10)
        let until = self.hour(14)
        let options = PiSessionCostScanner.Options(piSessionsRoot: env.piSessionsRoot, cacheRoot: env.cacheRoot)
        _ = PiSessionCostScanner.loadDailyReport(
            provider: .codex, since: since, until: until, now: until, options: options)
        let upstreamFiles = PiSessionCostCacheIO.load(cacheRoot: env.cacheRoot).files
        try #require(upstreamFiles.count == sessions.count)
        if defect == .notJSON {
            try Data("not JSON".utf8).write(to: self.formerCacheURL(env))
            return
        }
        var files: [String: Any] = [:]
        for (path, file) in upstreamFiles {
            let entries = try #require(sessions[URL(fileURLWithPath: path).lastPathComponent])
            var entryUsages: [String: Any] = [:]
            for entry in entries {
                guard let id = entry.id else { continue }
                entryUsages[id] = [
                    "providerRawValue": entry.provider.rawValue, "hourKey": self.epochHour,
                    "modelName": entry.model, "usage": self.packedUsage([entry]),
                ] as [String: Any]
            }
            let fileIdentity = try #require(file.fileIdentity)
            files[path] = [
                "fileIdentity": defect == .fileIdentity ? "other" : fileIdentity,
                "mtimeUnixMs": Int(file.mtimeUnixMs) - (defect == .mtime ? 1 : 0),
                "size": Int(file.size) - (defect == .size ? 1 : 0),
                "contributions": self.contributions(entries),
                "unkeyedContributions": self.contributions(entries.filter { $0.id == nil }),
                "entryUsages": entryUsages,
            ] as [String: Any]
        }
        let range = CostUsageScanner.CostUsageDayRange(since: since, until: until, calendar: .current)
        let pricingKey = PiSessionCostScanner.pricingContext(now: until, cacheRoot: env.cacheRoot).pricingKey
        let cache: [String: Any] = [
            "version": 1, "timeZoneIdentifier": range.calendar.timeZone.identifier,
            "pricingKey": defect == .pricingKey ? "other prices" : pricingKey,
            "scanSinceKey": range.scanSinceKey, "scanUntilKey": range.scanUntilKey,
            "files": files,
        ]
        try JSONSerialization.data(withJSONObject: cache).write(to: self.formerCacheURL(env))
    }

    private static func refresh(
        _ env: SpendBucketTestEnvironment, provider: UsageProvider) throws -> [CostUsageSpendBucket]
    {
        try env.spendBuckets(provider: provider, since: self.hour(-10), until: self.hour(14))
    }

    // MARK: - Former hour cache

    @Test
    func `one refresh moves the former hour cache into both ledgers`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeSessionsAndFormerCache(env, sessions: [Self.sessionName: Self.entries])
        let codex = try Self.refresh(env, provider: .codex)
        #expect(Self.tokens(codex) == [0: 2400])
        #expect(codex.map(\.requests) == [2])
        #expect(codex.map(\.costUSD) == [2400])
        #expect(!Self.formerCacheExists(env))

        // Claude was not refreshed yet.
        let claude = Self.buckets(SpendLedger(cacheRoot: env.cacheRoot), provider: .claude)
        #expect(Self.tokens(claude) == [0: 1200])
        #expect(claude.map(\.requests) == [2])
        #expect(claude.map(\.costUSD) == [1200])
        #expect(try Self.refresh(env, provider: .claude) == claude)
        #expect(!Self.formerCacheExists(env))
    }

    @Test
    func `rows from the former hour cache are replaced when the session file grows`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeSessionsAndFormerCache(env, sessions: [Self.sessionName: Self.entries])
        #expect(try Self.tokens(Self.refresh(env, provider: .claude)) == [0: 1200])
        let added = [
            PiEntry(id: "c2", provider: .claude, logged: 1, cached: 0),
            PiEntry(id: "x2", provider: .codex, logged: 2, cached: 0),
        ]
        try Self.writeSession(env, name: Self.sessionName, entries: Self.entries + added)
        let claude = try Self.refresh(env, provider: .claude)
        #expect(Self.tokens(claude) == [0: 31])
        #expect(claude.map(\.requests) == [3])
        let codex = try Self.refresh(env, provider: .codex)
        #expect(Self.tokens(codex) == [0: 72])
        #expect(codex.map(\.requests) == [3])
    }

    @Test(arguments: CacheDefect.allCases)
    func `an unusable former hour cache is dropped and the log is read`(_ defect: CacheDefect) throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeSessionsAndFormerCache(env, sessions: [Self.sessionName: Self.entries], defect: defect)
        #expect(Self.formerCacheExists(env))
        #expect(try Self.tokens(Self.refresh(env, provider: .codex)) == [0: 70])
        #expect(!Self.formerCacheExists(env))
        #expect(try Self.tokens(Self.refresh(env, provider: .claude)) == [0: 30])
    }

    @Test
    func `an entry shared by forked sessions counts once from the former hour cache`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeSessionsAndFormerCache(env, sessions: [
            Self.sessionName: [PiEntry(id: "shared", provider: .claude, logged: 1, cached: 500)],
            Self.forkName: [
                PiEntry(id: "shared", provider: .claude, logged: 1, cached: 600),
                PiEntry(id: "fork-only", provider: .claude, logged: 2, cached: 40),
            ],
        ])
        let claude = try Self.refresh(env, provider: .claude)
        #expect(Self.tokens(claude) == [0: 540])
        #expect(claude.map(\.requests) == [2])
    }
}
