import CodexBarCore
import Commander
import Testing
@testable import CodexBarCLI

struct MachineSyncEnrollmentLinkTests {
    @Test(arguments: [
        ("codexbar-sync-enroll://sync.example.com#tok_123", "https://sync.example.com", "tok_123"),
        (
            "codexbar-sync-enroll://sync.example.com:8443/base/#a.b~c+d/e=",
            "https://sync.example.com:8443/base",
            "a.b~c+d/e="),
        ("codexbar-sync-enroll+http://127.0.0.1:8787#t", "http://127.0.0.1:8787", "t"),
        ("codexbar-sync-enroll+http://[fd00::1]:80#t", "http://[fd00::1]:80", "t"),
        ("  CODEXBAR-SYNC-ENROLL://sync.example.com#Tok\n", "https://sync.example.com", "Tok"),
    ])
    func `valid links give the server and token`(link: String, server: String, token: String) throws {
        let parsed = try MachineSyncEnrollmentLink(parsing: link)
        #expect(parsed.serverURL == server)
        #expect(parsed.token == token)
    }

    @Test(arguments: [
        ("https://sync.example.com#tok", MachineSyncEnrollmentLinkError.unsupportedScheme),
        ("codexbar-sync-enroll+https://sync.example.com#tok", .unsupportedScheme),
        ("tok_123", .unsupportedScheme),
        ("codexbar-sync-enroll://sync.example.com", .missingToken),
        ("codexbar-sync-enroll://sync.example.com#", .missingToken),
        ("codexbar-sync-enroll://sync.example.com#tok 123", .invalidToken),
        ("codexbar-sync-enroll://sync.example.com#tok\r\nX-Evil: 1", .invalidToken),
        ("codexbar-sync-enroll://sync.example.com#tok#123", .invalidToken),
        ("codexbar-sync-enroll://sync.example.com#tök", .invalidToken),
    ])
    func `malformed links are refused`(link: String, error: MachineSyncEnrollmentLinkError) {
        #expect(throws: error) { try MachineSyncEnrollmentLink(parsing: link) }
        #expect(error.reason == "invalid_enrollment_link")
    }

    @Test(arguments: [
        ("codexbar-sync-enroll://#tok", MachineSyncPairingLinkError.missingHost),
        ("codexbar-sync-enroll://user@host#tok", .invalidHost),
        ("codexbar-sync-enroll://host #tok", .invalidHost),
        ("codexbar-sync-enroll://host:0#tok", .invalidPort),
        ("codexbar-sync-enroll://host?token=tok#tok", .unexpectedQuery),
    ])
    func `the server address follows the Pairing Link rules`(link: String, error: MachineSyncPairingLinkError) {
        #expect(throws: error) { try MachineSyncEnrollmentLink(parsing: link) }
    }

    @Test(arguments: ["codexbar-sync", "CodexBar-Sync+HTTP"])
    func `a Pairing Link pasted by mistake is named as one`(scheme: String) throws {
        let key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
        let error = MachineSyncEnrollmentLinkError.pairingLink
        #expect(throws: error) { try MachineSyncEnrollmentLink(parsing: "\(scheme)://sync.example.com#\(key)") }
        #expect(error.reason == "is_pairing_link")
        #expect(CodexBarCLI.syncErrorReason(error) == "is_pairing_link")
        #expect(try #require(error.errorDescription).contains("This is a Pairing Link"))
    }

    // MARK: - `sync create` arguments

    private static let link = "codexbar-sync-enroll://sync.example.com#tok_123"

    private static func source(_ arguments: [String], stdin: String? = nil) throws -> SyncCreateSource {
        let parser = CommandParser(signature: CommandSignature.describe(SyncCreateOptions()).flattened())
        return try SyncCreateSource(values: parser.parse(arguments: arguments)) {
            if stdin == nil { Issue.record("stdin should not be read") }
            return stdin ?? ""
        }
    }

    @Test
    func `create takes an Enrollment Link as an argument or on stdin`() throws {
        let fromArgument = try Self.source([Self.link, "--name", "desk"])
        #expect(fromArgument.serverURL == "https://sync.example.com")
        #expect(fromArgument.enrollmentToken == "tok_123")
        #expect(try Self.source(["-"], stdin: Self.link) == fromArgument)
    }

    @Test
    func `the server and token flags keep working`() throws {
        let both = try Self.source(["--server", "https://sync.example.com", "--token", "tok_123"])
        #expect(both.serverURL == "https://sync.example.com")
        #expect(both.enrollmentToken == "tok_123")
        #expect(try Self.source(["--server", "https://sync.example.com"]).enrollmentToken == nil)
    }

    @Test(arguments: [
        [],
        [Self.link, "--server", "https://other.example.com"],
        [Self.link, "--token", "other"],
        [Self.link, Self.link],
    ])
    func `missing or conflicting sources are argument errors`(arguments: [String]) {
        #expect(throws: SyncCreateArgumentError.self) { try Self.source(arguments) }
    }

    @Test
    func `empty stdin is an argument error`() {
        #expect(throws: SyncCreateArgumentError.self) { try Self.source(["-"], stdin: "") }
    }
}
