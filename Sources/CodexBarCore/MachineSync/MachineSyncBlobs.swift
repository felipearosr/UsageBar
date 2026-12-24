import Foundation

/// The blob names the protocol defines (§5). `MachineSyncDay` converts between day names and dates.
public enum MachineSyncBlobName {
    public static let profile = "profile"
    /// Group blob (§5.3).
    public static let retired = "retired"
    static let dayPrefix = "day-"
}

/// `profile` (§5.2): one per Machine, rewritten whenever it changes.
public struct MachineSyncProfile: Codable, Sendable, Equatable {
    public var v: Int = 1
    public var displayName: String
    public var platform: String
    public var clientVersion: String
    /// UTC date (`YYYY-MM-DD`) of the oldest day blob this Machine has uploaded.
    public var coverageStart: String?
    public var pushedAt: String?

    public init(
        displayName: String,
        platform: String,
        clientVersion: String,
        coverageStart: String?,
        pushedAt: String?)
    {
        self.displayName = displayName
        self.platform = platform
        self.clientVersion = clientVersion
        self.coverageStart = coverageStart
        self.pushedAt = pushedAt
    }

    public static var currentPlatform: String {
        #if os(macOS)
        "macos"
        #elseif os(Linux)
        "linux"
        #else
        "unknown"
        #endif
    }
}

/// `day-YYYY-MM-DD` (§5.2): one Machine's complete Spend for one UTC day.
public struct MachineSyncDayBlob: Codable, Sendable, Equatable {
    public struct Bucket: Codable, Sendable, Equatable {
        public var hour: Int
        public var provider: String
        public var model: String
        public var costUSD: Double?
        public var inputTokens: Int?
        public var outputTokens: Int?
        public var cacheReadTokens: Int?
        public var cacheCreationTokens: Int?
        public var totalTokens: Int?
        public var requests: Int?
        /// Requests that had no price and are missing from `costUSD`. Written only when there are any; blobs from
        /// before this field never have it.
        public var unpricedRequests: Int?
    }

    public var v: Int = 1
    public var buckets: [Bucket]

    /// Groups Spend Buckets into day blobs keyed by blob name (`day-YYYY-MM-DD`, UTC), buckets ordered by
    /// hour, provider, then model.
    public static func days(from spendBuckets: [CostUsageSpendBucket]) -> [String: MachineSyncDayBlob] {
        var byDay: [String: [Bucket]] = [:]
        for spend in spendBuckets {
            let components = MachineSyncDay.utcCalendar.dateComponents([.hour], from: spend.hourStart)
            byDay[MachineSyncDay.blobName(for: spend.hourStart), default: []].append(Bucket(
                hour: components.hour ?? 0,
                provider: spend.provider.rawValue,
                model: spend.model,
                costUSD: spend.costUSD,
                inputTokens: spend.inputTokens,
                outputTokens: spend.outputTokens,
                cacheReadTokens: spend.cacheReadTokens,
                cacheCreationTokens: spend.cacheCreationTokens,
                totalTokens: spend.totalTokens,
                requests: spend.requests,
                unpricedRequests: spend.unpricedRequests > 0 ? spend.unpricedRequests : nil))
        }
        return byDay.mapValues { buckets in
            MachineSyncDayBlob(buckets: buckets.sorted {
                ($0.hour, $0.provider, $0.model) < ($1.hour, $1.provider, $1.model)
            })
        }
    }
}

/// `retired` (§5.3): the group blob that lists Retired Machines. Every Machine rewrites the same blob, so fields
/// this version doesn't know are kept.
public struct MachineSyncRetiredBlob: Codable, Sendable, Equatable {
    public struct Entry: Codable, Sendable, Equatable {
        /// RFC 3339, exactly as on the wire.
        public var retiredAt: String
        private var unknownFields: [String: MachineSyncJSONValue] = [:]

        public init(retiredAt: String) {
            self.retiredAt = retiredAt
        }

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: MachineSyncJSONKey.self)
            self.retiredAt = try container.decode(String.self, forKey: .retiredAt)
            self.unknownFields = try container.decodeFields(except: [.retiredAt])
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: MachineSyncJSONKey.self)
            try container.encodeFields(self.unknownFields)
            try container.encode(self.retiredAt, forKey: .retiredAt)
        }
    }

    public var v: Int = 1
    /// Keyed by Machine ID.
    public var machines: [String: Entry]
    private var unknownFields: [String: MachineSyncJSONValue] = [:]

    public init(machines: [String: Entry] = [:]) {
        self.machines = machines
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: MachineSyncJSONKey.self)
        self.v = try container.decode(Int.self, forKey: .v)
        self.machines = try container.decode([String: Entry].self, forKey: .machines)
        self.unknownFields = try container.decodeFields(except: [.v, .machines])
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: MachineSyncJSONKey.self)
        try container.encodeFields(self.unknownFields)
        try container.encode(self.v, forKey: .v)
        try container.encode(self.machines, forKey: .machines)
    }
}

