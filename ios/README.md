# Native iOS client

WildBots' native SwiftUI client supports iPhone and iPad on iOS 17 or later using the same
authenticated server and SQLite conversations as the web client. It has no third-party
dependencies; nonpersistent `WKWebView` instances are used only for the shared computer
(`/native/computer`), system terminal (`/native/terminal`), and inline views (`wildbots-html`).
Household sign-in uses an ephemeral `ASWebAuthenticationSession` so shared iPads never carry
Google sessions between members.

Open `AgentInterface.xcodeproj` (scheme `AgentInterface`) and connect to the self-hosted app
server (for example `https://agentui.wildflowersranch.com`; bare hosts default to HTTPS, HTTP is
loopback-only). The server must report `nativeAuthVersion: 1` from `/api/auth/config`. Direct LAN
and tailnet routes use certificate pinning with fallback to the primary origin; see
[docs/native-api.md](../docs/native-api.md).

Tokens live in Keychain scoped to the normalized server origin (7-day expiry, renewed hourly when
under 2 days remain, up to 90 days after Google sign-in). Drafts, pending admission IDs, and read
positions are scoped per server and account.

## iOS experience & platform features

Shared household features (Today, Live Talk, memory, interactive replies, routines, and inline
views) are documented in [docs/HouseholdExperience.md](../docs/HouseholdExperience.md);
shared desktop and terminal rules live in [docs/SharedComputer.md](../docs/SharedComputer.md).
iOS-specific behavior:

- **Navigation & home:** iPhone uses a single navigation stack rooted at Home (Today, Search,
  chats, and group chats push from it); iPad keeps a sidebar. Home leads with Settings, Search,
  **+**, then **Today**, **Outputs** and **Automations**, pinned live avatars, and unread dots
  (cleared immediately on open). A stopped assistant says why. Long-press or swipe left to pin/unpin
  or move between **Home sections** (an assistant belongs to one section). New assistant is two
  steps (name and purpose with the look under **Change look**, then role and model) with retry if
  the avatar save fails.
- **Undo & errors:** Mark done, removing a saved item and cancelling a queued message offer Undo
  (a cancelled message returns to the draft, not the queue). Error banners are spoken once by
  VoiceOver.
- **Conversation & composer:** Tap the header for Find, Pin, Outputs, Settings, **Notify me
  about all activity**, and **Home section**. Messages without an app sender label as **Household
  member** (the app remembers up to 20 recent local steered/queued sends per chat in memory).
  Long-press settled replies to copy, share, or save; Search jumps to server message pointers
  across history pages. Hardware keyboard: `Cmd+1`–`9` open pinned assistants, `Cmd+F` finds or
  opens Search, `Cmd+.` prompts to stop active work, `Return` sends, `Shift-Return` inserts a
  newline. A reply's `tel:` link shows the number before calling, and its links to app pages open in
  the app.
- **Voice, attachments & models:** Recordings (up to 2 minutes) stay on-device if interrupted for
  explicit retry/discard. On iOS 26+, installed Apple speech models transcribe on-device before
  falling back to the server. **Listen to reply** plays server speech (refusing Ogg/WebM) with
  playback position and speed shared by chat, Lock Screen and Control Center.
  Attachments support photos, camera, files, paste/drop
  (other photo types are sent as JPEG, or PNG when transparent, up to 4096 px and without
  location), Quick Look previews, and **Scan Document** (`VNDocumentCameraViewController`) for bounded PDFs.
  Advanced adds model search, favorites, reasoning and speed, and asks before using a warned model.
- **Computer & System terminal (`Settings > Computer`):** Renders `/native/computer` and
  `/native/terminal` in nonpersistent web views driven by the app's own keyboard (no autocorrect
  or smart quotes; Control, Escape, Tab, arrows, bracketed paste, clipboard menu, trackpad mode,
  and zoom/recenter). UI test
  fixtures: `AGENT_INTERFACE_UI_TERMINAL=1` (plus `AGENT_INTERFACE_UI_TERMINAL_CONFIRMED=1`).
- **Haptics:** Single thump on accepted send, soft success on finished reply in open chat, error on
  refusal/failure. A send returning `turn: "none"` keeps the draft, plays no haptic, and shows why;
  a steered send reads as added guidance.
