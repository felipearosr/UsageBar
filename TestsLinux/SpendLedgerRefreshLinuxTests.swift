import Foundation
import Testing
@testable import CodexBarCore

/// How much work `SpendLedger.refresh` does, and what it keeps. Every refresh here uses a new ledger, as each
/// Machine Sync push does.
@Suite
struct SpendLedgerRefreshLinuxTests {
    private typealias Env = SpendBucketTestEnvironment
    private typealias CodexEvent = SpendBucketTestEnvironment.CodexEvent

    /// A UTC time in April 2026.
    private static func at(day: Int, _ hour: Int = 0, _ minute: Int = 0) throws -> Date {
        try Env.utc(2026, 4, day, hour, minute)
    }

    /// Refreshes Claude from `since` to the end of April 15 and counts the scanner's work.
    private static func refreshClaude(
        _ env: SpendBucketTestEnvironment,
        since day: Int = 10) throws -> (buckets: [CostUsageSpendBucket], work: CostUsageScanner.ClaudeScanWorkMetrics)
    {
        let recorder = CostUsageScanner.ClaudeScanWorkRecorder()
        let buckets = try CostUsageScanner.withClaudeScanWorkRecorderForTesting(recorder) {
            try env.spendBuckets(provider: .claude, since: self.at(day: day), until: self.at(day: 16))
        }
        return (buckets, recorder.snapshot())
    }

