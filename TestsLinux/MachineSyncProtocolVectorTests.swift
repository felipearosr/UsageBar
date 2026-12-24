import Foundation
import Testing
@testable import CodexBarCore

/// Checks the Swift client against `docs/machine-sync-test-vectors/vectors.json` byte for byte.
struct MachineSyncProtocolVectorTests {
    private struct Vectors: Decodable {
        struct RootKey: Decodable {
            let hex: String
            let base64url: String
        }

        struct Keys: Decodable {
            let groupId: String
            let groupIdBase64url: String
            let authKey: String
            let authorizationHeader: String
            let authKeyHash: String
            let authKeyHashBase64url: String
            let encKey: String
        }

        struct Envelope: Decodable {
            let description: String
            let machineId: String
            let name: String
            let nonce: String
            let associatedData: String
            let plaintext: String
            let paddedPlaintext: String
            let ciphertext: String
            let envelope: String
        }

        struct Tampered: Decodable {
            let description: String
            let associatedData: String
            let envelope: String
        }

        struct Links: Decodable {
            struct Valid: Decodable {
                struct Result: Decodable {
                    let transport: String
                    let host: String
                    let port: Int?
                    let basePath: String
                    let baseURL: String
                    let apiBaseURL: String
                    let rootKey: String
                    let groupId: String
                    let cleartextWarning: Bool
                }

                let description: String
                let link: String
                let result: Result
            }

            struct Invalid: Decodable {
                let description: String
                let link: String
                let error: String
            }

            let valid: [Valid]
            let invalid: [Invalid]
        }

        struct EnrollmentLinks: Decodable {
            struct Valid: Decodable {
                struct Result: Decodable {
                    let baseURL: String
                    let token: String
                }

                let description: String
                let link: String
                let result: Result
            }

            let valid: [Valid]
            let invalid: [Links.Invalid]
        }

        let rootKey: RootKey
        let keys: Keys
        let envelopes: [Envelope]
        let tamperedEnvelopes: [Tampered]
        let pairingLinks: Links
        let enrollmentLinks: EnrollmentLinks
    }

    private static let vectors: Vectors = {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("docs/machine-sync-test-vectors/vectors.json")
        // swiftlint:disable:next force_try
        return try! JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }()

