import Foundation

/// One Machine's local-log Spend for one provider and model within one UTC hour.
///
/// Optional numeric fields are `nil` when the log source doesn't report them, never `0`.
/// `costUSD` adds up the requests that could be priced and is `nil` when none could; `unpricedRequests` counts the
/// others and is `0` when there are none.
public struct CostUsageSpendBucket: Sendable, Equatable {
    /// Start of the UTC hour this bucket covers.
    public let hourStart: Date
    public let provider: UsageProvider
    public let model: String
    public var costUSD: Double?
    public var inputTokens: Int?
    public var outputTokens: Int?
    public var cacheReadTokens: Int?
    public var cacheCreationTokens: Int?
    public var totalTokens: Int?
    public var requests: Int?
    /// Requests whose cost is unknown and so missing from `costUSD`.
    public var unpricedRequests: Int

    public init(
        hourStart: Date,
        provider: UsageProvider,
        model: String,
        costUSD: Double?,
        inputTokens: Int?,
        outputTokens: Int?,
        cacheReadTokens: Int?,
        cacheCreationTokens: Int?,
        totalTokens: Int?,
        requests: Int?,
        unpricedRequests: Int = 0)
    {
        self.hourStart = hourStart
        self.provider = provider
        self.model = model
        self.costUSD = costUSD
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheCreationTokens = cacheCreationTokens
        self.totalTokens = totalTokens
        self.requests = requests
        self.unpricedRequests = unpricedRequests
    }
}

extension CostUsageSpendBucket {
    struct Key: Hashable, Comparable {
        let hourStart: Date
        let model: String

        static func < (lhs: Key, rhs: Key) -> Bool {
            (lhs.hourStart, lhs.model) < (rhs.hourStart, rhs.model)
        }
    }

    var key: Key {
        Key(hourStart: self.hourStart, model: self.model)
    }

    /// Whole UTC hours since the Unix epoch; the compact hour key the scanner caches store.
    static func epochHour(of date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 / 3600).rounded(.down))
    }

    /// Start of the UTC hour identified by `epochHour`.
    static func hourStart(epochHour: Int64) -> Date {
        Date(timeIntervalSince1970: TimeInterval(epochHour) * 3600)
    }

    /// Truncates `date` to the start of its UTC hour.
    static func hourStart(of date: Date) -> Date {
        self.hourStart(epochHour: self.epochHour(of: date))
    }
}
