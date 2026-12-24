import CodexBarCore
import Commander
import Foundation

extension CodexBarCLI {
    static func runSync(path: [String], values: ParsedValues) async {
        switch path {
        case ["sync", "create"]:
            await self.runSyncCreate(values)
        case ["sync", "pair"]:
            await self.runSyncPair(values)
        case ["sync", "status"]:
            await self.runSyncStatus(values)
        case ["sync", "install-timer"]:
            await self.runSyncInstallTimer(values)
        case ["sync", "info"]:
            await self.runSyncInfo(values)
        case ["sync", "settings"]:
            self.runSyncSettings(values)
        case ["sync", "link"], ["sync", "rename"], ["sync", "retire"], ["sync", "forget"], ["sync", "leave"]:
            await self.runSyncManage(path[1], values: values)
        default:
            await self.runSyncPush(values)
        }
    }

    static func runSyncCreate(_ values: ParsedValues) async {
        let output = CLIOutputPreferences.from(values: values)
        let source: SyncCreateSource
        do {
            source = try SyncCreateSource(values: values, readStdin: Self.readSyncStdin)
        } catch let error as SyncCreateArgumentError {
            Self.exit(code: .failure, message: error.message, output: output, kind: .args)
        } catch {
            Self.syncFail(error, output: output)
        }

        let result: MachineSyncCreateResult
        do {
            result = try await Self.syncCreate(
                source,
                displayName: values.options["name"]?.last,
                replacingExisting: values.flags.contains("replace"),
                confirmation: SyncConfirmation(values: values, output: output),
                environment: Self.syncEnvironment())
        } catch {
            Self.syncFail(error, output: output)
        }

        // The group exists and the link is saved; a failed first push is retried by the next `sync push`.
        var pushError: Error?
        do {
            _ = try await MachineSyncPusher.push(environment: Self.syncEnvironment())
        } catch {
            pushError = error
        }

        switch output.format {
        case .text:
            print(Self.syncCreateText(result, pushError: pushError.map(Self.syncErrorText)))
        case .json:
            Self.printJSON(
                SyncCreatePayload(
                    pairingLink: result.link.link,
                    machineId: result.settings.machineID,
                    displayName: result.settings.displayName,
                    server: result.link.baseURL,
                    pushError: pushError.map(Self.syncErrorMessage),
                    pushErrorReason: pushError.flatMap(Self.syncErrorReason)),
                pretty: output.pretty)
        }
        Self.exit(code: .success, output: output)
    }

    static func runSyncPush(_ values: ParsedValues) async {
        let output = CLIOutputPreferences.from(values: values)
        let outcome: MachineSyncPushOutcome
        do {
            outcome = try await MachineSyncPusher.push(environment: Self.syncEnvironment())
        } catch {
            Self.syncFail(error, output: output)
        }
        switch output.format {
        case .text:
            print(Self.syncPushText(outcome))
        case .json:
            Self.printJSON(SyncPushPayload(outcome), pretty: output.pretty)
        }
        Self.exit(code: .success, output: output)
    }

    static func runSyncPair(_ values: ParsedValues) async {
        let output = CLIOutputPreferences.from(values: values)
        // `-` reads the link from stdin, so it never shows up in the process list or shell history.
        let rawLink = values.positional.first == "-" ? Self.readSyncStdin() : values.positional.first ?? ""
        guard !rawLink.isEmpty else {
            Self.exit(code: .failure, message: "Missing <pairing-link>.", output: output, kind: .args)
        }

        let result: MachineSyncPairResult
        do {
            result = try await Self.syncPair(
                rawLink,
                displayName: values.options["name"]?.last,
                confirmation: SyncConfirmation(values: values, output: output),
                environment: Self.syncEnvironment())
        } catch {
            Self.syncFail(error, output: output)
        }

        // Paired and saved; a failed backfill is finished by the next `sync push`.
        var outcome: MachineSyncPushOutcome?
        var pushError: Error?
        do {
            outcome = try await MachineSyncPusher.push(environment: Self.syncEnvironment())
        } catch {
            pushError = error
        }
        let backfilledDays = Self.uploadedDays(outcome)

        switch output.format {
        case .text:
            print(Self.syncPairText(
                result,
                backfilledDays: backfilledDays,
                pushError: pushError.map(Self.syncErrorText)))
        case .json:
            Self.printJSON(
                SyncPairPayload(
                    machineId: result.settings.machineID,
                    displayName: result.settings.displayName,
                    server: result.link.baseURL,
                    backfilledDays: backfilledDays,
                    pushError: pushError.map(Self.syncErrorMessage),
                    pushErrorReason: pushError.flatMap(Self.syncErrorReason)),
                pretty: output.pretty)
        }
        Self.exit(code: .success, output: output)
    }

