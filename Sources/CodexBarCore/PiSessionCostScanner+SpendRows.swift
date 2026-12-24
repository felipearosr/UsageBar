import Foundation

// Spend Buckets need each Pi message's UTC hour. Upstream's Pi cache keys usage by local day, so hours can't be
// derived from it afterwards. Instead, its file list tells the Spend Ledger which session files changed, and
// those are read in full through `parsePiSessionFile` with a row observer.

extension PiSessionCostScanner {
    /// Records the rows of Pi sessions that ran against `provider`, for the hours from `since` on.
    static func recordSpend(
        in ledger: SpendLedger,
        provider: UsageProvider,
        since: Date,
        until: Date,
        now: Date = Date(),
        options: Options = Options(),
        checkCancellation: CostUsageScanner.CancellationCheck?) throws
    {
        // The daily report refreshes and saves upstream's cache, whose file list is read here.
        _ = try self.loadDailyReportResultCancellable(
            provider: provider,
            since: since,
            until: until,
            now: now,
            options: options,
            checkCancellation: checkCancellation)
        let files = PiSessionCostCacheIO.load(cacheRoot: options.cacheRoot).files
        let pricingContext = self.pricingContext(now: now, cacheRoot: options.cacheRoot)
        let logs = files.sorted { $0.key < $1.key }.map { path, file in
            SpendLedgerLog(
                path: path,
                fileIdentity: file.fileIdentity,
                mtimeUnixMs: file.mtimeUnixMs,
                size: file.size,
                pricingKey: pricingContext.pricingKey)
        }
        let range = CostUsageScanner.CostUsageDayRange(since: since, until: until, calendar: options.calendar)
        // No upper bound: the ledger then only has to remember from when on it has read a file.
        let openRange = range.retainingScanWindow(since: range.scanSinceKey, until: "9999-12-31")

        // The former hour cache holds both providers and is removed below, so both take their rows from it.
        let formerCache = PiSpendHourCache.load(cacheRoot: options.cacheRoot)
        let formerFiles = formerCache.flatMap {
            $0.covers(range, pricingKey: pricingContext.pricingKey) ? $0.files : nil
        } ?? [:]
        // Provider-specific by design: Pi sessions fold only into the Codex and Claude local-log buckets.
        for target in formerCache == nil ? [provider] : [.codex, .claude] {
            try ledger.record(logs: logs, provider: target, since: since) { log in
                if let former = formerFiles[log.path], former.matches(log) {
                    return former.rows(sessionID: files[log.path]?.sessionID)
                }
                try checkCancellation?()
                return try self.spendRows(
                    log: log,
                    range: openRange,
                    pricingContext: pricingContext,
                    checkCancellation: checkCancellation)
            }
        }
        PiSpendHourCache.remove(cacheRoot: options.cacheRoot)
    }

    private static let endOfYear9999 = Date(timeIntervalSince1970: 253_402_300_800)

    /// Every row of one session file, or `nil` when it can't be read completely.
    private static func spendRows(
        log: SpendLedgerLog,
        range: CostUsageScanner.CostUsageDayRange,
        pricingContext: ModelsDevPricingContext,
        checkCancellation: CostUsageScanner.CancellationCheck?) throws -> [CostUsageObservedRow]?
    {
        var rows: [CostUsageObservedRow] = []
        let parsed = try self.parsePiSessionFile(
            fileURL: URL(fileURLWithPath: log.path),
            range: range,
            pricingContext: pricingContext,
            checkCancellation: checkCancellation,
            rowObserver: CostUsageRowObserver { row in
                // `range` compares day keys as text, so it lets years past 9999 through.
                if row.timestamp < Self.endOfYear9999 { rows.append(row) }
            })
        guard parsed.isComplete else { return nil }
        return self.identified(rows, sessionID: parsed.sessionID)
    }

