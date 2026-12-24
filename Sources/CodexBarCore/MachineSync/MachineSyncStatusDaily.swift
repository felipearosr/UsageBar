import Foundation

// MARK: - Daily breakdown

extension MachineSyncStatus {
    /// One model's Spend on one Reporting Day.
    public struct DailyModel: Encodable, Sendable, Equatable {
        public let modelName: String
        /// `nil` when none of this model's buckets that day was priced.
        public let cost: Double?
        public let totalTokens: Int

        enum CodingKeys: String, CodingKey {
            case modelName
            case cost
            case totalTokens
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(self.modelName, forKey: .modelName)
            // Always present: `null` means unpriced.
            try container.encode(self.cost, forKey: .cost)
            try container.encode(self.totalTokens, forKey: .totalTokens)
        }
    }

    /// One provider's Spend on one Reporting Day, most expensive model first.
    public struct DailyProvider: Encodable, Sendable, Equatable {
        public let provider: String
        public let spend: Spend
        public let modelBreakdowns: [DailyModel]

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: DailyCodingKeys.self)
            try container.encode(self.provider, forKey: .provider)
            try container.encodeSpend(self.spend)
            try container.encode(self.modelBreakdowns, forKey: .modelBreakdowns)
        }
    }

    /// One Reporting Day of a Machine's Spend, shaped like a local cost report's `daily` entry.
    public struct DailyEntry: Encodable, Sendable, Equatable {
        /// Reporting Day, `YYYY-MM-DD`.
        public let date: String
        public let spend: Spend
        /// Ordered by provider ID.
        public let providers: [DailyProvider]

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: DailyCodingKeys.self)
            try container.encode(self.date, forKey: .date)
            try container.encodeSpend(self.spend)
            try container.encode(self.providers, forKey: .providers)
        }
    }

    enum DailyCodingKeys: String, CodingKey {
        case date
        case provider
        case totalCost
        case costIncomplete
        case inputTokens
        case outputTokens
        case cacheReadTokens
        case cacheCreationTokens
        case totalTokens
        case requests
        case providers
        case modelBreakdowns
    }

    /// Sums buckets per Reporting Day, provider, and model for `daily`.
    struct DailyAccumulator {
        private struct Provider {
            var spend = Spend()
            var models: [String: Spend] = [:]
        }

        private struct Day {
            var spend = Spend()
            var providers: [String: Provider] = [:]
        }

        private var days: [String: Day] = [:]

        mutating func add(_ bucket: MachineSyncDayBlob.Bucket, day: String) {
            var entry = self.days[day] ?? Day()
            entry.spend.add(bucket)
            var provider = entry.providers[bucket.provider] ?? Provider()
            provider.spend.add(bucket)
            provider.models[bucket.model, default: Spend()].add(bucket)
            entry.providers[bucket.provider] = provider
            self.days[day] = entry
        }

        /// Entries for the days in `window` that have Spend, in `window` order.
        func entries(in window: [String]) -> [DailyEntry] {
            window.compactMap { date in
                guard let day = self.days[date] else { return nil }
                let providers = day.providers
                    .sorted { $0.key < $1.key }
                    .map { provider, entry in
                        DailyProvider(
                            provider: provider,
                            spend: entry.spend,
                            modelBreakdowns: entry.models
                                .map { DailyModel(
                                    modelName: $0.key,
                                    cost: $0.value.costUSD,
                                    totalTokens: $0.value.totalTokens) }
                                .sorted { ($0.cost ?? -1, $1.modelName) > ($1.cost ?? -1, $0.modelName) })
                    }
                return DailyEntry(date: date, spend: day.spend, providers: providers)
            }
        }
    }
}

extension KeyedEncodingContainer where K == MachineSyncStatus.DailyCodingKeys {
    fileprivate mutating func encodeSpend(_ spend: MachineSyncStatus.Spend) throws {
        // Always present: `null` means nothing was priced.
        try self.encode(spend.costUSD, forKey: .totalCost)
        try self.encode(spend.costIncomplete, forKey: .costIncomplete)
        try self.encode(spend.inputTokens, forKey: .inputTokens)
        try self.encode(spend.outputTokens, forKey: .outputTokens)
        try self.encode(spend.cacheReadTokens, forKey: .cacheReadTokens)
        try self.encode(spend.cacheCreationTokens, forKey: .cacheCreationTokens)
        try self.encode(spend.totalTokens, forKey: .totalTokens)
        try self.encode(spend.requests, forKey: .requests)
    }
}
