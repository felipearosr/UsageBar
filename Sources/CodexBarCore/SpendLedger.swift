import Foundation

/// Remembers every priced usage row it was given and answers with UTC-hour Spend Buckets.
///
/// Each row is kept under its identity, so reading the same log entry again replaces its earlier
/// contribution instead of adding to it. One JSON file per provider lives beside the scanner caches. It is
/// only a cache: a file that can't be used is dropped and the next record rebuilds it.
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

    /// Records a complete read of the hours starting in `since..<until`: whatever the ledger holds for those
    /// hours that `rows` no longer contains is dropped, so a deleted log leaves no stale Spend. Rows of other
    /// providers or outside the window are ignored.
    func record(_ rows: [CostUsageObservedRow], provider: UsageProvider, since: Date, until: Date) {
        let spend = self.spend(for: provider)
        spend.replace(
            with: rows.filter {
                let hourStart = CostUsageSpendBucket.hourStart(of: $0.timestamp)
                return $0.provider == provider && hourStart >= since && hourStart < until
            },
            since: since,
            until: until)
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

// MARK: - One provider's rows

/// One provider's rows, grouped into hour × model cells.
private final class ProviderSpend {
    struct Cell {
        /// Rows by sequence number. Sequence order is recording order, which keeps `Double` sums reproducible.
        var rows: [Int: SpendLedgerAmounts] = [:]
        /// `nil` after a row changed, until the next read or save adds the rows up again.
        var totals: CostUsageSpendBucket?

        var sequences: [Int] {
            self.rows.keys.sorted()
        }
    }

    struct Location {
        let cell: CostUsageSpendBucket.Key
        let sequence: Int
    }

    let provider: UsageProvider
    var hasUnsavedChanges = false
    private var cells: [CostUsageSpendBucket.Key: Cell] = [:]
    private var locations: [String: Location] = [:]
    private var nextSequence = 0

    init(provider: UsageProvider) {
        self.provider = provider
    }

    // MARK: Reading

    func cellKeys(since: Date, until: Date) -> [CostUsageSpendBucket.Key] {
        self.cells.keys.filter { $0.hourStart >= since && $0.hourStart < until }
    }

    func totals(for key: CostUsageSpendBucket.Key) -> CostUsageSpendBucket? {
        guard let cell = self.cells[key] else { return nil }
        if let totals = cell.totals { return totals }
        // `merged` owns the count and cost rules; every row here shares one key, so it returns one bucket.
        let rows = cell.sequences.compactMap { cell.rows[$0]?.bucket(provider: self.provider, key: key) }
        let totals = CostUsageSpendBucket.merged(rows).first
        self.cells[key]?.totals = totals
        return totals
    }

    // MARK: Recording

    func upsert(_ rows: [CostUsageObservedRow]) {
        for row in Self.lastCopies(rows) {
            self.upsert(row)
        }
    }

    /// Makes the cells of the window hold exactly `rows`, which must all lie inside it.
    func replace(with rows: [CostUsageObservedRow], since: Date, until: Date) {
        let rows = Self.lastCopies(rows)
        let identities = Set(rows.compactMap(\.entryID))
        // Rows without an identity can only be compared as a group: a cell's group stays when it is the same.
        var unidentified = Dictionary(
            grouping: rows.filter { $0.entryID == nil }.map(CostUsageSpendBucket.init(observed:)),
            by: \.key)
        var stale: [Location] = []
        for key in self.cellKeys(since: since, until: until) {
            guard let cell = self.cells[key] else { continue }
            var heldUnidentified: [Location] = []
            for sequence in cell.sequences {
                let location = Location(cell: key, sequence: sequence)
                if let identity = cell.rows[sequence]?.identity {
                    if !identities.contains(identity) { stale.append(location) }
                } else {
                    heldUnidentified.append(location)
                }
            }
            let held = heldUnidentified.compactMap {
                cell.rows[$0.sequence]?.bucket(provider: self.provider, key: key)
            }
            if held == unidentified[key] ?? [] {
                unidentified[key] = nil
            } else {
                stale += heldUnidentified
            }
        }
        stale.forEach(self.remove)
        for row in rows
            where row.entryID != nil || unidentified[CostUsageSpendBucket(observed: row).key] != nil
        {
            self.upsert(row)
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

    private func upsert(_ row: CostUsageObservedRow) {
        let bucket = CostUsageSpendBucket(observed: row)
        let entry = SpendLedgerAmounts(identity: row.entryID, bucket: bucket)
        if let identity = row.entryID, let held = self.locations[identity] {
            if held.cell == bucket.key {
                guard self.cells[held.cell]?.rows[held.sequence] != entry else { return }
                self.cells[held.cell]?.rows[held.sequence] = entry
                self.cells[held.cell]?.totals = nil
                self.hasUnsavedChanges = true
                return
            }
            self.remove(held)
        }
        self.append(entry, to: bucket.key)
        self.cells[bucket.key]?.totals = nil
        self.hasUnsavedChanges = true
    }

    private func append(_ entry: SpendLedgerAmounts, to key: CostUsageSpendBucket.Key) {
        let sequence = self.nextSequence
        self.nextSequence += 1
        self.cells[key, default: Cell()].rows[sequence] = entry
        if let identity = entry.identity {
            self.locations[identity] = Location(cell: key, sequence: sequence)
        }
    }

    private func remove(_ location: Location) {
        guard let entry = self.cells[location.cell]?.rows.removeValue(forKey: location.sequence) else { return }
        if let identity = entry.identity {
            self.locations[identity] = nil
        }
        if self.cells[location.cell]?.rows.isEmpty == true {
            self.cells[location.cell] = nil
        } else {
            self.cells[location.cell]?.totals = nil
        }
        self.hasUnsavedChanges = true
    }

    // MARK: Cache content

    func restore(_ file: SpendLedgerFile) {
        for (epochHour, models) in file.hours {
            let hourStart = CostUsageSpendBucket.hourStart(epochHour: Int64(epochHour))
            for (model, cell) in models where !cell.rows.isEmpty {
                let key = CostUsageSpendBucket.Key(hourStart: hourStart, model: model)
                for entry in cell.rows {
                    self.append(entry, to: key)
                }
                self.cells[key]?.totals = cell.totals.bucket(provider: self.provider, key: key)
            }
        }
    }

    func file() -> SpendLedgerFile {
        var file = SpendLedgerFile(provider: self.provider.rawValue)
        for key in Array(self.cells.keys) {
            guard let totals = self.totals(for: key), let cell = self.cells[key] else { continue }
            let epochHour = Int(CostUsageSpendBucket.epochHour(of: key.hourStart))
            file.hours[epochHour, default: [:]][key.model] = SpendLedgerFile.Cell(
                totals: SpendLedgerAmounts(identity: nil, bucket: totals),
                rows: cell.sequences.compactMap { cell.rows[$0] })
        }
        return file
    }
}

// MARK: - Cache schema

private struct SpendLedgerFile: Codable {
    static let currentVersion = 1

    struct Cell: Codable {
        var totals: SpendLedgerAmounts
        /// In the order they were first recorded.
        var rows: [SpendLedgerAmounts]
    }

    var version = Self.currentVersion
    var provider: String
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
    }

    let identity: String?
    let costUSD: Double?
    let inputTokens: Int?
    let outputTokens: Int?
    let cacheReadTokens: Int?
    let cacheCreationTokens: Int?
    let totalTokens: Int?
    let requests: Int?

    init(identity: String?, bucket: CostUsageSpendBucket) {
        self.identity = identity
        self.costUSD = bucket.costUSD
        self.inputTokens = bucket.inputTokens
        self.outputTokens = bucket.outputTokens
        self.cacheReadTokens = bucket.cacheReadTokens
        self.cacheCreationTokens = bucket.cacheCreationTokens
        self.totalTokens = bucket.totalTokens
        self.requests = bucket.requests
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
            requests: self.requests)
    }
}
