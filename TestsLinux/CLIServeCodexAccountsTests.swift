#if os(Linux)
import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

/// Managed Codex accounts as Provider Account rows on serve's `GET /usage?accounts=all` (#168). The account list is
/// upstream's real reconciliation over a synthetic managed-account store and synthetic Codex homes; a stub stands in
/// for the usage fetch. Every token is a fake string, and every credential read is confined to the fixture's root.
@Suite(.serialized)
struct CLIServeCodexAccountsTests {
    private static let updatedAt = Date(timeIntervalSince1970: 1_790_000_000)

    // MARK: - Rows

    @Test
    func `a managed account and a different everyday login get one row each, the everyday login active`() async throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system")
        let managed = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")

        let calls = CallLog()
        let response = try await Self.serve(fixture, fetch: Self.stubFetch(calls: calls))
        #expect(response.status == .ok)
        let rows = try Self.rows(response)
        #expect(rows.count == 2)
        #expect(rows.map { $0["provider"] as? String } == ["codex", "codex"])
        #expect(rows.map { $0["accountSource"] as? String } == ["codex-managed", "codex-system"])
        #expect(rows.map { $0["accountLabel"] as? String } == ["other@example.com", "system@example.com"])
        #expect(rows.map { $0["active"] as? Bool } == [false, true])
        #expect(rows.allSatisfy { $0["updatedAt"] as? String == "2026-09-21T14:13:20Z" })
        #expect(rows.allSatisfy { $0["accountLabelIsDefault"] == nil })