    static func runSyncStatus(_ values: ParsedValues) async {
        let output = CLIOutputPreferences.from(values: values)
        let snapshot: MachineSyncSnapshot
        do {
            snapshot = try await Self.readSyncStatus(values, environment: Self.syncEnvironment())
        } catch let error as SyncStatusArgumentError {
            Self.exit(code: .failure, message: error.message, output: output, kind: .args)
        } catch {
            Self.syncFail(error, output: output)
        }
        // Without any earlier data to show, a failed refresh fails the command.
        if snapshot.status == nil, let failure = snapshot.failure {
            Self.syncFail(failure, output: output)
        }

        switch output.format {
        case .text:
            print(Self.syncStatusText(snapshot))
        case .json:
            Self.printJSON(SyncStatusPayload(snapshot), pretty: output.pretty)
        }
        Self.exit(code: .success, output: output)
    }

    /// Refreshes and reads this Machine's Sync Group, with the Reporting Day `values` ask for.
    static func readSyncStatus(
        _ values: ParsedValues,
        environment: MachineSyncEnvironment) async throws -> MachineSyncSnapshot
    {
        let session = try MachineSyncSession.open(environment: environment)
        return try await MachineSyncSnapshot.read(
            session: session,
            refresh: true,
            reportingDay: Self.syncStatusReportingDay(values, saved: session.settings.reportingDay),
            environment: environment)
    }

    /// The saved Reporting Day with `--timezone` and `--day-start` applied; each replaces only its own half.
    static func syncStatusReportingDay(
        _ values: ParsedValues,
        saved: MachineSyncReportingDay?) throws -> MachineSyncReportingDay
    {
        var reportingDay = saved ?? MachineSyncReportingDay()
        if let timeZone = values.options["timezone"]?.last {
            reportingDay.timeZone = timeZone
        }
        if let rawHour = values.options["dayStart"]?.last {
            guard let hour = Int(rawHour) else {
                throw SyncStatusArgumentError(message: "--day-start takes an hour from 0 to 23.")
            }
            reportingDay.startHour = hour
        }
        guard reportingDay.isValid else {
            throw SyncStatusArgumentError(
                message: "Invalid Reporting Day: use an IANA timezone (e.g. Europe/Berlin) and a start hour 0-23.")
        }
        return reportingDay
    }

    /// Asks about plain http if `source` needs it, then creates the Sync Group.
    static func syncCreate(
        _ source: SyncCreateSource,
        displayName: String?,
        replacingExisting: Bool = false,
        confirmation: SyncConfirmation,
        environment: MachineSyncEnvironment) async throws -> MachineSyncCreateResult
    {
        // Parsed with a throwaway key so the question comes before any request. `create` reports a bad address.
        let preview = try? MachineSyncPairingLink(serverURL: source.serverURL, rootKey: .generate())
        return try await MachineSyncGroupCreator.create(
            serverURL: source.serverURL,
            enrollmentToken: source.enrollmentToken,
            displayName: displayName,
            allowCleartext: preview.map { self.confirmCleartext($0, confirmation: confirmation) } ?? false,
            replacingExisting: replacingExisting,
            environment: environment)
    }

