import Foundation

/// UsageBar: keeps the logs a cancelled Claude cost scan has already parsed, so the next scan continues with the rest.
///
/// They go to a journal next to the cost cache, never into the cache: only a complete scan writes that, so it never
/// claims days that were not read. Each line is one log: what it was parsed for (`Record`), a tab, and its rows. The
/// scan appends every few seconds and when it stops, so its work also survives a killed process.
final class ClaudeScanProgress {
    private struct Record: Codable {
        let path: String
        let stamp: CostUsageClaudeFileStamp
        let providerFilter: String
        let timeZone: String
        let since: String
        let until: String
    }

    /// Protects the disk from a scan that never finishes while its newest logs keep changing.
    private static let maximumBytes: Int64 = 1 << 30
    /// How long the logs of a longer period, which nobody finished reading, are kept.
    private static let maximumAge: TimeInterval = 7 * 24 * 60 * 60

    private let url: URL
    private let range: CostUsageScanner.CostUsageDayRange
    private let providerFilter: String
    private let readsJournal: Bool
    private let flushInterval: Duration
    private var lastFlush = ContinuousClock.now
    private var pending: [(record: Record, usage: CostUsageFileUsage)] = []
    private lazy var journal = self.readJournal()
    private lazy var decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.userInfo[ClaudeRowStringPool.key] = ClaudeRowStringPool()
        return decoder
    }()

    /// `range` holds the days the scan keeps for each log. A forced rescan does not read the journal.
    init(
        cacheURL: URL,
        range: CostUsageScanner.CostUsageDayRange,
        providerFilter: CostUsageScanner.ClaudeLogProviderFilter,
        forceRescan: Bool,
        flushInterval: Duration = .seconds(10))
    {
        self.url = Self.journalURL(cacheURL: cacheURL)
        self.range = range
        self.providerFilter = String(describing: providerFilter)
        self.readsJournal = !forceRescan
        self.flushInterval = flushInterval
    }

    static func journalURL(cacheURL: URL) -> URL {
        cacheURL.deletingPathExtension().appendingPathExtension("progress.jsonl")
    }

    /// The result an earlier scan got for this exact log, if it covers the days of this one.
    func finished(path: String, stamp: CostUsageClaudeFileStamp) -> CostUsageFileUsage? {
        guard self.readsJournal, let candidates = self.journal.records[path] else { return nil }
        for candidate in candidates.reversed() where candidate.record.stamp == stamp && self.covers(candidate.record) {
            guard var usage = try? self.decoder.decode(
                CostUsageFileUsage.self, from: self.journal.data[candidate.usage]),
                let rows = usage.claudeRows
            else { continue }
            usage.claudeRows = CostUsageScanner.claudeRows(rows, in: self.range)
            return usage
        }
        return nil
    }

    func record(path: String, stamp: CostUsageClaudeFileStamp, usage: CostUsageFileUsage) {
        // A read that got nowhere is cached with another time or size, so that it is tried again.
        guard usage.mtimeUnixMs == stamp.mtimeUnixMs, usage.size == stamp.size else { return }
        let record = Record(
            path: path,
            stamp: stamp,
            providerFilter: self.providerFilter,
            timeZone: self.range.calendar.timeZone.identifier,
            since: self.range.scanSinceKey,
            until: self.range.scanUntilKey)
        self.pending.append((record, usage))
        if ContinuousClock.now - self.lastFlush >= self.flushInterval {
            self.flush()
        }
    }

    /// Appends the logs parsed since the last call. Best effort: without the journal they are only parsed again.
    func flush() {
        defer {
            self.pending = []
            self.lastFlush = .now
        }
        guard !self.pending.isEmpty else { return }
        if let size = CostUsageClaudeFileStamp.read(at: self.url)?.size, size > Self.maximumBytes {
            try? FileManager.default.removeItem(at: self.url)
        }
        try? FileManager.default.createDirectory(
            at: self.url.deletingLastPathComponent(),
            withIntermediateDirectories: true)
        // Opened for each flush: another process may have finished its scan and removed the file.
        guard let output = fopen(self.url.path, "ab") else { return }
        defer { fclose(output) }
        let encoder = JSONEncoder()
        for (record, usage) in self.pending {
            guard let header = try? encoder.encode(record), let body = try? encoder.encode(usage) else { continue }
            // JSON escapes tabs and line breaks inside strings, so neither byte occurs in the two parts. The line
            // break comes first as well: a killed process can leave half a line behind.
            let line = Data("\n".utf8) + header + Data("\t".utf8) + body + Data("\n".utf8)
            guard line.withUnsafeBytes({ fwrite($0.baseAddress, 1, $0.count, output) }) == line.count else { return }
        }
    }

    /// The scan completed and its cache is saved. Removes the journal, unless a scan of a longer period can still use
    /// some of it.
    func complete(inventory: [String: CostUsageClaudeFileStamp]) {
        self.pending = []
        guard let stamp = CostUsageClaudeFileStamp.read(at: self.url) else { return }
        let age = Date().timeIntervalSince1970 - Double(stamp.mtimeUnixMs) / 1000
        let days = self.dayCount(since: self.range.scanSinceKey, until: self.range.scanUntilKey)
        // Read again: another process may have added to the file since this scan started. A rolling period started
        // earlier yesterday, so an earlier start alone does not make a period longer.
        let isUseful = age < Self.maximumAge && self.readJournal().records.contains { path, candidates in
            candidates.contains { candidate in
                let record = candidate.record
                return record.since < self.range.scanSinceKey
                    && record.stamp == inventory[path]
                    && self.dayCount(since: record.since, until: record.until) > days
            }
        }
        if !isUseful {
            try? FileManager.default.removeItem(at: self.url)
        }
    }

    private func dayCount(since: String, until: String) -> Int {
        let calendar = self.range.calendar
        guard let start = CostUsageLocalDay.date(fromKey: since, calendar: calendar),
              let end = CostUsageLocalDay.date(fromKey: until, calendar: calendar)
        else { return 0 }
        return calendar.dateComponents([.day], from: start, to: end).day ?? 0
    }

    private func covers(_ record: Record) -> Bool {
        guard record.providerFilter == self.providerFilter,
              record.timeZone == self.range.calendar.timeZone.identifier,
              record.since <= self.range.scanSinceKey
        else { return false }
        // A log that was last written before the parsed days ended has no later rows.
        let modified = Date(timeIntervalSince1970: Double(record.stamp.mtimeUnixMs) / 1000)
        return record.until >= self.range.scanUntilKey
            || CostUsageScanner.CostUsageDayRange.dayKey(from: modified, calendar: self.range.calendar) <= record.until
    }

    private struct Journal {
        var data = Data()
        /// The rows stay encoded until a scan asks for them.
        var records: [String: [(record: Record, usage: Range<Int>)]] = [:]
    }

    private func readJournal() -> Journal {
        // Nothing truncates the file, so the mapping stays valid after another process removes or extends it.
        guard let data = try? Data(contentsOf: self.url, options: .mappedIfSafe) else { return Journal() }
        var journal = Journal(data: data)
        let decoder = JSONDecoder()
        data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            func offset(of byte: UInt8, from start: Int, to end: Int) -> Int? {
                memchr(base + start, Int32(byte), end - start).map { UnsafeRawPointer($0) - base }
            }
            var start = 0
            while start < bytes.count, let end = offset(of: 0x0A, from: start, to: bytes.count) {
                defer { start = end + 1 }
                guard end > start,
                      let tab = offset(of: 0x09, from: start, to: end),
                      let record = try? decoder.decode(Record.self, from: Data(bytes[start..<tab]))
                else { continue }
                journal.records[record.path, default: []].append((record, tab + 1..<end))
            }
        }
        return journal
    }
}

extension CostUsageScanner {
    /// The progress of a scan of `window`. The macOS app's reports keep upstream's behaviour.
    static func claudeScanProgress(
        cacheURL: URL,
        window: ClaudeScanWindow,
        scope: ClaudeWindowScope,
        options: Options) -> ClaudeScanProgress?
    {
        scope == .exact ? nil : ClaudeScanProgress(
            cacheURL: cacheURL,
            range: window.range,
            providerFilter: options.claudeLogProviderFilter,
            forceRescan: options.forceRescan)
    }
}
