import XCTest
@testable import AgentInterface

/// A one-assistant bootstrap response.
func bootstrapJSON(user: String = "one", connected: Bool = true, activity: String = "waiting", rows: Bool = true) -> String {
  let bots = !rows ? "" : """
    {"id":"kitchen","name":"Kitchen","model":"m","shared":true,"activity":"\(activity)",
     "lastMessage":{"text":"Milk is low","at":"2026-11-06T12:00:00Z"}}
    """
  return """
  {"user":{"id":"\(user)","name":"One","email":"one@example.test"},"household":[],
   "preferences":{"presentation":"simple","theme":"system","favorites":[],"sections":[],"followBots":[]},
   "bots":[\(bots)],
   "capabilities":{},"connection":{"connected":\(connected)}}
  """
}
