import Foundation

/// UsageBar: requests for different periods share one Claude cost cache, so a short one (a Machine Sync push) must
/// not cost the next long one (`/cost?days=90`) a read of every log.
extension CostUsageScanner {
    struct ClaudeScanWindow {
        /// The requested range, with the days the cache keeps as its scan window.
        let range: CostUsageDayRange
        let needsFullScan: Bool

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

    /// The longest rolling period a caller can ask for. Only "all time" is longer.
    private static let longestClaudeRollingDays = 365

    /// Picks the days this scan keeps in the cache: the requested ones and those the cache already covers.
    /// It also removes from `cache` what must not be reused for them.
    ///
    /// - Parameter isExact: the macOS app's reports need rows parsed for exactly their own window.
    static func claudeScanWindow(
        range: CostUsageDayRange,
        now: Date,
        isExact: Bool,
        cache: inout CostUsageCache) -> ClaudeScanWindow
    {
        guard !isExact, let cachedSince = cache.scanSinceKey, let cachedUntil = cache.scanUntilKey else {
            return ClaudeScanWindow(
                range: range,
                needsFullScan: self.requestedWindowExpandsCache(range: range, cache: cache))
        }
        let retained = range.retainingScanWindow(
            since: self.agedClaudeWindowStart(cachedSince, cache: cache, now: now, calendar: range.calendar),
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
        return ClaudeScanWindow(range: retained, needsFullScan: range.scanSinceKey < cachedSince)
    }

    /// The rows an empty cache would give a report on `range`. Logs can repeat a response on another day, so the
    /// days are picked before the winners.
    static func claudeReportRows(
        _ rows: [ClaudeUsageRow],
        cache: CostUsageCache,
        range: CostUsageDayRange,
        window: ClaudeScanWindow) -> [ClaudeUsageRow]
    {
        guard range.scanSinceKey > window.range.scanSinceKey || range.scanUntilKey < window.range.scanUntilKey else {
            return rows
        }
        var requested = cache
        requested.files = cache.files.mapValues { file in
            var file = file
            file.claudeRows = file.claudeRows.map { self.claudeRows($0, in: range) }
            return file
        }
        return self.reconciledClaudeRows(cache: requested)
    }

    /// Moves the start forward by the days since the last scan. A rolling period then stays covered from one day to
    /// the next, and the cache never holds more days than the longest one asked for.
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
        let longest = calendar.date(byAdding: .day, value: 1 - self.longestClaudeRollingDays, to: today) ?? today
        return max(aged, CostUsageDayRange(since: longest, until: today, calendar: calendar).scanSinceKey)
    }

    private static func claudeRows(_ rows: [ClaudeUsageRow], in range: CostUsageDayRange) -> [ClaudeUsageRow] {
        rows.filter {
            CostUsageDayRange.isInRange(dayKey: $0.dayKey, since: range.scanSinceKey, until: range.scanUntilKey)
        }
    }
}
