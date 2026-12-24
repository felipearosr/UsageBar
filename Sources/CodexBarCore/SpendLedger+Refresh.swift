import Foundation

extension SpendLedger {
    /// Records every local-log row `provider` has in the hours starting in `since..<until`: its own session logs
    /// plus the Pi sessions that ran against it. Account Billing sources never feed this path.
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
        guard provider == .codex || provider == .claude else { return }
        var piOptions = piOptions
        if piOptions.cacheRoot == nil {
            piOptions.cacheRoot = scannerOptions.cacheRoot
        }
        // The daily report refreshes and saves the scanner's cache; the same rows are then read back from it.
        _ = try CostUsageScanner.loadDailyReportCancellable(
            provider: provider,
            since: since,
            until: until,
            now: now,
            options: scannerOptions,
            checkCancellation: checkCancellation)
        let range = CostUsageScanner.CostUsageDayRange(since: since, until: until, calendar: scannerOptions.calendar)
        // Provider-specific by design: each provider's rows come from its own scanner cache.
        let rows = provider == .codex
            ? CostUsageScanner.cachedCodexSpendRows(range: range, options: scannerOptions)
            : CostUsageScanner.cachedClaudeSpendRows(range: range, now: now, options: scannerOptions)
        // Both read every cached row of the window, so the ledger can drop what is no longer there.
        self.record(rows, provider: provider, since: since, until: until)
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

    /// Prices every cached Claude row again, whatever its day, by the same rules as the daily report.
    fileprivate static func cachedClaudeSpendRows(
        range: CostUsageDayRange,
        now: Date,
        options: Options) -> [CostUsageObservedRow]
    {
        // Provider-specific by design: the Claude transcript cache is the only source of Claude rows.
        let cache = CostUsageClaudeCacheIO.load(
            provider: .claude,
            cacheRoot: options.cacheRoot,
            reportContext: .regular,
            calendar: range.calendar).usage
        var rows: [CostUsageObservedRow] = []
        _ = self.buildClaudeReportFromCache(
            cache: cache,
            range: range,
            now: now,
            modelsDevCacheRoot: options.cacheRoot,
            rowObserver: CostUsageRowObserver { rows.append($0) })
        return rows
    }
}
