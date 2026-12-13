# Household experience

The web and native iOS clients share a Today overview, voice messages and Live Talk, editable
SQLite memory, interactive replies, inline HTML views, routine recipes, and tracked tasks
backed by household sign-in and persistent SQLite conversations.

## Personal assistants

A personal assistant is private to its owner in WildBots: nobody else sees it in the assistant
list, Today, search, saved items, routines, notifications, or group chats, or can
open it. A group containing a personal assistant exists only for its owner. Shared assistants and
legacy unowned personal assistants remain visible to everyone.

Anyone can make a shared assistant personal after confirming it will disappear for the household;
only its owner can share it again. Anyone viewing it returns home with a short notice.

### Privacy limits

Privacy keeps a personal assistant out of other members' everyday UI; it is not host isolation:

- An in-flight save, upload, or download started before an assistant becomes personal can finish.
- The shared computer is one household desktop; viewers can see a personal assistant using it,
  with its name omitted.
- Guessing assistant IDs can still distinguish some hidden assistants from nonexistent IDs.
- After deletion, a former sender can still look up receipts for their own messages.
- Assistants on the same host without per-user isolation share the service account's OS access.

## Main assistant

Each member can set one of their own personal assistants as their main assistant on web and iOS.
Shared and unowned assistants cannot be chosen (the picker explains why and offers **Make it
personal**).

The main assistant leads home above pinned assistants with a **Main** mark, sits first in the
command palette and iPad "Go to…" switcher (whose **Ask** entry puts typed text into its draft),
and is prompted by a dismissible suggestion card until chosen. **Make main** in assistant details
toggles it; deleting, sharing, or losing the assistant clears it. Sharing your main assistant
confirms first and turns off its check-ins before others can read its chat.

### Check-ins

**Check in with me** (off by default) runs one managed interval routine named Check-ins every 1
to 4 hours (default 2). The scheduler skips checks and deliveries from 10 PM until 7 AM
in the member's timezone. Checks consider due follow-ups and the last three alerts delivered
in 24 hours to avoid repeating news. The assistant replies `[SILENT]` when nothing needs attention. Silent, failed, or stopped
check-ins send no notification, unread dot, or Today entry (failed check-ins show a run card in
chat; non-silent ones post a message). Check-ins do not appear in Today's scheduled work.

