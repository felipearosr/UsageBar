import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

/// The full text a terminal shows for every Machine Sync error, and that only text output names commands and flags.
struct CLISyncErrorTextTests {
    private struct Golden {
        let error: any Error
        let text: String

        init(_ error: any Error, _ text: String) {
            self.error = error
            self.text = text
        }

        init(code: String?, message: String? = nil, _ text: String) {
            self.init(MachineSyncError.server(status: 418, code: code, message: message, retryAfter: nil), text)
        }
    }

    private static let machineErrors: [Golden] = [
        Golden(MachineSyncError.notPaired, """
        Machine Sync is off. Run `codexbar sync create --server <url>` to start a Sync Group, or \
        `codexbar sync pair <link>` to join one.
        """),
        Golden(
            MachineSyncError.alreadyPaired,
            "This Machine already belongs to a Sync Group. Leave it before creating or joining another."),
        Golden(MachineSyncError.unsupportedServer, "This server doesn't speak Machine Sync protocol v1."),
        Golden(
            MachineSyncError.enrollmentTokenRequired,
            "This server requires an Enrollment Token. Pass it with --token."),
        Golden(
            MachineSyncError.cleartextNotConfirmed(host: "nas"),
            "This Sync Group would use plain http:// to nas. Pass --yes to continue anyway."),
        Golden(MachineSyncError.network("offline"), "Couldn't reach the Sync Server: offline"),
        Golden(
            MachineSyncError.invalidResponse(status: 204),
            "The Sync Server sent an unexpected response (HTTP 204)."),
        Golden(
            MachineSyncError.machineNotFound("desk"),
            "No Machine in this Sync Group is called \"desk\". Run `codexbar sync status` to list them."),
        Golden(
            MachineSyncError.ambiguousMachine(name: "desk", machineIDs: ["A", "B"]),
            "More than one Machine is called \"desk\". Use its Machine ID instead: A, B."),
        Golden(MachineSyncError.isThisMachine(command: "retire"), """
        That is this Machine. Run `codexbar sync retire` from another Machine, \
        or `codexbar sync leave` to unpair this one.
        """),
        Golden(MachineSyncError.isThisMachine(command: "forget"), """
        That is this Machine. Run `codexbar sync forget` from another Machine, \
        or `codexbar sync leave` to unpair this one.
        """),
        Golden(
            MachineSyncError.retiredConflict,
            "Other Machines kept changing the retired list at the same time. Try again."),
        Golden(
            MachineSyncError.unreadableRetiredBlob,
            "The Sync Group's retired list can't be read by this version, so it was left unchanged."),
        Golden(
            MachineSyncError.pushInProgress,
            "A push is running on this Machine right now. Try again in a moment."),
        Golden(
            MachineSyncError.invalidReportingDay,
            "Invalid Reporting Day: use an IANA timezone (e.g. Europe/Berlin) and a start hour 0-23."),
    ]

    private static let serverErrors: [Golden] = [
        Golden(code: "enrollment_required", "This server requires an Enrollment Token. Pass it with --token."),
        Golden(
            code: "enrollment_invalid",
            "The Enrollment Token isn't valid for this server. Check it and try again."),
        Golden(code: "enrollment_expired", "The Enrollment Token or Sync Group has expired."),
        Golden(
            code: "enrollment_used",
            "This Enrollment Token has already created a Sync Group. Each token creates exactly one."),
        Golden(code: "group_exists", "A Sync Group with this ID already exists on the server."),
        Golden(code: "group_not_found", "The server doesn't know this Sync Group, or the key is wrong."),
        Golden(code: "machine_limit", "This Sync Group has reached its Machine limit."),
        Golden(code: "payload_too_large", "A blob is larger than the server allows."),
        Golden(code: "rate_limited", "The Sync Server is rate limiting requests. Try again later."),
        Golden(code: "precondition_failed", "The blob changed on the server while it was being updated."),
        Golden(code: "teapot", message: "short and stout", "The Sync Server returned HTTP 418: short and stout."),
        Golden(code: nil, "The Sync Server returned HTTP 418."),
    ]