    /// An entry id is unique within its session, which forked files share. In a file without a session id every
    /// row counts, as in the daily report.
    fileprivate static func identified(
        _ rows: [CostUsageObservedRow],
        sessionID: String?) -> [CostUsageObservedRow]
    {
        rows.map { row in
            var row = row
            row.entryID = if let sessionID, let entryID = row.entryID {
                "pi:\(sessionID.utf8.count):\(sessionID):\(entryID)"
            } else {
                nil
            }
            return row
        }
    }
}

// MARK: - Former hour cache

/// The fork's UTC-hour cache from before the Spend Ledger held Pi rows. It is read once, so upgrading doesn't
/// parse every session file again, and then removed.
private struct PiSpendHourCache: Decodable {
    struct File: Decodable {
        var fileIdentity: String?
        var mtimeUnixMs: Int64
        var size: Int64
        /// Provider → UTC epoch hour → model.
        var contributions: [String: [String: [String: PiPackedUsage]]]
        /// The part of `contributions` from entries without an id.
        var unkeyedContributions: [String: [String: [String: PiPackedUsage]]]
        var entryUsages: [String: Entry]
    }

    struct Entry: Decodable {
        var providerRawValue: String
        var hourKey: String
        var modelName: String
        var usage: PiPackedUsage
    }

    var version: Int
    var timeZoneIdentifier: String?
    var pricingKey: String?
    var scanSinceKey: String?
    var scanUntilKey: String?
    var files: [String: File]

    private static func fileURL(cacheRoot: URL?) -> URL {
        PiSessionCostCacheIO.cacheFileURL(cacheRoot: cacheRoot)
            .deletingLastPathComponent()
            .appendingPathComponent("pi-spend-hours-v1.json", isDirectory: false)
    }

    static func load(cacheRoot: URL?) -> Self? {
        guard let data = try? Data(contentsOf: self.fileURL(cacheRoot: cacheRoot)),
              let cache = try? JSONDecoder().decode(Self.self, from: data),
              cache.version == 1
        else { return nil }
        return cache
    }

    static func remove(cacheRoot: URL?) {
        try? FileManager.default.removeItem(at: self.fileURL(cacheRoot: cacheRoot))
    }

    func covers(_ range: CostUsageScanner.CostUsageDayRange, pricingKey: String) -> Bool {
        guard let since = self.scanSinceKey, let until = self.scanUntilKey else { return false }
        return self.timeZoneIdentifier == range.calendar.timeZone.identifier && self.pricingKey == pricingKey
            && since <= range.scanSinceKey && until >= range.scanUntilKey
    }
}

extension PiSpendHourCache.File {
    fileprivate func matches(_ log: SpendLedgerLog) -> Bool {
        self.fileIdentity == log.fileIdentity && self.mtimeUnixMs == log.mtimeUnixMs && self.size == log.size
    }

    /// The file's usage as rows: one per entry with an id, one per hour and model for everything else.
    fileprivate func rows(sessionID: String?) -> [CostUsageObservedRow] {
        var rows: [CostUsageObservedRow] = []
        let observer = CostUsageRowObserver { rows.append($0) }
        func observe(provider: String, hour: String, model: String, usage: PiPackedUsage, entryID: String?) {
            guard let provider = UsageProvider(rawValue: provider), let epochHour = Int64(hour) else { return }
            observer.observePi(
                provider: provider,
                model: model,
                timestamp: CostUsageSpendBucket.hourStart(epochHour: epochHour),
                usage: usage,
                entryID: entryID)
        }
        for (provider, hours) in sessionID == nil ? self.contributions : self.unkeyedContributions {
            for (hour, models) in hours {
                for (model, usage) in models {
                    observe(provider: provider, hour: hour, model: model, usage: usage, entryID: nil)
                }
            }
        }
        if sessionID != nil {
            for (entryID, entry) in self.entryUsages.sorted(by: { $0.key < $1.key }) {
                observe(
                    provider: entry.providerRawValue,
                    hour: entry.hourKey,
                    model: entry.modelName,
                    usage: entry.usage,
                    entryID: entryID)
            }
        }
        return PiSessionCostScanner.identified(rows, sessionID: sessionID)
    }
}
