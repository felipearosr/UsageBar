import Foundation

#if canImport(SQLite3) || canImport(CSQLite3)
public enum OpenCodeLocalUsageError: LocalizedError, Sendable, Equatable {
    case notDetected
    case historyUnavailable(String)
    case sqliteFailed(String)

    public var errorDescription: String? {
        switch self {
        case .notDetected:
            "OpenCode not detected. Log in with OpenCode or use it locally first."
        case let .historyUnavailable(message):
            "OpenCode local usage history is unavailable: \(message)"
        case let .sqliteFailed(message):
            "SQLite error reading OpenCode usage: \(message)"
        }
    }

    fileprivate init(_ error: OpenCodeGoLocalUsageError) {
        switch error {
        case .notDetected:
            self = .notDetected
        case let .historyUnavailable(message):
            self = .historyUnavailable(message)
        case let .sqliteFailed(message):
            self = .sqliteFailed(message)
        }
    }
}

/// Reads OpenCode's own rows from the local database it shares with OpenCode Go.
///
/// Upstream only ships a reader for OpenCode Go. This wraps it with OpenCode's provider id, so fixes to the
/// upstream reader reach both providers, and keeps OpenCode's own error texts and snapshot type.
public struct OpenCodeLocalUsageReader: Sendable {
    private static let providerID = "opencode"

    private var reader: OpenCodeGoLocalUsageReader

    public init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) {
        self.reader = OpenCodeGoLocalUsageReader(homeDirectory: homeDirectory)
        self.reader.providerID = Self.providerID
    }

    public init(authURL: URL, databaseURL: URL) {
        self.reader = OpenCodeGoLocalUsageReader(authURL: authURL, databaseURL: databaseURL)
        self.reader.providerID = Self.providerID
    }

    public func fetch(now: Date = Date()) throws -> OpenCodeUsageSnapshot {
        do {
            // OpenCode shows no daily history, so ask for the smallest one.
            return try OpenCodeUsageSnapshot(quota: self.reader.fetch(now: now, historyDays: 1))
        } catch let error as OpenCodeGoLocalUsageError {
            throw OpenCodeLocalUsageError(error)
        }
    }
}

#else

public enum OpenCodeLocalUsageError: LocalizedError, Sendable, Equatable {
    case notSupported

    public var errorDescription: String? {
        "OpenCode local usage is only supported on macOS and Linux with SQLite support."
    }
}

public struct OpenCodeLocalUsageReader: Sendable {
    public init(homeDirectory _: URL = FileManager.default.homeDirectoryForCurrentUser) {}
    public init(authURL _: URL, databaseURL _: URL) {}

    public func fetch(now _: Date = Date()) throws -> OpenCodeUsageSnapshot {
        throw OpenCodeLocalUsageError.notSupported
    }
}

#endif
