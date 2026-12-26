import Foundation

/// Remembers every priced usage row it was given and answers with UTC-hour Spend Buckets.
///
/// Each row is kept under its identity, so reading the same log entry again replaces its earlier
/// contribution instead of adding to it. Rows come either from a provider's own scanner cache or from single
/// log files (Pi sessions), and the ledger remembers which file each of those came from. One JSON file per
/// provider lives beside the scanner caches. It is only a cache: a file that can't be used is dropped and the
/// next record rebuilds it. `refresh` keeps no rows older than the window it was asked for, because each push reads
/// and may rewrite the whole file.
final class SpendLedger {
    private let cacheRoot: URL?
    private var spendByProvider: [UsageProvider: ProviderSpend] = [:]

    init(cacheRoot: URL? = nil) {
        self.cacheRoot = cacheRoot
    }

    // MARK: - Recording

    /// Adds `rows`, replacing the earlier contribution of any row the ledger already holds. A row without an
    /// `entryID` can't be recognised again, so it always counts as a new one.
    func record(_ rows: [CostUsageObservedRow]) {
        for (provider, providerRows) in Dictionary(grouping: rows, by: \.provider) {
            let spend = self.spend(for: provider)
            spend.upsert(providerRows)
            self.saveIfNeeded(spend)
        }
    }

    /// Records a complete read of the provider's own scanner cache for the hours starting in `since..<until`:
    /// whatever the ledger holds from it for those hours that `rows` no longer contains is dropped, so a deleted
    /// log leaves no stale Spend. Rows of other providers or outside the window are ignored. `fingerprint` stands
    /// for everything the rows depend on, for `isCurrent`.
    func record(
        _ rows: [CostUsageObservedRow],
        provider: UsageProvider,
        since: Date,
        until: Date,
        fingerprint: String? = nil)
    {
        let spend = self.spend(for: provider)
        spend.replace(
            with: rows.filter {
                let hourStart = CostUsageSpendBucket.hourStart(of: $0.timestamp)
                return $0.provider == provider && hourStart >= since && hourStart < until
            },
            since: since,
            until: until)
        spend.lastRead = fingerprint.map { SpendLedgerRead(fingerprint: $0, since: since, until: until) }
        self.saveIfNeeded(spend)
    }

    /// Whether the last complete read of the provider's scanner cache covered `since..<until` and had the same
    /// `fingerprint`, so that reading it again would change nothing.
    func isCurrent(provider: UsageProvider, since: Date, until: Date, fingerprint: String) -> Bool {
        guard let read = self.spend(for: provider).lastRead else { return false }
        return read.fingerprint == fingerprint && read.since <= since && read.until >= until
    }

    /// Drops every row in an hour before `since`. Asking for those hours again takes a new read. The next record
    /// saves the change.
    func forget(provider: UsageProvider, before since: Date) {
        self.spend(for: provider).forget(before: since)
    }

    /// Brings the rows of single log files in line with `logs`, the complete list of files as they are now, for
    /// the hours from `since` on. `read` is called only for a file that changed since it was recorded, and
    /// returns all its rows from `since` on; after `nil` (the file can't be read completely) the ledger keeps
    /// what it has and asks again next time. A file missing from `logs` loses its rows.
    ///
    /// Files can repeat each other's rows (a forked session): an identity held by several counts once.
    func record(
        logs: [SpendLedgerLog],
        provider: UsageProvider,
        since: Date,
        read: (SpendLedgerLog) throws -> [CostUsageObservedRow]?) rethrows
    {
        let spend = self.spend(for: provider)
        for log in logs where !spend.isCurrent(log, since: since) {
            guard let rows = try read(log) else { continue }
            spend.replace(
                log: log,
                with: rows.filter {
                    $0.provider == provider && CostUsageSpendBucket.hourStart(of: $0.timestamp) >= since
                },
                since: since)
        }
        spend.dropLogs(except: Set(logs.map(\.path)), since: since)
        self.saveIfNeeded(spend)
    }