    private static let linkErrors: [Golden] = [
        Golden(
            MachineSyncEnrollmentLinkError.unsupportedScheme,
            "Not an Enrollment Link. It starts with codexbar-sync-enroll://."),
        Golden(MachineSyncEnrollmentLinkError.pairingLink, """
        This is a Pairing Link, which joins a Sync Group that already exists. \
        Use `codexbar sync pair` to join it, or paste an Enrollment Link to create a new one.
        """),
        Golden(
            MachineSyncEnrollmentLinkError.missingToken,
            "The Enrollment Link has no Enrollment Token after '#'. Copy the whole link again."),
        Golden(
            MachineSyncEnrollmentLinkError.invalidToken,
            "The Enrollment Token in this link is not valid. Copy the whole link again."),
        Golden(
            MachineSyncPairingLinkError.unsupportedScheme,
            "Not a Machine Sync address. Use an https:// or http:// server URL."),
        Golden(
            MachineSyncPairingLinkError.unexpectedQuery,
            "The server address must not contain a query string."),
        Golden(MachineSyncPairingLinkError.missingHost, "The server address has no host."),
        Golden(
            MachineSyncPairingLinkError.invalidHost,
            "The server host may only contain letters, digits, '.', and '-'."),
        Golden(MachineSyncPairingLinkError.invalidPort, "The server port must be a number from 1 to 65535."),
        Golden(MachineSyncPairingLinkError.missingRootKey, "The Pairing Link has no key after '#'."),
        Golden(
            MachineSyncPairingLinkError.invalidRootKey,
            "The Pairing Link key is not valid. Copy the whole link again."),
    ]

    private static var table: [Golden] {
        self.machineErrors + self.serverErrors + self.linkErrors
    }

    // MARK: - Every case is in the table

    /// One per error case. The `kind` switches have no `default`, so a new error case doesn't compile until it has a
    /// `Kind`, and the test below fails until that `Kind` is in the table.
    private enum Kind: CaseIterable {
        case notPaired, alreadyPaired, unsupportedServer, enrollmentTokenRequired, cleartextNotConfirmed, server
        case network, invalidResponse, machineNotFound, ambiguousMachine, isThisMachine, retiredConflict
        case unreadableRetiredBlob, pushInProgress, invalidReportingDay
        case enrollmentScheme, enrollmentPairingLink, enrollmentMissingToken, enrollmentInvalidToken
        case pairingScheme, pairingQuery, pairingMissingHost, pairingInvalidHost, pairingInvalidPort
        case pairingMissingRootKey, pairingInvalidRootKey
    }

    private static func kind(_ error: MachineSyncError) -> Kind {
        switch error {
        case .notPaired: .notPaired
        case .alreadyPaired: .alreadyPaired
        case .unsupportedServer: .unsupportedServer
        case .enrollmentTokenRequired: .enrollmentTokenRequired
        case .cleartextNotConfirmed: .cleartextNotConfirmed
        case .server: .server
        case .network: .network
        case .invalidResponse: .invalidResponse
        case .machineNotFound: .machineNotFound
        case .ambiguousMachine: .ambiguousMachine
        case .isThisMachine: .isThisMachine
        case .retiredConflict: .retiredConflict
        case .unreadableRetiredBlob: .unreadableRetiredBlob
        case .pushInProgress: .pushInProgress
        case .invalidReportingDay: .invalidReportingDay
        }
    }

    private static func kind(_ error: MachineSyncEnrollmentLinkError) -> Kind {
        switch error {
        case .unsupportedScheme: .enrollmentScheme
        case .pairingLink: .enrollmentPairingLink
        case .missingToken: .enrollmentMissingToken
        case .invalidToken: .enrollmentInvalidToken
        }
    }

