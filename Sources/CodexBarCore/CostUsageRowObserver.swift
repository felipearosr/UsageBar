import Foundation

/// One usage row as a cost scanner priced it.
///
/// Token counts are `nil` when the log doesn't report the field, never `0`. `costUSD` is `nil` when the
/// scanner couldn't price the row.
struct CostUsageObservedRow: Equatable {
    let provider: UsageProvider
    let model: String
    let timestamp: Date
    var inputTokens: Int?
    var outputTokens: Int?
    var cacheReadTokens: Int?
    var cacheCreationTokens: Int?
    var totalTokens: Int?
    var costUSD: Double?
    var requests: Int?
    /// How many of `requests` have no price. `nil` for a row that is priced as a whole: none when `costUSD` is set,
    /// else all of them, and at least one.
    var unpricedRequests: Int?
    /// Identifies the log entry, so a later read of the same entry can replace this row instead of adding to it.
    /// Codex and Claude: built by their adapters below, unique within one pass and the same on every rescan.
    /// Pi: the entry's own id, which forked session files repeat, or `nil` when the entry has none.
    var entryID: String?
}

/// Receives every usage row a cost scanner prices.
///
/// The Codex, Claude and Pi scanners take an optional `rowObserver` and call it from their pricing loops;
/// everything built from the rows (Spend Buckets) lives outside the scanners. The `observe…` adapters
/// below turn each scanner's own row type into a `CostUsageObservedRow`, so the scanner call sites stay
/// one line each.
///
/// Unchecked because `CostUsageScanner.Options` carries it and is `Sendable`: an observer belongs to one scan, which
/// calls it from one thread.
final class CostUsageRowObserver: @unchecked Sendable {
    private let onRow: (CostUsageObservedRow) -> Void
    /// How often this pass has seen each identity that `numbered` built.
    private var identityCounts: [String: Int] = [:]

    init(_ onRow: @escaping (CostUsageObservedRow) -> Void) {
        self.onRow = onRow
    }

    func observe(_ row: CostUsageObservedRow) {
        self.onRow(row)
    }
}

// MARK: - Scanner adapters

extension CostUsageRowObserver {
    /// A Codex row priced by `addCodexHourly`. `costUSD` is `nil` when any of the row's tokens are unpriced.
    func observeCodex(_ row: CostUsageScanner.CodexUsageRow, timestamp: Date, costUSD: Double?) {
        let cached = min(row.cached, row.input)
        // Codex `input` includes cached tokens; observed rows count them separately. Codex logs have no
        // cache-creation count.
        // Provider-specific by design: this adapter only ever reads Codex scanner rows.
        self.observe(CostUsageObservedRow(
            provider: .codex,
            model: row.model,
            timestamp: timestamp,
            inputTokens: row.input - cached,
            outputTokens: row.output,
            cacheReadTokens: cached,
            cacheCreationTokens: nil,
            totalTokens: row.input + row.output,
            costUSD: costUSD,
            requests: 1,
            entryID: self.codexEntryID(row)))
    }

    /// The row's identity: its timestamp with its response id, or else with its place in the turn. Tokens, cost
    /// and model stay out of it so a repriced row replaces itself. The timestamp keeps a response repeated in
    /// another hour apart, so a read of one hour can't take over the other hour's row.
    ///
    /// Codex rows don't say which session file they came from, and the same event in two files counts twice, so
    /// repeats are numbered. Each pass needs its own observer: that restarts the numbering and gives a rescan
    /// the same identities.
    private func codexEntryID(_ row: CostUsageScanner.CodexUsageRow) -> String {
        let timestamp = row.timestampUnixMs.map(String.init) ?? "-"
        let kind: String
        let base: String
        if let responseID = row.responseID, !responseID.isEmpty {
            kind = "response"
            base = "\(timestamp):\(responseID)"
        } else {
            kind = "event"
            let eventIndex = row.eventIndex.map(String.init) ?? "-"
            base = "\(eventIndex):\(timestamp):\(row.turnID ?? "")"
        }
        return self.numbered(kind, base)
    }

    private func numbered(_ kind: String, _ base: String) -> String {
        let count = (self.identityCounts["\(kind):\(base)"] ?? 0) + 1
        self.identityCounts["\(kind):\(base)"] = count
        // The number goes before the log's own text, so no id in a log can look like a numbered repeat.
        return count == 1 ? "\(kind):\(base)" : "\(kind)#\(count):\(base)"
    }

