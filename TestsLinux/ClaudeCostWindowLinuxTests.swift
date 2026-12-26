import Foundation
import Testing
@testable import CodexBarCore

/// Requests for different periods share one Claude cost cache. A short one must not cost the next long one a read of
/// every log, and no report may differ from what an empty cache gives.
@Suite
struct ClaudeCostWindowLinuxTests {
    private typealias Env = SpendBucketTestEnvironment
    private typealias Scan = (report: CostUsageDailyReport, work: CostUsageScanner.ClaudeScanWorkMetrics)

    private struct Message {
        let at: Date
        let id: String
        var output = 10
    }

    /// 2026-06-15 12:00 UTC.
    private static let now = Date(timeIntervalSince1970: 1_781_524_800)
    private static let day: TimeInterval = 24 * 60 * 60
    /// What `Env.claudeMessage` counts besides its output tokens.
    private static let tokensBesidesOutput = 175

    /// Day keys must not depend on the host's time zone.
    private static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    /// `hour` o'clock UTC, `days` days before June 15. Negative days are after it.
    private static func at(daysAgo days: Int, hour: Int = 9) -> Date {
        self.now.addingTimeInterval(-Double(days) * self.day + Double(hour - 12) * 3600)
    }

    private static func later(_ days: Int) -> Date {
        self.now.addingTimeInterval(Double(days) * self.day)
    }

    // MARK: - Logs

    /// The scanner compares a log's modification time with the cached window, so a log gets its last message's time.
    private static func setModified(_ url: URL, _ date: Date) throws {
        try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
    }

    private static func json(_ message: Message) -> [String: Any] {
        Env.claudeMessage(at: message.at, messageId: message.id, output: message.output)
    }

