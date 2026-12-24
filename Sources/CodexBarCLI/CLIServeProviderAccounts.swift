import CodexBarCore
import Foundation

// MARK: - Provider Account rows on serve's /usage

/// `GET /usage?accounts=all`: one `/usage` row per Provider Account, for clients that saw the
/// `providerAccountRows` capability on `/health`. Plain `/usage` never reaches this file, so it stays upstream's
/// single-account answer.
///
/// A provider with two or more token accounts (and a source mode that uses them) gets one row per account, fetched
/// one after another through upstream's own per-account fetch, each carrying `ProviderAccountRowFields`. With
/// claude-swap enabled, Claude gets one row per claude-swap slot from a single list read (CLIServeClaudeSwap.swift)
/// instead. Codex gets one row per reconciled account once it has a managed account of its own
/// (`CLIServeCodexAccounts.swift`). Every other provider, including one with a single account, gets exactly the row
/// plain `/usage` gives it.
///
/// Each token or Codex account's fetch gets its own share of the provider's fetch budget, so one that hangs costs
/// only its own row (`fetchProviderAccountOutputs`).
///
/// Tagging is all or nothing per provider: once a provider has Provider Accounts, every row it returns carries one
/// account's fields, including a provider-level timeout, which becomes one error row per account. Clients can rely
/// on that, and serve's per-account last-good merge (keyed on each row's `accountId`) restores each account.
extension CodexBarCLI {
    /// Fetches one provider's usage for one account (`selector`), or with upstream's default selection when
    /// `selector` is nil. Live serve maps the selector onto upstream's `fetchUsageOutputs`; tests pass a stub, so no
    /// test reaches a provider. The rows it returns need no particular cache key: serve tags them with the account.
    typealias ProviderAccountUsageFetch = @Sendable (UsageProvider, ProviderAccountSelector?) async
        -> UsageCommandOutput

    static let providerAccountsQueryValue = "all"

