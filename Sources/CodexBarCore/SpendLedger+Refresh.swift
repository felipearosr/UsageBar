import Crypto
import Foundation

extension SpendLedger {
    /// Brings the ledger up to date with every local-log row `provider` has in the hours starting in
    /// `since..<until`: its own session logs plus the Pi sessions that ran against it. Older hours are forgotten.
    /// Account Billing sources never feed this path.
    func refresh(
        provider: UsageProvider,
        since: Date,
        until: Date,
        now: Date = Date(),
        scannerOptions: CostUsageScanner.Options = CostUsageScanner.Options(),
        piOptions: PiSessionCostScanner.Options = PiSessionCostScanner.Options(),
        checkCancellation: CostUsageScanner.CancellationCheck? = nil) throws
    {
        // Provider-specific by design: only the Codex and Claude local logs have Spend Buckets.
        guard provider == .codex || provider == .claude, since < until else { return }
        var piOptions = piOptions
        if piOptions.cacheRoot == nil {
            piOptions.cacheRoot = scannerOptions.cacheRoot
        }
        self.forget(provider: provider, before: since)
        // Taken before the scan, so a log that grows during it is read again next time.
        // Provider-specific by design: only Claude's rows depend on nothing but its log files, the prices and the
        // options. Codex also reads a trace database and catches up on large logs over several scans.
        let fingerprint = provider == .claude
            ? try CostUsageScanner.claudeSpendFingerprint(
                now: now,
                options: scannerOptions,
                checkCancellation: checkCancellation)
            : nil
        let isCurrent = fingerprint.map {
            self.isCurrent(provider: provider, since: since, until: until, fingerprint: $0)
        } ?? false
        if !isCurrent {
            // Both sources hold every row of the window, so the ledger can drop what is no longer there.
            let rows = try CostUsageScanner.spendRows(
                provider: provider,
                window: since..<until,
                now: now,
                options: scannerOptions,
                checkCancellation: checkCancellation)
            self.record(rows, provider: provider, since: since, until: until, fingerprint: fingerprint)
        }
        try PiSessionCostScanner.recordSpend(
            in: self,
            provider: provider,
            since: since,
            until: until,
            now: now,
            options: piOptions,
            checkCancellation: checkCancellation)
    }
}

extension CostUsageScanner {
    /// The rows the daily report prices while it refreshes the scanner's cache. A report that comes from
    /// somewhere else (Claude's memo, or Codex's previous report during a catch-up) prices none, and then the rows
    /// are priced from the cache. That is also how a ledger that is new to an existing cache gets its rows without
    /// parsing the logs again.
    fileprivate static func spendRows(
        provider: UsageProvider,
        window: Range<Date>,
        now: Date,
        options: Options,
        checkCancellation: CancellationCheck?) throws -> [CostUsageObservedRow]
    {
        var rows: [CostUsageObservedRow] = []
        var options = options
        options.rowObserver = CostUsageRowObserver { rows.append($0) }
        // Provider-specific by design: without a report memo, a Claude scan inside the minimum interval would
        // answer from a cache that misses the newest log lines, and the fingerprint would then vouch for it.
        if provider == .claude {
            options.claudeCacheContext = .spendLedger
            options.refreshMinIntervalSeconds = 0
        }
        _ = try self.loadDailyReportCancellable(
            provider: provider,
            since: window.lowerBound,
            until: window.upperBound,
            now: now,
            options: options,
            checkCancellation: checkCancellation)
        guard rows.isEmpty else { return rows }
        let range = CostUsageDayRange(
            since: window.lowerBound,
            until: window.upperBound,
            calendar: options.calendar)
        // Provider-specific by design: each provider's rows come from its own scanner cache.
        if provider == .codex {
            return self.cachedCodexSpendRows(range: range, options: options)
        }
        if let cached = self.cachedClaudeSpendRows(range: range, now: now, options: options) {
            return cached
        }
        // The memo can outlive the cache it was built from, for example when an upgrade changes the cache's version.
        // No rows would then read as no Spend, so the logs are read again.
        options.forceRescan = true
        _ = try self.loadDailyReportCancellable(
            provider: provider,
            since: window.lowerBound,
            until: window.upperBound,
            now: now,
            options: options,
            checkCancellation: checkCancellation)
        return rows
    }

    /// Changes whenever a Claude row's Spend could: with the log files, the prices, the options that pick rows, or
    /// the program that reads them.
    fileprivate static func claudeSpendFingerprint(
        now: Date,
        options: Options,
        checkCancellation: CancellationCheck?) throws -> String
    {
        let inventory = try self.inventoryClaudeRoots(
            self.defaultClaudeProjectsRoots(options: options),
            checkCancellation: checkCancellation)
        var hash = SHA256()
        func add(_ part: String) {
            // The length keeps two lists of parts from reading the same.
            hash.update(data: Data("\(part.utf8.count):\(part)".utf8))
        }
        // The Pi scanner's key covers Claude's prices too: built in, from models.dev and custom.
        add(PiSessionCostScanner.pricingContext(now: now, cacheRoot: options.cacheRoot).pricingKey)
        // Any new build reads the logs' rows once more, so a fix to how they are parsed or observed reaches the
        // ledger without a version number that someone has to remember to raise.
        let program = Bundle.main.executableURL.flatMap { CostUsageClaudeFileStamp.read(at: $0) }
        add(program.map(self.fingerprintPart) ?? "")
        add("\(options.claudeLogProviderFilter)")
        add(options.calendar.timeZone.identifier)
        for (path, stamp) in inventory.stamps.sorted(by: { $0.key < $1.key }) {
            add(path)
            add(self.fingerprintPart(stamp))
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private static func fingerprintPart(_ stamp: CostUsageClaudeFileStamp) -> String {
        "\(stamp.fileID) \(stamp.size) \(stamp.modifiedSeconds).\(stamp.modifiedNanoseconds)"
    }

    /// Prices the cached Codex rows of `range` again, by the same rules as the daily report.
    fileprivate static func cachedCodexSpendRows(
        range: CostUsageDayRange,
        options: Options) -> [CostUsageObservedRow]
    {
        let view = CostUsageStore(cacheRoot: options.cacheRoot)
            .syncLoadCodexReadView(calendar: range.calendar, purpose: .report)
            .scoped(to: self.codexSessionsRoots(options: options))
        var rows: [CostUsageObservedRow] = []
        _ = view.dailyReport(
            range: range,
            cacheRoot: options.cacheRoot,
            rowObserver: CostUsageRowObserver { rows.append($0) })
        return rows
    }

    /// Prices the cached Claude rows of `range` again, by the same rules as the daily report. `nil` when no cache can
    /// be used: there is none, or it has another version or time zone.
    fileprivate static func cachedClaudeSpendRows(
        range: CostUsageDayRange,
        now: Date,
        options: Options) -> [CostUsageObservedRow]?
    {
        // Provider-specific by design: the Claude transcript cache is the only source of Claude rows.
        let cache = CostUsageClaudeCacheIO.load(
            provider: .claude,
            cacheRoot: options.cacheRoot,
            reportContext: .spendLedger,
            calendar: range.calendar).usage
        guard cache.lastScanUnixMs != 0 else { return nil }
        var rows: [CostUsageObservedRow] = []
        _ = self.buildClaudeReportFromCache(
            cache: self.claudeCache(cache, in: range),
            range: range,
            now: now,
            modelsDevCacheRoot: options.cacheRoot,
            rowObserver: CostUsageRowObserver { rows.append($0) })
        return rows
    }
}