    @discardableResult
    private static func writeLog(_ env: Env, _ name: String, _ messages: [Message]) throws -> URL {
        let url = try env.write(
            root: env.claudeProjectsRoot,
            relativePath: "project-a/\(name).jsonl",
            lines: messages.map { self.json($0) })
        try self.setModified(url, #require(messages.map(\.at).max()))
        return url
    }

    /// Appends in place, as Claude does: the file keeps its identity.
    private static func append(_ message: Message, to url: URL) throws {
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        try handle.write(contentsOf: JSONSerialization.data(withJSONObject: self.json(message)) + Data("\n".utf8))
        try handle.close()
        try self.setModified(url, message.at)
    }

    /// Three logs with four messages of 185 tokens, two of them in the newest log, which is returned.
    @discardableResult
    private static func writeLogs(_ env: Env) throws -> URL {
        try self.writeLog(env, "a-old", [Message(at: self.at(daysAgo: 80), id: "msg_old")])
        try self.writeLog(env, "b-middle", [Message(at: self.at(daysAgo: 40), id: "msg_middle")])
        return try self.writeLog(env, "c-new", [
            Message(at: self.at(daysAgo: 1), id: "msg_yesterday"),
            Message(at: self.at(daysAgo: 0), id: "msg_today"),
        ])
    }

    // MARK: - Scans

    /// The options of `/cost`, which leaves Vertex AI out of Claude's cost.
    private static func options(_ env: Env, cacheRoot: URL? = nil) -> CostUsageScanner.Options {
        var options = env.scannerOptions(cacheRoot: cacheRoot)
        options.claudeLogProviderFilter = .excludeVertexAI
        options.calendar = self.calendar
        return options
    }

    private static func since(days: Int, now: Date) -> Date {
        now.addingTimeInterval(-Double(days - 1) * self.day)
    }

    /// The days a request for `days` days up to `now` reads into an empty cache.
    private static func scanRange(days: Int, now: Date = Self.now) -> CostUsageScanner.CostUsageDayRange {
        CostUsageScanner.CostUsageDayRange(
            since: self.since(days: days, now: now),
            until: now,
            calendar: self.calendar)
    }

    private static func report(_ env: Env, since: Date, now: Date = Self.now, cacheRoot: URL? = nil) -> Scan {
        let recorder = CostUsageScanner.ClaudeScanWorkRecorder()
        let report = CostUsageScanner.withClaudeScanWorkRecorderForTesting(recorder) {
            CostUsageScanner.loadDailyReport(
                provider: .claude,
                since: since,
                until: now,
                now: now,
                options: self.options(env, cacheRoot: cacheRoot))
        }
        return (report, recorder.snapshot())
    }

    private static func report(_ env: Env, days: Int, now: Date = Self.now, cacheRoot: URL? = nil) -> Scan {
        self.report(env, since: self.since(days: days, now: now), now: now, cacheRoot: cacheRoot)
    }

    private static func expectSame(
        _ report: CostUsageDailyReport,
        _ expected: CostUsageDailyReport,
        sourceLocation: SourceLocation = #_sourceLocation)
    {
        #expect(report.data == expected.data, sourceLocation: sourceLocation)
        #expect(report.summary == expected.summary, sourceLocation: sourceLocation)
        #expect(report.hourly == expected.hourly, sourceLocation: sourceLocation)
    }

    /// Asks an empty cache for the same days.
    private static func expectSameAsEmptyCache(
        _ report: CostUsageDailyReport,
        _ env: Env,
        days: Int,
        now: Date = Self.now,
        sourceLocation: SourceLocation = #_sourceLocation)
    {
        let emptyRoot = env.root.appendingPathComponent("empty-cache-\(UUID().uuidString)", isDirectory: true)
        let expected = self.report(env, days: days, now: now, cacheRoot: emptyRoot).report
        self.expectSame(report, expected, sourceLocation: sourceLocation)
    }

    private static func cache(_ env: Env) -> CostUsageCache {
        CostUsageClaudeCacheIO.load(provider: .claude, cacheRoot: env.cacheRoot).usage
    }

    private static func cachedMessageIDs(_ env: Env) -> Set<String> {
        Set(self.cache(env).files.values.flatMap { $0.claudeRows ?? [] }.compactMap(\.messageId))
    }

    /// Leaves only what is on disk, as after a restart.
    private static func forgetMemory(_ env: Env) {
        for context in [CostUsageReportContext.regular, .spendLedger] {
            CostUsageScanner.evictClaudeReportMemoForTesting(
                provider: .claude,
                cacheRoot: env.cacheRoot,
                reportContext: context)
            CostUsageClaudeCacheIO.evictArtifactMemoForTesting(at: CostUsageClaudeCacheIO.cacheFileURL(
                provider: .claude,
                cacheRoot: env.cacheRoot,
                reportContext: context))
        }
    }

    // MARK: - Short requests

    @Test(arguments: [false, true])
    func `a short request leaves the long window cached`(newProcessPerScan: Bool) throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        let start = Self.scanRange(days: 90).scanSinceKey

        let wide = Self.report(env, days: 90)
        #expect(wide.work.transcriptParses == 3)
        #expect(wide.report.summary?.totalTokens == 4 * 185)
        #expect(Self.cache(env).scanSinceKey == start)
        Self.expectSameAsEmptyCache(wide.report, env, days: 90)

        if newProcessPerScan { Self.forgetMemory(env) }
        let narrow = Self.report(env, days: 1)
        #expect(narrow.work.transcriptParses == 0)
        #expect(narrow.report.summary?.totalTokens == 185)
        #expect(Self.cache(env).scanSinceKey == start)
        Self.expectSameAsEmptyCache(narrow.report, env, days: 1)

        if newProcessPerScan { Self.forgetMemory(env) }
        let wideAgain = Self.report(env, days: 90)
        #expect(wideAgain.work.transcriptParses == 0)
        #expect(Self.cache(env).scanSinceKey == start)
        Self.expectSameAsEmptyCache(wideAgain.report, env, days: 90)
    }

    @Test(arguments: [false, true])
    func `a short request reads only what was appended`(newProcessPerScan: Bool) throws {
        let env = try Env()
        defer { env.cleanup() }
        let newest = try Self.writeLogs(env)
        #expect(Self.report(env, days: 90).report.summary?.totalTokens == 4 * 185)
        try Self.append(Message(at: Self.at(daysAgo: 0, hour: 11), id: "msg_appended", output: 100), to: newest)
        let appended = Self.tokensBesidesOutput + 100

        if newProcessPerScan { Self.forgetMemory(env) }
        let narrow = Self.report(env, days: 1)
        #expect(narrow.work.transcriptParses == 1)
        #expect(narrow.work.incrementalTranscriptParses == 1)
        #expect(narrow.report.summary?.totalTokens == 185 + appended)
        Self.expectSameAsEmptyCache(narrow.report, env, days: 1)

        if newProcessPerScan { Self.forgetMemory(env) }
        let wide = Self.report(env, days: 90)
        #expect(wide.work.transcriptParses == 0)
        #expect(wide.report.summary?.totalTokens == 4 * 185 + appended)
        #expect(Self.cache(env).scanSinceKey == Self.scanRange(days: 90).scanSinceKey)
        Self.expectSameAsEmptyCache(wide.report, env, days: 90)
    }

    /// What a Machine Sync push does: yesterday and today, with the scanner's default provider filter.
    private static func refreshLedger(
        _ env: Env,
        now: Date = Self.now) throws -> (buckets: [CostUsageSpendBucket], work: CostUsageScanner.ClaudeScanWorkMetrics)
    {
        let today = self.calendar.startOfDay(for: now)
        let window = today.addingTimeInterval(-self.day)..<today.addingTimeInterval(self.day)
        var options = env.scannerOptions()
        options.calendar = self.calendar
        let ledger = SpendLedger(cacheRoot: env.cacheRoot)
        let recorder = CostUsageScanner.ClaudeScanWorkRecorder()
        try CostUsageScanner.withClaudeScanWorkRecorderForTesting(recorder) {
            try ledger.refresh(
                provider: .claude,
                since: window.lowerBound,
                until: window.upperBound,
                now: now,
                scannerOptions: options,
                piOptions: PiSessionCostScanner.Options(
                    piSessionsRoot: env.piSessionsRoot,
                    refreshMinIntervalSeconds: 0))
        }
        let buckets = ledger.buckets(provider: .claude, since: window.lowerBound, until: window.upperBound)
        return (buckets, recorder.snapshot())
    }

    @Test(arguments: [false, true])
    func `machine sync pushes and long reports do not make each other read every log`(newProcessPerScan: Bool) throws {
        let env = try Env()
        defer { env.cleanup() }
        let newest = try Self.writeLogs(env)
        // A push counts Vertex AI responses and `/cost` does not.
        try Self.writeLog(env, "d-vertex", [Message(at: Self.at(daysAgo: 0), id: "msg_vrtx_1")])
        let start = Self.scanRange(days: 90).scanSinceKey

        #expect(Self.report(env, days: 90).work.transcriptParses == 4)
        let firstPush = try Self.refreshLedger(env)
        #expect(firstPush.buckets.map(\.totalTokens) == [185, 2 * 185])

        var total = 4 * 185
        for elapsed in 0...2 {
            let now = Self.later(elapsed)
            try Self.append(
                Message(at: Self.at(daysAgo: -elapsed, hour: 11), id: "msg_appended_\(elapsed)"),
                to: newest)
            total += 185

            if newProcessPerScan { Self.forgetMemory(env) }
            let push = try Self.refreshLedger(env, now: now)
            #expect(push.work.transcriptParses == 1, "push \(elapsed) days later")
            #expect(push.work.incrementalTranscriptParses == 1)

            if newProcessPerScan { Self.forgetMemory(env) }
            let report = Self.report(env, days: 90, now: now)
            #expect(report.work.transcriptParses == 1, "report \(elapsed) days later")
            #expect(report.work.incrementalTranscriptParses == 1)
            #expect(report.report.summary?.totalTokens == total)
            Self.expectSameAsEmptyCache(report.report, env, days: 90, now: now)
        }
        #expect(try #require(Self.cache(env).scanSinceKey) > start)
        let ledgerCache = CostUsageClaudeCacheIO.load(
            provider: .claude,
            cacheRoot: env.cacheRoot,
            reportContext: .spendLedger).usage
        #expect(ledgerCache.scanSinceKey == "2026-06-15")
    }

    @Test
    func `a log whose read got nowhere is read again by the next scan`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        let stuck = env.claudeProjectsRoot.appendingPathComponent("project-a/d-stuck.jsonl")
        try Data(#"{"type":"assistant""#.utf8).write(to: stuck)
        try Self.setModified(stuck, Self.at(daysAgo: 1))
        #expect(Self.report(env, days: 90).work.transcriptParses == 4)

        let next = Self.report(env, days: 90, now: Self.later(1))
        #expect(next.work.transcriptParses == 1)
        #expect(next.report.summary?.totalTokens == 4 * 185)
    }

    @Test
    func `a short report counts a response whose older copy wins the long one`() throws {
        let env = try Env()
        defer { env.cleanup() }
        // Of two equal copies the one in the first path wins, so the long report counts the older.
        try Self.writeLog(env, "a-first", [Message(at: Self.at(daysAgo: 40), id: "msg_shared", output: 20)])
        try Self.writeLog(env, "b-second", [Message(at: Self.at(daysAgo: 0), id: "msg_shared", output: 30)])

        let wide = Self.report(env, days: 90)
        #expect(wide.report.data.map(\.date) == ["2026-05-06"])
        #expect(wide.report.summary?.totalTokens == Self.tokensBesidesOutput + 20)

        let narrow = Self.report(env, days: 1)
        #expect(narrow.work.transcriptParses == 0)
        #expect(narrow.report.data.map(\.date) == ["2026-06-15"])
        #expect(narrow.report.summary?.totalTokens == Self.tokensBesidesOutput + 30)
        Self.expectSameAsEmptyCache(narrow.report, env, days: 1)

        let wideAgain = Self.report(env, days: 90)
        #expect(wideAgain.work.transcriptParses == 0)
        Self.expectSame(wideAgain.report, wide.report)
    }

    // MARK: - Day rollover

    @Test
    func `the next day's long report reads no log again`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        _ = Self.report(env, days: 90)
        #expect(Self.cache(env).scanSinceKey == "2026-03-17")
        #expect(Self.cache(env).scanUntilKey == "2026-06-16")

        let tomorrow = Self.later(1)
        let next = Self.report(env, days: 90, now: tomorrow)
        #expect(next.work.transcriptParses == 0)
        #expect(next.report.summary?.totalTokens == 4 * 185)
        #expect(Self.cache(env).scanSinceKey == "2026-03-18")
        #expect(Self.cache(env).scanUntilKey == "2026-06-17")
        Self.expectSameAsEmptyCache(next.report, env, days: 90, now: tomorrow)
    }

    @Test
    func `a short request first each day neither costs a read nor grows the window`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        _ = Self.report(env, days: 90)

        for elapsed in 1...4 {
            let now = Self.later(elapsed)
            // The window of an empty cache on that day, so as long as the first one.
            let expected = Self.scanRange(days: 90, now: now)
            for days in [1, 90] {
                let scan = Self.report(env, days: days, now: now)
                #expect(scan.work.transcriptParses == 0, "\(days) days, \(elapsed) days later")
                #expect(Self.cache(env).scanSinceKey == expected.scanSinceKey)
                #expect(Self.cache(env).scanUntilKey == expected.scanUntilKey)
                Self.expectSameAsEmptyCache(scan.report, env, days: days, now: now)
            }
        }
    }