    // MARK: - Reading

    /// Buckets whose hour starts in `since..<until`, sorted by hour, then model.
    func buckets(provider: UsageProvider, since: Date, until: Date) -> [CostUsageSpendBucket] {
        let spend = self.spend(for: provider)
        return spend.cellKeys(since: since, until: until).sorted().compactMap { spend.totals(for: $0) }
    }

    // MARK: - Cache file

    static func cacheFileURL(provider: UsageProvider, cacheRoot: URL? = nil) -> URL {
        PiSessionCostCacheIO.cacheFileURL(cacheRoot: cacheRoot)
            .deletingLastPathComponent()
            .appendingPathComponent("spend-ledger-\(provider.rawValue).json", isDirectory: false)
    }

    private func spend(for provider: UsageProvider) -> ProviderSpend {
        if let loaded = self.spendByProvider[provider] { return loaded }
        let spend = ProviderSpend(provider: provider)
        let url = Self.cacheFileURL(provider: provider, cacheRoot: self.cacheRoot)
        if let data = try? Data(contentsOf: url),
           let file = try? JSONDecoder().decode(SpendLedgerFile.self, from: data),
           file.version == SpendLedgerFile.currentVersion,
           file.provider == provider.rawValue
        {
            spend.restore(file)
        }
        self.spendByProvider[provider] = spend
        return spend
    }

    /// Writes only when something changed. After a failed write the rows stay in memory and the next record
    /// tries again.
    private func saveIfNeeded(_ spend: ProviderSpend) {
        guard spend.hasUnsavedChanges else { return }
        let url = Self.cacheFileURL(provider: spend.provider, cacheRoot: self.cacheRoot)
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(spend.file()) else { return }
        // Write at the final path: FileManager replacement can lose the destination on Linux.
        guard (try? data.write(to: url, options: [.atomic])) != nil else { return }
        spend.hasUnsavedChanges = false
    }
}

/// One log file as it was when its rows were read. While all of it stays the same, those rows are current.
struct SpendLedgerLog: Codable, Equatable {
    let path: String
    let fileIdentity: String?
    let mtimeUnixMs: Int64
    let size: Int64
    /// The prices the rows were read with.
    let pricingKey: String
}

/// One complete read of a provider's scanner cache.
private struct SpendLedgerRead: Codable, Equatable {
    /// Stands for the logs, prices and settings the rows came from.
    let fingerprint: String
    var since: Date
    let until: Date
}

// MARK: - Row rules

extension SpendLedger {
    /// A token count from a log that stores a field it omitted as 0: 0 is reported as absent.
    static func reported(_ count: Int) -> Int? {
        count > 0 ? count : nil
    }
}

extension CostUsageSpendBucket {
    /// What an observed row contributes to its UTC hour.
    fileprivate init(observed row: CostUsageObservedRow) {
        self.init(
            hourStart: Self.hourStart(of: row.timestamp),
            provider: row.provider,
            model: row.model,
            costUSD: row.costUSD,
            inputTokens: row.inputTokens,
            outputTokens: row.outputTokens,
            cacheReadTokens: row.cacheReadTokens,
            cacheCreationTokens: row.cacheCreationTokens,
            totalTokens: row.totalTokens,
            requests: row.requests,
            unpricedRequests: row.unpricedRequests ?? (row.costUSD == nil ? max(1, row.requests ?? 1) : 0))
    }