    /// Asks about plain http if `rawLink` needs it, then joins its Sync Group.
    static func syncPair(
        _ rawLink: String,
        displayName: String?,
        confirmation: SyncConfirmation,
        environment: MachineSyncEnvironment) async throws -> MachineSyncPairResult
    {
        // Before parsing, so a paired Machine isn't sent back to copy a bad link again.
        guard try environment.store.loadSettings()?.isPaired != true else { throw MachineSyncError.alreadyPaired }
        let link = try MachineSyncPairingLink(parsing: rawLink.trimmingCharacters(in: .whitespacesAndNewlines))
        return try await MachineSyncPairer.pair(
            link: link,
            displayName: displayName,
            allowCleartext: self.confirmCleartext(link, confirmation: confirmation),
            environment: environment)
    }

    /// `true` unless `link` is plain http to a host that isn't loopback and the user didn't pass `--yes` or
    /// answer yes at the prompt (§2). Non-interactive runs without `--yes` are refused.
    private static func confirmCleartext(_ link: MachineSyncPairingLink, confirmation: SyncConfirmation) -> Bool {
        guard link.cleartextWarning else { return true }
        confirmation.warn(self.syncCleartextWarning(host: link.host))
        return confirmation.confirm("Continue over plain http:// anyway?")
    }

    private static func uploadedDays(_ outcome: MachineSyncPushOutcome?) -> Int {
        guard case let .pushed(uploaded, _) = outcome else { return 0 }
        return uploaded.count(where: { MachineSyncDay.utcDate(fromBlobName: $0) != nil })
    }

    static func syncEnvironment() -> MachineSyncEnvironment {
        MachineSyncEnvironment(clientVersion: currentVersion() ?? "unknown")
    }

    private static func readSyncStdin() -> String {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        return String(bytes: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    static func syncCleartextWarning(host: String) -> String {
        "Warning: http:// sends this Sync Group's credential to \(host) unencrypted. "
            + "Spend stays end-to-end encrypted, but anyone on the network path could write to the group. "
            + "Use https:// unless \(host) is on a private network you trust.\n"
    }

    static func syncCreateText(_ result: MachineSyncCreateResult, pushError: String?) -> String {
        var lines = [
            "Created a Sync Group on \(result.link.baseURL).",
            "This Machine is \"\(result.settings.displayName ?? result.settings.machineID)\".",
        ]
        if let pushError {
            lines.append("The first push failed and will be retried by `codexbar sync push`: \(pushError)")
        }
        lines += [
            "",
            "Pairing Link:",
            "  \(result.link.link)",
            "",
            "Store this link somewhere safe, such as a password manager. It is the only way to recover this",
            "Sync Group, and anyone who has it can read and change the Spend of every Machine in it.",
        ]
        return lines.joined(separator: "\n")
    }

    static func syncPairText(_ result: MachineSyncPairResult, backfilledDays: Int, pushError: String?) -> String {
        var lines = [
            "Joined the Sync Group on \(result.link.baseURL).",
            "This Machine is \"\(result.settings.displayName ?? result.settings.machineID)\".",
        ]
        if let pushError {
            lines.append("The backfill failed and will be finished by `codexbar sync push`: \(pushError)")
        } else {
            lines.append("Backfilled \(backfilledDays) \(backfilledDays == 1 ? "day" : "days") of Spend.")
        }
        lines.append("Run `codexbar sync status` to see every Machine.")
        return lines.joined(separator: "\n")
    }

    /// When the Sync Group's writes stop, or how long its data stays readable once they have. Dates are in the
    /// Reporting Day's time zone.
    static func syncExpiryText(_ expiresAt: Date, status: MachineSyncStatus) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: status.reportingDay.timeZone) ?? .current
        formatter.dateFormat = "yyyy-MM-dd"
        let left = expiresAt.timeIntervalSince(status.generatedAt)
        if left > 0 {
            let days = Int((left / 86400).rounded(.up))
            return "Sync ends in \(days) \(days == 1 ? "day" : "days") (\(formatter.string(from: expiresAt)))."
        }
        guard -left < MachineSyncStatus.readOnlyWindow else { return "Sync has ended." }
        let readOnlyUntil = expiresAt.addingTimeInterval(MachineSyncStatus.readOnlyWindow)
        return "Sync has ended, data is read-only until \(formatter.string(from: readOnlyUntil))."
    }

