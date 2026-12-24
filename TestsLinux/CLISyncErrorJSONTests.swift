import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

/// The exact JSON a failed `sync` command prints for every Machine Sync error.
struct CLISyncErrorJSONTests {
    private struct ForeignError: LocalizedError {
        var errorDescription: String? {
            "The disk is full."
        }
    }

    private struct Golden {
        let error: any Error
        /// As it appears between the quotes in JSON, so with quotes and slashes escaped.
        let message: String
        let reason: String?

        init(_ error: any Error, _ message: String, reason: String?) {
            self.error = error
            self.message = message
            self.reason = reason
        }

        init(code: String?, message: String? = nil, _ text: String, reason: String) {
            self.init(
                MachineSyncError.server(status: 418, code: code, message: message, retryAfter: nil),
                text,
                reason: reason)
        }

        /// Written out rather than encoded, so a change in keys, order, or escaping shows.
        var json: String {
            let reasonLine = self.reason.map { ",\n      \"reason\" : \"\($0)\"" } ?? ""
            return """
            [
              {
                "error" : {
                  "code" : 1,
                  "kind" : "runtime",
                  "message" : "\(self.message)"\(reasonLine)
                },
                "provider" : "cli",
                "source" : "cli"
              }
            ]
            """
        }
    }

    private static let machineErrors: [Golden] = [
        Golden(MachineSyncError.notPaired, "Machine Sync is off.", reason: "not_paired"),
        Golden(
            MachineSyncError.alreadyPaired,
            "This Machine already belongs to a Sync Group. Leave it before creating or joining another.",
            reason: "already_paired"),
        Golden(
            MachineSyncError.unsupportedServer,
            "This server doesn't speak Machine Sync protocol v1.",
            reason: "unsupported_server"),
        Golden(
            MachineSyncError.enrollmentTokenRequired,
            "This server requires an Enrollment Token.",
            reason: "enrollment_required"),
        Golden(
            MachineSyncError.cleartextNotConfirmed(host: "nas"),
            #"This Sync Group would use plain http:\/\/ to nas."#,
            reason: "cleartext_not_confirmed"),
        Golden(
            MachineSyncError.network("offline"),
            "Couldn't reach the Sync Server: offline",
            reason: "network"),
        Golden(
            MachineSyncError.invalidResponse(status: 204),
            "The Sync Server sent an unexpected response (HTTP 204).",
            reason: "invalid_response"),
        Golden(
            MachineSyncError.machineNotFound("desk"),
            #"No Machine in this Sync Group is called \"desk\"."#,
            reason: "machine_not_found"),
        Golden(
            MachineSyncError.ambiguousMachine(name: "desk", machineIDs: ["A", "B"]),
            #"More than one Machine is called \"desk\". Use its Machine ID instead: A, B."#,
            reason: "ambiguous_machine"),
        Golden(
            MachineSyncError.isThisMachine(command: "retire"),
            "That is this Machine.",
            reason: "is_this_machine"),
        Golden(
            MachineSyncError.isThisMachine(command: "forget"),
            "That is this Machine.",
            reason: "is_this_machine"),
        Golden(
            MachineSyncError.retiredConflict,
            "Other Machines kept changing the retired list at the same time. Try again.",
            reason: "retired_conflict"),
        Golden(
            MachineSyncError.unreadableRetiredBlob,
            "The Sync Group's retired list can't be read by this version, so it was left unchanged.",
            reason: "unreadable_retired"),
        Golden(
            MachineSyncError.pushInProgress,
            "A push is running on this Machine right now. Try again in a moment.",
            reason: "push_in_progress"),
        Golden(
            MachineSyncError.invalidReportingDay,
            #"Invalid Reporting Day: use an IANA timezone (e.g. Europe\/Berlin) and a start hour 0-23."#,
            reason: "invalid_reporting_day"),
    ]

    private static let serverErrors: [Golden] = [
        Golden(
            code: "enrollment_required",
            "This server requires an Enrollment Token.",
            reason: "enrollment_required"),
        Golden(
            code: "enrollment_invalid",
            "The Enrollment Token isn't valid for this server. Check it and try again.",
            reason: "enrollment_invalid"),
        Golden(
            code: "enrollment_expired",
            "The Enrollment Token or Sync Group has expired.",
            reason: "enrollment_expired"),
        Golden(
            code: "enrollment_used",
            "This Enrollment Token has already created a Sync Group. Each token creates exactly one.",
            reason: "enrollment_used"),
        Golden(
            code: "group_exists",
            "A Sync Group with this ID already exists on the server.",
            reason: "group_exists"),
        Golden(
            code: "group_not_found",
            "The server doesn't know this Sync Group, or the key is wrong.",
            reason: "group_not_found"),
        Golden(
            code: "machine_limit",
            "This Sync Group has reached its Machine limit.",
            reason: "machine_limit"),
        Golden(
            code: "payload_too_large",
            "A blob is larger than the server allows.",
            reason: "payload_too_large"),
        Golden(
            code: "rate_limited",
            "The Sync Server is rate limiting requests. Try again later.",
            reason: "rate_limited"),
        Golden(
            code: "precondition_failed",
            "The blob changed on the server while it was being updated.",
            reason: "precondition_failed"),
        Golden(
            code: "teapot",
            message: "short and stout",
            "The Sync Server returned HTTP 418: short and stout.",
            reason: "teapot"),
        Golden(code: "teapot", "The Sync Server returned HTTP 418.", reason: "teapot"),
        Golden(code: nil, "The Sync Server returned HTTP 418.", reason: "http_418"),
    ]

