import CodexBarCore
import Commander
import Foundation

/// Where `sync create` gets its Sync Server address and Enrollment Token: an Enrollment Link, or
/// `--server` with an optional `--token`.
struct SyncCreateSource: Equatable {
    let serverURL: String
    let enrollmentToken: String?

    /// `readStdin` runs only for a link given as `-`, which keeps the token out of the process list.
    init(values: ParsedValues, readStdin: () -> String) throws {
        let server = values.options["server"]?.last
        let token = values.options["token"]?.last
        guard let argument = values.positional.first, !argument.isEmpty else {
            guard let server else {
                throw SyncCreateArgumentError(message: "Missing <enrollment-link> or --server <url>.")
            }
            self.serverURL = server
            self.enrollmentToken = token
            return
        }
        guard server == nil, token == nil else {
            throw SyncCreateArgumentError(
                message: "An Enrollment Link already has the server and token; leave out --server and --token.")
        }
        guard values.positional.count == 1 else {
            throw SyncCreateArgumentError(message: "Pass one <enrollment-link>.")
        }
        let rawLink = argument == "-" ? readStdin() : argument
        guard !rawLink.isEmpty else {
            throw SyncCreateArgumentError(message: "Missing <enrollment-link> on stdin.")
        }
        let link = try MachineSyncEnrollmentLink(parsing: rawLink)
        self.serverURL = link.serverURL
        self.enrollmentToken = link.token
    }
}

struct SyncCreateArgumentError: Error, Equatable {
    let message: String
}