    /// Every Machine, under a note saying how old the data is when the refresh failed.
    static func syncStatusText(_ snapshot: MachineSyncSnapshot) -> String {
        guard let status = snapshot.status else { return snapshot.failure.map { Self.syncFailureText($0) } ?? "" }
        let text = Self.syncMachinesText(status)
        guard let failure = snapshot.failure else { return text }
        let age = snapshot.refreshedAt.map { "from \(Self.syncLastSeenText($0, now: status.generatedAt))" }
            ?? "of unknown age"
        return "Stale: showing data \(age). \(Self.syncFailureText(failure))\n\n\(text)"
    }

    private static func syncMachinesText(_ status: MachineSyncStatus) -> String {
        let boundary = String(format: "%02d:00", status.reportingDay.startHour)
        var lines = [
            "Today is \(status.today) (Reporting Day: \(status.reportingDay.timeZone), days start at \(boundary)).",
        ]
        if let expiresAt = status.expiresAt {
            lines.append(Self.syncExpiryText(expiresAt, status: status))
        }
        if status.machines.isEmpty {
            lines.append("")
            lines.append("No Machine has pushed Spend yet.")
        }
        for machine in status.machines {
            var header = machine.displayName
            if machine.isThisMachine {
                header += " (this Machine)"
            }
            let state = machine.retired ? "retired" : machine.active ? "active" : "inactive"
            header += " · \(state) · last seen \(Self.syncLastSeenText(machine.lastSeen, now: status.generatedAt))"
            lines += ["", header]
            lines.append("  Today    \(Self.syncSpendText(machine.today))")
            lines.append("  30 days  \(Self.syncSpendText(machine.last30Days))")
            if let coverage = machine.coverage {
                lines.append("  Coverage \(coverage.from) to \(coverage.to)")
            } else {
                lines.append("  Coverage none yet")
            }
            let width = machine.models.map { $0.provider.count + $0.model.count + 1 }.max() ?? 0
            for model in machine.models {
                let label = "\(model.provider) \(model.model)"
                let padding = String(repeating: " ", count: width - label.count)
                lines.append("    \(label)\(padding)  \(Self.syncCostText(model.spend))")
            }
        }
        if status.machines.count > 1 {
            lines += [
                "",
                "All Machines: today \(Self.syncCostText(status.total.today)) · "
                    + "30 days \(Self.syncCostText(status.total.last30Days))",
            ]
        }
        if !status.errors.isEmpty {
            let names = Dictionary(
                status.machines.map { ($0.machineId, $0.displayName) },
                uniquingKeysWith: { first, _ in first })
            lines += ["", "Skipped \(status.errors.count) unreadable \(status.errors.count == 1 ? "blob" : "blobs"):"]
            for error in status.errors {
                lines.append("  \(names[error.machineID] ?? error.machineID) \(error.name): \(error.reason)")
            }
        }
        return lines.joined(separator: "\n")
    }

    private static func syncCostText(_ spend: MachineSyncStatus.Spend) -> String {
        if spend.costUSD == nil, spend.costIncomplete { return "unpriced" }
        let cost = UsageFormatter.currencyString(spend.costUSD ?? 0, currencyCode: "USD")
        return spend.costIncomplete ? "\(cost) + unpriced" : cost
    }

    private static func syncSpendText(_ spend: MachineSyncStatus.Spend) -> String {
        "\(self.syncCostText(spend)) · \(UsageFormatter.tokenCountString(spend.totalTokens)) tokens · "
            + "\(spend.requests) \(spend.requests == 1 ? "request" : "requests")"
    }

