import CodexBarCore
import Foundation

/// How `sync` commands report Core's errors. Core says what went wrong; the hints naming commands and flags are added
/// here, for text output only, because JSON output and `serve` feed surfaces that have no command line. Mistakes in a
/// command's own arguments don't come through here.
extension CodexBarCLI {
    /// Without a hint, for JSON output and `serve`.
    static func syncErrorMessage(_ error: Error) -> String {
        MachineSyncFailure(error).message
    }

    /// The `reason` a JSON error carries, for errors that have one.
    static func syncErrorReason(_ error: Error) -> String? {
        MachineSyncFailure(error).reason
    }

    /// With the hint for its reason, for text output.
    static func syncErrorText(_ error: Error) -> String {
        self.syncFailureText(MachineSyncFailure(error), command: self.syncRefusedCommand(error))
    }

    /// - Parameter command: the subcommand that refused to act on this Machine, for `is_this_machine`.
    static func syncFailureText(_ failure: MachineSyncFailure, command: String? = nil) -> String {
        guard let hint = self.syncErrorHint(reason: failure.reason, command: command) else { return failure.message }
        return "\(failure.message) \(hint)"
    }

    /// What `syncFail` prints: the hint is left out when `output` is JSON.
    static func syncFailMessage(_ error: Error, output: CLIOutputPreferences) -> String {
        output.usesJSONOutput ? self.syncErrorMessage(error) : self.syncErrorText(error)
    }

    /// Exits with `error`, adding its `reason` to JSON output.
    static func syncFail(_ error: Error, output: CLIOutputPreferences) -> Never {
        self.exit(
            code: .failure,
            message: self.syncFailMessage(error, output: output),
            output: output,
            kind: .runtime,
            reason: self.syncErrorReason(error))
    }

    static func syncFail(_ failure: MachineSyncFailure, output: CLIOutputPreferences) -> Never {
        self.exit(
            code: .failure,
            message: output.usesJSONOutput ? failure.message : self.syncFailureText(failure),
            output: output,
            kind: .runtime,
            reason: failure.reason)
    }

    private static func syncRefusedCommand(_ error: Error) -> String? {
        guard case let .isThisMachine(command)? = error as? MachineSyncError else { return nil }
        return command
    }

    private static func syncErrorHint(reason: String?, command: String?) -> String? {
        switch reason {
        case "not_paired":
            "Run `codexbar sync create --server <url>` to start a Sync Group, or "
                + "`codexbar sync pair <link>` to join one."
        case "enrollment_required":
            "Pass it with --token."
        case "cleartext_not_confirmed":
            "Pass --yes to continue anyway."
        case "machine_not_found":
            "Run `codexbar sync status` to list them."
        case "is_this_machine":
            command.map {
                "Run `codexbar sync \($0)` from another Machine, or `codexbar sync leave` to unpair this one."
            }
        case "is_pairing_link":
            "Use `codexbar sync pair` to join it, or paste an Enrollment Link to create a new one."
        default:
            nil
        }
    }
}
