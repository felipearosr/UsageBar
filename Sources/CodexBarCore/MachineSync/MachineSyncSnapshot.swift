import Foundation

/// Why a Machine Sync operation failed, in a form every surface can show without knowing the error types.
public struct MachineSyncFailure: Sendable, Equatable {
    /// For people.
    public let message: String
    /// Stable, machine-readable name, or `nil` for errors that aren't Machine Sync's own.
    public let reason: String?

    public init(_ error: any Error) {
        self.message = (error as? any LocalizedError)?.errorDescription ?? String(describing: error)
        self.reason = switch error {
        case let error as MachineSyncError: error.reason
        case let error as MachineSyncPairingLinkError: error.reason
        case let error as MachineSyncEnrollmentLinkError: error.reason
        default: nil
        }
    }
}

/// What this Machine knows about its Sync Group right now. The one place that decides how a failed refresh falls back
/// to older data, so every surface shows the same answer.
public struct MachineSyncSnapshot: Sendable, Equatable {
    /// `nil` when this Machine has never read its Sync Group.
    public let status: MachineSyncStatus?
    /// When the data behind `status` was last read from the server, which a failed refresh doesn't change.
    public let refreshedAt: Date?
    /// Why the requested refresh failed. `status` is then the last good data, if any.
    public let failure: MachineSyncFailure?

    /// Reads only local files unless `refresh` is set. `reportingDay` overrides the saved one for this read only.
    ///
    /// A failed refresh is reported in `failure`; only cancellation is thrown.
    public static func read(
        session: MachineSyncSession,
        refresh: Bool,
        reportingDay: MachineSyncReportingDay? = nil,
        environment: MachineSyncEnvironment) async throws -> MachineSyncSnapshot
    {
        let cache: MachineSyncCache?
        var failure: MachineSyncFailure?
        if refresh {
            do {
                cache = try await MachineSyncReader.refresh(session: session, environment: environment).cache
            } catch let error as CancellationError {
                throw error
            } catch {
                cache = session.loadCache()
                failure = MachineSyncFailure(error)
            }
        } else {
            cache = session.loadCache()
        }

        let status = cache.map {
            MachineSyncStatus(
                cache: $0,
                thisMachineID: session.settings.machineID,
                reportingDay: reportingDay ?? session.settings.reportingDay ?? MachineSyncReportingDay(),
                now: environment.now())
        }
        return MachineSyncSnapshot(status: status, refreshedAt: cache?.refreshedAt, failure: failure)
    }
}