/// UTC day helpers shared by blob naming, the push window, and retention.
public enum MachineSyncDay {
    /// Days of Spend kept when the server doesn't report `retentionDays`.
    public static let defaultRetentionDays = 400

    static let utcCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }()

    public static func startOfDay(_ date: Date) -> Date {
        self.utcCalendar.startOfDay(for: date)
    }

    public static func dateString(for date: Date) -> String {
        self.dateString(self.utcCalendar.dateComponents([.year, .month, .day], from: date))
    }

    /// `YYYY-MM-DD` for calendar date components, in whatever calendar produced them.
    static func dateString(_ components: DateComponents) -> String {
        String(format: "%04d-%02d-%02d", components.year ?? 0, components.month ?? 0, components.day ?? 0)
    }

    public static func blobName(for date: Date) -> String {
        MachineSyncBlobName.dayPrefix + self.dateString(for: date)
    }

    /// The inverse of `blobName(for:)`: the UTC date (`YYYY-MM-DD`) in a day blob's name, or `nil` for any other name.
    /// Checks the same pattern as the server, `day-\d{4}-\d{2}-\d{2}`, not whether the date exists.
    public static func utcDate(fromBlobName name: String) -> String? {
        guard name.hasPrefix(MachineSyncBlobName.dayPrefix) else { return nil }
        let date = String(name.dropFirst(MachineSyncBlobName.dayPrefix.count))
        guard date.utf8.count == 10 else { return nil }
        let matches = date.utf8.enumerated().allSatisfy { offset, byte in
            offset == 4 || offset == 7
                ? byte == UInt8(ascii: "-")
                : (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte)
        }
        return matches ? date : nil
    }

    /// Start of the oldest UTC day still kept (§7). `retentionDays` is what the server reported, if anything.
    static func oldestRetainedDay(retentionDays: Int?, now: Date) -> Date {
        self.startOfDay(now).addingTimeInterval(-86400 * Double(retentionDays ?? self.defaultRetentionDays))
    }
}

enum MachineSyncJSON {
    /// Deterministic encoding, so equal content always hashes the same.
    static func encode(_ value: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(value)
    }
}

/// Any JSON value, so fields this version doesn't know can be written back unchanged.
enum MachineSyncJSONValue: Codable, Sendable, Equatable {
    case null
    case bool(Bool)
    case int(Int64)
    case uint(UInt64)
    case double(Double)
    case string(String)
    case array([MachineSyncJSONValue])
    case object([String: MachineSyncJSONValue])

    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        // Integers come before Double, which would round the large ones.
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int64.self) {
            self = .int(value)
        } else if let value = try? container.decode(UInt64.self) {
            self = .uint(value)
        } else if let value = try? container.decode(Double.self) {
            self = .double(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([MachineSyncJSONValue].self) {
            self = .array(value)
        } else {
            self = try .object(container.decode([String: MachineSyncJSONValue].self))
        }
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case let .bool(value): try container.encode(value)
        case let .int(value): try container.encode(value)
        case let .uint(value): try container.encode(value)
        case let .double(value): try container.encode(value)
        case let .string(value): try container.encode(value)
        case let .array(value): try container.encode(value)
        case let .object(value): try container.encode(value)
        }
    }
}

/// A coding key for any field name, so a container also lists the fields this version doesn't know.
struct MachineSyncJSONKey: CodingKey, Hashable {
    static let v = Self(stringValue: "v")
    static let machines = Self(stringValue: "machines")
    static let retiredAt = Self(stringValue: "retiredAt")

    let stringValue: String

    var intValue: Int? {
        nil
    }

    init(stringValue: String) {
        self.stringValue = stringValue
    }

    init?(intValue _: Int) {
        nil
    }
}

extension KeyedDecodingContainer where Key == MachineSyncJSONKey {
    func decodeFields(except known: Set<MachineSyncJSONKey>) throws -> [String: MachineSyncJSONValue] {
        var fields: [String: MachineSyncJSONValue] = [:]
        for key in self.allKeys where !known.contains(key) {
            fields[key.stringValue] = try self.decode(MachineSyncJSONValue.self, forKey: key)
        }
        return fields
    }
}

extension KeyedEncodingContainer where Key == MachineSyncJSONKey {
    mutating func encodeFields(_ fields: [String: MachineSyncJSONValue]) throws {
        for (name, value) in fields {
            try self.encode(value, forKey: MachineSyncJSONKey(stringValue: name))
        }
    }
}