    private static let linkErrors: [Golden] = [
        Golden(
            MachineSyncEnrollmentLinkError.unsupportedScheme,
            #"Not an Enrollment Link. It starts with codexbar-sync-enroll:\/\/."#,
            reason: "invalid_enrollment_link"),
        Golden(
            MachineSyncEnrollmentLinkError.pairingLink,
            "This is a Pairing Link, which joins a Sync Group that already exists.",
            reason: "is_pairing_link"),
        Golden(
            MachineSyncEnrollmentLinkError.missingToken,
            "The Enrollment Link has no Enrollment Token after '#'. Copy the whole link again.",
            reason: "invalid_enrollment_link"),
        Golden(
            MachineSyncEnrollmentLinkError.invalidToken,
            "The Enrollment Token in this link is not valid. Copy the whole link again.",
            reason: "invalid_enrollment_link"),
        Golden(
            MachineSyncPairingLinkError.unsupportedScheme,
            #"Not a Machine Sync address. Use an https:\/\/ or http:\/\/ server URL."#,
            reason: "invalid_address"),
        Golden(
            MachineSyncPairingLinkError.unexpectedQuery,
            "The server address must not contain a query string.",
            reason: "invalid_address"),
        Golden(
            MachineSyncPairingLinkError.missingHost,
            "The server address has no host.",
            reason: "invalid_address"),
        Golden(
            MachineSyncPairingLinkError.invalidHost,
            "The server host may only contain letters, digits, '.', and '-'.",
            reason: "invalid_address"),
        Golden(
            MachineSyncPairingLinkError.invalidPort,
            "The server port must be a number from 1 to 65535.",
            reason: "invalid_address"),
        Golden(
            MachineSyncPairingLinkError.missingRootKey,
            "The Pairing Link has no key after '#'.",
            reason: "invalid_key"),
        Golden(
            MachineSyncPairingLinkError.invalidRootKey,
            "The Pairing Link key is not valid. Copy the whole link again.",
            reason: "invalid_key"),
    ]

    private static let foreignError = Golden(ForeignError(), "The disk is full.", reason: nil)

    private static var table: [Golden] {
        self.machineErrors + self.serverErrors + self.linkErrors + [self.foreignError]
    }

    private static func render(_ error: any Error, pretty: Bool) -> String {
        CodexBarCLI.renderProviderPayloads(
            [CodexBarCLI.syncFailurePayload(MachineSyncFailure(error))],
            output: CLIOutputPreferences(format: .json, jsonOnly: false, pretty: pretty))
    }

    @Test
    func `pretty JSON output is exact for every error`() {
        for golden in Self.table {
            #expect(Self.render(golden.error, pretty: true) == golden.json)
        }
    }

    @Test
    func `an error without a reason has no reason key`() {
        #expect(!Self.render(ForeignError(), pretty: true).contains("reason"))
    }

    /// `syncFailurePayload` copies upstream's payload to add a reason; without one, both must print the same.
    @Test
    func `without a reason the output matches upstream's own error output`() {
        let upstream = CodexBarCLI.makeCLIErrorPayload(
            message: "The disk is full.",
            code: .failure,
            kind: .runtime,
            pretty: true)
        #expect(Self.render(ForeignError(), pretty: true) == upstream)
    }

    /// Mistakes in a `sync` command's own arguments go through upstream's exit and carry no reason.
    @Test
    func `argument errors keep their exact JSON`() {
        let output = CodexBarCLI.makeCLIErrorPayload(
            message: "Missing --server <url>.",
            code: .failure,
            kind: .args,
            pretty: true)
        #expect(output == """
        [
          {
            "error" : {
              "code" : 1,
              "kind" : "args",
              "message" : "Missing --server <url>."
            },
            "provider" : "cli",
            "source" : "cli"
          }
        ]
        """)
    }

    /// Compact output doesn't sort its keys, so its text differs between runs.
    @Test
    func `compact JSON output is one line with the same content`() throws {
        for golden in Self.table {
            let compact = Self.render(golden.error, pretty: false)
            #expect(!compact.contains("\n"))
            let object = try #require(JSONSerialization.jsonObject(with: Data(compact.utf8)) as? NSArray)
            let expected = try #require(JSONSerialization.jsonObject(with: Data(golden.json.utf8)) as? NSArray)
            #expect(object == expected)
        }
    }
}