        let ids = rows.compactMap { $0["accountId"] as? String }
        #expect(ids.first == "codex-managed:\(managed.id.uuidString.lowercased())")
        let systemID = try #require(ids.last)
        #expect(systemID.hasPrefix("codex-system:"))
        // Opaque: no email, path or upstream key in the id.
        #expect(!systemID.contains("@") && !systemID.contains("/") && !systemID.contains("acct-"))
        #expect(response.usageCacheKeys == ids)
        // One fetch per account, each in its own Codex home.
        #expect(await calls.calls == ["other@example.com", "system@example.com"])
    }

    @Test
    func `a managed account that is the everyday login is returned once`() async throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system")
        let same = try fixture.addAccount(email: "system@example.com", accountID: "acct-system")

        // Alone, it is the everyday login's single row, exactly as upstream sends it.
        let calls = CallLog()
        let rows = try await Self.rows(Self.serve(fixture, fetch: Self.stubFetch(calls: calls)))
        #expect(rows.count == 1)
        #expect(rows.first?["accountId"] == nil)
        #expect(await calls.calls == ["default"])

        // Next to another managed account it is still one row: the everyday login's, not a managed duplicate.
        let other = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let both = try await Self.rows(Self.serve(fixture, fetch: Self.stubFetch()))
        #expect(both.count == 2)
        #expect(both.map { $0["accountSource"] as? String } == ["codex-managed", "codex-system"])
        #expect(both.map { $0["accountLabel"] as? String } == ["other@example.com", "system@example.com"])
        #expect(both.map { $0["active"] as? Bool } == [false, true])
        let ids = both.compactMap { $0["accountId"] as? String }
        #expect(ids.first == "codex-managed:\(other.id.uuidString.lowercased())")
        #expect(!ids.contains { $0.contains(same.id.uuidString.lowercased()) })
    }

    @Test
    func `a failing managed account shows its error on its own row only`() async throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system")
        try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        try fixture.addAccount(email: "third@example.com", accountID: "acct-third")

        let rows = try await Self.rows(Self.serve(fixture, fetch: Self.stubFetch(failing: ["other@example.com"])))
        #expect(rows.map { $0["accountLabel"] as? String }
            == ["other@example.com", "system@example.com", "third@example.com"])
        let failing = try #require(rows.first)
        #expect((failing["error"] as? [String: Any])?["message"] as? String == "Codex token expired")
        #expect(failing["usage"] == nil)
        #expect(failing["updatedAt"] == nil)
        for healthy in rows.dropFirst() {
            #expect(healthy["error"] == nil)
            #expect(healthy["usage"] != nil)
            #expect(healthy["updatedAt"] as? String == "2026-09-21T14:13:20Z")
        }
    }

    @Test
    func `without managed accounts codex answers exactly as before`() async throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system")

        let calls = CallLog()
        let response = try await Self.serve(fixture, fetch: Self.stubFetch(calls: calls))
        // Upstream's own selection (every reconciled account, here the everyday login) and its row unchanged.
        #expect(await calls.calls == ["default"])
        let expected = try #require(CodexBarCLI.encodeJSON([Self.upstreamRow], pretty: false))
        #expect(Self.sameJSON(response.body, Data(expected.utf8)))
        #expect(response.usageCacheKeys == ["codex:upstream"])

        // No login at all: the same.
        let empty = try CodexFixture()
        defer { empty.tearDown() }
        let none = try await Self.serve(empty, fetch: Self.stubFetch())
        #expect(Self.sameJSON(none.body, Data(expected.utf8)))
    }

    @Test
    func `an account without a name reads Account N and says so`() throws {
        let projection = CodexVisibleAccountProjection(
            visibleAccounts: [
                Self.visible(email: "system@example.com", source: .liveSystem),
                Self.visible(email: " ", source: .managedAccount(id: UUID())),
            ],
            activeVisibleAccountID: nil,
            liveVisibleAccountID: nil,
            hasUnreadableAddedAccountStore: false)
        let accounts = CodexBarCLI.codexProviderAccounts(projection)
        #expect(accounts.map(\.fields.label) == ["system@example.com", "Account 2"])
        #expect(accounts.map(\.fields.labelIsDefault) == [false, true])

        let rows = CodexBarCLI.providerAccountRows(
            accounts.map { Self.payload(label: nil, key: $0.fields.accountID, usedPercent: 10) },
            accountsByProvider: [.codex: accounts])
        let json = try #require(CodexBarCLI.encodeJSON(rows, pretty: false))
        let decoded = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]])
        #expect(decoded.map { $0["accountLabelIsDefault"] as? Bool } == [nil, true])

        // Profile homes alone (no managed account) keep upstream's rows.
        let profiles = CodexVisibleAccountProjection(
            visibleAccounts: [
                Self.visible(email: "system@example.com", source: .liveSystem),
                Self.visible(email: "profile@example.com", source: .profileHome(path: "/synthetic/profile")),
            ],
            activeVisibleAccountID: nil,
            liveVisibleAccountID: nil,
            hasUnreadableAddedAccountStore: false)
        #expect(CodexBarCLI.codexProviderAccounts(profiles).isEmpty)
    }

    // MARK: - PAT isolation

    @Test
    func `a managed row never reads the everyday login's PAT`() async throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system", pat: "synthetic-system-pat")
        let account = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let context = try fixture.tokenContext()
        let projection = try fixture.scoped { context.visibleCodexAccounts() }
        let managed = try #require(projection.visibleAccounts.first {
            $0.selectionSource == .managedAccount(id: account.id)
        })
        let system = try #require(projection.visibleAccounts.first { $0.selectionSource == .liveSystem })

        // Every configured source that could reach the PAT strategy is forced to OAuth for a managed row. The
        // Codex CLI runs in the managed home, so it stays only while no managed workspace is selected (its
        // app-server can't carry the workspace). The everyday login keeps its configured source.
        for configured: ProviderSourceMode in [.auto, .api, .oauth, .web] {
            for workspaceSelected in [false, true] {
                #expect(CodexBarCLI.codexProviderAccountSourceMode(
                    managed, configured: configured, workspaceSelected: workspaceSelected) == .oauth)
            }
        }
        #expect(CodexBarCLI.codexProviderAccountSourceMode(managed, configured: .cli, workspaceSelected: false) == .cli)
        #expect(CodexBarCLI
            .codexProviderAccountSourceMode(managed, configured: .cli, workspaceSelected: true) == .oauth)
        for configured: ProviderSourceMode in [.auto, .api, .oauth, .web, .cli] {
            #expect(CodexBarCLI.codexProviderAccountSourceMode(
                system, configured: configured, workspaceSelected: false) == nil)
        }

        let env = context.environment(
            base: fixture.baseEnvironment,
            provider: .codex,
            account: nil,
            codexActiveSourceOverride: managed.selectionSource)
        #expect(env["CODEX_HOME"] == account.managedHomePath)
        let pipeline = ProviderDescriptorRegistry.descriptor(for: .codex).fetchPlan.pipeline
        try await CodexCredentialFileAccess.withFixtureScope(fixture.scope) {
            // The risk being closed: under .auto the PAT strategy swaps the managed home for $HOME/.codex and
            // finds the everyday login's token there.
            let auto = Self.fetchContext(env: env, sourceMode: .auto)
            #expect(CodexPATFetchStrategy.credentialEnvironment(env)["CODEX_HOME"] == fixture.liveHome.path)
            #expect(await CodexPATFetchStrategy().isAvailable(auto))
            #expect(await pipeline.resolveStrategies(auto).map(\.id).contains("codex.pat"))

            // The forced source never runs it.
            let command = CodexBarCLI.codexProviderAccountCommand(
                account: managed, tokenContext: context, command: Self.serveCommand(context))
            let forced = try #require(command.sourceModeOverride)
            let strategies = await pipeline.resolveStrategies(Self.fetchContext(env: env, sourceMode: forced))
            #expect(!strategies.isEmpty)
            #expect(!strategies.map(\.id).contains("codex.pat"))
        }
    }

    @Test(arguments: [ProviderSourceMode.auto, .api, .cli, .oauth])
    func `the fetch command forces OAuth for a managed account and keeps the everyday login's source`(
        configured: ProviderSourceMode) throws
    {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system")
        // A managed account always has a workspace (its own, or its auth's account id), so even the CLI is replaced.
        let account = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")

        // Configured in config.json, and as a command override.
        for (context, override) in try [
            (fixture.tokenContext(source: configured), ProviderSourceMode?.none),
            (fixture.tokenContext(), configured),
        ] {
            var base = Self.serveCommand(context)
            base.sourceModeOverride = override
            try fixture.scoped {
                let accounts = context.visibleCodexAccounts().visibleAccounts
                let managed = try #require(accounts.first { $0.selectionSource == .managedAccount(id: account.id) })
                let system = try #require(accounts.first { $0.selectionSource == .liveSystem })
                #expect(CodexBarCLI.codexProviderAccountCommand(
                    account: managed, tokenContext: context, command: base).sourceModeOverride == .oauth)
                #expect(CodexBarCLI.codexProviderAccountCommand(
                    account: system, tokenContext: context, command: base).sourceModeOverride == override)
            }
        }
    }

    @Test
    func `a PAT only everyday login never lends its PAT to a lone managed account`() throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        // A PAT (or API key) login has no email, so reconciliation doesn't list it: Codex has a single account.
        try Data(#"{"personal_access_token":"synthetic-system-pat"}"#.utf8)
            .write(to: fixture.liveHome.appendingPathComponent("auth.json"))
        let account = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let context = try fixture.tokenContext()
        let command = Self.serveCommand(context)

        try fixture.scoped {
            let projection = context.visibleCodexAccounts()
            #expect(projection.visibleAccounts.map(\.selectionSource) == [.managedAccount(id: account.id)])
            // No rows to tag, so Codex stays untagged...
            #expect(CodexBarCLI.codexProviderAccounts(projection).isEmpty)
            // ...but the managed account is fetched on its own, through OAuth, never by upstream's .auto loop.
            let fetches = CodexBarCLI.codexUntaggedFetches(
                projection, tokenContext: context, command: command, base: fixture.baseEnvironment)
            #expect(fetches.map(\.account?.selectionSource) == [.managedAccount(id: account.id)])
            #expect(fetches.map(\.command.sourceModeOverride) == [.oauth])
        }

        // Without a managed account, upstream's own loop runs with serve's command unchanged.
        let plain = try CodexFixture()
        defer { plain.tearDown() }
        try plain.writeLiveAuth(email: "system@example.com", accountID: "acct-system")
        let plainContext = try plain.tokenContext()
        try plain.scoped {
            let fetches = CodexBarCLI.codexUntaggedFetches(
                plainContext.visibleCodexAccounts(),
                tokenContext: plainContext,
                command: command,
                base: plain.baseEnvironment)
            #expect(fetches.count == 1)
            #expect(fetches.first?.account == nil)
            #expect(fetches.first?.command.sourceModeOverride == nil)
        }
    }

    @Test
    func `a profile home keeps its own PAT and is forced to OAuth without one`() throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system", pat: "synthetic-system-pat")
        let withPAT = try fixture.addProfileHome(
            "with-pat", email: "profile-pat@example.com", accountID: "acct-pat", pat: "synthetic-profile-pat")
        let withoutPAT = try fixture.addProfileHome(
            "without-pat", email: "profile-oauth@example.com", accountID: "acct-oauth")

        // Profile homes only: the fetches plain /usage runs, which keep the everyday PAT off the home without one.
        let profilesOnly = try fixture.tokenContext(profileHomes: [withPAT, withoutPAT])
        let command = Self.serveCommand(profilesOnly)
        try fixture.scoped {
            let projection = profilesOnly.visibleCodexAccounts()
            #expect(projection.visibleAccounts.count == 3)
            #expect(CodexBarCLI.codexProviderAccounts(projection).isEmpty)
            let fetches = CodexBarCLI.codexUntaggedFetches(
                projection, tokenContext: profilesOnly, command: command, base: fixture.baseEnvironment)
            let modes = Dictionary(uniqueKeysWithValues: fetches.map {
                ($0.account?.email ?? "", $0.command.sourceModeOverride)
            })
            #expect(modes == [
                "system@example.com": nil,
                "profile-pat@example.com": nil,
                "profile-oauth@example.com": .oauth,
            ])
        }

        // Next to a managed account each home is fetched on its own: the profile with its own PAT keeps the
        // configured source (its PAT strategy reads that PAT in place), the one without is forced to OAuth.
        try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let context = try fixture.tokenContext(profileHomes: [withPAT, withoutPAT])
        try fixture.scoped {
            let accounts = context.visibleCodexAccounts().visibleAccounts
            let profile = { (path: String) in
                try #require(accounts.first { $0.selectionSource == .profileHome(path: path) })
            }
            let patCommand = try CodexBarCLI.codexProviderAccountCommand(
                account: profile(withPAT), tokenContext: context, command: command, base: fixture.baseEnvironment)
            #expect(patCommand.sourceModeOverride == nil)
            let oauthCommand = try CodexBarCLI.codexProviderAccountCommand(
                account: profile(withoutPAT), tokenContext: context, command: command, base: fixture.baseEnvironment)
            #expect(oauthCommand.sourceModeOverride == .oauth)
        }
    }

    // MARK: - Plain /usage (#183)

    @Test(arguments: [ProviderSourceMode.auto, .api])
    func `plain usage never shows the everyday login's PAT on another account's row`(
        configured: ProviderSourceMode) async throws
    {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system", pat: "synthetic-system-pat")
        try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let withPAT = try fixture.addProfileHome(
            "with-pat", email: "profile-pat@example.com", accountID: "acct-pat", pat: "synthetic-profile-pat")
        let withoutPAT = try fixture.addProfileHome(
            "without-pat", email: "profile-oauth@example.com", accountID: "acct-oauth")
        let context = try fixture.tokenContext(source: configured, profileHomes: [withPAT, withoutPAT])
        let command = Self.serveCommand(context)

        // Each row's `source` is the PAT the fetch would read first, or "own-login" when its source runs no PAT.
        // This is the call upstream's `serveUsageOutput` makes for each provider on plain /usage.
        let output = await CodexCredentialFileAccess.withFixtureScope(fixture.scope) {
            await CodexBarCLI.forkServeFetchUsageOutputs(
                provider: .codex,
                tokenContext: context,
                command: command,
                context: Self.serveContext(context),
                environment: fixture.baseEnvironment,
                codexFetcher: Self.patReportingFetcher(base: fixture.baseEnvironment, context: context))
        }
        let sources = Dictionary(uniqueKeysWithValues: output.payload.map { ($0.account ?? "", $0.source) })
        #expect(sources == [
            "system@example.com": "synthetic-system-pat",
            "other@example.com": "own-login",
            "profile-pat@example.com": "synthetic-profile-pat",
            "profile-oauth@example.com": "own-login",
        ])

        // The leak this closes: with serve's own command, as upstream's loop runs it, the managed row reads that PAT.
        try await CodexCredentialFileAccess.withFixtureScope(fixture.scope) {
            let managed = try #require(context.visibleCodexAccounts().visibleAccounts.first {
                $0.email == "other@example.com"
            })
            let leaked = await Self.patReportingFetcher(base: fixture.baseEnvironment, context: context)(
                CodexBarCLI.CodexAccountFetch(account: managed, command: command))
            #expect(leaked.payload.map(\.source) == ["synthetic-system-pat"])
        }
    }

    @Test
    func `plain usage keeps upstream's loop unless the everyday PAT can reach another account`() throws {
        struct Case {
            var pat: String? = "synthetic-system-pat"
            var source = ProviderSourceMode.auto
            var managed = true
            var profile = true
            /// Whether each account is fetched on its own.
            var split = false
        }
        let cases = [
            Case(profile: false, split: true),
            Case(managed: false, split: true),
            Case(managed: false, profile: false),
            Case(source: .oauth),
            Case(source: .cli),
            Case(pat: nil),
            Case(pat: nil, source: .api),
        ]
        for entry in cases {
            let fixture = try CodexFixture()
            defer { fixture.tearDown() }
            try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system", pat: entry.pat)
            if entry.managed { try fixture.addAccount(email: "other@example.com", accountID: "acct-other") }
            let homes = try entry.profile
                ? [fixture.addProfileHome("home", email: "profile@example.com", accountID: "acct-profile")]
                : []
            let context = try fixture.tokenContext(source: entry.source, profileHomes: homes)
            try fixture.scoped {
                let projection = context.visibleCodexAccounts()
                let fetches = CodexBarCLI.codexPlainFetches(
                    projection,
                    tokenContext: context,
                    command: Self.serveCommand(context),
                    base: fixture.baseEnvironment)
                if entry.split {
                    // Upstream's accounts in upstream's order.
                    #expect(fetches.map(\.account?.id) == projection.visibleAccounts.map(\.id), "\(entry)")
                } else {
                    #expect(fetches.count == 1, "\(entry)")
                    #expect(fetches.first?.account == nil, "\(entry)")
                    #expect(fetches.first?.command.sourceModeOverride == nil, "\(entry)")
                }
            }
        }
    }

    @Test
    func `an unreadable everyday login counts as one that may hold a PAT`() throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        // Half written, as while Codex replaces it: the PAT may be readable again when the account is fetched.
        try Data(#"{"personal_access_token":"synth"#.utf8)
            .write(to: fixture.liveHome.appendingPathComponent("auth.json"))
        let account = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let context = try fixture.tokenContext()
        try fixture.scoped {
            let fetches = CodexBarCLI.codexPlainFetches(
                context.visibleCodexAccounts(),
                tokenContext: context,
                command: Self.serveCommand(context),
                base: fixture.baseEnvironment)
            let managed = try #require(fetches.first {
                $0.account?.selectionSource == .managedAccount(id: account.id)
            })
            #expect(managed.command.sourceModeOverride == .oauth)
        }
    }

    @Test
    func `a profile home under managed-codex-homes never counts its PAT as readable in place`() throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system", pat: "synthetic-system-pat")
        // The PAT strategy goes by the path alone, so it reads $HOME/.codex for this home despite its own PAT.
        let leftover = try fixture.addProfileHome(
            "managed-codex-homes/leftover",
            email: "leftover@example.com",
            accountID: "acct-leftover",
            pat: "synthetic-leftover-pat")
        let context = try fixture.tokenContext(profileHomes: [leftover])
        try fixture.scoped {
            let profile = try #require(context.visibleCodexAccounts().visibleAccounts.first {
                $0.selectionSource == .profileHome(path: leftover)
            })
            let command = CodexBarCLI.codexProviderAccountCommand(
                account: profile,
                tokenContext: context,
                command: Self.serveCommand(context),
                base: fixture.baseEnvironment)
            #expect(command.sourceModeOverride == .oauth)
        }
    }

    @Test
    func `a profile home that is the default Codex home stays its own while CODEX_HOME points elsewhere`() throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "default@example.com", accountID: "acct-default", pat: "synthetic-default-pat")
        let everyday = try fixture.addProfileHome("everyday", email: "system@example.com", accountID: "acct-system")
        let base = ["HOME": fixture.root.path, "CODEX_HOME": everyday]
        let context = try fixture.tokenContext(profileHomes: [fixture.liveHome.path], base: base)
        try fixture.scoped {
            let profile = try #require(context.visibleCodexAccounts().visibleAccounts.first {
                $0.selectionSource == .profileHome(path: fixture.liveHome.path)
            })
            let env = context.environment(
                base: base,
                provider: .codex,
                account: nil,
                codexActiveSourceOverride: profile.selectionSource)
            #expect(CodexBarCLI.codexAccountHomeIsOwn(profile, env: env, base: base))
            // The PAT there is this account's own, so it keeps the configured source.
            let command = CodexBarCLI.codexProviderAccountCommand(
                account: profile, tokenContext: context, command: Self.serveCommand(context), base: base)
            #expect(command.sourceModeOverride == nil)
        }
    }

    @Test
    func `a managed account removed mid fetch never falls back to the everyday login's home`() throws {
        let fixture = try CodexFixture()
        defer { fixture.tearDown() }
        try fixture.writeLiveAuth(email: "system@example.com", accountID: "acct-system")
        let account = try fixture.addAccount(email: "other@example.com", accountID: "acct-other")
        let context = try fixture.tokenContext()
        let managed = try fixture.scoped {
            try #require(context.visibleCodexAccounts().visibleAccounts.first {
                $0.selectionSource == .managedAccount(id: account.id)
            })
        }
        let system = CodexVisibleAccount(
            id: "system", email: "system@example.com", storedAccountID: nil, selectionSource: .liveSystem,
            isActive: true, isLive: true, canReauthenticate: false, canRemove: false)
        let env = { (account: CodexVisibleAccount) in
            try fixture.scoped {
                context.environment(
                    base: fixture.baseEnvironment, provider: .codex, account: nil,
                    codexActiveSourceOverride: account.selectionSource)
            }
        }
        #expect(try CodexBarCLI.codexAccountHomeIsOwn(managed, env: env(managed), base: fixture.baseEnvironment))
        #expect(try CodexBarCLI.codexAccountHomeIsOwn(system, env: env(system), base: fixture.baseEnvironment))

        try fixture.removeAccount(account.id)
        let after = try env(managed)
        #expect(after["CODEX_HOME"] != account.managedHomePath)
        #expect(!CodexBarCLI.codexAccountHomeIsOwn(managed, env: after, base: fixture.baseEnvironment))
        // No CODEX_HOME at all would read $HOME/.codex: refused too.
        #expect(!CodexBarCLI.codexAccountHomeIsOwn(
            managed, env: ["HOME": fixture.root.path], base: ["HOME": fixture.root.path]))
    }

    // MARK: - Helpers

    private static func serveCommand(_ context: TokenAccountCLIContext) -> UsageCommandContext {
        CodexBarCLI.serveUsageCommand(context: self.serveContext(context))
    }

    private static func serveContext(_ context: TokenAccountCLIContext) -> ServeUsageContext {
        ServeUsageContext(
            config: context.config,
            configFingerprint: "codex-accounts-test",
            refreshInterval: 60,
            providerTimeout: nil,
            providerDeadline: nil,
            providerOperations: CLIServeOperationCoordinator())
    }

    /// One row per fetched account whose `source` is the PAT upstream's strategies would read, or "own-login" when the
    /// fetch's source mode has no PAT strategy available. A whole-selection fetch runs each account, as upstream does.
    private static func patReportingFetcher(
        base: [String: String],
        context: TokenAccountCLIContext) -> CodexBarCLI.CodexAccountFetcher
    {
        { fetch in
            let accounts = fetch.account.map { [$0] } ?? context.visibleCodexAccounts().visibleAccounts
            let mode = fetch.command.sourceModeOverride ?? context.preferredSourceMode(for: .codex)
            let pipeline = ProviderDescriptorRegistry.descriptor(for: .codex).fetchPlan.pipeline
            var output = UsageCommandOutput()
            for account in accounts {
                let env = context.environment(
                    base: base,
                    provider: .codex,
                    account: nil,
                    codexActiveSourceOverride: account.selectionSource)
                let fetchContext = Self.fetchContext(env: env, sourceMode: mode)
                var source = "own-login"
                for strategy in await pipeline.resolveStrategies(fetchContext) where strategy.id == "codex.pat" {
                    if await strategy.isAvailable(fetchContext) {
                        source = (try? CodexOAuthCredentialsStore.loadPATResolvingScopedHome(env: env))?.token
                            ?? "unreadable"
                    }
                }
                output.payload.append(ProviderPayload(
                    provider: .codex,
                    account: account.email,
                    cacheAccountKey: nil,
                    version: nil,
                    source: source,
                    status: nil,
                    usage: nil,
                    credits: nil,
                    antigravityPlanInfo: nil,
                    openaiDashboard: nil,
                    error: nil))
            }
            return output
        }
    }

    private static func serve(
        _ fixture: CodexFixture,
        fetch: @escaping CodexBarCLI.ProviderAccountUsageFetch) async throws -> CLILocalHTTPResponse
    {
        let context = try fixture.tokenContext()
        return await CodexCredentialFileAccess.withFixtureScope(fixture.scope) {
            await CodexBarCLI.serveProviderAccountUsage(
                provider: "codex",
                context: ServeUsageContext(
                    config: context.config,
                    configFingerprint: "codex-accounts-test",
                    refreshInterval: 60,
                    providerTimeout: nil,
                    providerDeadline: nil,
                    providerOperations: CLIServeOperationCoordinator()),
                fetch: fetch,
                accountContext: context)
        }
    }

    private static func rows(_ response: CLILocalHTTPResponse) throws -> [[String: Any]] {
        try #require(JSONSerialization.jsonObject(with: response.body) as? [[String: Any]])
    }

    private static func sameJSON(_ lhs: Data, _ rhs: Data) -> Bool {
        guard let lhs = try? JSONSerialization.jsonObject(with: lhs) as? NSArray,
              let rhs = try? JSONSerialization.jsonObject(with: rhs) as? NSArray
        else { return false }
        return lhs.isEqual(rhs)
    }

    private static func payload(label: String?, key: String?, usedPercent: Double?) -> ProviderPayload {
        let usage = usedPercent.map {
            UsageSnapshot(
                primary: RateWindow(usedPercent: $0, windowMinutes: 300, resetsAt: nil, resetDescription: nil),
                secondary: nil,
                updatedAt: Self.updatedAt)
        }
        return ProviderPayload(
            provider: .codex,
            account: label,
            cacheAccountKey: key,
            version: nil,
            source: "oauth",
            status: nil,
            usage: usage,
            credits: nil,
            antigravityPlanInfo: nil,
            openaiDashboard: nil,
            error: usedPercent == nil
                ? ProviderErrorPayload(code: 1, message: "Codex token expired", kind: .provider)
                : nil)
    }

    /// What upstream's own Codex selection returns in the stub.
    private static let upstreamRow = Self.payload(label: "system@example.com", key: "codex:upstream", usedPercent: 40)

    /// Answers for the Codex account the selector names, with a cache key serve must replace with its own tag.
    private static func stubFetch(
        failing: Set<String> = [],
        calls: CallLog = CallLog()) -> CodexBarCLI.ProviderAccountUsageFetch
    {
        { _, selector in
            var output = UsageCommandOutput()
            switch selector {
            case nil:
                await calls.record("default")
                output.payload.append(Self.upstreamRow)
            case let .codexAccount(account):
                await calls.record(account.email)
                output.payload.append(Self.payload(
                    label: account.menuDisplayName,
                    key: "codex:upstream-\(account.email)",
                    usedPercent: failing.contains(account.email) ? nil : 40))
            case .tokenIndex:
                Issue.record("Codex was fetched by token-account index")
            case .claudeSwapSlot:
                Issue.record("Codex was fetched as a claude-swap slot")
            }
            return output
        }
    }

    private static func visible(email: String, source: CodexActiveSource) -> CodexVisibleAccount {
        var stored: UUID?
        if case let .managedAccount(id) = source { stored = id }
        return CodexVisibleAccount(
            id: email,
            email: email,
            storedAccountID: stored,
            selectionSource: source,
            isActive: false,
            isLive: source == .liveSystem,
            canReauthenticate: false,
            canRemove: false)
    }

    private static func fetchContext(env: [String: String], sourceMode: ProviderSourceMode) -> ProviderFetchContext {
        let browser = BrowserDetection(cacheTTL: 0)
        return ProviderFetchContext(
            runtime: .cli,
            sourceMode: sourceMode,
            includeCredits: false,
            webTimeout: 1,
            webDebugDumpHTML: false,
            verbose: false,
            env: env,
            settings: nil,
            fetcher: UsageFetcher(environment: env),
            claudeFetcher: ClaudeUsageFetcher(browserDetection: browser, environment: [:]),
            browserDetection: browser)
    }

    actor CallLog {
        private(set) var calls: [String] = []
        func record(_ label: String) {
            self.calls.append(label)
        }
    }
}