- **Widgets, Live Activity & Focus:** The **Assistants** widget (Home/Lock Screen; configurable
  assistant filter; interactive **Stop** and **Refresh** on Medium/Large) reads a non-secret App
  Group snapshot (marked stale after 30 minutes, refreshed by 15-minute-throttled background pushes
  and background refresh). One aggregate Live Activity shows working/waiting assistants
  (push-to-start on iOS 18+, unlocked **Stop** on row 1). Notifications use a Notification Service
  Extension for sender avatars (initials for portraits), per-assistant Focus filters, and
  `agentinterface://open?bot=ID` deep links.
- **Siri, Shortcuts, Spotlight & Handoff:** Shortcuts exposes **Open assistant**, **Ask
  assistant** (draft-only; queues up to 5 minutes during unsettled sends), **Open Today**,
  **Check on assistants** (refreshes snapshot >1 min old with 4 s timeout), **Run routine once**
  (`TryOnceIntent`), **Tell assistant** (`TellAssistantIntent`: "Tell <name> in WildBots" reads the
  message back and sends after a yes), and opt-in default-off **Send message to assistant**
  (`SendAssistantMessageIntent`, 4,000-char cap). Control Center / Lock Screen / Action button
  offer **Talk to assistant**, **Check on assistants**, and **Open Today**. Links from outside the app
  open a chat but never start the microphone. Widgets, Watch and Siri count failed, interrupted and unchecked assistants and
  show no count or "All caught up" from an out-of-date snapshot; the Watch offers Decline only for a
  request it can name. Core Spotlight indexes assistant, group, routine names, and saved titles
  (cleared on sign-out). Handoff and universal links (`https://agentui.wildflowersranch.com/?bot=ID`)
  follow `LINK_DOMAIN` in `ios/tools/generate-project.mjs`; Home Screen Quick Actions open Today,
  Search, and Talk.
- **iOS 26/27, iPadOS & watchOS:** Liquid Glass chrome (`GlassEffectContainer` / `.glassEffect`)
  on iOS 26+ with opaque transcripts; `.zoom` transitions on iOS 18+ for profile cards and
  attachments; iPadOS multi-window (`Cmd+Shift+D` Computer, `Cmd+Shift+N` second chat) and
  `.draggable` replies/code/attachments; biometric gating (`LocalAuthentication`) for vault
  access (locking on background/account switch);
  `AgentInterfaceWatch` + `AgentInterfaceWatchWidgets` reusing `WidgetSnapshot` over
  `WatchConnectivity` with no tokens on Watch; on-device `FoundationModels` dictation cleanup,
  title suggestions, and Share snippet summaries; opt-in `AlarmKit` escalation on iOS 26+.
- **Live streaming & offline cache:** Follows `?inflight=3` turn/delta streams and household
  `roster`/`groups` streams with ETag 304 caching and fallback polling (see
  [docs/native-api.md](../docs/native-api.md)). The offline cache keeps up to 5 chats (100 visible messages each, 2 MB total, 7 days) in
  protected files left out of backups and bound to server and session. It never holds secure prompts, tool output, reasoning, streaming text or credentials.
  Sending stays disabled until revalidated, and sign-out/visibility loss clears cached copies.
  **Keep offline** in assistant details stores [selected snapshots and downloaded files](../docs/HouseholdExperience.md#offline-copies)
  separately from those five recent chats.

## Build and test

Run iOS builds on Nicolas's Mac mini via the repo validation wrapper (see
[.agents/tools/README.md](../.agents/tools/README.md) for lock and receipt-caching internals):

```sh
xcrun simctl list devices available
bash .agents/tools/validate-ios.sh SIMULATOR_UUID test \
  -only-testing:AgentInterfaceTests/ContractFixtureTests
```

- Focused runs (`-only-testing:...`) run serially on one simulator; full-suite runs require
  `test --allow-full-suite` (2 parallel clones on a Mac with 24 GiB or less, else 4; override with
  `IOS_FULL_SUITE_WORKERS` or `-parallel-testing-enabled NO`).
- Set `IOS_VALIDATION_FRESH=1` to bypass receipt reuse; pass `-collect-test-diagnostics on-failure`
  to enable `simctl diagnose`.
