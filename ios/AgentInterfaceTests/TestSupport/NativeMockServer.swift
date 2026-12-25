import XCTest
import UserNotifications
import Foundation
import CryptoKit
import SwiftUI
@testable import AgentInterface

final class NativeMockServer: FakeHost, @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [URLRequest] = []
    private var held: [String: FakeExchange] = [:]
    private var heldPaths: Set<String> = []
    /// Paths the server acts on at once but answers only when released, like a slow response.
    private var delayedPaths: Set<String> = []
    private var delayed: [String: () -> Void] = [:]
    private var currentUser = "one"
    private var messageStatus = 200
    /// Fields added to an accepted send's receipt, such as `turn` and a message.
    private var sendReceiptExtras: [String: Any] = [:]
    private var uploadStatus = 200
    private var pushAvailable = true
    private var run = "run-one"
    private var state = "idle"
    private var logoutStatus = 200
    private var logoutCode: String?
    private var authConfigStatus = 200
    private var bootstrapStatus = 200
    private var bootstrapCode: String?
    private var offline = false
    private var connected = true
    /// Rows marked `disconnected` with the runtime connected, as for an assistant whose harness has no driver.
    private var rosterStale = false
    func staleRoster(_ value: Bool = true) { lock.withLock { rosterStale = value } }
    private var conversationStatus = 200
    private var botHidden = false
    private var extraBot = false
    func addFamilyBot() { lock.withLock { extraBot = true } }
    /// While the runtime is not connected, the server lists the roster, filtered for this member, with every row
    /// marked `disconnected`. Without this the roster is empty, as from an installation with no assistants.
    private var listedWhileDown = false
    func listWhileDown() { lock.withLock { listedWhileDown = true } }
    /// The roster lists no one, as when this member's last assistant was made private.
    private var noOneListed = false
    func listNoOne(_ value: Bool = true) { lock.withLock { noOneListed = value } }
    /// Family's owner made it private: it leaves this member's roster.
    private var familyHidden = false
    func hideFamilyBot(_ value: Bool = true) { lock.withLock { familyHidden = value } }
    private var assistantsChanged = 0
    private var history: [String]?
    private var conversationVersion: String?
    func serveVersion(_ value: String?) { lock.withLock { conversationVersion = value } }
    private var heldOnce: Set<String> = []
    private var fileOwners: [String: [String]] = [:]
    private var readAnchor = "message-one"
    private var etags = false
    private var forcedNotModified = 0
    private var notModifiedCount = 0
    /// Per assistant, once `versionDrafts` is called: drafts then follow the app server's revision rules.
    private var draftRecords: [String: [String: Any]]?
    /// The chat style choices a preferences save last kept, as the app server keeps an omitted one.
    private var savedChoices: [String: Any] = [:]
    /// The preferences a merge-patch save last kept, matching `PATCH /api/preferences` on the server.
    private var savedPreferences: [String: Any]?
    let origin: URL
    /// `signIn` set skips the system sign-in browser, as the Debug app does for its fixture host.
    init(signIn: Bool = false) {
        origin = URL(string: "https://native-\(UUID().uuidString.lowercased()).\(signIn ? "native-fixture.invalid" : "example.test")")!
    }
    var user: String { get { lock.withLock { currentUser } } set { lock.withLock { currentUser = newValue } } }
    func answerSends(_ extras: [String: Any]) { lock.withLock { sendReceiptExtras = extras } }
    var sendStatus: Int { get { lock.withLock { messageStatus } } set { lock.withLock { messageStatus = newValue } } }
    var requests: [URLRequest] { lock.withLock { recorded } }
    func startRun(_ runId: String) { lock.withLock { run = runId; state = "thinking" } }
    func interrupt(runId: String) { lock.withLock { run = runId; state = "interrupted" } }
    func failUploads(_ fail: Bool) { lock.withLock { uploadStatus = fail ? 503 : 200 } }
    func configurePush(_ available: Bool) { lock.withLock { pushAvailable = available } }
    func failLogout(status: Int = 503, code: String? = nil) { lock.withLock { logoutStatus = status; logoutCode = code } }
    func failAuthConfig(_ fail: Bool = true) { lock.withLock { authConfigStatus = fail ? 503 : 200 } }
    /// Answers bootstrap with an error, like the app server's "sign in required" 401.
    func failBootstrap(status: Int, code: String? = nil) { lock.withLock { bootstrapStatus = status; bootstrapCode = code } }
    /// Drops every request as if the phone had no network.
    func setOffline(_ value: Bool) { lock.withLock { offline = value } }
    func requestCount(_ path: String) -> Int { requests.filter { $0.url?.path == path }.count }
    func disconnect(_ value: Bool = true) { lock.withLock { connected = !value } }
    /// Fails the next conversation request that starts at a message, as a saved reading position does.
    func failConversation(_ fail: Bool = true) { lock.withLock { conversationStatus = fail ? 503 : 200 } }
    /// Another member made "bot" their personal assistant: it leaves the roster and its routes answer 404.
    func hideBot() { lock.withLock { botHidden = true } }
    /// Answers the next reads as if an assistant turned private while they ran.
    func answerAssistantsChanged(times: Int) { lock.withLock { assistantsChanged = times } }
    func hold(_ path: String) { _ = lock.withLock { heldPaths.insert(path) } }
    /// Answers the held request with a server error, without acting on it.
    /// Answers every draft save with a server error, without acting on it.
    func failDraftSaves(_ fail: Bool = true) { lock.withLock { draftSavesFail = fail } }
    private var draftSavesFail = false
    private var submissionAnswer: String?
    /// Answers submission checks with this status, as the app server does once it knows.
    func answerSubmissions(_ status: String?) { lock.withLock { submissionAnswer = status } }
    /// Answers the held request with this status and error code, without acting on it.
    func answerHeld(_ path: String, status: Int, code: String?) {
        lock.withLock { () -> FakeExchange? in heldPaths.remove(path); return held.removeValue(forKey: path) }?
            .respond(status: status, data: Self.errorBody("Sign in required", code: code))
    }
    private var deviceConflicts = 0
    /// Refuses the next device registrations with the app server's 409 for a device another member holds.
    func refuseDeviceRegistrations(_ times: Int) { lock.withLock { deviceConflicts = times } }
    private var storedTheme = "system"
    /// The theme bootstrap answers with, as another device's save leaves it.
    var theme: String { get { lock.withLock { storedTheme } } set { lock.withLock { storedTheme = newValue } } }
    func failHeld(_ path: String) {
        lock.withLock { () -> FakeExchange? in heldPaths.remove(path); return held.removeValue(forKey: path) }?
            .respond(status: 500, data: Self.json(["error": "Synthetic save failure"]))
    }
    /// Mirrors the server: GET JSON carries a weak ETag, and a matching If-None-Match gets an empty 304.
    func serveETags() { lock.withLock { etags = true } }
    /// Answers the next GETs with 304 regardless of validators, like a confused intermediary.
    func replyNotModified(times: Int) { lock.withLock { forcedNotModified = times } }
    var notModified: Int { lock.withLock { notModifiedCount } }
    /// Versions drafts like the app server, starting this assistant's draft at `revision`.
    func versionDrafts(_ bot: String = "bot", text: String = "", revision: Int = 0, sentRevision: Int = 0) {
        lock.withLock {
            var records = draftRecords ?? [:]
            records[bot] = ["text": text, "attachments": [], "revision": revision, "reason": sentRevision == revision && revision > 0 ? "sent" : "edit", "sentRevision": sentRevision]
            draftRecords = records
        }
    }
    /// Another device saves an edit, or sends the draft and the server clears it.
    func otherDevice(_ bot: String = "bot", edits text: String) { changeDraft(bot, text: text, reason: "edit") }
    func otherDevice(_ bot: String = "bot", sends text: String) { clearDraft(bot, sent: text) }
    /// Accepting a message clears the sender's draft while it still holds that text, or while
    /// nothing changed it after the revision the message was written on.
    private func clearDraft(_ bot: String, sent text: String, base: Int? = nil) {
        guard let record = draftRecord(bot), let current = record["text"] as? String else { return }
        if current.isEmpty || current == text || base.map({ (record["revision"] as? Int ?? 0) <= $0 }) == true { changeDraft(bot, text: "", reason: "sent") }
    }
    func draftRecord(_ bot: String = "bot") -> [String: Any]? { lock.withLock { draftRecords?[bot] } }
    func draftSaves(_ bot: String = "bot") -> [DraftSaveBody] {
        requests.filter { $0.httpMethod == "PUT" && $0.url?.path == "/api/bots/\(bot)/draft" }
            .compactMap { FakeExchange.body($0).flatMap { try? JSONDecoder().decode(DraftSaveBody.self, from: $0) } }
    }
    struct DraftSaveBody: Decodable, Equatable { var text: String; var baseRevision: Int? }
    private func changeDraft(_ bot: String, text: String, reason: String) {
        lock.withLock {
            guard let previous = draftRecords?[bot] else { return }
            let revision = (previous["revision"] as? Int ?? 0) + 1
            draftRecords?[bot] = ["text": text, "attachments": [], "revision": revision, "reason": reason,
                                  "sentRevision": reason == "sent" ? revision : previous["sentRevision"] ?? 0]
        }
    }
    /// The app server's PUT rules: same content is no change, a stale base is a 409.
    private func versionedDraft(_ request: URLRequest, bot: String) -> (status: Int, data: Data)? {
        guard let record = draftRecord(bot) else { return nil }
        guard request.httpMethod == "PUT",
            let body = FakeExchange.body(request).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }),
            let text = body["text"] as? String, text != record["text"] as? String
        else { return (200, Self.json(record)) }
        if let base = body["baseRevision"] as? Int, base != record["revision"] as? Int {
            return (409, Self.json(["error": "This draft changed on another device.", "code": "draft_conflict", "draft": record]))
        }
        changeDraft(bot, text: text, reason: "edit")
        return (200, Self.json(draftRecord(bot)!))
    }
    private var streaming = false
    private var streams: [FakeExchange] = []
    /// Answers change-stream requests with an open stream instead of a JSON body.
    func serveEventStreams() { lock.withLock { streaming = true } }
    /// A change notice, as the server sends one when the conversation changes.
    func notifyChange() { for stream in lock.withLock({ streams }).filter({ $0.request.url?.path != "/api/events" }) { stream.send("data: change\n\n") } }
    func notifyInflight() {
        for stream in lock.withLock({ streams }).filter({ $0.request.url?.path != "/api/events" }) {
            stream.send("event: inflight\ndata: {\"botId\":\"bot\",\"message\":{\"id\":\"sid-inflight\",\"role\":\"assistant\",\"text\":\"Live native reply\"},\"activity\":{\"state\":\"thinking\",\"runId\":\"live-run\"},\"toolCalls\":[]}\n\n")
        }
    }
    /// The conversation streams the app opened, oldest first.
    var conversationStreams: [FakeExchange] { lock.withLock { streams }.filter { $0.request.url?.path == "/api/bots/bot/events" } }
    /// Writes one named event on the newest conversation stream, as the server writes it.
    func sendLive(_ event: String, _ data: [String: Any]) {
        conversationStreams.last?.send("event: \(event)\ndata: \(String(decoding: Self.json(data), as: UTF8.self))\n\n")
    }
    /// Writes one named event on the newest conversation stream with this exact data line, readable or not.
    func sendLive(_ event: String, raw data: String) { conversationStreams.last?.send("event: \(event)\ndata: \(data)\n\n") }
    func notifyRoster() { notifyHousehold("roster") }
    /// A named notice on the household stream, such as `roster`, `groups` or one this app does not know.
    func notifyHousehold(_ name: String) { for stream in householdStreams() { stream.send("event: \(name)\ndata: \(name)\n\n") } }
    /// Writes one named event with raw data on the household stream, such as a ping cadence.
    func sendHousehold(_ event: String, raw data: String) {
        for stream in householdStreams() { stream.send("event: \(event)\ndata: \(data)\n\n") }
    }
    /// Ends the household streams. Notices sent until the app reconnects are lost.
    func endHouseholdStreams() {
        let ended = lock.withLock { () -> [FakeExchange] in
            let ended = streams.filter { $0.request.url?.path == "/api/events" }
            streams.removeAll { $0.request.url?.path == "/api/events" }
            return ended
        }
        for stream in ended { stream.endStream() }
    }
    private func householdStreams() -> [FakeExchange] { lock.withLock { streams }.filter { $0.request.url?.path == "/api/events" } }
    private var groupRooms: [String]?
    private var groupsOnConnect = false
    /// Sends a `groups` notice as each household stream opens, as the server does once its first check lands.
    func announceGroupsOnConnect() { lock.withLock { groupsOnConnect = true } }
    /// Answers `GET /api/groups` with rooms of these names, as the server's catalog does.
    func serveGroups(_ names: [String]) { lock.withLock { groupRooms = names } }
    func receive(_ protocolInstance: FakeExchange) {
        let path = protocolInstance.request.url!.path
        if path.hasSuffix("/events"), lock.withLock({ streaming }) {
            lock.withLock { recorded.append(protocolInstance.request); streams.append(protocolInstance) }
            protocolInstance.openStream()
            if path == "/api/events", lock.withLock({ groupsOnConnect }) { protocolInstance.send("event: groups\ndata: groups\n\n") }
            return
        }
        let delay = lock.withLock {
            recorded.append(protocolInstance.request)
            if heldPaths.contains(path) || heldOnce.remove(path) != nil { held[path] = protocolInstance; return true }
            return false
        }
        if lock.withLock({ offline }) { protocolInstance.fail(URLError(.notConnectedToInternet)); return }
        if !delay { finish(protocolInstance) }
    }
    func delayResponse(_ path: String) { _ = lock.withLock { delayedPaths.insert(path) } }
    func releaseResponse(_ path: String) { lock.withLock { delayed.removeValue(forKey: path) }?() }
    func waitForDelayed(_ path: String) async throws {
        guard try await eventually({ lock.withLock { delayed[path] != nil } }) else { throw URLError(.timedOut) }
    }
    func release(_ path: String) {
        let pending = lock.withLock { () -> FakeExchange? in
            heldPaths.remove(path); return held.removeValue(forKey: path)
        }
        if let pending { finish(pending) }
    }
    func waitForHeld(_ path: String) async throws {
        guard try await eventually({ lock.withLock { held[path] != nil } }) else { throw URLError(.timedOut) }
    }
    func bootstrapData() -> Data {
        let (isConnected, hidden, extra, stale, listed, noOne) = lock.withLock { (connected, botHidden, extraBot && !familyHidden, rosterStale, listedWhileDown, noOneListed) }
        let activity = stale || !isConnected ? "disconnected" : "idle"
        let family: [String: Any] = ["id": "family", "name": "Family", "model": "test", "shared": true, "activity": activity]
        let hasRoster = isConnected || listed
        let lists = hasRoster && !noOne
        var bots: [[String: Any]] = !lists ? [] : hidden ? [family] : [["id": "bot", "name": "Bot", "model": "test", "shared": true, "activity": activity]]
        if lists && extra && !hidden { bots.append(family) }
        let body: [String: Any] = ["user": ["id": user, "name": user, "email": "\(user)@example.test", "picture": NSNull()],
                   "household": [], "preferences": ["presentation": "simple", "theme": theme, "favorites": [], "sections": [], "followBots": []],
                   "bots": bots,
                   "capabilities": ["uploads": ["supported": true], "chat": ["supported": true], "steering": ["supported": true], "idempotency": ["supported": true]],
                   "connection": ["connected": isConnected], "csrfToken": NSNull()]
        return Self.json(body)
    }
    func conversationData(_ bot: String = "bot", query: String? = nil) -> Data {
        let state: String = lock.withLock { self.state }
        let run: String = lock.withLock { self.run }
        let history: [String]? = lock.withLock { self.history }
        let activity: [String: String] = ["state": state, "runId": run]
        let draft: [String: Any] = draftRecord(bot) ?? ["text": "server draft for \(user)", "attachments": [String]()]
        let readPosition: [String: Any] = ["messageId": lock.withLock { readAnchor }, "scrollTop": 12.5]
        var body: [String: Any] = [:]
        body["botId"] = bot
        body["messages"] = [String]()
        body["activity"] = activity
        body["approvals"] = [String]()
        body["files"] = [String]()
        body["draft"] = draft
        body["readPosition"] = readPosition
        if let version = lock.withLock({ conversationVersion }) { body["version"] = version }
        if let history {
            let window = Self.window(history, query: query)
            body["messages"] = window.ids.map { (id: String) -> [String: Any] in messageBody(id) }
            body["earlier"] = window.earlier
            // A page before a message names it, as the app server does; a message the history lost does not.
            if let before = window.before { body["before"] = before }
            var shown = Set<String>(), before = Set<String>(), files: [[String: Any]] = []
            for (index, id) in history.enumerated() {
                for file in lock.withLock({ fileOwners[id] ?? [] }) {
                    if index >= window.earlier && index < window.earlier + window.ids.count {
                        if shown.insert(file).inserted { files.append(fileBody(file)) }
                    } else if index < window.earlier { before.insert(file) }
                }
            }
            body["files"] = files
            body["earlierFiles"] = before.subtracting(shown).count
        }
        return Self.json(body)
    }
    private func messageBody(_ id: String) -> [String: Any] {
        // History IDs that start with "reply" are the assistant's answers.
        var message: [String: Any] = ["id": id, "role": id.hasPrefix("reply") ? "assistant" : "user", "text": id]
        let owned: [String] = lock.withLock { fileOwners[id] ?? [] }
        if !owned.isEmpty { message["files"] = owned.map { (file: String) -> [String: Any] in fileBody(file) } }
        return message
    }
    private func fileBody(_ id: String) -> [String: Any] { ["id": id, "name": id + ".txt", "mime": "text/plain"] }
    /// Gives these messages the files with these IDs.
    func serveFiles(_ owners: [String: [String]]) { lock.withLock { fileOwners = owners } }
    /// Sets the message the person last read, as the server remembers it.
    func serveReadAnchor(_ id: String) { lock.withLock { readAnchor = id } }
    /// Mirrors `filesBefore`: the file-bearing messages before `before`.
    private func earlierFilesData(query: String?) -> Data {
        let history: [String] = lock.withLock { self.history ?? [] }
        var before: String?
        for item in URLComponents(string: "?" + (query ?? ""))?.queryItems ?? [] where item.name == "before" { before = item.value }
        let end: Int = before.flatMap { history.firstIndex(of: $0) } ?? history.count
        var messages: [[String: Any]] = []
        for id in history[..<end] where !lock.withLock({ fileOwners[id] ?? [] }).isEmpty {
            var message = messageBody(id)
            message["text"] = nil
            messages.append(message)
        }
        return Self.json(["messages": messages])
    }
    /// Mirrors the app server's `historyWindow` for a history where every message starts a turn. `before` is
    /// the page that ends just before that message, named in the answer, or the latest page when it is lost.
    private static func window(_ ids: [String], query: String?) -> (ids: [String], earlier: Int, before: String?) {
        guard let query else { return (ids, 0, nil) }
        let items: [URLQueryItem] = URLComponents(string: "?" + query)?.queryItems ?? []
        var start: String?
        var before: String?
        var turns = 0
        for item in items {
            if item.name == "start" { start = item.value }
            if item.name == "before" { before = item.value }
            if item.name == "turns", let value = item.value, let count = Int(value) { turns = count }
        }
        var end = ids.count
        var named: String?
        if let before, let index = ids.firstIndex(of: before) { end = index; named = before }
        else if let start, let index = ids.firstIndex(of: start) { end = index }
        else { turns = max(turns, 20) }
        let from: Int = max(0, end - turns)
        // A page stops at its message; a window from a start runs to the newest message.
        return (Array(ids[from..<(named == nil ? ids.count : end)]), from, named)
    }
    /// Makes the conversation answer with these message IDs, windowed by each request's query.
    /// The reader starts at the latest message.
    func serveHistory(_ ids: [String]) { lock.withLock { history = ids; readAnchor = ids.last ?? readAnchor } }
    func appendHistory(_ id: String) { lock.withLock { history?.append(id) } }
    /// Holds only the next request to this path, so a later one can overtake it.
    /// Clears any stale cancelled exchange still in `held` so `waitForHeld` waits for the new request.
    func holdNext(_ path: String) {
        lock.withLock {
            held.removeValue(forKey: path)
            heldOnce.insert(path)
        }
    }
    /// The query of each conversation request, in order.
    var conversationQueries: [String] {
        var queries: [String] = []
        for request in requests where request.url?.path.hasSuffix("/conversation") == true {
            queries.append(request.url?.query ?? "")
        }
        return queries
    }
    private func finish(_ protocolInstance: FakeExchange) {
        let request = protocolInstance.request, path = request.url!.path
        var status = 200, data = Self.json(["ok": true])
        if path == "/api/auth/config" {
            status = lock.withLock { authConfigStatus }
            data = status == 200 ? Self.json(["googleClientId": "google", "localDevAuth": false, "nativeAuthVersion": 1]) : Self.json(["error": "Synthetic config outage"])
        }
        else if path == "/api/auth/native/exchange" { data = Self.json(["token": "replacement-session", "expiresAt": "2099-10-07T09:08:21.125Z", "user": ["id": user, "name": user, "email": "\(user)@example.test"]]) }
        else if request.httpMethod == "GET", lock.withLock({ assistantsChanged > 0 ? { assistantsChanged -= 1; return true }() : false }) {
            status = 503; data = Self.errorBody("Assistants changed while this loaded. Try again.", code: "assistants_changed")
        }
        else if path == "/api/bootstrap" {
            let failure = lock.withLock { (status: bootstrapStatus, code: bootstrapCode) }
            status = failure.status
            data = status == 200 ? bootstrapData() : Self.errorBody("Sign in required", code: failure.code)
        }
        else if path.hasPrefix("/api/bots/bot/") && lock.withLock({ botHidden }) { status = 404; data = Self.errorBody("Assistant not found", code: "assistant_not_found") }
        else if path == "/api/bots/bot/files" { data = earlierFilesData(query: request.url?.query) }
        else if path.hasSuffix("/conversation") {
            status = lock.withLock { conversationStatus }
            data = status == 200 ? conversationData(request.url!.pathComponents.dropLast().last ?? "bot", query: request.url?.query) : Self.json(["error": "Synthetic conversation outage"])
        }
        else if path.hasSuffix("/draft") && request.httpMethod == "PUT" && lock.withLock({ draftSavesFail }) {
            status = 500; data = Self.json(["error": "Synthetic save failure"])
        }
        else if path.hasSuffix("/draft") {
            let bot = request.url!.pathComponents.dropLast().last ?? ""
            if let versioned = versionedDraft(request, bot: bot) { (status, data) = versioned }
            // An older server answers a save with the draft it saved.
            else if request.httpMethod == "PUT", let body = FakeExchange.body(request) { data = body }
            else { data = Self.json(["text": "server draft for \(user)", "attachments": []]) }
        }
        else if path.hasSuffix("/messages") {
            status = sendStatus
            let payload = FakeExchange.body(request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            // The app server keeps the draft of a send that admitted nothing.
            if status == 200, lock.withLock({ sendReceiptExtras["turn"] as? String }) != "none", let text = payload?["text"] as? String {
                clearDraft(request.url!.pathComponents.dropLast().last ?? "", sent: text, base: payload?["draftBaseRevision"] as? Int)
            }
            let extras = lock.withLock { sendReceiptExtras }
            data = status == 200 ? Self.json(["requestId": payload?["requestId"] as? String ?? "missing", "status": "accepted", "runId": "run-one"].merging(extras) { $1 }) : Self.json(["error": "Synthetic admission failure"])
        } else if path.hasSuffix("/uploads") {
            status = lock.withLock { uploadStatus }
            data = status == 200 ? Self.json(["id": "file.signature", "name": "note.txt", "mime": "text/plain"]) : Self.json(["error": "Synthetic upload failure"])
        }
        else if path.hasPrefix("/api/submissions/"), let answer = lock.withLock({ submissionAnswer }) {
            data = Self.json(["requestId": request.url!.lastPathComponent, "status": answer])
        }
        else if path.hasSuffix("/voice/speak") {
            data = Self.json(["url": "/api/voice/audio/\(UUID().uuidString.lowercased())", "mime": "audio/wav", "expiresAt": "2026-10-17T12:05:00Z"])
        }
        else if path.hasPrefix("/api/voice/audio/") { data = Self.silence }
        else if path == "/api/groups", request.httpMethod == "GET", let rooms = lock.withLock({ groupRooms }) {
            data = Self.json(["supported": true, "canSend": true, "rooms": rooms.map { name -> [String: Any] in
                ["room_id": name.lowercased().replacingOccurrences(of: " ", with: "-"), "name": name,
                 "members": [["member_id": "bot", "profile": "bot", "handle": "bot"], ["member_id": "family", "profile": "family", "handle": "family"]]] }])
        }
        else if path == "/api/native/push/device", request.httpMethod == "PUT", lock.withLock({ deviceConflicts > 0 ? { deviceConflicts -= 1; return true }() : false }) {
            status = 409; data = Self.errorBody("This notification device belongs to another household member. Sign out there first.", code: nil)
        }
        else if path.hasPrefix("/api/files/image") { data = Self.png }
        else if path == "/api/preferences/models" { data = FakeExchange.body(request) ?? Data() }
        else if path == "/api/native/push/config" { data = Self.json(["available": lock.withLock { pushAvailable }]) }
        else if path == "/api/preferences" {
            let contentType = request.value(forHTTPHeaderField: "Content-Type")?
                .split(separator: ";").first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let patch = FakeExchange.body(request).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) {
                let merged: [String: Any] = lock.withLock {
                    if contentType == "application/merge-patch+json" {
                        let base = savedPreferences ?? [
                            "presentation": "simple",
                            "theme": storedTheme,
                            "favorites": [String](),
                            "sections": [[String: Any]](),
                            "followBots": [String](),
                        ]
                        let next = Self.applyMergePatch(base, patch)
                        savedPreferences = next
                        return next
                    }
                    var whole = patch
                    for key in ["chatStyle", "ownBubble"] {
                        if let value = whole[key] { savedChoices[key] = value } else { whole[key] = savedChoices[key] }
                    }
                    return whole
                }
                data = Self.json(merged)
            } else { data = FakeExchange.body(request) ?? Data() }
        }
        else if path == "/api/connection/retry" {
            data = Self.json(["connected": lock.withLock { connected }])
        }
        else if path == "/api/auth/logout" {
            let failure = lock.withLock { (status: logoutStatus, code: logoutCode) }
            status = failure.status
            if status != 200 { data = Self.errorBody("Sign in required", code: failure.code) }
        }
        let validation = lock.withLock { () -> (etag: String, notModified: Bool)? in
            guard etags, request.httpMethod == "GET", status == 200 else { return nil }
            let etag = "W/\"" + Data(SHA256.hash(data: data)).base64URLEncoded.prefix(27) + "\""
            let notModified = forcedNotModified > 0 || request.value(forHTTPHeaderField: "If-None-Match") == etag
            if notModified { forcedNotModified = max(0, forcedNotModified - 1); notModifiedCount += 1 }
            return (etag, notModified)
        }
        if let validation {
            protocolInstance.respond(status: validation.notModified ? 304 : 200, data: validation.notModified ? Data() : data, headers: ["ETag": validation.etag])
            return
        }
        let answer = { protocolInstance.respond(status: status, data: data) }
        let park = lock.withLock { () -> Bool in
            guard delayedPaths.contains(path) else { return false }
            delayedPaths.remove(path); delayed[path] = answer; return true
        }
        if !park { answer() }
    }
    /// A one pixel PNG.
    static let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")!
    /// A second of 8 kHz, 8-bit mono silence as WAV.
    static let silence: Data = {
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        append(UInt32(36 + 8_000)); data.append(Data("WAVEfmt ".utf8))
        append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(8_000)); append(UInt32(8_000)); append(UInt16(1)); append(UInt16(8))
        data.append(Data("data".utf8)); append(UInt32(8_000)); data.append(Data(repeating: 128, count: 8_000))
        return data
    }()
    static func errorBody(_ message: String, code: String?) -> Data {
        json(code.map { ["error": message, "code": $0] } ?? ["error": message])
    }
    private static func applyMergePatch(_ target: [String: Any], _ patch: [String: Any]) -> [String: Any] {
        var result = target
        for (key, value) in patch {
            if value is NSNull {
                result.removeValue(forKey: key)
            } else if let nestedPatch = value as? [String: Any] {
                let nestedTarget = result[key] as? [String: Any] ?? [:]
                result[key] = applyMergePatch(nestedTarget, nestedPatch)
            } else {
                result[key] = value
            }
        }
        return result
    }
    static func json(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) }
}

