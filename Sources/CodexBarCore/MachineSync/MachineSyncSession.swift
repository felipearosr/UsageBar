import Foundation

/// Everything an operation needs once this Machine belongs to a Sync Group. Opening one is the only way from saved
/// settings to keys and a client, so every such operation fails the same way on an unpaired Machine.
public struct MachineSyncSession: Sendable {
    public let settings: MachineSyncSettings
    public let link: MachineSyncPairingLink
    public let keys: MachineSyncKeys
    public let client: MachineSyncClient
    private let store: MachineSyncStore

    /// Throws `notPaired` when there are no settings or no Pairing Link, and `MachineSyncPairingLinkError` when the
    /// saved link can't be parsed.
    public static func open(environment: MachineSyncEnvironment) throws -> MachineSyncSession {
        let settings = try self.pairedSettings(environment: environment)
        guard let link = try settings.parsedPairingLink else { throw MachineSyncError.notPaired }
        return MachineSyncSession(
            settings: settings,
            link: link,
            keys: link.keys,
            client: MachineSyncClient(apiBaseURL: link.apiBaseURL, transport: environment.transport),
            store: environment.store)
    }

    /// The settings of a paired Machine, without parsing the link: `leave` must work when the saved link is broken.
    /// Throws `notPaired` when there are no settings or no Pairing Link.
    public static func pairedSettings(environment: MachineSyncEnvironment) throws -> MachineSyncSettings {
        guard let settings = try environment.store.loadSettings(), settings.isPaired else {
            throw MachineSyncError.notPaired
        }
        return settings
    }

    /// The local cache, or `nil` when it is missing, unreadable, or belongs to another Sync Group. Read on demand
    /// because it can be large and most operations don't need it.
    public func loadCache() -> MachineSyncCache? {
        guard let saved = try? self.store.loadCache(), saved.groupID == self.keys.groupIDBase64URL else { return nil }
        return saved
    }
}

extension MachineSyncSettings {
    /// Whether this Machine belongs to a Sync Group. True even when the saved link can't be parsed, so the user can
    /// still leave.
    public var isPaired: Bool {
        self.pairingLink != nil
    }

    /// The saved Pairing Link, or `nil` while unpaired. Throws `MachineSyncPairingLinkError` when it can't be parsed.
    public var parsedPairingLink: MachineSyncPairingLink? {
        get throws {
            try self.pairingLink.map { try MachineSyncPairingLink(parsing: $0) }
        }
    }
}