/// `root/.codex` is the everyday login (`HOME` and `CODEX_HOME`), `root/managed-codex-homes/<uuid>` the managed
/// homes, `root/managed-codex-accounts.json` the store.
private final class CodexFixture {
    let root: URL
    let storeURL: URL
    let liveHome: URL

    init() throws {
        self.root = FileManager.default.temporaryDirectory
            .appendingPathComponent("CLIServeCodexAccountsTests-\(UUID().uuidString)", isDirectory: true)
            .resolvingSymlinksInPath()
        self.storeURL = self.root.appendingPathComponent("managed-codex-accounts.json")
        self.liveHome = self.root.appendingPathComponent(".codex", isDirectory: true)
        try FileManager.default.createDirectory(at: self.liveHome, withIntermediateDirectories: true)
    }

    func tearDown() {
        try? FileManager.default.removeItem(at: self.root)
    }

    var baseEnvironment: [String: String] {
        ["HOME": self.root.path, "CODEX_HOME": self.liveHome.path]
    }

    var scope: CodexCredentialFileAccess.FixtureScope {
        CodexCredentialFileAccess.FixtureScope(roots: [self.root])
    }

    func scoped<T>(_ operation: () throws -> T) throws -> T {
        try CodexCredentialFileAccess.withFixtureScope(self.scope, operation: operation)
    }