@MainActor class NativeContractTestCase: XCTestCase {
    let one = NotificationActions.accountMarker("one")
    func client(_ server: NativeMockServer) -> APIClient {
        FakeExchange.client(for: server, token: "synthetic-native-session")
    }
    func store(_ server: NativeMockServer) throws -> AppStore {
        let value = AppStore(); value.api = client(server)
        value.draftSaveDelay = .milliseconds(50)
        value.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: server.bootstrapData())
        value.selectedBotId = "bot"; value.conversation = try JSONDecoder().decode(Conversation.self, from: server.conversationData())
        value.draft = Draft(text: "Send this", attachments: [], dirty: true); value.draftReady = true
        // Its conversation is on screen, so polls and the change stream follow it.
        value.conversationShown("bot", true)
        return value
    }
    /// A store that has only a saved server address, like a fresh launch.
    func launchedStore(_ server: NativeMockServer, token: String?) -> AppStore {
        let value = AppStore(); value.host = server.origin.absoluteString
        let api = client(server); api.token = token
        value.makeClient = { _ in api }
        return value
    }
    func clean(_ server: NativeMockServer, _ store: AppStore? = nil) {
        store?.suspend()
        for user in ["one", "two"] {
            let scope = Data((server.origin.absoluteString + "|" + user).utf8).base64URLEncoded
            for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("native.\(scope).") { UserDefaults.standard.removeObject(forKey: key) }
        }
        FakeExchange.remove(host: server.origin.host!)
    }

    /// A controller whose iOS permission and APNs are scripted, so no OS alert appears.
    @MainActor final class NotificationHarness {
        var status: UNAuthorizationStatus
        var requests = 0, registrations = 0, unregistrations = 0
        var grant = true
        let controller: NotificationController
        init(_ status: UNAuthorizationStatus = .notDetermined, store: AppStore) {
            self.status = status
            var box: NotificationHarness?
            controller = NotificationController(permissions: NotificationPermissions(status: { box?.status ?? .notDetermined }, request: {
                box?.requests += 1
                let granted = box?.grant ?? false
                box?.status = granted ? .authorized : .denied
                return granted
            }), register: { box?.registrations += 1 }, unregister: { box?.unregistrations += 1 })
            box = self
            controller.store = store
        }
        func devicePuts(_ server: NativeMockServer) -> Int { server.requests.filter { $0.httpMethod == "PUT" && $0.url?.path == "/api/native/push/device" }.count }
        func deviceDeletes(_ server: NativeMockServer) -> Int { server.requests.filter { $0.httpMethod == "DELETE" && $0.url?.path == "/api/native/push/device" }.count }
    }

    /// Member one with a failed settings save, an unsaved draft, a file waiting to upload and a send
    /// waiting for its receipt, whose sign-in then expires on this device.
    func expiredWithUnsavedWork(_ server: NativeMockServer) async throws -> AppStore {
        let value = try store(server)
        server.hold("/api/preferences")
        var dark = try XCTUnwrap(value.bootstrap?.preferences); dark.theme = "dark"
        value.queuePreferences(dark)
        try await server.waitForHeld("/api/preferences"); server.failHeld("/api/preferences")
        try await until { value.preferencesSaveFailed }
        value.pending = PendingSubmission(requestId: "one-send", botId: "bot", text: "One's message", attachments: [], reviewedInterruption: false)
        // In its own folder, as `attach` stages a file: removing an upload removes that folder.
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("upload-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent("one.txt")
        try Data("One's attachment".utf8).write(to: file)
        value.uploads.items.append(AttachmentUpload(botId: "bot", url: file, name: "one.txt", mime: "text/plain", size: 16))
        try await expireSoon(value)
        return value
    }
    /// The poll loop finds the sign-in about to expire, as with under a minute left: the token still works.
    func expireSoon(_ value: AppStore) async throws {
        let api = try XCTUnwrap(value.api)
        UserDefaults.standard.set(ServerDate.string(Date().addingTimeInterval(30)), forKey: DeviceDefaults.expiry(api.baseURL))
        let polling = await value.pollOnce()
        XCTAssertFalse(polling); XCTAssertTrue(value.sessionExpired)
    }
    func forgetSignIn(_ server: NativeMockServer) {
        UserDefaults.standard.removeObject(forKey: DeviceDefaults.expiry(server.origin))
        try? SecureToken.save(nil, host: server.origin.absoluteString)
    }


    func ids(_ range: ClosedRange<Int>) -> [String] { range.map { String(format: "m%02d", $0) } }

    /// A share saved for the store's account, as the Share inbox keeps it.
    func share(_ text: String, for store: AppStore, id: String = UUID().uuidString) -> SharedCapture {
        SharedCapture(id: id, scope: store.scope ?? "", botId: "bot", text: text, files: [], createdAt: Date())
    }

    /// Before this, the app could stop after a share's text was queued but before the emptied share was saved.

    func conversationReads(_ server: NativeMockServer) -> Int { server.requestCount("/api/bots/bot/conversation") }


    /// The switch a sign-in makes, with member two's account already loaded, in one step: work member one queued
    /// for the next turn of the main actor then runs under member two.
    func switchToMemberTwoNow(_ value: AppStore, _ server: NativeMockServer) throws {
        server.user = "two"
        value.leaveAccount(nextToken: "replacement-session")
        value.bootstrap = try JSONDecoder().decode(Bootstrap.self, from: server.bootstrapData())
        value.selectedBotId = "bot"
        value.draft = Draft(text: "Member two's words", attachments: [], dirty: true); value.draftReady = true
    }

    /// A draft save queued but not yet started at the switch keeps member one's client, so it is refused. Member
    /// two's own save is queued after it on the same actor, so its request shows the first one has run.
}
