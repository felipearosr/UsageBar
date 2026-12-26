import Foundation

/// UsageBar: requests for different periods share one Claude cost cache, so a short one (a Machine Sync push) must
/// not cost the next long one (`/cost?days=90`) a read of every log.
extension CostUsageScanner {
    enum ClaudeWindowScope {
        /// The macOS app's reports need rows parsed for exactly their own window.
        case exact
        /// The Spend Ledger keeps its own history, so its cache holds only the days of the last refresh.
        case request
        /// Reports for any period share the cache, so it keeps the longest one.
        case longest

        init(_ reportContext: CostUsageReportContext?, options: Options) {
            self = reportContext != nil ? .exact : options.claudeCacheContext == .spendLedger ? .request : .longest
        }
    }

    struct ClaudeScanWindow {
        /// The requested range, with the days the cache keeps as its scan window.
        let range: CostUsageDayRange
        let needsFullScan: Bool
        /// Whether the scan covers the requested days and no others.
        let isRequestOnly: Bool

        /// Records in `cache` the days this scan covered, and drops daily totals outside them.
        func record(in cache: inout CostUsageCache) {
            CostUsageScanner.pruneDays(
                cache: &cache,
                sinceKey: self.range.scanSinceKey,
                untilKey: self.range.scanUntilKey)
            cache.scanSinceKey = self.range.scanSinceKey
            cache.scanUntilKey = self.range.scanUntilKey
        }
    }

    /// The longest rolling period a caller can ask for, as `/cost?days=` (CLIServeCostDays.swift) and `cost --days`
    /// (CLICostCommand.swift) limit it. Only "all time" is longer.
    private static let longestClaudeRollingDays = 365

    /// Picks the days this scan keeps in the cache, by `scope`, and removes from `cache` what must not be reused
    /// for them. A caller must read `requestedWindowExpandsCache` first and scan when it is true: that is what
    /// reads the removed logs again.
    static func prepareClaudeScanWindow(
        range: CostUsageDayRange,
        now: Date,
        scope: ClaudeWindowScope,
        cache: inout CostUsageCache) -> ClaudeScanWindow
    {
        guard scope != .exact, let cachedSince = cache.scanSinceKey, let cachedUntil = cache.scanUntilKey else {
            return ClaudeScanWindow(
                range: range,
                needsFullScan: self.requestedWindowExpandsCache(range: range, cache: cache),
                isRequestOnly: true)
        }
        let retained = range.retainingScanWindow(
            since: scope == .request
                ? range.scanSinceKey
                : self.agedClaudeWindowStart(cachedSince, cache: cache, now: now, calendar: range.calendar),
            until: cachedUntil)

        for (path, file) in cache.files {
            // A log written after the cached window ended can hold later rows that its scan left out. Any other log
            // has no row past that end, so moving the end forward does not need it read again.
            let modified = Date(timeIntervalSince1970: Double(file.mtimeUnixMs) / 1000)
            if range.scanUntilKey > cachedUntil,
               CostUsageDayRange.dayKey(from: modified, calendar: range.calendar) > cachedUntil
            {
                cache.files.removeValue(forKey: path)
            } else if let rows = file.claudeRows {
                let kept = self.claudeRows(rows, in: retained)
                if kept.count < rows.count {
                    cache.files[path]?.claudeRows = kept
                }
            }
        }
        return ClaudeScanWindow(
            range: retained,
            needsFullScan: range.scanSinceKey < cachedSince,
            isRequestOnly: retained.scanSinceKey == range.scanSinceKey && retained.scanUntilKey == range.scanUntilKey)
    }

