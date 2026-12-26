import Foundation

/// UsageBar: serve answers a failed cost refresh with the last good rows and drops the error, so a client could not
/// tell that its request timed out and kept asking at the normal rate. Such a row now carries the error of the failed
/// refresh as `refreshError`, in the shape of `error` (#254).
extension CLIServeResponseCache {
    static func forkCostItem(_ lastGood: [String: Any], refreshError: Any?) -> [String: Any] {
        var item = lastGood
        item["refreshError"] = refreshError
        return item
    }

    /// Marks every row of `stale`, the last good answer for `key`, when `response` failed as a whole.
    static func forkStaleResponse(
        _ stale: CLILocalHTTPResponse,
        for key: String,
        after response: CLILocalHTTPResponse) -> CLILocalHTTPResponse
    {
        guard key.hasPrefix("cost:"),
              let failure = try? JSONSerialization.jsonObject(with: response.body) as? [String: Any],
              let message = failure["error"] as? String,
              let items = try? JSONSerialization.jsonObject(with: stale.body) as? [[String: Any]],
              let body = try? JSONSerialization.data(
                  withJSONObject: items.map { self.forkCostItem($0, refreshError: ["message": message]) },
                  options: [.sortedKeys])
        else { return stale }
        return CLILocalHTTPResponse(
            status: stale.status,
            body: body,
            contentType: stale.contentType,
            usageCacheKeys: stale.usageCacheKeys)
    }
}