    static func syncLastSeenText(_ lastSeen: Date?, now: Date) -> String {
        guard let lastSeen else { return "never" }
        let seconds = Int(now.timeIntervalSince(lastSeen))
        switch seconds {
        case ..<60: return "just now"
        case ..<3600: return "\(seconds / 60) min ago"
        case ..<86400: return "\(seconds / 3600) h ago"
        default: return "\(seconds / 86400) d ago"
        }
    }

    static func syncPushText(_ outcome: MachineSyncPushOutcome) -> String {
        switch outcome {
        case let .pushed(uploaded, _) where uploaded.isEmpty:
            "Nothing new to push."
        case let .pushed(uploaded, _):
            "Pushed \(uploaded.joined(separator: ", "))."
        case .skippedLocked:
            "Another push is already running on this Machine; skipped."
        case let .backingOff(until):
            "Waiting after a sync error; next attempt after \(ISO8601DateFormatter().string(from: until))."
        }
    }
}

private struct SyncCreatePayload: Encodable {
    let pairingLink: String
    let machineId: String
    let displayName: String?
    let server: String
    let pushError: String?
    let pushErrorReason: String?
}

private struct SyncPairPayload: Encodable {
    let machineId: String
    let displayName: String?
    let server: String
    let backfilledDays: Int
    let pushError: String?
    let pushErrorReason: String?
}

/// A `sync status` flag that can't be used.
struct SyncStatusArgumentError: Error, Equatable {
    let message: String
}

/// `sync status --json`: every `MachineSyncStatus` field at the top level, plus how fresh the data is.
struct SyncStatusPayload: Encodable {
    private enum CodingKeys: String, CodingKey {
        case refreshedAt
        case error
        case reason
    }

    let snapshot: MachineSyncSnapshot

    init(_ snapshot: MachineSyncSnapshot) {
        self.snapshot = snapshot
    }

    func encode(to encoder: any Encoder) throws {
        try self.snapshot.status?.encode(to: encoder)
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(self.snapshot.refreshedAt, forKey: .refreshedAt)
        // Only after a failed refresh. `errors`, from the status, lists unreadable blobs instead.
        try container.encodeIfPresent(self.snapshot.failure?.message, forKey: .error)
        try container.encodeIfPresent(self.snapshot.failure?.reason, forKey: .reason)
    }
}

struct SyncPushPayload: Encodable {
    let status: String
    let uploaded: [String]
    let unchanged: Int
    let nextAttemptAt: String?

    init(_ outcome: MachineSyncPushOutcome) {
        switch outcome {
        case let .pushed(uploaded, unchanged):
            self.status = "pushed"
            self.uploaded = uploaded
            self.unchanged = unchanged
            self.nextAttemptAt = nil
        case .skippedLocked:
            self.status = "locked"
            self.uploaded = []
            self.unchanged = 0
            self.nextAttemptAt = nil
        case let .backingOff(until):
            self.status = "backing_off"
            self.uploaded = []
            self.unchanged = 0
            self.nextAttemptAt = ISO8601DateFormatter().string(from: until)
        }
    }
}

struct SyncCreateOptions: CommanderParsable {
    @Flag(names: [.short("v"), .long("verbose")], help: "Enable verbose logging")
    var verbose: Bool = false

    @Flag(name: .long("json-output"), help: "Emit machine-readable logs")
    var jsonOutput: Bool = false

    @Option(name: .long("log-level"), help: "Set log level (trace|verbose|debug|info|warning|error|critical)")
    var logLevel: String?

    @Option(name: .long("format"), help: "Output format: text | json")
    var format: OutputFormat?

    @Flag(name: .long("json"), help: "")
    var jsonShortcut: Bool = false

    @Flag(name: .long("json-only"), help: "Emit JSON only (suppress non-JSON output)")
    var jsonOnly: Bool = false

    @Flag(name: .long("pretty"), help: "Pretty-print JSON output")
    var pretty: Bool = false