    /// The rows for a report on `range`. Logs can repeat a response on another day, so the days are picked before
    /// the winners, as when the logs are parsed for `range` alone. The parser keeps one copy per log, though: a log
    /// that repeats a response under an older date, after the newer one, gives only the older.
    static func claudeReportRows(
        _ rows: [ClaudeUsageRow],
        cache: CostUsageCache,
        range: CostUsageDayRange,
        window: ClaudeScanWindow) -> [ClaudeUsageRow]
    {
        window.isRequestOnly ? rows : self.reconciledClaudeRows(cache: self.claudeCache(cache, in: range))
    }

    /// `cache` without the rows outside the scan window of `range`.
    static func claudeCache(_ cache: CostUsageCache, in range: CostUsageDayRange) -> CostUsageCache {
        var requested = cache
        requested.files = cache.files.mapValues { file in
            var file = file
            file.claudeRows = file.claudeRows.map { self.claudeRows($0, in: range) }
            return file
        }
        return requested
    }

    /// The modification time to cache for a log. A read that got nowhere, such as one the system refused, must not
    /// pass for a read of the current contents: no daily full scan repairs it. Zero makes the next scan read it again.
    static func claudeCachedModificationTime(
        _ stamp: CostUsageClaudeFileStamp,
        parsed: ClaudeParseResult,
        startOffset: Int64) -> Int64
    {
        parsed.parsedBytes > startOffset ? stamp.mtimeUnixMs : 0
    }

    /// The size to cache for a log. When a read of its new lines got nowhere, the old size makes the next scan
    /// continue from the same place and keep the rows it has.
    static func claudeCachedSize(
        _ stamp: CostUsageClaudeFileStamp,
        cached: CostUsageFileUsage?,
        parsed: ClaudeParseResult,
        startOffset: Int64) -> Int64
    {
        parsed.parsedBytes > startOffset ? stamp.size : min(stamp.size, cached?.size ?? stamp.size)
    }

    /// Moves the start forward by the days since the last scan. A rolling period then stays covered from one day to
    /// the next, and the cache never holds more days than the longest one asked for. A month to date starts on the
    /// same day all month, so a start that covers this month never passes it.
    private static func agedClaudeWindowStart(
        _ cachedSince: String,
        cache: CostUsageCache,
        now: Date,
        calendar: Calendar) -> String
    {
        let today = calendar.startOfDay(for: now)
        let lastScan = calendar.startOfDay(for: Date(timeIntervalSince1970: Double(cache.lastScanUnixMs) / 1000))
        let elapsed = cache.lastScanUnixMs == 0
            ? 0 : max(0, calendar.dateComponents([.day], from: lastScan, to: today).day ?? 0)
        let aged = CostUsageLocalDay.date(fromKey: cachedSince, calendar: calendar)
            .flatMap { calendar.date(byAdding: .day, value: elapsed, to: $0) }
            .map { CostUsageDayRange.dayKey(from: $0, calendar: calendar) } ?? cachedSince
        let month = CostReportingPeriod.monthToDate.bounds(now: now, calendar: calendar).lowerBound
        let monthStart = CostUsageDayRange(since: month, until: today, calendar: calendar).scanSinceKey
        let start = cachedSince <= monthStart ? min(aged, monthStart) : aged
        let longest = calendar.date(byAdding: .day, value: 1 - self.longestClaudeRollingDays, to: today) ?? today
        return max(start, CostUsageDayRange(since: longest, until: today, calendar: calendar).scanSinceKey)
    }

    private static func claudeRows(_ rows: [ClaudeUsageRow], in range: CostUsageDayRange) -> [ClaudeUsageRow] {
        rows.filter {
            CostUsageDayRange.isInRange(dayKey: $0.dayKey, since: range.scanSinceKey, until: range.scanUntilKey)
        }
    }
}

extension CostUsageReportContext {
    /// The Spend Ledger counts Vertex AI rows and `/cost` does not. In one cache file, each would make the other
    /// read every log again.
    var claudeCacheSuffix: String {
        switch self {
        case .regular: ""
        case .spendDashboard: "-history"
        case .spendLedger: "-ledger"
        }
    }
}
