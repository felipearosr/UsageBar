import Foundation

/// UsageBar: serve answers a failed cost refresh with the last good rows and drops the error, so a client could not
/// tell that its request timed out and kept asking at the normal rate. Such a row now carries the error of the failed
/// refresh as `refreshError`, an object with at least `message` (#254). The GNOME extension waits longer when that
/// message ends with "timed out" (costschedule.js).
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

    /// `delivered`, when all its rows have data but some stand in for a failed refresh. A stale-while-revalidate
    /// answer goes out before its refresh ends, so the failure can only be told by the next one.
    static func forkFailedCostResponse(
        _ delivered: CLILocalHTTPResponse,
        for key: String) -> CLILocalHTTPResponse?
    {
        guard key.hasPrefix("cost:"),
              let items = try? JSONSerialization.jsonObject(with: delivered.body) as? [[String: Any]],
              items.contains(where: { $0["refreshError"] != nil }),
              items.allSatisfy({ $0["error"] == nil || $0["error"] is NSNull })
        else { return nil }
        return delivered
    }
}