    @Test
    func `cached rows leave with the days that leave the window`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        // The scan keeps one day before the 90 requested.
        try Self.writeLog(env, "d-edge", [
            Message(at: Self.at(daysAgo: 90), id: "msg_first_day"),
            Message(at: Self.at(daysAgo: 89), id: "msg_second_day"),
        ])
        let inside: Set = ["msg_old", "msg_middle", "msg_yesterday", "msg_today"]

        _ = Self.report(env, days: 90)
        #expect(Self.cachedMessageIDs(env) == inside.union(["msg_first_day", "msg_second_day"]))

        for (elapsed, kept) in [(1, inside.union(["msg_second_day"])), (2, inside)] {
            let now = Self.later(elapsed)
            let scan = Self.report(env, days: 90, now: now)
            #expect(scan.work.transcriptParses == 0)
            #expect(Self.cachedMessageIDs(env) == kept)
            Self.expectSameAsEmptyCache(scan.report, env, days: 90, now: now)
        }
    }

    @Test
    func `a log with rows past the cached end is read again when the end reaches them`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        // Last written on June 18. The first scan keeps days up to June 16.
        try Self.writeLog(env, "d-ahead", [
            Message(at: Self.at(daysAgo: 0), id: "msg_ahead_0"),
            Message(at: Self.at(daysAgo: -2), id: "msg_ahead_2"),
            Message(at: Self.at(daysAgo: -3), id: "msg_ahead_3"),
        ])
        #expect(Self.report(env, days: 90).report.summary?.totalTokens == 5 * 185)
        #expect(Self.cachedMessageIDs(env).isDisjoint(with: ["msg_ahead_2", "msg_ahead_3"]))

        let now = Self.later(3)
        let moved = Self.report(env, days: 90, now: now)
        #expect(moved.work.transcriptParses == 1)
        #expect(moved.work.incrementalTranscriptParses == 0)
        #expect(moved.report.summary?.totalTokens == 7 * 185)
        Self.expectSameAsEmptyCache(moved.report, env, days: 90, now: now)

        // The cached window now covers the whole log.
        let nextDay = Self.later(4)
        let settled = Self.report(env, days: 90, now: nextDay)
        #expect(settled.work.transcriptParses == 0)
        Self.expectSameAsEmptyCache(settled.report, env, days: 90, now: nextDay)
    }

    @Test
    func `a month to date report reads no log again after a shorter one on a new day`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        let monthStart = Self.at(daysAgo: 14)
        #expect(Self.report(env, since: monthStart).work.transcriptParses == 3)

        for elapsed in 1...3 {
            let now = Self.later(elapsed)
            #expect(Self.report(env, days: 1, now: now).work.transcriptParses == 0)
            let month = Self.report(env, since: monthStart, now: now)
            #expect(month.work.transcriptParses == 0)
            #expect(month.report.summary?.totalTokens == 2 * 185)
            #expect(Self.cache(env).scanSinceKey == "2026-05-31")
        }
        // In July nothing asks for June's first days any more.
        _ = Self.report(env, days: 1, now: Self.later(17))
        #expect(try #require(Self.cache(env).scanSinceKey) > "2026-05-31")
    }

    @Test
    func `reads of new lines that get nowhere keep the rows already read`() throws {
        let env = try Env()
        defer { env.cleanup() }
        let newest = try Self.writeLogs(env)
        _ = Self.report(env, days: 90)
        let handle = try FileHandle(forWritingTo: newest)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data(#"{"type":"assistant""#.utf8))
        try handle.close()
        try Self.setModified(newest, Self.at(daysAgo: 0, hour: 10))

        for elapsed in 0...2 {
            let scan = Self.report(env, days: 90, now: Self.later(elapsed))
            #expect(scan.work.transcriptParses == 1)
            #expect(scan.work.incrementalTranscriptParses == 1)
            #expect(scan.report.summary?.totalTokens == 4 * 185)
        }
    }

    // MARK: - Limits

    @Test
    func `a longer request than cached reads every log`() throws {
        let env = try Env()
        defer { env.cleanup() }
        try Self.writeLogs(env)
        #expect(Self.report(env, days: 30).report.summary?.totalTokens == 2 * 185)

        let wide = Self.report(env, days: 90)
        #expect(wide.work.transcriptParses == 3)
        #expect(wide.work.incrementalTranscriptParses == 0)
        #expect(wide.report.summary?.totalTokens == 4 * 185)
        #expect(Self.cache(env).scanSinceKey == Self.scanRange(days: 90).scanSinceKey)
        Self.expectSameAsEmptyCache(wide.report, env, days: 90)
    }

    @Test
    func `the window an all time request leaves shrinks to a year`() throws {
        let env = try Env()
        defer { env.cleanup() }
        let newest = try Self.writeLogs(env)
        try Self.writeLog(env, "d-ancient", [Message(at: Self.at(daysAgo: 400), id: "msg_ancient")])
        let yearStart = Self.scanRange(days: 365).scanSinceKey

        let allTime = Self.report(env, since: .distantPast)
        #expect(allTime.report.summary?.totalTokens == 5 * 185)
        #expect(try #require(Self.cache(env).scanSinceKey) < yearStart)

        // An unchanged log would leave the cache file as it is.
        try Self.append(Message(at: Self.at(daysAgo: 0, hour: 11), id: "msg_appended"), to: newest)
        let narrow = Self.report(env, days: 1)
        #expect(narrow.work.transcriptParses == 1)
        #expect(narrow.work.incrementalTranscriptParses == 1)
        #expect(Self.cache(env).scanSinceKey == yearStart)
        #expect(!Self.cachedMessageIDs(env).contains("msg_ancient"))
        Self.expectSameAsEmptyCache(narrow.report, env, days: 1)

        let year = Self.report(env, days: 365)
        #expect(year.work.transcriptParses == 0)
        #expect(year.report.summary?.totalTokens == 5 * 185)
        Self.expectSameAsEmptyCache(year.report, env, days: 365)
    }
}