    @Argument(help: "Enrollment Link (codexbar-sync-enroll://...), or - to read it from stdin")
    var link: String = ""

    @Option(name: .long("server"), help: "Sync Server URL (https://...)")
    var server: String?

    @Option(name: .long("token"), help: "Enrollment Token, when the server requires one")
    var token: String?

    @Option(name: .long("name"), help: "Display name for this Machine (default: hostname)")
    var name: String?

    @Flag(name: .long("replace"), help: "Move this Machine out of its current Sync Group into the new one")
    var replace: Bool = false

    @Flag(names: [.short("y"), .long("yes")], help: "Use plain http:// to a non-loopback host without asking")
    var yes: Bool = false
}

struct SyncPushOptions: CommanderParsable {
    @Flag(names: [.short("v"), .long("verbose")], help: "Enable verbose logging")
    var verbose: Bool = false

    @Flag(name: .long("json-output"), help: "Emit machine-readable logs")
    var jsonOutput: Bool = false

    @Option(name: .long("log-level"), help: "Set log level (trace|verbose|debug|info|warning|error|critical)")
    var logLevel: String?

    @Option(name: .long("format"), help: "Output format: text | json")
    var format: OutputFormat?

    @Flag(name: .long("json"), help: "")
    var jsonShortcut: Bool = false

    @Flag(name: .long("json-only"), help: "Emit JSON only (suppress non-JSON output)")
    var jsonOnly: Bool = false

    @Flag(name: .long("pretty"), help: "Pretty-print JSON output")
    var pretty: Bool = false
}

struct SyncPairOptions: CommanderParsable {
    @Flag(names: [.short("v"), .long("verbose")], help: "Enable verbose logging")
    var verbose: Bool = false

    @Flag(name: .long("json-output"), help: "Emit machine-readable logs")
    var jsonOutput: Bool = false

    @Option(name: .long("log-level"), help: "Set log level (trace|verbose|debug|info|warning|error|critical)")
    var logLevel: String?

    @Option(name: .long("format"), help: "Output format: text | json")
    var format: OutputFormat?

    @Flag(name: .long("json"), help: "")
    var jsonShortcut: Bool = false

    @Flag(name: .long("json-only"), help: "Emit JSON only (suppress non-JSON output)")
    var jsonOnly: Bool = false

    @Flag(name: .long("pretty"), help: "Pretty-print JSON output")
    var pretty: Bool = false

    @Argument(help: "Pairing Link (codexbar-sync://...), or - to read it from stdin")
    var link: String = ""

    @Option(name: .long("name"), help: "Display name for this Machine (default: hostname)")
    var name: String?

    @Flag(names: [.short("y"), .long("yes")], help: "Pair over plain http:// to a non-loopback host without asking")
    var yes: Bool = false
}

struct SyncStatusOptions: CommanderParsable {
    @Flag(names: [.short("v"), .long("verbose")], help: "Enable verbose logging")
    var verbose: Bool = false

    @Flag(name: .long("json-output"), help: "Emit machine-readable logs")
    var jsonOutput: Bool = false

    @Option(name: .long("log-level"), help: "Set log level (trace|verbose|debug|info|warning|error|critical)")
    var logLevel: String?

    @Option(name: .long("format"), help: "Output format: text | json")
    var format: OutputFormat?

    @Flag(name: .long("json"), help: "")
    var jsonShortcut: Bool = false

    @Flag(name: .long("json-only"), help: "Emit JSON only (suppress non-JSON output)")
    var jsonOnly: Bool = false

    @Flag(name: .long("pretty"), help: "Pretty-print JSON output")
    var pretty: Bool = false

    @Option(name: .long("timezone"), help: "Reporting Day timezone (IANA, e.g. Europe/Berlin; default: system)")
    var timezone: String?

    @Option(name: .long("day-start"), help: "Hour (0-23) at which a Reporting Day starts (default: 0)")
    var dayStart: String?
}
