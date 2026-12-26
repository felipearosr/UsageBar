import Foundation
import Testing
@testable import CodexBarCore

/// A cancelled Claude cost scan keeps the logs it has parsed, and nobody takes them for a complete scan.
@Suite
struct ClaudeScanProgressLinuxTests {
    private typealias Env = SpendBucketTestEnvironment
    private typealias Options = CostUsageScanner.Options

    /// 2026-06-15 12:00 UTC.
    private static let now = Date(timeIntervalSince1970: 1_781_524_800)
    private static let day: TimeInterval = 24 * 60 * 60

    private static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    /// One log per entry of `ages`, each with one message of 185 tokens that many days old.
    @discardableResult
    private static func writeLogs(_ env: Env, ages: [Int] = [80, 60, 40, 20, 0]) throws -> [URL] {
        try ages.enumerated().map { index, age in
            try self.writeLog(env, index: index, at: self.now.addingTimeInterval(-Double(age) * self.day - 3600))
        }
    }

    private static func writeLog(_ env: Env, index: Int, at date: Date, messages: Int = 1) throws -> URL {
        let url = try env.write(
            root: env.claudeProjectsRoot,
            relativePath: "project-a/log-\(index).jsonl",
            lines: (0..<messages).map {
                Env.claudeMessage(at: date, messageId: "msg_\(index)_\($0)", output: 10)
            })
        try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
        return url
    }

    private static func options(_ env: Env, cacheRoot: URL? = nil) -> Options {
        var options = env.scannerOptions(cacheRoot: cacheRoot)
        options.claudeLogProviderFilter = .excludeVertexAI
        options.calendar = self.calendar
        return options
    }

    /// Scans, and cancels once `budget` logs are parsed. `parses` counts the logs it started on.
    private static func scan(
        _ env: Env,
        days: Int = 90,
        now: Date = Self.now,
        budget: Int = .max,
        options: Options? = nil) throws -> (report: CostUsageDailyReport?, parses: Int)
    {
        let recorder = CostUsageScanner.ClaudeScanWorkRecorder()
        let report: CostUsageDailyReport?
        do {
            report = try CostUsageScanner.withClaudeScanWorkRecorderForTesting(recorder) {
                try CostUsageScanner.loadDailyReportCancellable(
                    provider: .claude,
                    since: now.addingTimeInterval(-Double(days - 1) * self.day),
                    until: now,
                    now: now,
                    options: options ?? self.options(env),
                    checkCancellation: {
                        if recorder.snapshot().transcriptParses > budget { throw CancellationError() }
                    })
            }
        } catch is CancellationError {
            report = nil
        }
        return (report, recorder.snapshot().transcriptParses)
    }

    /// Asks an empty cache for the same days, without interruption.
    private static func expectSameAsUninterrupted(
        _ report: CostUsageDailyReport?,
        _ env: Env,
        days: Int = 90,
        now: Date = Self.now,
        sourceLocation: SourceLocation = #_sourceLocation) throws
    {
        let emptyRoot = env.root.appendingPathComponent("empty-cache-\(UUID().uuidString)", isDirectory: true)
        let expected = try self.scan(env, days: days, now: now, options: self.options(env, cacheRoot: emptyRoot)).report
        #expect(report != nil, sourceLocation: sourceLocation)
        #expect(report?.data == expected?.data, sourceLocation: sourceLocation)
        #expect(report?.summary == expected?.summary, sourceLocation: sourceLocation)
        #expect(report?.hourly == expected?.hourly, sourceLocation: sourceLocation)
    }

    private static func cacheURL(_ env: Env) -> URL {
        CostUsageClaudeCacheIO.cacheFileURL(provider: .claude, cacheRoot: env.cacheRoot)
    }

    private static func hasCache(_ env: Env) -> Bool {
        FileManager.default.fileExists(atPath: self.cacheURL(env).path)
    }

    private static func hasJournal(_ env: Env) -> Bool {
        FileManager.default.fileExists(atPath: ClaudeScanProgress.journalURL(cacheURL: self.cacheURL(env)).path)
    }

    // MARK: - Continuing

    @Test
    func `the scan after a cancelled one parses only the remaining logs`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)

        #expect(try Self.scan(env, budget: 3).report == nil)
        // The cache only ever holds complete scans.
        #expect(!Self.hasCache(env))
        #expect(Self.hasJournal(env))

