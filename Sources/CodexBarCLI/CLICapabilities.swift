import Foundation

// MARK: - UsageBar CLI capabilities

/// Features this `codexbar` build has, for clients that check before they use one: the GNOME extension's
/// Settings runs `codexbar --version --json`, and anything talking to `codexbar serve` reads `GET /health`.
/// Both take them from `CLICapabilitiesPayload`, so the two can't disagree.
///
/// The extension's feature table, the list in `docs/cli.md` and the one in the tests are generated from this enum.
/// Each case's comment ends with two fields: `Label` is the name Settings shows, and `Since` is the first UsageBar
/// version with the feature (the `usagebarVersion` scale, not upstream's). After a change here, run
/// `python3 linux/usagebar-gnome/tools/gen-capabilities.py`; the fork lint fails while a copy is stale.
enum CLICapability: String, CaseIterable, Encodable, Sendable {
    /// `codexbar sync` and serve's `/sync/status` and `/sync/push`.
    /// - Label: Machine Sync
    /// - Since: 1.0.0
    case machineSync
    /// serve's `GET /usage?accounts=all`: one row per Provider Account, each with `accountId`, `accountSource`,
    /// `accountLabel`, `active` and `updatedAt` (CLIServeProviderAccounts.swift).
    /// - Label: Several accounts per provider
    /// - Since: 1.1.0-rc.4
    case providerAccountRows
    /// serve's `GET /accounts/kinds`: the kind of Provider Account each provider can add
    /// (CLIServeProviderAccountActions.swift).
    /// - Label: Adding accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountKinds
    /// serve's `GET /accounts?provider=<id>`: the token accounts a provider's `/usage` row uses, including an only
    /// account (CLIServeProviderAccountActions.swift).
    /// - Label: Listing accounts
    /// - Since: 1.1.0-rc.6
    case providerAccountList
    /// serve's `POST /accounts/add`: store a labelled key or cookie as a new Provider Account.
    /// - Label: Adding key accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountAddKey
    /// `/accounts/kinds` may report `cli-login` (Codex), which clients add by running `codexbar codex-accounts add`
    /// in a terminal (CLICodexAccountsAdd.swift, #169).
    /// - Label: Adding Codex accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountAddCliLogin
    /// serve's `POST /accounts/rename`: relabel one Provider Account by its `accountId`.
    /// - Label: Renaming accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountRename
    /// serve's `POST /accounts/remove`: delete one Provider Account by its `accountId`.
    /// - Label: Removing accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountRemove
    /// serve's `POST /accounts/claude-swap/detect` and `codexbar claude add-account`: add a Claude account through
    /// claude-swap (`claude-swap` kind, CLIServeClaudeSwapSetup.swift and CLIClaudeSwapAddAccount.swift).
    /// - Label: Adding Claude accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountAddClaudeSwap
    /// serve's `POST /accounts/switch`: make a claude-swap slot Claude Code's active account
    /// (CLIServeClaudeSwapSwitch.swift), or repair the active slot's login. Rows it can target carry
    /// `canSwitch: true` or `canReauthenticate: true`.
    /// - Label: Switching Claude accounts
    /// - Since: 1.1.0-rc.4
    case providerAccountSwitch

    /// The account actions. serve lists them on `/health` only when it was started with an action token
    /// (CLIServeActionGuard.swift), since it refuses every one of them without it.
    static let accountActions: Set<CLICapability> = [
        .providerAccountKinds,
        .providerAccountList,
        .providerAccountAddKey,
        .providerAccountAddCliLogin,
        .providerAccountRename,
        .providerAccountRemove,
        .providerAccountAddClaudeSwap,
        .providerAccountSwitch,
    ]
}

/// What `codexbar --version --json` prints. serve's `GET /health` is upstream's own response plus this payload's
/// `usagebarVersion`, `upstreamBase` and `capabilities` (`addingForkHealthFields`, CLIServeForkRoutes.swift).
///
/// `version` is what `codexbar --version` prints (the VERSION file next to the binary). A UsageBar release
/// writes it as `<upstream base>+usagebar.<UsageBar version>` (linux/release/resolve-version.sh), and the two
/// halves are reported on their own. A build whose version isn't in that form (a dev build, upstream's own
/// CLI) reports neither half. Absent values are left out of the JSON, as upstream's `/health` does for `version`.
struct CLICapabilitiesPayload: Encodable, Equatable, Sendable {
    let version: String?
    let usagebarVersion: String?
    let upstreamBase: String?
    let capabilities: [CLICapability]

    /// `accountActions`: false for a serve without an action token, which can't run the account actions.
    init(version: String?, accountActions: Bool = true) {
        self.version = version
        let parts = version.flatMap(Self.releaseParts(of:))
        self.upstreamBase = parts?.upstreamBase
        self.usagebarVersion = parts?.usagebarVersion
        self.capabilities = CLICapability.allCases
            .filter { accountActions || !CLICapability.accountActions.contains($0) }
    }

    /// Splits `<upstream base>+usagebar.<UsageBar version>`; nil when `version` isn't in that form.
    static func releaseParts(of version: String) -> (upstreamBase: String, usagebarVersion: String)? {
        guard let marker = version.range(of: "+usagebar.") else { return nil }
        let upstreamBase = String(version[..<marker.lowerBound])
        let usagebarVersion = String(version[marker.upperBound...])
        guard !upstreamBase.isEmpty, !usagebarVersion.isEmpty else { return nil }
        return (upstreamBase, usagebarVersion)
    }

    private enum CodingKeys: String, CodingKey {
        case version
        case usagebarVersion
        case upstreamBase
        case capabilities
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(self.version, forKey: .version)
        try container.encodeIfPresent(self.usagebarVersion, forKey: .usagebarVersion)
        try container.encodeIfPresent(self.upstreamBase, forKey: .upstreamBase)
        try container.encode(self.capabilities, forKey: .capabilities)
    }
}

extension CodexBarCLI {
    /// `codexbar --version --json` (or `-V --json`): the capabilities payload instead of the version line. Runs
    /// from `main()`'s version fast path, before config, logging, plugins or any provider code, so it reads
    /// nothing but the VERSION file and can't touch accounts, credentials or the network.
    static func forkPrintVersionJSONIfRequested(argv: [String]) {
        guard let json = self.forkVersionJSON(argv: argv, version: self.currentVersion()) else { return }
        print(json)
        self.platformExit(0)
    }

    /// The `--version --json` output for `argv`, or nil when `argv` doesn't ask for JSON.
    static func forkVersionJSON(argv: [String], version: String?) -> String? {
        guard argv.contains("--json") else { return nil }
        return self.encodeJSON(CLICapabilitiesPayload(version: version), pretty: true)
    }
}