    /// Adds `other` into `self`. Counts and cost add where either side reports them.
    fileprivate mutating func absorb(_ other: CostUsageSpendBucket) {
        func sum(_ lhs: Int, _ rhs: Int) -> Int {
            // Counts come from log files, so a nonsense one must not trap.
            let result = lhs.addingReportingOverflow(rhs)
            return result.overflow ? .max : result.partialValue
        }
        func add(_ lhs: Int?, _ rhs: Int?) -> Int? {
            guard let lhs, let rhs else { return lhs ?? rhs }
            return sum(lhs, rhs)
        }
        self.inputTokens = add(self.inputTokens, other.inputTokens)
        self.outputTokens = add(self.outputTokens, other.outputTokens)
        self.cacheReadTokens = add(self.cacheReadTokens, other.cacheReadTokens)
        self.cacheCreationTokens = add(self.cacheCreationTokens, other.cacheCreationTokens)
        self.totalTokens = add(self.totalTokens, other.totalTokens)
        self.requests = add(self.requests, other.requests)
        self.unpricedRequests = sum(self.unpricedRequests, other.unpricedRequests)
        self.costUSD = if let lhs = self.costUSD, let rhs = other.costUSD {
            lhs + rhs
        } else {
            self.costUSD ?? other.costUSD
        }
    }
}

// MARK: - One provider's rows

/// One provider's rows, grouped into hour × model cells.
private final class ProviderSpend {
    struct Row {
        /// Path of the log file the row was read from; `nil` for the provider's own scanner cache.
        let log: String?
        let amounts: SpendLedgerAmounts
    }

    struct Cell {
        /// Rows by sequence number. Sequence order is recording order, which keeps `Double` sums reproducible.
        var rows: [Int: Row] = [:]
        /// `nil` after a row changed, until the next read or save adds the rows up again.
        var totals: CostUsageSpendBucket?

        var sequences: [Int] {
            self.rows.keys.sorted()
        }
    }

    struct Location {
        let cell: CostUsageSpendBucket.Key
        let sequence: Int
        let log: String?
    }

    struct HeldLog {
        /// The file's state when it was read, and the first hour that read covered. `nil` once the file is gone;
        /// rows older than the window it disappeared from stay.
        var read: (log: SpendLedgerLog, since: Date)?
        /// The cell of each of the file's rows, by sequence number.
        var cells: [Int: CostUsageSpendBucket.Key] = [:]
    }

    let provider: UsageProvider
    var hasUnsavedChanges = false
    /// `nil` when it isn't known what the scanner cache's rows depend on.
    var lastRead: SpendLedgerRead? {
        didSet {
            if self.lastRead != oldValue { self.hasUnsavedChanges = true }
        }
    }

    private var cells: [CostUsageSpendBucket.Key: Cell] = [:]
    /// Every row with this identity: at most one from the scanner cache and one per log file.
    private var locations: [String: [Location]] = [:]
    private var logs: [String: HeldLog] = [:]
    private var nextSequence = 0

    init(provider: UsageProvider) {
        self.provider = provider
    }

    // MARK: Reading

    func cellKeys(since: Date, until: Date) -> [CostUsageSpendBucket.Key] {
        self.cells.keys.filter { $0.hourStart >= since && $0.hourStart < until }
    }

    /// `nil` when the cell is empty or holds only copies that count in another cell.
    func totals(for key: CostUsageSpendBucket.Key) -> CostUsageSpendBucket? {
        guard let cell = self.cells[key] else { return nil }
        if let totals = cell.totals { return totals }
        var totals: CostUsageSpendBucket?
        for sequence in cell.sequences {
            guard let row = cell.rows[sequence], self.counts(row, sequence: sequence) else { continue }
            let bucket = row.amounts.bucket(provider: self.provider, key: key)
            if totals == nil {
                totals = bucket
            } else {
                totals?.absorb(bucket)
            }
        }
        self.cells[key]?.totals = totals
        return totals
    }

    /// Of the copies of one identity only the one from the first path counts.
    private func counts(_ row: Row, sequence: Int) -> Bool {
        guard let identity = row.amounts.identity, let copies = self.locations[identity], copies.count > 1
        else { return true }
        return copies.min { ($0.log ?? "") < ($1.log ?? "") }?.sequence == sequence
    }

    // MARK: Recording

    func upsert(_ rows: [CostUsageObservedRow]) {
        for row in Self.lastCopies(rows) {
            self.upsert(row, log: nil)
        }
    }

