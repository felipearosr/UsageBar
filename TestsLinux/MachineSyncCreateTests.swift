import Foundation
@testable import CodexBarCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing

struct MachineSyncCreateTests {
    private static let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)

    @Test
    func `create registers the derived group and saves the Pairing Link`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.server.enrollment = "required"

        let result = try await context.create(token: " tok_123 ")

        let post = try #require(context.server.requests.first { $0.httpMethod == "POST" })
        #expect(post.value(forHTTPHeaderField: "Authorization") == "Enrollment tok_123")
        let httpBody = try #require(post.httpBody)
        let body = try #require(try JSONSerialization.jsonObject(with: httpBody) as? [String: String])
        #expect(body["groupId"] == result.link.keys.groupIDBase64URL)
        #expect(body["authKeyHash"] == result.link.keys.authKeyHashBase64URL)
        #expect(!result.link.link.contains("tok_123"))

        let settings = try #require(try context.store.loadSettings())
        #expect(settings.pairingLink == result.link.link)
        #expect(settings.displayName == "test-host")
        #expect(MachineSyncMachineID.isValid(settings.machineID))
        let savedLink = try #require(settings.pairingLink)
        #expect(try MachineSyncPairingLink(parsing: savedLink).apiBaseURL == "https://sync.example.com/base/v1")
        let attributes = try FileManager.default.attributesOfItem(atPath: context.store.settingsURL.path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    }

    @Test
    func `open servers get no Enrollment header`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        try await context.create(token: "tok_123")

        let post = try #require(context.server.requests.first { $0.httpMethod == "POST" })
        #expect(post.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test
    func `a required token is asked for before creating anything`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.server.enrollment = "required"

        await #expect(throws: MachineSyncError.enrollmentTokenRequired) { try await context.create() }
        #expect(context.server.requests.map(\.httpMethod) == ["GET"])
        #expect(try context.store.loadSettings() == nil)
    }

    @Test(arguments: [
        ("enrollment_invalid", 403, "isn't valid"),
        ("enrollment_expired", 403, "expired"),
        ("enrollment_used", 403, "already created a Sync Group"),
        ("enrollment_required", 402, "requires an Enrollment Token"),
    ])
    func `enrollment errors become clear messages`(code: String, status: Int, phrase: String) async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.server.enrollment = "optional"
        context.server.failPost(with: .init(status: status, code: code))

        do {
            try await context.create(token: "tok_bad")
            Issue.record("create should have failed")
        } catch let error as MachineSyncError {
            #expect(error.errorDescription?.contains(phrase) == true)
            #expect(error.errorDescription?.contains("server says no") == false)
        }
        #expect(try context.store.loadSettings() == nil)
    }

    @Test
    func `unknown server errors fall back to the server message`() {
        let error = MachineSyncError.server(status: 500, code: "internal_error", message: "boom", retryAfter: nil)
        #expect(error.errorDescription == "The Sync Server returned HTTP 500: boom.")
    }

    @Test
    func `servers without protocol v1 are refused`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        context.server.protocols = [2]

        await #expect(throws: MachineSyncError.unsupportedServer) { try await context.create() }
        #expect(context.server.requests.count == 1)
    }

    @Test
    func `invalid server addresses fail without network calls`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        await #expect(throws: MachineSyncPairingLinkError.unsupportedScheme) {
            try await context.create(serverURL: "sync.example.com")
        }
        #expect(context.server.requests.isEmpty)
    }

    @Test
    func `plain http to a host that isn't loopback needs confirmation`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        await #expect(throws: MachineSyncError.cleartextNotConfirmed(host: "10.0.0.5")) {
            try await context.create(serverURL: "http://10.0.0.5:8787")
        }
        #expect(context.server.requests.isEmpty)
        #expect(try context.store.loadSettings() == nil)

        let created = try await context.create(serverURL: "http://10.0.0.5:8787", allowCleartext: true)
        #expect(created.link.cleartextWarning)
        #expect(try context.store.loadSettings()?.pairingLink == created.link.link)
    }

    @Test(arguments: ["http://127.0.0.1:8787", "http://localhost:8787", "https://10.0.0.5:8787"])
    func `loopback and https create without confirmation`(_ serverURL: String) async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        let created = try await context.create(serverURL: serverURL)

        #expect(!created.link.cleartextWarning)
        #expect(try context.store.loadSettings()?.pairingLink == created.link.link)
    }

    @Test
    func `a paired Machine can't create a second group`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        let requests = context.server.requests.count

        await #expect(throws: MachineSyncError.alreadyPaired) { try await context.create() }
        #expect(context.server.requests.count == requests)
    }

    @Test
    func `the Machine ID survives leaving and re-creating`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try context.store.saveSettings(MachineSyncSettings(machineID: "oKGio6SlpqeoqaqrrK2urw", displayName: "desk"))

        let result = try await context.create(serverURL: "http://127.0.0.1:8787")

        #expect(result.settings.machineID == "oKGio6SlpqeoqaqrrK2urw")
        #expect(result.settings.displayName == "desk")
        #expect(result.link.link.hasPrefix("codexbar-sync+http://127.0.0.1:8787#"))
        #expect(!result.link.cleartextWarning)
    }

    // MARK: Replace

    /// A Machine in a Sync Group with everything a push and a read leave behind.
    private func pairedMachine() async throws -> MachineSyncTestContext {
        let context = MachineSyncTestContext(now: Self.now)
        try await context.create()
        var settings = try #require(try context.store.loadSettings())
        settings.displayName = "desk"
        settings.reportingDay = MachineSyncReportingDay(timeZone: "Europe/Berlin", startHour: 4)
        try context.store.saveSettings(settings)
        _ = try await context.push()
        _ = try await context.refresh()
        return context
    }

    private func replace(_ context: MachineSyncTestContext, token: String? = nil) async throws
        -> MachineSyncCreateResult
    {
        try await MachineSyncGroupCreator.create(
            serverURL: "https://new.example.com",
            enrollmentToken: token,
            displayName: nil,
            allowCleartext: false,
            replacingExisting: true,
            environment: context.environment)
    }

    private func savedFiles(_ context: MachineSyncTestContext) throws -> [Data] {
        try [context.store.settingsURL, context.store.stateURL, context.store.cacheURL].map {
            try Data(contentsOf: $0)
        }
    }

    @Test
    func `replace moves a paired Machine to the new group`() async throws {
        let context = try await self.pairedMachine()
        defer { context.cleanup() }
        let before = try #require(try context.store.loadSettings())
        #expect(FileManager.default.fileExists(atPath: context.store.cacheURL.path))

        let result = try await self.replace(context)

        let after = try #require(try context.store.loadSettings())
        #expect(after.pairingLink == result.link.link)
        #expect(after.pairingLink != before.pairingLink)
        #expect(after.machineID == before.machineID)
        #expect(after.displayName == "desk")
        #expect(after.reportingDay == before.reportingDay)
        #expect(!FileManager.default.fileExists(atPath: context.store.cacheURL.path))
        let state = try #require(try context.store.loadState())
        #expect(state == MachineSyncPushState(groupID: result.link.keys.groupIDBase64URL, retentionDays: 400))

        // The lock is free again, so the caller's first push goes through.
        #expect(try await context.push() == .pushed(uploaded: ["profile"], unchanged: 0))
    }

    @Test
    func `replace keeps a rename saved while the server answers`() async throws {
        let context = try await self.pairedMachine()
        defer { context.cleanup() }
        context.server.onRequest = {
            var settings = try #require(try context.store.loadSettings())
            settings.displayName = "renamed"
            try context.store.saveSettings(settings)
        }

        let result = try await self.replace(context)

        let after = try #require(try context.store.loadSettings())
        #expect(after.displayName == "renamed")
        #expect(after.pairingLink == result.link.link)
    }

    @Test
    func `a refused replace leaves the old group untouched`() async throws {
        let context = try await self.pairedMachine()
        defer { context.cleanup() }
        let before = try self.savedFiles(context)
        context.server.enrollment = "required"
        context.server.failPost(with: .init(status: 403, code: "enrollment_used"))

        await #expect(throws: MachineSyncError.self) { try await self.replace(context, token: "tok_used") }

        #expect(context.server.requests.last?.httpMethod == "POST")
        #expect(try self.savedFiles(context) == before)
    }

    @Test
    func `replace refuses while a push holds the lock, before any request`() async throws {
        let context = try await self.pairedMachine()
        defer { context.cleanup() }
        let before = try self.savedFiles(context)
        let requests = context.server.requests.count
        let lock = try #require(try MachineSyncPushLock.acquire(at: context.store.lockURL))

        await #expect(throws: MachineSyncError.pushInProgress) { try await self.replace(context, token: "tok_123") }

        #expect(context.server.requests.count == requests)
        #expect(try self.savedFiles(context) == before)
        withExtendedLifetime(lock) {}
    }

    @Test
    func `replace on an unpaired Machine is a plain create`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        let result = try await self.replace(context)

        #expect(try context.store.loadSettings()?.pairingLink == result.link.link)
    }
}