    /// A Claude cache row repriced by `claudeTemporalPricing`. Rows cached without a timestamp are skipped.
    func observeClaude(_ row: CostUsageScanner.ClaudeUsageRow, costUSD: Double?) {
        guard let timestampUnixMs = row.timestampUnixMs else { return }
        let timestamp = Date(timeIntervalSince1970: Double(timestampUnixMs) / 1000)
        let entryID = self.claudeEntryID(row, timestampUnixMs: timestampUnixMs)
        // An incomplete streaming estimate has no trustworthy counts or cost; it still counts as a request.
        guard row.isIncomplete != true else {
            // Provider-specific by design: this adapter only ever reads Claude transcript cache rows.
            self.observe(CostUsageObservedRow(
                provider: .claude,
                model: row.model,
                timestamp: timestamp,
                requests: 1,
                entryID: entryID))
            return
        }
        let omitted = row.omittedFields ?? []
        func reported(_ value: Int, _ field: CostUsageScanner.ClaudeUsageFields) -> Int? {
            omitted.contains(field) ? nil : value
        }
        // Provider-specific by design: this adapter only ever reads Claude transcript cache rows.
        self.observe(CostUsageObservedRow(
            provider: .claude,
            model: row.model,
            timestamp: timestamp,
            inputTokens: reported(row.input, .input),
            outputTokens: reported(row.output, .output),
            cacheReadTokens: reported(row.cacheRead, .cacheRead),
            cacheCreationTokens: reported(row.cacheCreate, .cacheCreation),
            totalTokens: row.input + row.cacheRead + row.cacheCreate + row.output,
            costUSD: costUSD,
            requests: 1,
            entryID: entryID))
    }

    /// The row's identity: the ids `reconciledClaudeRows` counts a message once by, so a later copy of a
    /// streamed message replaces the earlier one even in another hour. A row without them always counts on its
    /// own there, so here repeats are numbered as for Codex.
    private func claudeEntryID(_ row: CostUsageScanner.ClaudeUsageRow, timestampUnixMs: Int64) -> String {
        func isBlank(_ text: String) -> Bool {
            text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        // The first id's length keeps two pairs of ids from reading the same.
        if let messageID = row.messageId, let requestID = row.requestId {
            return "request:\(messageID.utf8.count):\(messageID):\(requestID)"
        }
        if let messageID = row.messageId, !isBlank(messageID), let sessionID = row.sessionId, !isBlank(sessionID) {
            return "session:\(sessionID.utf8.count):\(sessionID):\(messageID)"
        }
        return self.numbered("row", "\(timestampUnixMs):\(row.sessionId ?? "")")
    }

    /// One Pi assistant message as `parsePiSessionFile` priced it.
    func observePi(provider: UsageProvider, model: String, timestamp: Date, usage: PiPackedUsage, entryID: String?) {
        guard !usage.isZero else { return }
        // One usage can stand for several requests, of which only some were priced. The counts can come from a
        // cache file, so nonsense ones must not trap.
        let unpricedRequests = usage.usageSampleCount.map { max(0, max(0, $0) - max(0, usage.costSampleCount)) }
        self.observe(CostUsageObservedRow(
            provider: provider,
            model: model,
            timestamp: timestamp,
            inputTokens: SpendLedger.reported(usage.inputTokens),
            outputTokens: SpendLedger.reported(usage.outputTokens),
            cacheReadTokens: SpendLedger.reported(usage.cacheReadTokens),
            cacheCreationTokens: SpendLedger.reported(usage.cacheWriteTokens),
            totalTokens: SpendLedger.reported(usage.totalTokens),
            costUSD: usage.costSampleCount > 0 ? Double(usage.costNanos) / PiSessionCostScanner.costScale : nil,
            requests: usage.usageSampleCount,
            unpricedRequests: unpricedRequests,
            entryID: entryID))
    }
}

// MARK: - Claude omitted usage fields

extension CostUsageScanner {
    /// Usage fields a Claude log line left out. Encoded as its raw bitmask so identical rows always persist
    /// identical bytes.
    struct ClaudeUsageFields: OptionSet, Codable, Hashable {
        let rawValue: UInt8

        static let input = Self(rawValue: 1 << 0)
        static let output = Self(rawValue: 1 << 1)
        static let cacheRead = Self(rawValue: 1 << 2)
        static let cacheCreation = Self(rawValue: 1 << 3)
    }

    /// Usage fields missing (or `null`) in a log line's `usage` object; `nil` when every field is present.
    static func claudeOmittedUsageFields(_ usage: ClaudeJSONObject) -> ClaudeUsageFields? {
        let usageKeys: [(String, ClaudeUsageFields)] = [
            ("input_tokens", .input),
            ("output_tokens", .output),
            ("cache_read_input_tokens", .cacheRead),
            ("cache_creation_input_tokens", .cacheCreation),
        ]
        let omitted = ClaudeUsageFields(usageKeys.filter { key, _ in usage[key] == nil || usage[key] is NSNull }
            .map(\.1))
        return omitted.isEmpty ? nil : omitted
    }
}