    /// Makes the scanner cache's rows in the window exactly `rows`, which must all lie inside it.
    func replace(with rows: [CostUsageObservedRow], since: Date, until: Date) {
        let held = self.cellKeys(since: since, until: until).flatMap { key in
            (self.cells[key]?.rows ?? [:]).filter { $0.value.log == nil }
                .map { Location(cell: key, sequence: $0.key, log: nil) }
        }
        self.replace(held, with: rows, log: nil)
    }

    func isCurrent(_ log: SpendLedgerLog, since: Date) -> Bool {
        guard let read = self.logs[log.path]?.read else { return false }
        return read.log == log && read.since <= since
    }

    /// Makes the file's rows from `since` on exactly `rows`, none of which may be older.
    func replace(log: SpendLedgerLog, with rows: [CostUsageObservedRow], since: Date) {
        self.replace(self.locations(log: log.path, since: since), with: rows, log: log.path)
        self.logs[log.path, default: HeldLog()].read = (log, since)
        self.hasUnsavedChanges = true
    }

    func dropLogs(except paths: Set<String>, since: Date) {
        for (path, held) in self.logs where !paths.contains(path) {
            self.locations(log: path, since: since).forEach(self.remove)
            if self.logs[path]?.cells.isEmpty == true {
                self.logs[path] = nil
            } else {
                self.logs[path]?.read = nil
            }
            if held.read != nil {
                self.hasUnsavedChanges = true
            }
        }
    }

    func forget(before since: Date) {
        for (key, cell) in self.cells where key.hourStart < since {
            for (sequence, row) in cell.rows {
                self.remove(Location(cell: key, sequence: sequence, log: row.log))
            }
        }
        if let read = self.lastRead, read.since < since {
            self.lastRead?.since = since
        }
        for (path, held) in self.logs {
            if let read = held.read, read.since < since {
                self.logs[path]?.read = (read.log, since)
                self.hasUnsavedChanges = true
            } else if held.read == nil, self.logs[path]?.cells.isEmpty == true {
                self.logs[path] = nil
                self.hasUnsavedChanges = true
            }
        }
    }

    private func locations(log path: String, since: Date) -> [Location] {
        (self.logs[path]?.cells ?? [:]).filter { $0.value.hourStart >= since }
            .map { Location(cell: $0.value, sequence: $0.key, log: path) }
    }

    /// Replaces the `held` rows, all from `log`, with `rows`. Rows that did not change keep their place.
    private func replace(_ held: [Location], with rows: [CostUsageObservedRow], log: String?) {
        let rows = Self.lastCopies(rows)
        let identities = Set(rows.compactMap(\.entryID))
        // Rows without an identity can only be compared as a group: a cell's group stays when it is the same.
        var unidentified = Dictionary(
            grouping: rows.filter { $0.entryID == nil }.map(CostUsageSpendBucket.init(observed:)),
            by: \.key)
        var stale: [Location] = []
        for (key, locations) in Dictionary(grouping: held, by: \.cell) {
            guard let cell = self.cells[key] else { continue }
            var heldUnidentified: [Location] = []
            for location in locations.sorted(by: { $0.sequence < $1.sequence }) {
                if let identity = cell.rows[location.sequence]?.amounts.identity {
                    if !identities.contains(identity) { stale.append(location) }
                } else {
                    heldUnidentified.append(location)
                }
            }
            let heldBuckets = heldUnidentified.compactMap {
                cell.rows[$0.sequence]?.amounts.bucket(provider: self.provider, key: key)
            }
            if heldBuckets == unidentified[key] ?? [] {
                unidentified[key] = nil
            } else {
                stale += heldUnidentified
            }
        }
        stale.forEach(self.remove)
        for row in rows
            where row.entryID != nil || unidentified[CostUsageSpendBucket(observed: row).key] != nil
        {
            self.upsert(row, log: log)
        }
    }

    /// A repeated identity counts once and its last copy wins.
    private static func lastCopies(_ rows: [CostUsageObservedRow]) -> [CostUsageObservedRow] {
        var positions: [String: Int] = [:]
        var result: [CostUsageObservedRow] = []
        for row in rows {
            if let identity = row.entryID {
                if let position = positions[identity] {
                    result[position] = row
                    continue
                }
                positions[identity] = result.count
            }
            result.append(row)
        }
        return result
    }

