import Commander
import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

/// Every surface that needs a Sync Group tells an unpaired Machine the same thing.
struct CLISyncNotPairedTests {
    enum Surface: String, CaseIterable {
        case push
        case status
        case link
        case retire
        case forget
        case leave
        case renameWithoutSettings = "rename without settings"
        case installTimer = "install-timer"
        case serveStatus = "GET /sync/status"
        case serveStatusRefresh = "GET /sync/status?refresh=1"
        case servePush = "POST /sync/push"
    }

    private static let machineID = "AAAAAAAAAAAAAAAAAAAAAA"

    @Test(arguments: Surface.allCases)
    func `an unpaired Machine gets the same reason everywhere`(_ surface: Surface) async throws {
        let context = MachineSyncTestContext(now: MachineSyncTestContext.utc(2026, 9, 24, 12, 30))
        defer { context.cleanup() }
        let environment = context.environment

        switch surface {
        case .push:
            await Self.expectNotPaired { _ = try await MachineSyncPusher.push(environment: environment) }
        case .status:
            await Self.expectNotPaired {
                _ = try await CodexBarCLI.readSyncStatus(
                    ParsedValues(positional: [], options: [:], flags: []),
                    environment: environment)
            }
        case .link:
            await Self.expectNotPaired { _ = try MachineSyncManager.pairingLink(environment: environment) }
        case .retire:
            // `retire` and `forget` look the Machine up first, then act on it.
            await Self.expectNotPaired {
                _ = try await MachineSyncManager.findMachine("desk", environment: environment)
            }
            await Self.expectNotPaired {
                _ = try await MachineSyncManager.retire(machineID: Self.machineID, environment: environment)
            }
        case .forget:
            await Self.expectNotPaired {
                _ = try await MachineSyncManager.findMachine("desk", environment: environment)
            }
            await Self.expectNotPaired {
                try await MachineSyncManager.forget(machineID: Self.machineID, environment: environment)
            }
        case .leave:
            // The command checks before it prompts, then leaves.
            await Self.expectNotPaired { _ = try MachineSyncSession.pairedSettings(environment: environment) }
            await Self.expectNotPaired { _ = try MachineSyncManager.leave(environment: environment) }
        case .renameWithoutSettings:
            await Self.expectNotPaired { _ = try MachineSyncManager.rename(to: "desk", environment: environment) }
        case .installTimer:
            await Self.expectNotPaired { try CodexBarCLI.requireSyncTimerPairing(environment: environment) }
        case .serveStatus, .serveStatusRefresh:
            let response = await CodexBarCLI.serveSyncStatus(
                refresh: surface == .serveStatusRefresh,
                environment: environment,
                coordinator: CLIServeSyncCoordinator())
            #expect(response.status == .ok)
            let object = try Self.object(response)
            #expect(object["paired"] as? Bool == false)
            #expect(object["reason"] as? String == "not_paired")
        case .servePush:
            let response = await CodexBarCLI.serveSyncPush(
                environment: environment,
                coordinator: CLIServeSyncCoordinator())
            #expect(response.status == .conflict)
            let object = try Self.object(response)
            #expect(object["reason"] as? String == "not_paired")
            #expect(object["error"] as? String == MachineSyncError.notPaired.errorDescription)
        }

        #expect(context.server.requests.isEmpty)
    }

    /// Runs what a `sync` subcommand runs and checks what `syncFail` would put in JSON for its error.
    private static func expectNotPaired(_ command: () async throws -> Void) async {
        do {
            try await command()
            Issue.record("Expected notPaired, but nothing was thrown")
        } catch {
            #expect(CodexBarCLI.syncErrorReason(error) == "not_paired")
            #expect(CodexBarCLI.syncErrorMessage(error) == MachineSyncError.notPaired.errorDescription)
        }
    }

    private static func object(_ response: CLILocalHTTPResponse) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: response.body) as? [String: Any])
    }
}