    private static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    private static func bytes(hex: String) -> Data {
        var data = Data()
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            data.append(UInt8(hex[index..<next], radix: 16)!)
            index = next
        }
        return data
    }

    private static var keys: MachineSyncKeys {
        MachineSyncKeys(rootKey: MachineSyncRootKey(data: self.bytes(hex: self.vectors.rootKey.hex))!)
    }

    /// Splits `codexbar-sync/v1|<group>|<machine>|<name>` back into an address.
    private static func address(associatedData: String) -> MachineSyncBlobAddress {
        let parts = associatedData.split(separator: "|").map(String.init)
        return MachineSyncBlobAddress(groupID: parts[1], machineID: parts[2], name: parts[3])
    }

    @Test
    func `root key round-trips through base64url`() throws {
        let rootKey = try #require(MachineSyncRootKey(base64URL: Self.vectors.rootKey.base64url))
        #expect(Self.hex(rootKey.data) == Self.vectors.rootKey.hex)
        #expect(rootKey.base64URL == Self.vectors.rootKey.base64url)
    }

    @Test
    func `derived keys match the vectors`() {
        let keys = Self.keys
        let expected = Self.vectors.keys
        #expect(Self.hex(keys.groupID) == expected.groupId)
        #expect(keys.groupIDBase64URL == expected.groupIdBase64url)
        #expect(Self.hex(keys.authKey) == expected.authKey)
        #expect(keys.authorizationHeader == expected.authorizationHeader)
        #expect(Self.hex(keys.authKeyHash) == expected.authKeyHash)
        #expect(keys.authKeyHashBase64URL == expected.authKeyHashBase64url)
        #expect(Self.hex(keys.encKey) == expected.encKey)
    }

    @Test(arguments: Self.vectors.envelopes.map(\.description))
    func `sealing reproduces the envelope`(description: String) throws {
        let vector = try #require(Self.vectors.envelopes.first { $0.description == description })
        let address = MachineSyncBlobAddress(
            groupID: Self.keys.groupIDBase64URL,
            machineID: vector.machineId,
            name: vector.name)
        #expect(String(decoding: address.associatedData, as: UTF8.self) == vector.associatedData)
        #expect(Self.hex(MachineSyncEnvelope.pad(Data(vector.plaintext.utf8))) == vector.paddedPlaintext)

        let envelope = try MachineSyncEnvelope.seal(
            Data(vector.plaintext.utf8),
            encKey: Self.keys.encKey,
            address: address,
            nonce: Self.bytes(hex: vector.nonce))
        #expect(envelope.base64EncodedString() == vector.envelope)
        #expect(Self.hex(envelope.dropFirst(13)).hasPrefix(vector.ciphertext))
    }

    @Test(arguments: Self.vectors.envelopes.map(\.description))
    func `opening returns the plaintext`(description: String) throws {
        let vector = try #require(Self.vectors.envelopes.first { $0.description == description })
        let opened = try MachineSyncEnvelope.open(
            #require(Data(base64Encoded: vector.envelope)),
            encKey: Self.keys.encKey,
            address: Self.address(associatedData: vector.associatedData))
        #expect(String(decoding: opened, as: UTF8.self) == vector.plaintext)
    }

    @Test(arguments: Self.vectors.envelopes.filter { $0.name == MachineSyncBlobName.retired }.map(\.description))
    func `the retired blob round-trips through its type`(description: String) throws {
        let vector = try #require(Self.vectors.envelopes.first { $0.description == description })
        let plaintext = Data(vector.plaintext.utf8)
        let blob = try JSONDecoder().decode(MachineSyncRetiredBlob.self, from: plaintext)
        #expect(blob.v == 1)
        #expect(blob.machines["sLGys7S1tre4ubq7vL2-vw"]?.retiredAt == "2026-09-01T10:00:00Z")

        // The vector's key order is the reference writer's; ours is sorted, so compare both in sorted order.
        let sorted = try JSONSerialization.data(
            withJSONObject: JSONSerialization.jsonObject(with: plaintext),
            options: [.sortedKeys, .withoutEscapingSlashes])
        let encoded = try MachineSyncJSON.encode(blob)
        #expect(String(bytes: encoded, encoding: .utf8) == String(bytes: sorted, encoding: .utf8))
        #expect(try JSONDecoder().decode(MachineSyncRetiredBlob.self, from: encoded) == blob)
    }

    @Test
    func `the retired blob keeps large unknown integers exact`() throws {
        let json = #"{"machines":{},"past53":9007199254740993,"pastInt64":18446744073709551615,"v":1}"#
        let blob = try JSONDecoder().decode(MachineSyncRetiredBlob.self, from: Data(json.utf8))
        #expect(try String(bytes: MachineSyncJSON.encode(blob), encoding: .utf8) == json)
    }

    /// The day blob as releases before `unpricedRequests` read it. Leave it as it is.
    private struct FormerDayBlob: Codable {
        struct Bucket: Codable {
            var hour: Int
            var provider: String
            var model: String
            var costUSD: Double?
            var inputTokens: Int?
            var outputTokens: Int?
            var cacheReadTokens: Int?
            var cacheCreationTokens: Int?
            var totalTokens: Int?
            var requests: Int?
        }

        var v: Int = 1
        var buckets: [Bucket]
    }

    @Test
    func `a day blob with unpriced requests reads in this release and the previous one`() throws {
        let vector = try #require(Self.vectors.envelopes.first { $0.name == "day-2026-09-21" })
        let plaintext = Data(vector.plaintext.utf8)

        let blob = try JSONDecoder().decode(MachineSyncDayBlob.self, from: plaintext)
        #expect(blob.buckets.map(\.costUSD) == [1.84, nil, 1.84])
        #expect(blob.buckets.map(\.unpricedRequests) == [1, 2, nil])
        #expect(try JSONDecoder().decode(MachineSyncDayBlob.self, from: MachineSyncJSON.encode(blob)) == blob)

        let former = try JSONDecoder().decode(FormerDayBlob.self, from: plaintext)
        #expect(former.v == 1)
        #expect(former.buckets.map(\.hour) == [8, 9, 10])
        #expect(former.buckets.map(\.costUSD) == [1.84, nil, 1.84])
        #expect(former.buckets.map(\.requests) == [41, 2, 41])
    }

    @Test
    func `a day blob counts unpriced requests only when it has some`() throws {
        let hour = MachineSyncTestContext.utc(2026, 9, 24, 9)
        let priced = MachineSyncTestContext.bucket(hour, model: "a")
        var partlyPriced = MachineSyncTestContext.bucket(hour, model: "b")
        partlyPriced.unpricedRequests = 2

        let day = try #require(MachineSyncDayBlob.days(from: [priced, partlyPriced])["day-2026-09-24"])

        #expect(day.buckets.map(\.costUSD) == [1.5, 1.5])
        #expect(day.buckets.map(\.unpricedRequests) == [nil, 2])
        // A fully priced day keeps the bytes it was uploaded with, so an upgrade uploads nothing again.
        let pricedDay = try #require(MachineSyncDayBlob.days(from: [priced])["day-2026-09-24"])
        #expect(try String(bytes: MachineSyncJSON.encode(pricedDay), encoding: .utf8) == #"{"buckets":[{"costUSD":1.5,"#
            + #""hour":9,"inputTokens":100,"model":"a","outputTokens":20,"provider":"claude","requests":3,"#
            + #""totalTokens":120}],"v":1}"#)
    }

    @Test
    func `the day name parser inverts the blob name`() {
        let date = MachineSyncTestContext.utc(2026, 9, 3, 23)
        #expect(MachineSyncDay.utcDate(fromBlobName: MachineSyncDay.blobName(for: date)) == "2026-09-03")
        for name in ["profile", "retired", "day-", "day-2026-9-3", "day-2026-09-03x", "2026-09-03", "day-2026/09/03"] {
            #expect(MachineSyncDay.utcDate(fromBlobName: name) == nil, "\(name)")
        }
    }

    @Test(arguments: Self.vectors.tamperedEnvelopes.map(\.description))
    func `tampered envelopes fail to open`(description: String) throws {
        let vector = try #require(Self.vectors.tamperedEnvelopes.first { $0.description == description })
        #expect(throws: MachineSyncEnvelopeError.authenticationFailed) {
            try MachineSyncEnvelope.open(
                #require(Data(base64Encoded: vector.envelope)),
                encKey: Self.keys.encKey,
                address: Self.address(associatedData: vector.associatedData))
        }
    }

    @Test(arguments: Self.vectors.pairingLinks.valid.map(\.description))
    func `valid pairing links parse as listed`(description: String) throws {
        let vector = try #require(Self.vectors.pairingLinks.valid.first { $0.description == description })
        let link = try MachineSyncPairingLink(parsing: vector.link)
        let expected = vector.result
        #expect(link.transport.rawValue == expected.transport)
        #expect(link.host == expected.host)
        #expect(link.port == expected.port)
        #expect(link.basePath == expected.basePath)
        #expect(link.baseURL == expected.baseURL)
        #expect(link.apiBaseURL == expected.apiBaseURL)
        #expect(Self.hex(link.rootKey.data) == expected.rootKey)
        #expect(link.keys.groupIDBase64URL == expected.groupId)
        #expect(link.cleartextWarning == expected.cleartextWarning)
        #expect(try MachineSyncPairingLink(parsing: link.link) == link)
    }

    @Test(arguments: Self.vectors.pairingLinks.invalid.map(\.description))
    func `invalid pairing links are rejected for the listed reason`(description: String) throws {
        let vector = try #require(Self.vectors.pairingLinks.invalid.first { $0.description == description })
        let expected: MachineSyncPairingLinkError = switch vector.error {
        case "unsupported_scheme": .unsupportedScheme
        case "unexpected_query": .unexpectedQuery
        case "missing_host": .missingHost
        case "invalid_host": .invalidHost
        case "invalid_port": .invalidPort
        case "missing_root_key": .missingRootKey
        default: .invalidRootKey
        }
        #expect(throws: expected) { try MachineSyncPairingLink(parsing: vector.link) }
    }

    @Test(arguments: Self.vectors.enrollmentLinks.valid.map(\.description))
    func `valid enrollment links parse as listed`(description: String) throws {
        let vector = try #require(Self.vectors.enrollmentLinks.valid.first { $0.description == description })
        let link = try MachineSyncEnrollmentLink(parsing: vector.link)
        #expect(link.serverURL == vector.result.baseURL)
        #expect(link.token == vector.result.token)
    }

    @Test(arguments: Self.vectors.enrollmentLinks.invalid.map(\.description))
    func `invalid enrollment links are rejected for the listed reason`(description: String) throws {
        let vector = try #require(Self.vectors.enrollmentLinks.invalid.first { $0.description == description })
        let error = try #require(throws: (any Error).self) { try MachineSyncEnrollmentLink(parsing: vector.link) }
        switch vector.error {
        case "unsupported_scheme": #expect(error as? MachineSyncEnrollmentLinkError == .unsupportedScheme)
        case "is_pairing_link": #expect(error as? MachineSyncEnrollmentLinkError == .pairingLink)
        case "missing_token": #expect(error as? MachineSyncEnrollmentLinkError == .missingToken)
        case "invalid_token": #expect(error as? MachineSyncEnrollmentLinkError == .invalidToken)
        case "unexpected_query": #expect(error as? MachineSyncPairingLinkError == .unexpectedQuery)
        case "missing_host": #expect(error as? MachineSyncPairingLinkError == .missingHost)
        case "invalid_host": #expect(error as? MachineSyncPairingLinkError == .invalidHost)
        case "invalid_port": #expect(error as? MachineSyncPairingLinkError == .invalidPort)
        default: Issue.record("Unknown error code \(vector.error)")
        }
    }

    @Test
    func `server URLs become pairing links`() throws {
        let rootKey = try #require(MachineSyncRootKey(base64URL: Self.vectors.rootKey.base64url))
        let https = try MachineSyncPairingLink(serverURL: "https://sync.example.com:8443/codexbar/", rootKey: rootKey)
        #expect(https.link == "codexbar-sync://sync.example.com:8443/codexbar#\(rootKey.base64URL)")
        #expect(https.apiBaseURL == "https://sync.example.com:8443/codexbar/v1")

        let http = try MachineSyncPairingLink(serverURL: "HTTP://nas.local:8787", rootKey: rootKey)
        #expect(http.link == "codexbar-sync+http://nas.local:8787#\(rootKey.base64URL)")
        #expect(http.cleartextWarning)

        #expect(throws: MachineSyncPairingLinkError.unsupportedScheme) {
            try MachineSyncPairingLink(serverURL: "ftp://sync.example.com", rootKey: rootKey)
        }
        #expect(throws: MachineSyncPairingLinkError.unexpectedQuery) {
            try MachineSyncPairingLink(serverURL: "https://sync.example.com/?x=1", rootKey: rootKey)
        }
        #expect(throws: MachineSyncPairingLinkError.invalidHost) {
            try MachineSyncPairingLink(serverURL: "https://user@sync.example.com", rootKey: rootKey)
        }
    }
}