    private static func kind(_ error: MachineSyncPairingLinkError) -> Kind {
        switch error {
        case .unsupportedScheme: .pairingScheme
        case .unexpectedQuery: .pairingQuery
        case .missingHost: .pairingMissingHost
        case .invalidHost: .pairingInvalidHost
        case .invalidPort: .pairingInvalidPort
        case .missingRootKey: .pairingMissingRootKey
        case .invalidRootKey: .pairingInvalidRootKey
        }
    }

    @Test
    func `the table has every error case`() {
        var kinds: Set<Kind> = []
        for golden in Self.table {
            switch golden.error {
            case let error as MachineSyncError: kinds.insert(Self.kind(error))
            case let error as MachineSyncEnrollmentLinkError: kinds.insert(Self.kind(error))
            case let error as MachineSyncPairingLinkError: kinds.insert(Self.kind(error))
            default: Issue.record("Unexpected error type: \(golden.error)")
            }
        }
        #expect(kinds == Set(Kind.allCases))
    }

    // MARK: - Text

    @Test
    func `text output shows the full text of every error`() {
        let output = CLIOutputPreferences(format: .text, jsonOnly: false, pretty: false)
        for golden in Self.table {
            #expect(CodexBarCLI.syncErrorText(golden.error) == golden.text)
            #expect(CodexBarCLI.syncFailMessage(golden.error, output: output) == golden.text)
        }
    }

    @Test
    func `status text keeps the hint after a failed refresh`() {
        let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)
        let status = MachineSyncStatus(
            cache: MachineSyncCache(groupID: "g"),
            thisMachineID: nil,
            reportingDay: MachineSyncReportingDay(timeZone: "UTC"),
            now: now)
        let failure = MachineSyncFailure(MachineSyncError.enrollmentTokenRequired)

        let stale = MachineSyncSnapshot(status: status, refreshedAt: now, failure: failure)
        #expect(CodexBarCLI.syncStatusText(stale).hasPrefix("""
        Stale: showing data from just now. This server requires an Enrollment Token. Pass it with --token.


        """))

        let failed = MachineSyncSnapshot(status: nil, refreshedAt: nil, failure: failure)
        #expect(CodexBarCLI.syncStatusText(failed)
            == "This server requires an Enrollment Token. Pass it with --token.")
    }

    // MARK: - JSON and serve

    @Test
    func `Core never names a command or a flag`() throws {
        for golden in Self.table {
            let description = try #require((golden.error as? any LocalizedError)?.errorDescription)
            #expect(!description.contains("--"))
            #expect(!description.contains("codexbar sync"))
        }
    }

    @Test
    func `JSON output and serve show Core's text without a hint`() {
        let json = CLIOutputPreferences(format: .json, jsonOnly: false, pretty: false)
        let jsonOnly = CLIOutputPreferences(format: .text, jsonOnly: true, pretty: false)
        for golden in Self.table {
            let message = (golden.error as? any LocalizedError)?.errorDescription
            #expect(CodexBarCLI.syncErrorMessage(golden.error) == message)
            #expect(CodexBarCLI.syncFailMessage(golden.error, output: json) == message)
            #expect(CodexBarCLI.syncFailMessage(golden.error, output: jsonOnly) == message)
        }
        #expect(CodexBarCLI.syncErrorMessage(MachineSyncError.notPaired) == "Machine Sync is off.")
    }

    @Test
    func `status JSON has no hint`() throws {
        let snapshot = MachineSyncSnapshot(
            status: nil,
            refreshedAt: nil,
            failure: MachineSyncFailure(MachineSyncError.enrollmentTokenRequired))
        let text = try #require(CodexBarCLI.encodeJSON(SyncStatusPayload(snapshot), pretty: false))
        let object = try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])

        #expect(object["error"] as? String == "This server requires an Enrollment Token.")
        #expect(object["reason"] as? String == "enrollment_required")
    }
}