- UI parity suite:
  `bash .agents/tools/validate-ios.sh SIMULATOR_UUID test -only-testing:AgentInterfaceUITests/ParityFlowTests`
- Direct `xcodebuild` (unsigned fixture/transport tests):

```sh
xcodebuild -project ios/AgentInterface.xcodeproj \
  -scheme AgentInterface -destination 'id=SIMULATOR_UUID' \
  -derivedDataPath .private/ios-build CODE_SIGNING_ALLOWED=NO test
```

- Ad hoc simulator signing (needed for Keychain sign-in):

```sh
xcodebuild -project ios/AgentInterface.xcodeproj \
  -scheme AgentInterface -destination 'id=SIMULATOR_UUID' \
  -derivedDataPath .private/ios-build \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= build
```

- watchOS companion build:

```sh
xcodebuild -project ios/AgentInterface.xcodeproj \
  -scheme AgentInterfaceWatch -destination 'platform=watchOS Simulator,id=WATCH_SIMULATOR_UUID' \
  -derivedDataPath .private/watch-build \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= build
```

- **Contract fixtures:** `tests/native-contract.test.ts` compares server output against
  `ios/AgentInterfaceTests/Contract/*.json`, decoded by `ContractFixtureTests`. After intentional
  API changes, regenerate with `UPDATE_CONTRACT=1 pnpm exec vitest run tests/native-contract.test.ts`,
  update Swift models, and re-run `ContractFixtureTests` on the Mac mini. Manual GitHub workflow
  second opinion: `gh workflow run "iOS UI tests" --ref BRANCH -f only=ClassName,ClassName/testMethod`.
- **Architecture & project files:** Every target builds in Swift 6 strict concurrency mode.
  `AppStore` uses `@Observable` (`@ObservationIgnored` for bookkeeping; `ObservedChanges.swift`
  enforces observed property coverage). After adding Swift files, run
  `node ios/tools/generate-project.mjs`. Icon artwork comes from `ios/tools/render-icon.swift`.

### Writing tests that do not race the app

Never sleep a fixed duration before asserting a condition. Unit tests use
`try await until { condition }` (`ios/AgentInterfaceTests/Waiting.swift`, 10 s timeout). Fixed
sleeps are allowed only to prove absence, outlast a timer, or simulate latency, and must carry an
`Absence`, `Timer`, or `Latency` comment (enforced by `FixedWaitRuleTests` inside
`ios/AgentInterfaceTests/Waiting.swift`). UI tests use `UITestSupport.swift` (`typeWhenFocused`,
`tapWhenReady`, `wait(until:)`, `shortcut(_:shows:)`, `canTap` instead of `isHittable`, and
`labeled` for typographic apostrophes).

## Install on a physical phone

Select your development team and bundle ID in Xcode with Push Notifications enabled. Debug
signing uses the `sandbox` APNs entitlement; Release uses `production` (must match the server's
`APNS_ENVIRONMENT` and `APNS_TOPIC`). After sign-in, the app asks once in-app before requesting
iOS notification permission, reconciles registration on foreground, and supports **Reply**
(draft-only) on finished replies. No signing credentials or provisioning profiles are checked in.

## Physical-device release checklist

Simulator fixtures, server transport tests, and physical-device checks prove different things; none
substitutes for the others. Verify these on signed hardware against a real server when touching
their areas:

- **Sign-in & integrations:** Complete Google household sign-in on the production origin and
  integration OAuth or device-code sign-in and cancellation, returning to the same account view.
- **APNs:** Register a token, close the app, receive completion and approval pushes and confirm each
  opens the right chat; deny permission in iOS Settings and confirm the registration clears on
  return; re-enable and confirm re-registration.
- **Voice, Live Talk & camera:** Grant and deny mic access, transcribe with the real provider, edit
  and send, and verify **Listen to reply** and **Stop**. Start **Talk** from composer and **Talk to
  assistant**, interrupt mid-sentence without headphones, mute/unmute, lock the screen while
  talking, and confirm a phone call ends Talk cleanly. Grant and deny camera access for **Take
  Photo** and multi-page **Scan Document** PDFs, and verify Return sends on a hardware keyboard.
- **Calendar, EventKit & Share:** Review a calendar proposal in Apple's event editor (Cancel saves
  nothing; Save writes to the chosen calendar). Grant and deny EventKit access, preview and send a
  manually refreshed snapshot attachment, and verify real share-sheet capture into the App Group
  queue.