    private func upsert(_ row: CostUsageObservedRow, log: String?) {
        let bucket = CostUsageSpendBucket(observed: row)
        let amounts = SpendLedgerAmounts(identity: row.entryID, bucket: bucket)
        if let identity = row.entryID, let held = self.locations[identity]?.first(where: { $0.log == log }) {
            if held.cell == bucket.key {
                guard self.cells[held.cell]?.rows[held.sequence]?.amounts != amounts else { return }
                self.cells[held.cell]?.rows[held.sequence] = Row(log: log, amounts: amounts)
                self.cells[held.cell]?.totals = nil
                self.hasUnsavedChanges = true
                return
            }
            self.remove(held)
        }
        self.append(Row(log: log, amounts: amounts), to: bucket.key)
        self.hasUnsavedChanges = true
    }

    private func append(_ row: Row, to key: CostUsageSpendBucket.Key) {
        let sequence = self.nextSequence
        self.nextSequence += 1
        self.cells[key, default: Cell()].rows[sequence] = row
        self.cells[key]?.totals = nil
        if let log = row.log {
            self.logs[log, default: HeldLog()].cells[sequence] = key
        }
        if let identity = row.amounts.identity {
            self.forgetTotals(ofCopies: identity)
            self.locations[identity, default: []].append(Location(cell: key, sequence: sequence, log: row.log))
        }
    }

    private func remove(_ location: Location) {
        guard let row = self.cells[location.cell]?.rows.removeValue(forKey: location.sequence) else { return }
        if self.cells[location.cell]?.rows.isEmpty == true {
            self.cells[location.cell] = nil
        } else {
            self.cells[location.cell]?.totals = nil
        }
        if let log = row.log {
            self.logs[log]?.cells[location.sequence] = nil
        }
        if let identity = row.amounts.identity {
            self.locations[identity]?.removeAll { $0.sequence == location.sequence }
            if self.locations[identity]?.isEmpty == true {
                self.locations[identity] = nil
            }
            self.forgetTotals(ofCopies: identity)
        }
        self.hasUnsavedChanges = true
    }

    /// Adding or removing a copy can change which one counts.
    private func forgetTotals(ofCopies identity: String) {
        for copy in self.locations[identity] ?? [] {
            self.cells[copy.cell]?.totals = nil
        }
    }

    // MARK: Cache content

    func restore(_ file: SpendLedgerFile) {
        self.lastRead = file.lastRead
        for log in file.logs {
            var held = HeldLog()
            if let read = log.read, let since = log.since {
                held.read = (read, since)
            }
            self.logs[log.path] = held
        }
        var totals: [CostUsageSpendBucket.Key: CostUsageSpendBucket] = [:]
        for (epochHour, models) in file.hours {
            let hourStart = CostUsageSpendBucket.hourStart(epochHour: Int64(epochHour))
            for (model, cell) in models where !cell.rows.isEmpty {
                let key = CostUsageSpendBucket.Key(hourStart: hourStart, model: model)
                for var amounts in cell.rows {
                    let log = amounts.logIndex.flatMap { file.logs.indices.contains($0) ? file.logs[$0].path : nil }
                    amounts.logIndex = nil
                    self.append(Row(log: log, amounts: amounts), to: key)
                }
                totals[key] = cell.totals?.bucket(provider: self.provider, key: key)
            }
        }
        // Last, because appending a copy forgets the totals of the cells its other copies are in.
        for (key, bucket) in totals {
            self.cells[key]?.totals = bucket
        }
        self.hasUnsavedChanges = false
    }

