import Foundation

public enum MachineSyncEnrollmentLinkError: Error, Equatable, LocalizedError {
    case unsupportedScheme
    case pairingLink
    case missingToken
    case invalidToken

    public var errorDescription: String? {
        switch self {
        case .unsupportedScheme:
            "Not an Enrollment Link. It starts with codexbar-sync-enroll://."
        case .pairingLink:
            "This is a Pairing Link, which joins a Sync Group that already exists. "
                + "Use `codexbar sync pair` to join it, or paste an Enrollment Link to create a new one."
        case .missingToken:
            "The Enrollment Link has no Enrollment Token after '#'. Copy the whole link again."
        case .invalidToken:
            "The Enrollment Token in this link is not valid. Copy the whole link again."
        }
    }

    /// Machine-readable name: `is_pairing_link` for the wrong kind of link, `invalid_enrollment_link` otherwise.
    public var reason: String {
        switch self {
        case .pairingLink: "is_pairing_link"
        case .unsupportedScheme, .missingToken, .invalidToken: "invalid_enrollment_link"
        }
    }
}

/// `codexbar-sync-enroll[+http]://<host>[:<port>][/<base-path>]#<enrollment-token>` (§2.1): what a Machine needs
/// to create a Sync Group, in one string. It never carries a Sync Group key.
public struct MachineSyncEnrollmentLink: Sendable, Equatable {
    /// `https://` or `http://` address of the Sync Server, without trailing `/`.
    public let serverURL: String
    public let token: String

    /// Throws `MachineSyncEnrollmentLinkError` for a bad link, or `MachineSyncPairingLinkError` when only its
    /// server address is bad: both kinds of link share the address rules.
    public init(parsing link: String) throws {
        let trimmed = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let schemeEnd = trimmed.range(of: "://") else { throw MachineSyncEnrollmentLinkError.unsupportedScheme }
        let transport: String
        switch trimmed[..<schemeEnd.lowerBound].lowercased() {
        case "codexbar-sync-enroll": transport = "https"
        case "codexbar-sync-enroll+http": transport = "http"
        case "codexbar-sync", "codexbar-sync+http": throw MachineSyncEnrollmentLinkError.pairingLink
        default: throw MachineSyncEnrollmentLinkError.unsupportedScheme
        }

        let parts = trimmed[schemeEnd.upperBound...]
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        // The throwaway key only satisfies the shared address parser; the real one is made by `create`.
        let address = try MachineSyncPairingLink(
            serverURL: "\(transport)://\(parts[0])/",
            rootKey: .generate())
        guard parts.count == 2, !parts[1].isEmpty else { throw MachineSyncEnrollmentLinkError.missingToken }
        guard parts[1].unicodeScalars.allSatisfy(Self.tokenCharacters.contains) else {
            throw MachineSyncEnrollmentLinkError.invalidToken
        }
        self.serverURL = address.baseURL
        self.token = String(parts[1])
    }

    /// Safe in both a URL fragment and an `Authorization` header, so no escaping is defined.
    private static let tokenCharacters = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~+/=")
}
