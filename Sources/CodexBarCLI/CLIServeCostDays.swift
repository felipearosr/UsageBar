import CodexBarCore
import Foundation

/// UsageBar: `GET /cost?days=N` overrides the app's Cost reporting period with a rolling window of that many days.
extension CodexBarCLI {
    /// The reporting period a `/cost` request asks for, and the kind to build its operation key from.
    ///
    /// `days` is clamped to 1...365; without an integer `days` the period is the app's own setting.
    ///
    /// The kind keeps each reporting period in its own in-flight slot, so concurrent `/cost` requests for
    /// different windows neither share a result nor evict each other's pending refresh. Its `cost:`
    /// prefix is needed by the per-provider last-good merge in ``CLIServeResponseCache``.
    static func forkServeCostPeriod(
        _ request: CLILocalHTTPRequest) -> (period: CostReportingPeriod, operationKind: String)
    {
        let days = request.queryItems["days"].flatMap(Int.init).map { max(1, min(365, $0)) }
        let period = days.map { CostReportingPeriod.rolling(days: $0) } ?? Self.costReportingPeriodFromDefaults()
        return (period, "cost:\(period.rawValue)")
    }
}