    func file() -> SpendLedgerFile {
        var file = SpendLedgerFile(provider: self.provider.rawValue, lastRead: self.lastRead)
        var logIndexes: [String: Int] = [:]
        for path in self.logs.keys.sorted() {
            guard let held = self.logs[path] else { continue }
            logIndexes[path] = file.logs.count
            file.logs.append(SpendLedgerFile.Log(path: path, read: held.read?.log, since: held.read?.since))
        }
        for key in Array(self.cells.keys) {
            let totals = self.totals(for: key)
            guard let cell = self.cells[key] else { continue }
            let epochHour = Int(CostUsageSpendBucket.epochHour(of: key.hourStart))
            file.hours[epochHour, default: [:]][key.model] = SpendLedgerFile.Cell(
                totals: totals.map { SpendLedgerAmounts(identity: nil, bucket: $0) },
                rows: cell.sequences.compactMap { sequence in
                    guard let row = cell.rows[sequence] else { return nil }
                    var amounts = row.amounts
                    amounts.logIndex = row.log.flatMap { logIndexes[$0] }
                    return amounts
                })
        }
        return file
    }
}

// MARK: - Cache schema

private struct SpendLedgerFile: Codable {
    /// 2: rows can come from log files.
    /// 3: totals add up the priced rows and count the unpriced requests; in version 2 one unpriced row hid the cost.
    static let currentVersion = 3

    struct Cell: Codable {
        /// `nil` when every row is a copy that counts in another cell.
        var totals: SpendLedgerAmounts?
        /// In the order they were first recorded.
        var rows: [SpendLedgerAmounts]
    }

    struct Log: Codable {
        var path: String
        var read: SpendLedgerLog?
        var since: Date?
    }

    var version = Self.currentVersion
    var provider: String
    var lastRead: SpendLedgerRead?
    var logs: [Log] = []
    /// Keyed by `CostUsageSpendBucket.epochHour`, then model. `Int` because `Int64` keys don't encode as a
    /// JSON object.
    var hours: [Int: [String: Cell]] = [:]
}

/// One row's contribution, or a cell's totals, which have no identity. The JSON keys are short because a
/// ledger can hold more than 100k rows.
private struct SpendLedgerAmounts: Codable, Equatable {
    enum CodingKeys: String, CodingKey {
        case identity = "id"
        case costUSD = "c"
        case inputTokens = "i"
        case outputTokens = "o"
        case cacheReadTokens = "r"
        case cacheCreationTokens = "w"
        case totalTokens = "t"
        case requests = "n"
        case unpricedRequests = "u"
        case logIndex = "f"
    }

    let identity: String?
    let costUSD: Double?
    let inputTokens: Int?
    let outputTokens: Int?
    let cacheReadTokens: Int?
    let cacheCreationTokens: Int?
    let totalTokens: Int?
    let requests: Int?
    /// `nil` stands for 0, which most rows have, to keep the file small.
    let unpricedRequests: Int?
    /// In the cache file only: the row's log file, as an index into `SpendLedgerFile.logs`.
    var logIndex: Int?

    init(identity: String?, bucket: CostUsageSpendBucket) {
        self.identity = identity
        self.costUSD = bucket.costUSD
        self.inputTokens = bucket.inputTokens
        self.outputTokens = bucket.outputTokens
        self.cacheReadTokens = bucket.cacheReadTokens
        self.cacheCreationTokens = bucket.cacheCreationTokens
        self.totalTokens = bucket.totalTokens
        self.requests = bucket.requests
        self.unpricedRequests = bucket.unpricedRequests == 0 ? nil : bucket.unpricedRequests
    }

    func bucket(provider: UsageProvider, key: CostUsageSpendBucket.Key) -> CostUsageSpendBucket {
        CostUsageSpendBucket(
            hourStart: key.hourStart,
            provider: provider,
            model: key.model,
            costUSD: self.costUSD,
            inputTokens: self.inputTokens,
            outputTokens: self.outputTokens,
            cacheReadTokens: self.cacheReadTokens,
            cacheCreationTokens: self.cacheCreationTokens,
            totalTokens: self.totalTokens,
            requests: self.requests,
            unpricedRequests: self.unpricedRequests ?? 0)
    }
}
