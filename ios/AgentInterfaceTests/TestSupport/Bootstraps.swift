import Foundation

@testable import AgentInterface

/// The bootstrap response in the contract fixture, with a test's changes.
func contractBootstrap(_ change: (inout Bootstrap) -> Void = { _ in }) throws -> Bootstrap {
  struct Exchange: Decodable { var response: Bootstrap }
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("Contract/bootstrap.json")
  var bootstrap = try JSONDecoder().decode(Exchange.self, from: Data(contentsOf: url)).response
  change(&bootstrap)
  return bootstrap
}

/// The contract bootstrap cut down to one person who has pinned, followed and been offered nothing,
/// so a test states only what it reads. A field the server adds comes from the fixture.
func minimalBootstrap(
  user: String = "one", bots: [Bot] = [], capabilities: [String: Capability] = [:], connected: Bool = true,
  change: (inout Bootstrap) -> Void = { _ in }
) throws -> Bootstrap {
  try contractBootstrap {
    $0.user = Member(id: user, name: user.capitalized, email: "\(user)@example.test")
    $0.household = []
    $0.preferences = Preferences()
    $0.bots = bots
    $0.capabilities = capabilities
    $0.connection = RuntimeStatus(connected: connected)
    $0.csrfToken = nil
    $0.formKey = nil
    $0.nativeApp = nil
    $0.harnesses = nil
    $0.channels = nil
    $0.widgetActivity = nil
    change(&$0)
  }
}

/// `minimalBootstrap` as a fake server sends it. Servers answer off the main actor, so `change` is
/// `@Sendable` to keep a main-actor test's closure from trapping there.
func minimalBootstrapJSON(
  user: String = "one", bots: [Bot] = [], capabilities: [String: Capability] = [:], connected: Bool = true,
  change: @Sendable (inout Bootstrap) -> Void = { _ in }
) -> String {
  do {
    let bootstrap = try minimalBootstrap(user: user, bots: bots, capabilities: capabilities, connected: connected, change: change)
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    return String(decoding: try encoder.encode(bootstrap), as: UTF8.self)
  } catch {
    preconditionFailure("Contract/bootstrap.json: \(error)")
  }
}

/// A shared, idle assistant, named after its ID unless a test says otherwise.
func fixtureBot(
  _ id: String, name: String? = nil, shared: Bool = true, owner: String? = nil, model: String = "m",
  activity: ActivityState = .idle, lastMessage: LastMessage? = nil
) -> Bot {
  var bot = Bot(id: id, name: name ?? id.capitalized, model: model, shared: shared, activity: activity)
  bot.ownerId = owner
  bot.lastMessage = lastMessage
  return bot
}

/// A one-assistant bootstrap response.
func bootstrapJSON(user: String = "one", connected: Bool = true, activity: ActivityState = .waiting, rows: Bool = true) -> String {
  let kitchen = fixtureBot("kitchen", activity: activity, lastMessage: LastMessage(text: "Milk is low", at: "2026-11-06T12:00:00Z"))
  return minimalBootstrapJSON(user: user, bots: rows ? [kitchen] : [], connected: connected)
}