        let second = try Self.scan(env)
        #expect(second.parses == 2)
        #expect(second.report?.summary?.totalTokens == 5 * 185)
        try Self.expectSameAsUninterrupted(second.report, env)
        #expect(!Self.hasJournal(env))
        #expect(try Self.scan(env).parses == 0)
    }

    @Test
    func `requests that are always cut short finish in the end`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)

        var reports: [CostUsageDailyReport] = []
        var attempts = 0
        while reports.isEmpty, attempts < 10 {
            attempts += 1
            if let report = try Self.scan(env, budget: 1).report { reports.append(report) }
        }
        #expect(attempts == 5)
        #expect(reports.first?.summary?.totalTokens == 5 * 185)
        try Self.expectSameAsUninterrupted(reports.first, env)
    }

    @Test
    func `a log that changed after the cancelled scan is parsed again`() throws {
        let env = try Env()
        defer { env.cleanup() }
        let logs = try Self.writeLogs(env)
        #expect(try Self.scan(env, budget: 3).report == nil)
        _ = try Self.writeLog(env, index: 0, at: Self.now.addingTimeInterval(-Self.day), messages: 2)
        try FileManager.default.removeItem(at: logs[1])

        let second = try Self.scan(env)
        #expect(second.parses == 3)
        #expect(second.report?.summary?.totalTokens == 5 * 185)
        try Self.expectSameAsUninterrupted(second.report, env)
    }

    @Test
    func `progress carries over to the next day`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env, ages: [0, 60, 89])
        #expect(try Self.scan(env, budget: 2).report == nil)

        // The scan reads one day past its last one, so a log written two days later is outside what was parsed.
        let later = Self.now.addingTimeInterval(2 * Self.day)
        _ = try Self.writeLog(env, index: 1, at: later.addingTimeInterval(-3600))
        let second = try Self.scan(env, now: later)
        #expect(second.parses == 2)
        try Self.expectSameAsUninterrupted(second.report, env, now: later)
        // The same period, although it started on an earlier day.
        #expect(!Self.hasJournal(env))
    }

    // MARK: - Other requests

    @Test
    func `a shorter request completes and leaves the progress of the longer one`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        #expect(try Self.scan(env, budget: 3).report == nil)

        let short = try Self.scan(env, days: 30)
        #expect(short.parses == 2)
        #expect(short.report?.summary?.totalTokens == 2 * 185)
        try Self.expectSameAsUninterrupted(short.report, env, days: 30)

        // The last two logs were only read for the short period.
        let long = try Self.scan(env)
        #expect(long.parses == 2)
        #expect(long.report?.summary?.totalTokens == 5 * 185)
        try Self.expectSameAsUninterrupted(long.report, env)
        #expect(!Self.hasJournal(env))
    }

    @Test
    func `a cancelled longer request leaves the shorter cached window as it was`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        #expect(try Self.scan(env, days: 30).parses == 5)
        let cached = try Data(contentsOf: Self.cacheURL(env))

        #expect(try Self.scan(env, budget: 3).report == nil)
        #expect(try Data(contentsOf: Self.cacheURL(env)) == cached)
        let short = try Self.scan(env, days: 30)
        #expect(short.parses == 0)
        try Self.expectSameAsUninterrupted(short.report, env, days: 30)
        let long = try Self.scan(env)
        #expect(long.parses == 2)
        try Self.expectSameAsUninterrupted(long.report, env)
    }

    @Test
    func `another provider filter or a forced rescan does not use the progress`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        #expect(try Self.scan(env, budget: 3).report == nil)

        var forced = Self.options(env)
        forced.forceRescan = true
        #expect(try Self.scan(env, budget: 4, options: forced).report == nil)
        var all = Self.options(env)
        all.claudeLogProviderFilter = .all
        #expect(try Self.scan(env, options: all).parses == 5)
    }

    // MARK: - The journal

    @Test
    func `a shorter scan keeps the progress written while it ran`() throws {
        let env = try Env()
        defer { env.cleanup() }
        let logs = try Self.writeLogs(env)
        let inventory = try [logs[4].path: #require(CostUsageClaudeFileStamp.read(at: logs[4]))]
        func progress(days: Int) -> ClaudeScanProgress {
            ClaudeScanProgress(
                cacheURL: Self.cacheURL(env),
                range: .init(
                    since: Self.now.addingTimeInterval(-Double(days - 1) * Self.day),
                    until: Self.now,
                    calendar: Self.calendar),
                providerFilter: .excludeVertexAI,
                forceRescan: false)
        }
        let short = progress(days: 30)
        #expect(try short.finished(path: logs[4].path, stamp: #require(inventory[logs[4].path])) == nil)
        // The longer scan runs in another process meanwhile.
        let long = progress(days: 90)
        let stamp = try #require(inventory[logs[4].path])
        long.record(path: logs[4].path, stamp: stamp, usage: CostUsageFileUsage(
            mtimeUnixMs: stamp.mtimeUnixMs, size: stamp.size, days: [:], parsedBytes: stamp.size, claudeRows: []))
        long.flush()

        short.complete(inventory: inventory)
        #expect(Self.hasJournal(env))
        progress(days: 90).complete(inventory: inventory)
        #expect(!Self.hasJournal(env))
    }

    @Test
    func `a killed scan keeps what it had written, without its torn last line`() throws {
        let env = try Env()
        defer { env.cleanup() }
        let logs = try Self.writeLogs(env)
        let range = CostUsageScanner.CostUsageDayRange(since: Self.now, until: Self.now, calendar: Self.calendar)
        func progress() -> ClaudeScanProgress {
            ClaudeScanProgress(
                cacheURL: Self.cacheURL(env),
                range: range,
                providerFilter: .all,
                forceRescan: false,
                flushInterval: .zero)
        }
        func record(_ url: URL, _ progress: ClaudeScanProgress) throws -> CostUsageClaudeFileStamp {
            let stamp = try #require(CostUsageClaudeFileStamp.read(at: url))
            progress.record(path: url.path, stamp: stamp, usage: CostUsageFileUsage(
                mtimeUnixMs: stamp.mtimeUnixMs, size: stamp.size, days: [:], parsedBytes: stamp.size, claudeRows: []))
            return stamp
        }

        // Written without a call to flush().
        let first = try record(logs[0], progress())
        let journal = ClaudeScanProgress.journalURL(cacheURL: Self.cacheURL(env))
        let whole = try Data(contentsOf: journal)
        let handle = try FileHandle(forWritingTo: journal)
        try handle.seekToEnd()
        try handle.write(contentsOf: whole.prefix(whole.count / 2))
        try handle.close()

        let second = try record(logs[1], progress())
        let resumed = progress()
        #expect(resumed.finished(path: logs[0].path, stamp: first)?.parsedBytes == first.size)
        #expect(resumed.finished(path: logs[1].path, stamp: second)?.parsedBytes == second.size)
        #expect(resumed.finished(path: logs[0].path, stamp: second) == nil)
    }
}