    static func isProviderAccountUsageRequest(_ request: CLILocalHTTPRequest) -> Bool {
        guard request.method.uppercased() == "GET", request.path == "/usage" else { return false }
        let value = request.queryItems["accounts"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return value == self.providerAccountsQueryValue
    }

    /// Same auth, response cache and `Cache-Control` as upstream's `/usage`, under its own cache key and
    /// operation fingerprint so a single-account body is never served for an accounts request or the reverse.
    static func serveProviderAccountUsageRoute(
        _ request: CLILocalHTTPRequest,
        runtime: ServeRuntime,
        fetch: ProviderAccountUsageFetch? = nil,
        claudeSwap: ClaudeSwapServeSource? = nil,
        switchGeneration: ClaudeSwapSwitchGeneration = .shared,
        now: @escaping CLIServeOperationCoordinator<UsageCommandOutput>.Now = { ContinuousClock().now }) async
        -> CLILocalHTTPResponse
    {
        guard !runtime.dataRoutesRequireAuth || runtime.dashboardAuth.authorize(request) else {
            return self.serveUnauthorizedResponse()
        }
        let startedAt = now()
        let provider = request.queryItems["provider"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedProvider = provider?.isEmpty == false ? provider : nil
        let snapshot: CLIServeConfigSnapshot
        let operationKey: String
        do {
            snapshot = try self.loadServeConfigSnapshot(configStore: runtime.configStore)
        } catch {
            return self.addingNoStore(self.forkServeError(
                status: .internalServerError,
                message: error.localizedDescription))
        }
        do {
            // Keeps upstream's `usage:` prefix: the response cache's per-account last-good merge keys on it.
            // It throws only for an unknown `provider`.
            operationKey = try "\(self.serveOperationKey(kind: "usage", provider: normalizedProvider)):accounts"
        } catch {
            return self.addingNoStore(self.forkServeError(status: .badRequest, message: error.localizedDescription))
        }
        // With Claude selected, each claude-swap switch gives the request new cache, merge and operation keys
        // (CLIServeClaudeSwapSwitch.swift), so nothing fetched before a switch answers a request made after it.
        let fingerprint = switchGeneration.fingerprint(
            snapshot.cacheToken,
            providers: self.serveProviderAccountSelection(rawProvider: normalizedProvider, config: snapshot.config))
        let context = ServeUsageContext(
            config: snapshot.config,
            configFingerprint: fingerprint,
            refreshInterval: runtime.refreshInterval,
            providerTimeout: self.serveProviderTimeout(requestTimeout: runtime.requestTimeout),
            providerDeadline: self.serveProviderDeadline(startedAt: startedAt, requestTimeout: runtime.requestTimeout),
            providerOperations: runtime.providerOperations)
        return await self.addingNoStore(self.cachedServeResponse(
            key: operationKey,
            cache: runtime.cache,
            refreshInterval: runtime.refreshInterval,
            requestTimeout: runtime.requestTimeout,
            configFingerprint: fingerprint,
            staleWhileRevalidate: true)
        {
            await self.serveProviderAccountUsage(
                provider: normalizedProvider,
                context: context,
                fetch: fetch,
                claudeSwap: claudeSwap,
                now: now)
        })
    }

    /// `claudeSwap` stands in for the live claude-swap source (tests); nil reads it from the config. `now` is the
    /// clock the account shares are measured on, the same one `context.providerOperations` uses.
    static func serveProviderAccountUsage(
        provider rawProvider: String?,
        context: ServeUsageContext,
        fetch: ProviderAccountUsageFetch? = nil,
        claudeSwap: ClaudeSwapServeSource? = nil,
        accountContext: TokenAccountCLIContext? = nil,
        now: @escaping CLIServeOperationCoordinator<UsageCommandOutput>.Now = { ContinuousClock().now }) async
        -> CLILocalHTTPResponse
    {
        guard let providers = self.serveProviderAccountSelection(rawProvider: rawProvider, config: context.config)
        else {
            return self.forkServeError(status: .badRequest, message: "Unknown provider: \(rawProvider ?? "")")
        }
        // Tests pass a context over a synthetic managed-account store and Codex home.
        let defaultContext: TokenAccountCLIContext
        do {
            defaultContext = try accountContext ?? TokenAccountCLIContext(
                selection: TokenAccountCLISelection(label: nil, index: nil, allAccounts: false),
                config: context.config,
                verbose: false)
        } catch {
            return self.forkServeError(status: .internalServerError, message: error.localizedDescription)
        }
        let command = self.serveUsageCommand(context: context)
        let fetch = fetch ?? self.liveProviderAccountFetch(defaultContext: defaultContext, command: command)
        // claude-swap's slots replace Claude's token accounts and its ambient fetch. They are known only after a
        // list read, so tagging takes the accounts this request's read returned (CLIServeClaudeSwap.swift).
        let swapProvider = ClaudeSwapServeSource.provider
        var claudeSwap = claudeSwap
        if claudeSwap == nil, providers.contains(swapProvider) {
            claudeSwap = await ClaudeSwapServeSource.live(context: context, weeklyWorkDays: command.weeklyWorkDays)
        }
        let swap = claudeSwap
        let swapBox = ClaudeSwapResultBox()
        var accountsByProvider = Dictionary(
            providers.map { ($0, self.providerAccounts(for: $0, context: defaultContext)) },
            uniquingKeysWith: { first, _ in first })
        let fetchAccounts = accountsByProvider

        // The coordinator slot is per provider and shared with upstream's plain /usage. The fingerprint differs, so
        // for one provider the coordinator runs the two routes' fetches one after the other and never hands one
        // route's rows to the other. The exception is an account fetch that timed out and ignores cancellation: it
        // stays in its account's own slot, so the provider's slot is free and plain /usage or the next account may
        // fetch beside it.
        let fingerprint = self.serveUsageOperationFingerprint(
            configFingerprint: context.configFingerprint,
            includeAllCodexAccounts: context.includeAllCodexAccounts) + ":provider-accounts=all"
        let output = await self.serveCollectUsageOutputs(
            providers: providers,
            configFingerprint: fingerprint,
            deadline: context.providerDeadline,
            operations: context.providerOperations)
        { provider in
            await ProviderInteractionContext.$current.withValue(.background) {
                if provider == swapProvider, let swap {
                    return await self.claudeSwapAccountOutput(swap, box: swapBox) { await fetch(provider, nil) }
                }
                return await self.fetchProviderAccountOutputs(
                    provider: provider,
                    accounts: fetchAccounts[provider] ?? [],
                    fingerprint: fingerprint,
                    context: context,
                    now: now,
                    fetch: fetch)
            }
        }

        if let swap {
            accountsByProvider[swapProvider] = await self.claudeSwapAccounts(swap, box: swapBox)
        }
        let rows = self.providerAccountRows(output.payload, accountsByProvider: accountsByProvider)
        let json = self.encodeJSON(rows, pretty: false) ?? "[]"
        // A stale row already carries its last good Quota and the error that made it stale. Without a cache key,
        // serve's last-good merge leaves it as is instead of swapping in an older copy without the error. A row that
        // offers Re-authenticate goes without one too: an older healthy copy would hide the error and its repair.
        return CLILocalHTTPResponse(
            status: .ok,
            body: Data(json.utf8),
            usageCacheKeys: rows.map {
                $0.account?.stale == true || $0.account?.canReauthenticate == true ? nil : $0.row.cacheAccountKey
            })
    }

    /// Upstream's per-provider fetch, with the token-account selection the selector names.
    private static func liveProviderAccountFetch(
        defaultContext: TokenAccountCLIContext,
        command: UsageCommandContext) -> ProviderAccountUsageFetch
    {
        { provider, selector in
            let tokenContext: TokenAccountCLIContext
            switch selector {
            case nil:
                // Provider-specific by design: Codex without Provider Account rows still keeps every managed home
                // away from the everyday login's PAT (CLIServeCodexAccounts.swift).
                if provider == .codex {
                    return await self.fetchCodexUntagged(tokenContext: defaultContext, command: command)
                }
                tokenContext = defaultContext
            case let .tokenIndex(index):
                // Upstream's index selection reads exactly that stored account's token.
                guard let selected = try? TokenAccountCLIContext(
                    selection: TokenAccountCLISelection(label: nil, index: index, allAccounts: false),
                    config: defaultContext.config,
                    verbose: false)
                else { return UsageCommandOutput() }
                tokenContext = selected
            case let .codexAccount(account):
                return await self.fetchCodexProviderAccount(account, tokenContext: defaultContext, command: command)
            case .claudeSwapSlot:
                // claude-swap rows come from one list read (CLIServeClaudeSwap.swift), never a per-slot fetch.
                return UsageCommandOutput()
            }
            return await self.fetchUsageOutputs(
                provider: provider,
                status: nil,
                tokenContext: tokenContext,
                command: command)
        }
    }

    /// The Provider Accounts `provider` shows as separate rows: its token accounts when it has two or more and the
    /// source mode in use reads them, or for Codex its reconciled accounts once one is managed. Empty means the
    /// provider keeps upstream's rows.
    static func providerAccounts(
        for provider: UsageProvider,
        context: TokenAccountCLIContext) -> [ProviderAccount]
    {
        // Provider-specific by design: managed Codex accounts are separate Codex homes, not token accounts; they come
        // from Codex's reconciled account list (#168).
        if provider == .codex {
            return self.codexProviderAccounts(context.visibleCodexAccounts())
        }
        let accounts = self.tokenProviderAccounts(for: provider, context: context)
        return accounts.count >= 2 ? accounts : []
    }

    /// The token accounts `provider`'s `/usage` row uses, even when there is only one: all of them when the source
    /// mode in use reads them, else none. `GET /accounts` lists these (CLIServeProviderAccountActions.swift).
    static func tokenProviderAccounts(
        for provider: UsageProvider,
        context: TokenAccountCLIContext) -> [ProviderAccount]
    {
        // Provider-specific by design: Codex accounts are separate Codex homes, never token accounts (#168).
        guard provider != .codex,
              let data = context.accountsByProvider[provider],
              // Upstream's default selection reads token accounts only in an active source mode, and then
              // exactly one; an empty answer (a passive mode) means the provider doesn't use them.
              let selected = try? context.resolvedAccounts(for: provider),
              !selected.isEmpty
        else { return [] }
        let activeIndex = data.clampedActiveIndex()
        return data.accounts.enumerated().map { index, account in
            ProviderAccount(
                fields: ProviderAccountRowFields(
                    source: .token,
                    id: account.id.uuidString.lowercased(),
                    label: Self.providerAccountLabel(account.label, index: index),
                    active: index == activeIndex,
                    labelIsDefault: Self.isDefaultProviderAccountLabel(account.label)),
                selector: .tokenIndex(index))
        }
    }

    /// True when the user gave the account no label, so `providerAccountLabel` made one up.
    static func isDefaultProviderAccountLabel(_ label: String) -> Bool {
        label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    static func providerAccountLabel(_ label: String, index: Int) -> String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Account \(index + 1)" : trimmed
    }

    /// One fetch per Provider Account, in store order, each selecting only that account. A failing account adds its
    /// own error row and the others still fetch. Every row an account's fetch returns belongs to that account, so
    /// it is tagged with the account's id here, whatever cache key upstream gave it.
    ///
    /// Each account's fetch has its own coordinator slot and its own deadline: when it starts, it gets an equal share
    /// of the time left, so what fast accounts don't use goes to the ones after them. 5% of the budget stays unused,
    /// so when several accounts hang, their own timeouts land before the provider's deadline, which would discard
    /// the healthy accounts' rows. A fetch that outlasts its share adds a timeout row for its account only. If it also
    /// ignores cancellation it stays in that slot until it exits: later refreshes wait one share for it rather than
    /// start it again, and the other accounts fetch as usual. Should the provider's own deadline still pass first,
    /// the coordinator answers with its single timeout row, which `providerAccountRows` turns into one per account.
    ///
    /// Without a deadline there is no budget to share, and a provider without Provider Accounts keeps all of it.
    private static func fetchProviderAccountOutputs(
        provider: UsageProvider,
        accounts: [ProviderAccount],
        fingerprint: String,
        context: ServeUsageContext,
        now: CLIServeOperationCoordinator<UsageCommandOutput>.Now = { ContinuousClock().now },
        fetch: @escaping ProviderAccountUsageFetch) async -> UsageCommandOutput
    {
        guard !accounts.isEmpty else { return await fetch(provider, nil) }
        let refreshDelay = TokenAccountSupportCatalog.support(for: provider)?.minimumDelayBetweenAccountRefreshes
        let accountsDeadline = context.providerDeadline.map { deadline in
            let start = now()
            return start.advanced(by: start.duration(to: deadline) * 19 / 20)
        }
        var output = UsageCommandOutput()
        for (position, account) in accounts.enumerated() {
            if position > 0, let refreshDelay {
                do {
                    try await Task.sleep(for: refreshDelay)
                } catch {
                    return output
                }
            }
            let startedAt = now()
            var accountOutput: UsageCommandOutput = if let accountsDeadline {
                await context.providerOperations.value(
                    for: "\(provider.rawValue):account:\(account.fields.accountID)",
                    fingerprint: fingerprint,
                    deadline: startedAt.advanced(by: self.providerAccountFetchShare(
                        remaining: startedAt.duration(to: accountsDeadline),
                        accountCount: accounts.count - position,
                        refreshDelay: refreshDelay)),
                    timeoutValue: self.serveProviderTimeoutOutput(provider: provider))
                {
                    // The coordinator runs this in a detached task, which doesn't inherit the caller's task locals.
                    await ProviderInteractionContext.$current.withValue(.background) {
                        await fetch(provider, account.selector)
                    }
                }
            } else {
                await fetch(provider, account.selector)
            }
            accountOutput.payload = accountOutput.payload.map { $0.tagged(with: account.fields) }
            output.merge(accountOutput)
        }
        return output
    }

    /// How long the next of `accountCount` account fetches may take: an equal part of the `remaining` time after the
    /// delays between those fetches, never negative.
    static func providerAccountFetchShare(
        remaining: Duration,
        accountCount: Int,
        refreshDelay: Duration?) -> Duration
    {
        guard accountCount > 0 else { return .zero }
        let usable = remaining - (refreshDelay ?? .zero) * (accountCount - 1)
        guard usable > .zero else { return .zero }
        return usable / accountCount
    }

    /// Attaches each row's account fields, and makes tagging all or nothing per provider. A provider with Provider
    /// Accounts gets, for each account without a row, a copy of the provider's untagged error row (the coordinator's
    /// timeout row is the only untagged row it can return) tagged with that account; untagged rows are dropped.
    static func providerAccountRows(
        _ payload: [ProviderPayload],
        accountsByProvider: [UsageProvider: [ProviderAccount]]) -> [ProviderAccountRowPayload]
    {
        var rows: [ProviderAccountRowPayload] = []
        var expandedProviders: Set<String> = []
        for row in payload {
            guard let provider = row.usageProvider,
                  let accounts = accountsByProvider[provider],
                  !accounts.isEmpty
            else {
                rows.append(ProviderAccountRowPayload(row: row, account: nil))
                continue
            }
            if let account = accounts.first(where: { $0.fields.accountID == row.cacheAccountKey }) {
                rows.append(ProviderAccountRowPayload(row: row, account: account.fields))
                continue
            }
            guard row.error != nil, expandedProviders.insert(row.provider).inserted else { continue }
            let answered = Set(payload.filter { $0.provider == row.provider }.compactMap(\.cacheAccountKey))
            for account in accounts where !answered.contains(account.fields.accountID) {
                rows.append(ProviderAccountRowPayload(row: row.tagged(with: account.fields), account: account.fields))
            }
        }
        return rows
    }

    /// The body stale-while-revalidate answers with after a refresh that had errors: `response`, whose account rows the
    /// last-good merge already restored, with one more repair. A provider without Provider Accounts has a row that
    /// merge can't restore, so while `previous` (the body before this one, nil once too old) has a good row for it,
    /// that row stays: a refresh that failed once never shows. `usesPrevious` says a row came from there.
    static func serveRevalidationResponse(
        _ response: CLILocalHTTPResponse,
        previous: CLILocalHTTPResponse?) -> (response: CLILocalHTTPResponse, usesPrevious: Bool)
    {
        func rows(_ response: CLILocalHTTPResponse) -> [[String: Any]]? {
            try? JSONSerialization.jsonObject(with: response.body) as? [[String: Any]]
        }
        func hasError(_ row: [String: Any]) -> Bool {
            row["error"].map { !($0 is NSNull) } ?? false
        }
        /// The provider's row when it is its only one and belongs to no Provider Account.
        func soleRow(_ provider: String, in rows: [[String: Any]]) -> [String: Any]? {
            let matching = rows.filter { $0["provider"] as? String == provider }
            guard matching.count == 1, matching[0]["accountId"] == nil else { return nil }
            return matching[0]
        }
        guard let previous, var items = rows(response), let previousItems = rows(previous) else {
            return (response, false)
        }
        var usesPrevious = false
        for index in items.indices where hasError(items[index]) {
            guard let provider = items[index]["provider"] as? String,
                  soleRow(provider, in: items) != nil,
                  let good = soleRow(provider, in: previousItems),
                  !hasError(good)
            else { continue }
            items[index] = good
            usesPrevious = true
        }
        guard usesPrevious,
              let body = try? JSONSerialization.data(withJSONObject: items, options: [.sortedKeys])
        else { return (response, false) }
        return (
            CLILocalHTTPResponse(
                status: response.status,
                body: body,
                contentType: response.contentType,
                usageCacheKeys: response.usageCacheKeys),
            true)
    }

    /// Upstream's private `serveProviderSelection`: the `provider` query, or the enabled providers; nil for an
    /// unknown provider (the route has already answered that with upstream's 400).
    private static func serveProviderAccountSelection(
        rawProvider: String?,
        config: CodexBarConfig) -> [UsageProvider]?
    {
        guard let rawProvider, !rawProvider.isEmpty else {
            return self.providerSelection(
                rawOverride: nil,
                enabled: config.enabledProviders().compactMap(\.firstPartyProvider)).asList
        }
        return ProviderSelection(argument: rawProvider)?.asList
    }
}

/// Where a Provider Account comes from. The id after the colon in `accountId` is opaque to clients.
enum ProviderAccountSource: String, Encodable, Sendable {
    /// A labelled key or cookie in the token-account store; the id is the account's UUID.
    case token
    /// The everyday Codex login (`~/.codex` or `CODEX_HOME`); the id is a hash of its workspace identity.
    case codexSystem = "codex-system"
    /// A managed Codex account with its own Codex home; the id is its managed-account UUID.
    case codexManaged = "codex-managed"
    /// A configured Codex profile home; the id is a hash of its path.
    case codexProfile = "codex-profile"
    /// A claude-swap slot; the id is the slot number claude-swap issued.
    case claudeSwap = "claude-swap"
}

/// How serve fetches one Provider Account. Source-specific and never sent.
enum ProviderAccountSelector: Equatable, Sendable {
    /// The account at this position in the provider's token-account store.
    case tokenIndex(Int)
    /// One reconciled Codex account, fetched in its own Codex home.
    case codexAccount(CodexVisibleAccount)
    /// A claude-swap slot. All slots are read together; the slot is what an explicit switch targets.
    case claudeSwapSlot(Int)
}

/// One Provider Account serve shows as its own row: what the row says about it, and how to fetch it.
struct ProviderAccount: Equatable, Sendable {
    let fields: ProviderAccountRowFields
    let selector: ProviderAccountSelector
}

/// The fields one Provider Account adds to its `/usage` row, the same for every source.
struct ProviderAccountRowFields: Equatable, Sendable {
    let source: ProviderAccountSource
    let id: String
    let label: String
    let active: Bool
    /// The account has no name of its own, so `label` is made up: a token or Codex account's "Account N" (by
    /// position), or a claude-swap slot's "Account N" / "email · Account N". Sent as `accountLabelIsDefault: true`,
    /// so clients make their own label instead of treating it as the user's alias; older clients still render `label`.
    var labelIsDefault = false
    /// claude-swap holds this slot out of its own rotation; sent as `disabled: true`. The label stays the name.
    var disabled = false
    /// The Quota on this account's row is an older one served in place of a current one (claude-swap's last good
    /// rows after a failed read, or a slot's source-declared last-known usage); sent as `stale: true`.
    var stale = false
    /// An explicit switch can make this account the active one (`POST /accounts/switch`,
    /// CLIServeClaudeSwapSwitch.swift):
    /// an inactive claude-swap slot whose credential claude-swap can activate. Sent as `canSwitch: true`.
    var canSwitch = false
    /// The active claude-swap slot's live credential belongs to another account, and the same route with
    /// `reauthenticate: true` lets claude-swap repair it. Sent as `canReauthenticate: true`.
    var canReauthenticate = false

    /// `<source>:<opaque id>`, stable across refreshes, renames and reorders. Serve also makes it the row's cache
    /// key, so the per-account last-good merge restores each account on its own.
    var accountID: String {
        "\(self.source.rawValue):\(self.id)"
    }
}

/// A `/usage` row: upstream's `ProviderPayload` keys unchanged, then the Provider Account keys when the row is one
/// of several accounts. Without an account it encodes exactly as the bare `ProviderPayload`.
struct ProviderAccountRowPayload: Encodable {
    let row: ProviderPayload
    let account: ProviderAccountRowFields?

    /// When the Quota this row shows was fetched: its usage snapshot's time. Absent on an error row, which shows no
    /// Quota of its own.
    var updatedAt: Date? {
        self.row.usage?.updatedAt
    }

    /// The Quota shown is an older one served in place of a current one: claude-swap's last good rows after a
    /// failed read, a slot's source-declared last-known usage, or an old statusLine capture.
    var stale: Bool {
        guard let account else { return false }
        return account.stale || ClaudeStatusLineFeed.isStaleFeedSourceLabel(self.row.source)
    }

    private enum CodingKeys: String, CodingKey {
        case accountId
        case accountSource
        case accountLabel
        case accountLabelIsDefault
        case active
        case updatedAt
        case stale
        case disabled
        case canSwitch
        case canReauthenticate
    }

    func encode(to encoder: any Encoder) throws {
        try self.row.encode(to: encoder)
        guard let account else { return }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(account.accountID, forKey: .accountId)
        try container.encode(account.source, forKey: .accountSource)
        try container.encode(account.label, forKey: .accountLabel)
        if account.labelIsDefault {
            try container.encode(true, forKey: .accountLabelIsDefault)
        }
        if account.disabled {
            try container.encode(true, forKey: .disabled)
        }
        try container.encode(account.active, forKey: .active)
        try container.encodeIfPresent(self.updatedAt, forKey: .updatedAt)
        if self.stale {
            try container.encode(true, forKey: .stale)
        }
        if account.canSwitch {
            try container.encode(true, forKey: .canSwitch)
        }
        if account.canReauthenticate {
            try container.encode(true, forKey: .canReauthenticate)
        }
    }
}

extension ProviderPayload {
    fileprivate var usageProvider: UsageProvider? {
        UsageProvider(rawValue: self.provider)
    }

    /// This row as `account`'s: its label, and its id as the cache key. Everything else is unchanged.
    fileprivate func tagged(with account: ProviderAccountRowFields) -> ProviderPayload {
        ProviderPayload(
            providerID: self.provider,
            account: account.label,
            cacheAccountKey: account.accountID,
            version: self.version,
            source: self.source,
            status: self.status,
            usage: self.usage,
            credits: self.credits,
            antigravityPlanInfo: self.antigravityPlanInfo,
            openaiDashboard: self.openaiDashboard,
            error: self.error,
            diagnostic: self.diagnostic,
            pace: self.pace)
    }
}