    /// Four messages, two of them in the last two days. Totals: 185, 186, 187 and 188 tokens.
    @discardableResult
    private static func writeClaudeLog(_ env: SpendBucketTestEnvironment) throws -> URL {
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            Env.claudeMessage(at: self.at(day: 10, 9), messageId: "msg_1"),
            Env.claudeMessage(at: self.at(day: 12, 9), messageId: "msg_2", output: 11),
            Env.claudeMessage(at: self.at(day: 14, 9), messageId: "msg_3", output: 12),
            Env.claudeMessage(at: self.at(day: 15, 9), messageId: "msg_4", output: 13),
        ])
    }

    private static func ledgerSize(_ env: SpendBucketTestEnvironment) throws -> Int {
        try Data(contentsOf: SpendLedger.cacheFileURL(provider: .claude, cacheRoot: env.cacheRoot)).count
    }

    // MARK: - Claude

    @Test
    func `a claude refresh with nothing new prices no row`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeClaudeLog(env)

        let wide = try Self.refreshClaude(env)
        #expect(wide.buckets.map(\.totalTokens) == [185, 186, 187, 188])
        #expect(wide.work.repricedRows == 4)

        let narrow = try Self.refreshClaude(env, since: 14)
        #expect(narrow.work.repricedRows == 0)
        #expect(narrow.work.transcriptParses == 0)
        #expect(narrow.buckets == Array(wide.buckets.suffix(2)))
    }

    @Test
    func `an appended claude message is picked up and every row is priced once`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let log = try Self.writeClaudeLog(env)
        _ = try Self.refreshClaude(env)

        let message = try Env.claudeMessage(at: Self.at(day: 15, 9, 30), messageId: "msg_5", output: 100)
        let handle = try FileHandle(forWritingTo: log)
        try handle.seekToEnd()
        try handle.write(contentsOf: JSONSerialization.data(withJSONObject: message) + Data("\n".utf8))
        try handle.close()

        let narrow = try Self.refreshClaude(env, since: 14)
        // 188 and the new message's 275.
        #expect(narrow.buckets.map(\.totalTokens) == [187, 463])
        #expect(narrow.buckets.map(\.requests) == [1, 2])
        // The narrow window's scan starts after the first two of the five messages.
        let cachedRows = CostUsageClaudeCacheIO.load(
            provider: .claude,
            cacheRoot: env.cacheRoot,
            reportContext: .spendLedger).usage.files.values.reduce(0) { $0 + ($1.claudeRows?.count ?? 0) }
        #expect(cachedRows == 3)
        #expect(narrow.work.repricedRows == cachedRows)
    }

    @Test
    func `a missing claude ledger is rebuilt from the scanner cache without parsing logs`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeClaudeLog(env)
        // Same window, options and cache as the refresh, so the report memo answers it.
        var options = env.scannerOptions()
        options.claudeCacheContext = .spendLedger
        _ = try CostUsageScanner.loadDailyReport(
            provider: .claude,
            since: Self.at(day: 10),
            until: Self.at(day: 16),
            now: Self.at(day: 16),
            options: options)
        let ledgerURL = SpendLedger.cacheFileURL(provider: .claude, cacheRoot: env.cacheRoot)
        #expect(!FileManager.default.fileExists(atPath: ledgerURL.path))

        let refreshed = try Self.refreshClaude(env)
        #expect(refreshed.work.transcriptParses == 0)
        #expect(refreshed.work.repricedRows == 4)
        #expect(try refreshed.buckets.map(\.hourStart) == [
            Self.at(day: 10, 9), Self.at(day: 12, 9), Self.at(day: 14, 9), Self.at(day: 15, 9),
        ])
        #expect(refreshed.buckets.map(\.totalTokens) == [185, 186, 187, 188])
        #expect(refreshed.buckets.map(\.requests) == [1, 1, 1, 1])
        #expect(refreshed.buckets.allSatisfy { ($0.costUSD ?? 0) > 0 })
    }

    @Test
    func `a claude cache of another version is read from the logs again though the memo still answers`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeClaudeLog(env)
        var options = env.scannerOptions()
        options.claudeCacheContext = .spendLedger
        _ = try CostUsageScanner.loadDailyReport(
            provider: .claude,
            since: Self.at(day: 10),
            until: Self.at(day: 16),
            now: Self.at(day: 16),
            options: options)

        // What an upgrade leaves behind: a cache of another version, and a memo that vouches for that very file.
        let cacheURL = CostUsageClaudeCacheIO.cacheFileURL(
            provider: .claude,
            cacheRoot: env.cacheRoot,
            reportContext: .spendLedger)
        let cachePath = cacheURL.standardizedFileURL.resolvingSymlinksInPath().path
        let memo = CostUsageClaudeReportMemo.shared
        let entry = try #require(memo.entry(provider: .claude, canonicalCachePath: cachePath))
        var cache = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: cacheURL)) as? [String: Any])
        #expect(cache["version"] != nil)
        cache["version"] = 99
        try JSONSerialization.data(withJSONObject: cache).write(to: cacheURL)
        var key = entry.reportKey
        key.cacheArtifactStamp = CostUsageClaudeFileStamp.read(at: cacheURL)
        memo.store(
            provider: .claude,
            canonicalCachePath: cachePath,
            sourceInventory: entry.sourceInventory,
            reportKey: key,
            report: entry.report)

        let refreshed = try Self.refreshClaude(env)
        #expect(refreshed.buckets.map(\.totalTokens) == [185, 186, 187, 188])
    }

    @Test
    func `deleting a claude log drops its spend`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeClaudeLog(env)
        let deleted = try env.write(root: env.claudeProjectsRoot, relativePath: "project-b/session.jsonl", lines: [
            Env.claudeMessage(at: Self.at(day: 15, 9, 10), messageId: "msg_b1"),
            Env.claudeMessage(at: Self.at(day: 15, 11), messageId: "msg_b2"),
        ])
        #expect(try Self.refreshClaude(env).buckets.map(\.totalTokens) == [185, 186, 187, 373, 185])

        try FileManager.default.removeItem(at: deleted)
        let afterDelete = try Self.refreshClaude(env).buckets
        #expect(afterDelete.map(\.totalTokens) == [185, 186, 187, 188])
        #expect(afterDelete.map(\.requests) == [1, 1, 1, 1])
    }

    @Test
    func `a changed price file reprices claude rows`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        let model = "claude-fictional-model-x"
        func savePrice(_ dollarsPerMillion: Int) throws {
            let json = #"{"anthropic":{"id":"anthropic","models":{"\#(model)":{"id":"\#(model)","#
                + #""cost":{"input":\#(dollarsPerMillion),"output":1}}}}}"#
            let catalog = try JSONDecoder().decode(ModelsDevCatalog.self, from: Data(json.utf8))
            let fetchedAt = try Self.at(day: 15)
            try #require(ModelsDevCache.save(catalog: catalog, fetchedAt: fetchedAt, cacheRoot: env.cacheRoot))
        }
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            Env.claudeMessage(
                at: Self.at(day: 15, 9),
                model: model,
                messageId: "msg_1",
                input: 1_000_000,
                cacheCreate: 0,
                cacheRead: 0,
                output: 0),
        ])

        try savePrice(2)
        let before = try #require(try Self.refreshClaude(env).buckets.first?.costUSD)
        #expect(abs(before - 2) < 1e-9)

        try savePrice(3)
        let repriced = try Self.refreshClaude(env)
        let after = try #require(repriced.buckets.first?.costUSD)
        #expect(abs(after - 3) < 1e-9)
        #expect(repriced.work.repricedRows == 1)
        #expect(repriced.work.transcriptParses == 0)
    }

    // MARK: - Codex

    @Test
    func `codex buckets hold the rows one daily report observes, each once`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try env.writeCodexSession(id: "session-a", startedAt: Self.at(day: 12, 9), events: [
            CodexEvent(offset: 0, input: 1000, cached: 200, output: 50),
            CodexEvent(offset: 600, input: 2500, cached: 900, output: 120),
            CodexEvent(offset: 7200, input: 3000, cached: 1000, output: 150),
        ])
        try env.writeCodexSession(id: "session-b", startedAt: Self.at(day: 14, 9, 5), events: [
            CodexEvent(offset: 0, input: 700, cached: 100, output: 30),
            CodexEvent(offset: 3600, input: 1400, cached: 500, output: 70),
        ])
        let since = try Self.at(day: 10)
        let until = try Self.at(day: 16)

        var rows: [CostUsageObservedRow] = []
        var options = env.scannerOptions(cacheRoot: env.root.appendingPathComponent("observed", isDirectory: true))
        options.rowObserver = CostUsageRowObserver { rows.append($0) }
        _ = CostUsageScanner.loadDailyReport(
            provider: .codex,
            since: since,
            until: until,
            now: until,
            options: options)
        // One row per event above. A second look at a row would add to the count, whatever identity it got.
        #expect(rows.count == 5)
        #expect(rows.compactMap(\.totalTokens).sorted() == [530, 730, 740, 1050, 1570])

        let buckets = try env.spendBuckets(provider: .codex, since: since, until: until)
        #expect(buckets.map(\.requests) == [2, 1, 1, 1])
        #expect(buckets == Env.expectedBuckets(rows, since: since, until: until))
    }

    @Test
    func `the codex store of the last release survives the upgrade`() async throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try env.writeCodexSession(id: "session-a", startedAt: Self.at(day: 12, 9), events: [
            CodexEvent(offset: 0, input: 1000, cached: 200, output: 50),
        ])
        let since = try Self.at(day: 10)
        let until = try Self.at(day: 16)
        #expect(try env.spendBuckets(provider: .codex, since: since, until: until).count == 1)

        /// Whether a store written by a build with this parser hash still has its rows once this build opens it.
        func keepsRows(writtenWith hash: String) async -> Bool {
            let version = CostUsageStore.combinedSchemaVersion(
                base: CostUsageStore.baseSchemaVersion,
                parserHash: hash)
            await CostUsageStore(cacheRoot: env.cacheRoot).withDatabase(default: ()) { database in
                try CostUsageStore.execute(
                    database,
                    "UPDATE meta SET value = '\(hash)' WHERE key = 'parser_hash'; PRAGMA user_version = \(version)")
            }
            return !CostUsageStore(cacheRoot: env.cacheRoot)
                .syncLoadCodexReadView(calendar: .current, purpose: .report)
                .days.isEmpty
        }
        for hash in CostUsageStore.forkPredecessorParserHashes {
            #expect(hash != CodexParserHash.value)
            #expect(await keepsRows(writtenWith: hash))
        }
        #expect(await !keepsRows(writtenWith: "0000000000000000"))
    }

    // MARK: - Forgetting

    @Test
    func `pi rows forgotten by a narrow refresh come back with the wide window`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-10T09-00-00-000Z_s.jsonl", lines: [
            Env.piMessage(at: Self.at(day: 10, 9)),
            Env.piMessage(at: Self.at(day: 12, 9)),
            Env.piMessage(at: Self.at(day: 15, 9)),
        ])

        let wide = try Self.refreshClaude(env).buckets
        #expect(try wide.map(\.hourStart) == [Self.at(day: 10, 9), Self.at(day: 12, 9), Self.at(day: 15, 9)])
        #expect(wide.map(\.totalTokens) == [110, 110, 110])

        #expect(try Self.refreshClaude(env, since: 14).buckets == Array(wide.suffix(1)))
        let held = try SpendLedger(cacheRoot: env.cacheRoot)
            .buckets(provider: .claude, since: Self.at(day: 10), until: Self.at(day: 16))
        #expect(held == Array(wide.suffix(1)))

        #expect(try Self.refreshClaude(env).buckets == wide)
    }

    @Test
    func `a narrow refresh shrinks the ledger file`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }
        try Self.writeClaudeLog(env)

        _ = try Self.refreshClaude(env)
        let wideSize = try Self.ledgerSize(env)
        _ = try Self.refreshClaude(env, since: 14)
        #expect(try Self.ledgerSize(env) < wideSize)
    }
}