The routine appears as managed in routine lists and cannot be edited, paused, or deleted there.
Turning the switch off, switching main assistants, sharing/deleting the assistant, or leaving the
household removes it. The server tracks managed check-in and morning-brief routines in SQLite and
enforces them with `assertNotManaged` (refusing edits, pauses, or deletes from routine routes) and
`assertMainOwnChat` (restricting delivery of a main assistant's routines to its own chat).

### Hand-offs

Every assistant is enforced against its own `delegationPolicy` roster: a personal assistant sees
its owner's personal assistants plus shared assistants; a shared or unowned assistant sees only
shared assistants. Another member's personal assistant is never listed or reachable.

A main assistant's routines post only in its own chat (`ownChatOnly`); routines
targeting a group chat or another destination are refused, and an assistant
cannot be made main while any routine posts outside its own chat.

The main assistant delegates specialist work with `message_bot`. Hand-offs to a shared assistant
prompt the member first ("Send this to Ranch Hand? Everyone in the household can read its chat")
and send only on **Send it**; hand-offs to the member's own personal assistants need no approval.
Transcripts render hand-offs as agent-exchange cards with **Open \<Name\>'s chat** when visible.

## Today

Today shows pending confirmations and questions, current work, tracked tasks, recorded results
since you last caught up, and recent attachments. **Mark caught up** advances the account's read
marker across web and iOS using the page's durable event frontier so late-arriving completions
stay unread; marking a page loads the next when more wait.

Use the summary to jump to decisions, due follow-ups and completed results. A task can count
as both due and needing a decision. **Ready to review** keeps email drafts and calendar proposals
linked to their original replies. An explicit email revision replaces its predecessor and shows
changes. **Mark reviewed** clears only your copy across devices. It sends nothing and creates
no event. **Mark caught up** leaves outstanding reviews alone. Older proposals appear gradually
as Today indexes previous chats. The morning brief uses the scheduled timezone's current date.

Unreachable assistants show unknown activity while keeping loaded results visible with a stale
notice. Today refreshes every 30 seconds while open and active (and once on return; pull to
refresh on iOS), skipping unchanged bodies via ETag.

## Drafts and search

If two devices edit a draft, compare both versions and choose which to keep. Sending and
sync pause for that draft until you choose. Search includes attachment names and routine
previews. **Load more results** continues from the oldest match shown. A warning appears
when routine results are incomplete.

## Voice

Web recording requires HTTPS or localhost, microphone permission, and `MediaRecorder`. Record up
to 2 minutes or 8 MiB; the server transcribes into your draft without auto-sending, keeping failed
recordings for retry or discard.

The speaker button on a completed reply plays server-generated speech through a short-lived,
single-use URL bound to the signed-in account, one reply at a time, with **Stop speaking**.
Provider credentials stay on the server. iOS records M4A voice messages into the draft, plays the
same server audio (refusing Ogg/WebM), and exposes Lock Screen / Control Center playback controls.

### Live Talk

**Talk** (beside Record voice on web and iOS) runs a live spoken conversation where a voice model
listens/speaks while the assistant executes real requests as ordinary messages using standard
admission and steering (never sending twice). While the assistant works, Talk plays a short
filler, speaks each new [progress line](#progress-lines) once briefly when idle, reads the final
answer (truncated at a sentence for long replies, pointing to chat), and asks the person to check
the screen when a confirmation or question waits.

The Talk panel shows connection/speaking state, latest words from each side, **Mute**, and
**End**. Starting Talk stops reply playback and disables recording/read-aloud until it ends. Talk
ends on **End**, switching assistants, leaving the chat/page, 5 quiet minutes, 30 total minutes,
or mobile web backgrounding. The voice model receives only the assistant's name and description.

Talk requires `OPENAI_API_KEY` (or `XAI_API_KEY` for Grok voices); see
[Hosting](Hosting.md#live-talk-and-voice). Rate limits: once every 5 seconds and 20 starts per
hour per person.

Assistant settings > **Voice** picks a Live Talk voice from the OpenAI Realtime and xAI Grok
Voice catalogs in [src/shared/voice.ts](../src/shared/voice.ts) (defaults: `marin` for OpenAI,
`eve` for Grok), with one-at-a-time sample playback saved to the assistant's profile.

On iOS, the **Talk to assistant** control in Control Center, Lock Screen, and Action button
starts Talk (or a voice message if unavailable). Talk continues with the screen locked using Apple
echo cancellation and ends if a phone call or another app takes audio.

## Memory

Assistant settings > **Memory & learning** edits the assistant's SQLite notes and user facts with
optimistic revision guards so concurrent changes are never silently overwritten. Personal
assistant memory is visible only to its owner. Saved edits take effect at the next turn boundary.
When space runs short, matching words in your question or scheduled follow-up titles help select
relevant facts. Shared personal memory includes only active user facts from participating personal
assistants with the same owner.

## Confirmations, questions and steering

External action confirmation cards show the assistant's summary, target, and structured fields
so a household member can approve or decline the action directly in chat or Today.

Clarification questions tag a recommended option **Recommended** and pre-select it only for
single-choice questions (never multi-select). Messages sent mid-turn steer the active task (shown
as "Added to the current task" on every device) or queue above the composer on harnesses without
native steering.

## Progress lines

Before slow work, an assistant can emit one short plain sentence describing what it will check
first (e.g., "I'll look up today's forecast for Austin."). Progress lines appear in chat in a
quieter style without timestamps or reply actions, are never read aloud, copied, saved, or
counted as unread, and do not count as a reply if a turn ends without an answer.

## Interactive replies

Opt in via assistant Details (**Enable interactive replies**) to append schema instructions to
the assistant's prompt. Fenced `agent-ui` JSON blocks (`version: 1`, `cards` array; max 8 cards,
60 items per card; IDs using `[A-Za-z0-9_-]`) support:

- `checklist`: title and items (`id`, `text`).
- `itinerary`: title and items (`id`, `title`, optional `time`, `detail`, HTTP/HTTPS link) with
  per-account notes.
- `event`: title, ISO timestamp with explicit timezone offset, optional end timestamp, location,
  and description.

Invalid blocks stay readable code, and only margin-aligned fences render as cards (indented fences
stay code unless duplicated at the margin on web). Cards never run arbitrary HTML/script.
Checklist/itinerary state saves per account after server ID validation. Calendar events always
open for review (Google Calendar draft or ICS on web; system event editor on iOS).

### Email drafts and forms

Always enabled via system prompt instructions:

- `email`: title, body, optional `to`/`cc` lists, and `subject`, with **Open in Mail** (`mailto:`),
  **Open in Gmail**, and **Copy** (nothing sends from WildBots). Revised drafts encode lineage in
  `id` as `NEW__revises__EARLIER` (max 80 chars total; longer IDs render as code) and highlight
  word-level recipient, subject, and body diffs with **Hide changes** / **Show changes** (latest
  matching earlier card wins; >1,000,000 word pairs collapse the middle). Shared rules live in
  `src/shared/draft-diff.ts`, `DraftDiff.swift`, and
  `ios/AgentInterfaceTests/Vectors/draft-diff.json`.
- `form`: title, optional description/submit label, and 1–20 fields (`text`, `textarea`,
  `number`, `date`, `select`, `choice`, `multi`, `toggle`; 1–20 options for selection kinds;
  optional `required` and starting `value`).

**Send answers** posts a user message ("Label: answer" lines) through durable admission without
touching the composer draft (carrying any interruption review tick). Request IDs derive
deterministically per person (`formKey`), message, card, and attempt number so every device
admits once, reconciles uncertain outcomes across reloads, skips rejected attempts, and folds
sent forms into a read-only summary.

### T3 Code threads

When connected to T3 Code's MCP server, `t3_thread_launch` renders a card between folded work and
the reply with title, prompt preview, model, workspace, and **Open in T3 Code** (recognizing any
MCP server prefix such as `mcp_t3code_t3_thread_launch`). `t3-thread://v2/` links rewrite to
`https://app.t3.codes/threads/...`; non-HTTPS or unrecognized links do not open. WildBots shows
launch status/errors only, not live thread progress. See [connecting T3 Code](Integrations.md#t3-code).

## Inline views

Assistant `wildbots-html` fences render as interactive views (ordinary `html` fences, user
messages, tool output, invalid JSON, and unfinished fences stay code). Payload: exactly three
fields (`version: 1`, `title`, `html`), max 100,000 UTF-16 code units:

````text
```wildbots-html
{"version":1,"title":"Supply calculator","html":"<!doctype html><html><body><label>Bales <input id='bales' type='number' min='0' value='12'></label><p id='days'>24 days</p><script>bales.oninput=()=>days.textContent=(Number(bales.value)*2)+' days'</script></body></html>"}
```
````

Views must be self-contained (inline HTML/CSS/JS/SVG/data URLs; no external resources, app API,
cookies, storage, or server action bridge). Host CSS variables: `--background`, `--foreground`,
`--muted-foreground`, `--card`, `--border`, `--primary`, `--primary-foreground`, `--radius`.
Height grows from 80 to 1,600 px (avoid `100vh`), with **Reset view** and **View source**. Keep a
plain-text summary outside the fence for notifications.

Web renders in an opaque sandbox inside `/inline-ui` allowing only `about:` child frames; iOS
uses a nonpersistent `WKWebView` with the same nested sandbox and cancels external navigations.
Only size, loading, theme, and opt-in `wildbots-draft` composer-prefill messages (sanitized and
capped at 4,000 characters by `src/shared/inline-ui.ts`, never auto-sent) cross the boundary; no
credentials are passed. This isolates the app account, not all browser network channels (e.g., WebRTC/DNS hints; see the
[CSP WebRTC directive](https://www.w3.org/TR/CSP/#directive-webrtc) and
[Firefox bug 1783489](https://bugzilla.mozilla.org/show_bug.cgi?id=1783489)); never put
credentials in generated views. Format instructions are injected automatically on app turns
(add them to standalone routine prompts if needed).

## Routine recipes and trials

Morning brief, weekly meal plan, and VPS health digest presets create paused routines with
recipient selection (personal assistants deliver only to their owner) and a schedule preview
showing the next runs in the selected timezone. **Try once** keeps paused routines paused
and saves its receipt across restarts. A skipped run explains why and shows the next run
when scheduled. Check the history before starting another trial if the outcome is unknown.

## Tracked tasks and routine options

- **Tracked tasks:** Assistants and household members track ongoing work in SQLite via
  `/api/tasks` (surfaced in Today with `working`, `needs_input`, `ready_for_review`, and `done`
  states). Only household members can complete or reopen tasks. The sender can retry
  unconfirmed or failed assignments from Today without adding feedback twice.
  Schedule, change or clear a follow-up in Today. Follow-ups appear when due and inform the
  assistant's enabled check-ins and morning brief. For an exact-time alert, use an alarm.
- **Memory & skills:** Assistant settings > **Memory & learning** manages editable SQLite memory
  and skills injected into the assistant's system prompt.
- **Routine Advanced options:** select skills, provider/model pin, toolsets, scripts, script-only
  mode (skips the script's model call, though chat delivery still runs a model turn), timezone,
  quiet hours, missed-run policy, and context from the same assistant's other routines (cycles and
  cross-assistant sources are refused).