- **Biometrics & provider images:** On Face ID / Touch ID hardware, confirm biometric gating prompts
  for Vault, inline `vault.unlock_prompt`, sensitive approvals, and turning the toggle off, and
  relocks Vault on backgrounding. Verify provider-generated images against a real image provider.
- **iOS 26/27, iPad & Accessibility:** Check VoiceOver, large Dynamic Type, Liquid Glass chrome,
  and zoom transitions in light and dark mode; on iPad Stage Manager, open a second chat
  (`Cmd+Shift+N`) and Computer (`Cmd+Shift+D`) side by side and drag replies, code, or files out.
- **Apple Watch:** On a paired Watch, verify live `WatchConnectivity` snapshots, Review/Decline/Stop
  (Decline confirms and hides when untitled), wrist dictation drafts, 30-minute staleness banner,
  immediate clear on iPhone sign-out, and closed-app complication updates (with the Watch app
  closed, make an assistant wait and see the complication change).
- **System surfaces:** Exercise interactive Stop/Decline/Refresh widget buttons, Control Center
  controls, **Run routine once** and opt-in **Send message to assistant** Shortcuts, Spotlight
  clearing on sign-out, Quick Actions, on-device `FoundationModels` helpers on Apple Intelligence
  hardware, and opt-in `AlarmKit` escalation.

## Publish to household TestFlight

Run `node .agents/tools/publish-ios.mjs` on the Mac mini using private credentials in
`~/.config/wildbots/apple/config.json` (`teamId`, `keyId`, `issuerId`, `keyFile`, `signingP12`,
`signingPassword`, `testerEmails`).

One-time Apple setup:

- Run `setup` to register all 6 bundle identifiers (`dev.agentinterface.ios`, share, widget,
  notification service, `dev.agentinterface.ios.watchkitapp`, and
  `dev.agentinterface.ios.watchkitapp.widgets`) and enable **Associated Domains**.
- In the Apple Developer portal, register `group.dev.agentinterface.shared` for all 6 target
  identifiers and enable **Time Sensitive Notifications** and **Communication Notifications** on
  `dev.agentinterface.ios` (not available via App Store Connect API).
- Create the App Store Connect record (**WildBots Household**, SKU `wildbots-ios`, App Store
  Connect ID `6823644380`), then run `prepare` to create/verify all 6 App Store profiles.

To ship a build, bump `CURRENT_PROJECT_VERSION` (and `MARKETING_VERSION` if needed) in
`ios/version.json`, run `node ios/tools/generate-project.mjs`, commit, run the
unfiltered full suite on the Mac mini, and publish:

```sh
bash .agents/tools/validate-ios.sh SIMULATOR_UUID test --allow-full-suite
node .agents/tools/publish-ios.mjs archive VERSION BUILD
node .agents/tools/publish-ios.mjs upload VERSION BUILD
node .agents/tools/publish-ios.mjs distribute VERSION BUILD
```

`archive` refuses unless `VERSION`/`BUILD` match `ios/version.json` and a passing unfiltered
full-suite receipt exists for the current inputs (recorded in `release.json`; no override).
`archive` and `upload` also refuse a build whose shipped iOS inputs (everything under `ios/` except
tests, docs and the build number) match one already uploaded or distributed, since only the build
number changed; `--force` sends it anyway and records the override in `release.json`.
Artifacts stay under `/Volumes/DevSSD/scratch/wildbots-testflight`. Never auto-retry an uncertain
upload. `distribute` polls Apple processing for up to 45 minutes (`--no-wait` for one attempt),
attaches the build to the internal **Household** group, verifies installable state, writes
`distributed.json`, and outputs proposed update settings without restarting the server.

Internal testers must accept App Store Connect and TestFlight invitations (Kim gets the Marketing
role limited to WildBots). Enable automatic updates in TestFlight; the Update button opens
`https://testflight.apple.com/v1/app/6823644380`. TestFlight builds expire after 90 days.

Apple references: [create an app record](https://developer.apple.com/help/app-store-connect/create-an-app-record/add-a-new-app/),
[App Groups](https://developer.apple.com/documentation/xcode/configuring-app-groups), and
[internal testers and build expiry](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