    func tokenContext(
        source: ProviderSourceMode? = nil,
        profileHomes: [String] = [],
        base: [String: String]? = nil) throws -> TokenAccountCLIContext
    {
        var provider = ProviderConfig(id: UsageProvider.codex.instanceID, enabled: true, source: source)
        if !profileHomes.isEmpty { provider.codexProfileHomePaths = profileHomes }
        return try TokenAccountCLIContext(
            selection: TokenAccountCLISelection(label: nil, index: nil, allAccounts: false),
            config: CodexBarConfig(providers: [provider]),
            verbose: false,
            baseEnvironment: base ?? self.baseEnvironment,
            managedCodexAccountStoreURL: self.storeURL)
    }

    @discardableResult
    func addAccount(email: String, accountID: String) throws -> ManagedCodexAccount {
        let id = UUID()
        let home = self.root.appendingPathComponent("managed-codex-homes/\(id.uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try Self.authData(email: email, accountID: accountID).write(to: home.appendingPathComponent("auth.json"))
        let account = ManagedCodexAccount(
            id: id,
            email: email,
            providerAccountID: accountID,
            workspaceLabel: nil,
            workspaceAccountID: nil,
            managedHomePath: home.path,
            createdAt: 0,
            updatedAt: 0,
            lastAuthenticatedAt: nil)
        let store = FileManagedCodexAccountStore(fileURL: self.storeURL)
        let existing = try self.scoped { try store.loadAccountMetadata().accounts }
        try self.scoped {
            try store.storeAccounts(ManagedCodexAccountSet(
                version: FileManagedCodexAccountStore.currentVersion,
                accounts: existing + [account]))
        }
        return account
    }

    /// A configured profile home at `root/profiles/<name>`; returns its path.
    func addProfileHome(_ name: String, email: String, accountID: String, pat: String? = nil) throws -> String {
        let home = self.root.appendingPathComponent("profiles/\(name)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try Self.authData(email: email, accountID: accountID, pat: pat)
            .write(to: home.appendingPathComponent("auth.json"))
        return home.path
    }

    func removeAccount(_ id: UUID) throws {
        let store = FileManagedCodexAccountStore(fileURL: self.storeURL)
        let existing = try self.scoped { try store.loadAccountMetadata().accounts }
        try self.scoped {
            try store.storeAccounts(ManagedCodexAccountSet(
                version: FileManagedCodexAccountStore.currentVersion,
                accounts: existing.filter { $0.id != id }))
        }
    }

    func writeLiveAuth(email: String, accountID: String, pat: String? = nil) throws {
        try Self.authData(email: email, accountID: accountID, pat: pat)
            .write(to: self.liveHome.appendingPathComponent("auth.json"))
    }

    static func authData(email: String, accountID: String, pat: String? = nil) -> Data {
        let claims: [String: Any] = [
            "email": email,
            "https://api.openai.com/auth": ["chatgpt_account_id": accountID, "chatgpt_plan_type": "plus"],
        ]
        var auth: [String: Any] = [
            "tokens": [
                "access_token": "synthetic-access",
                "refresh_token": "synthetic-refresh",
                "id_token": Self.jwt(claims),
                "account_id": accountID,
            ],
            "last_refresh": "2026-01-01T00:00:00Z",
        ]
        if let pat { auth["personal_access_token"] = pat }
        return (try? JSONSerialization.data(withJSONObject: auth, options: [.sortedKeys])) ?? Data()
    }

    private static func jwt(_ claims: [String: Any]) -> String {
        func encode(_ object: Any) -> String {
            let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
            return data.base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        return "\(encode(["alg": "none", "typ": "JWT"])).\(encode(claims)).synthetic-signature"
    }
}
#endif
