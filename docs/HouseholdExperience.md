# Household experience

The web and native iOS clients share a Today overview, voice messages and Live Talk, editable
SQLite memory, interactive replies, inline HTML views, routine recipes, and automation controls
backed by household sign-in and persistent SQLite conversations.

## Personal assistants

A personal assistant is private to its owner in WildBots: nobody else sees it in the assistant
list, Today, search, saved items, automations, routines, notifications, or group chats, or can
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
to 4 hours (default 2). Its instructions include the member's timezone, tell it to stay silent
overnight and reply `[SILENT]` when nothing needs attention soon. Silent, failed, or stopped
check-ins send no notification, unread dot, or Today entry (failed check-ins show a run card in
chat; non-silent ones post a message). Check-ins do not appear in Today's scheduled work.

The routine appears as managed in routine lists and cannot be edited, paused, or deleted there.
Turning the switch off, switching main assistants, sharing/deleting the assistant, or leaving the
household removes it. The server signs check-in instructions with the installation secret and
restricts delivery to the assistant's own chat (no failure delivery, rooms, scripts, or
overrides); modified check-ins are deleted and replaced once idle.

### Hand-offs

Every assistant is enforced against its own `delegationPolicy` roster: a personal assistant sees
its owner's personal assistants plus shared assistants; a shared or unowned assistant sees only
shared assistants. Another member's personal assistant is never listed or reachable.

A main assistant's routines post only in its own chat; routines targeting another chat, a group
chat, or an external destination are refused, and an assistant cannot be made main while any
routine posts elsewhere or is running.

The main assistant delegates specialist work with `message_bot`. Hand-offs to a shared assistant
prompt the member first ("Send this to Ranch Hand? Everyone in the household can read its chat")
and send only on **Send it**; hand-offs to the member's own personal assistants need no approval.
Transcripts render hand-offs as agent-exchange cards with **Open \<Name\>'s chat** when visible.

## Today

Today shows pending approvals and questions, current work, recorded results since you last caught
up, and recent attachments. **Mark caught up** advances the account's read marker across web and
iOS using the page's durable event frontier so late-arriving completions stay unread; marking a
page loads the next when more wait.

Unreachable assistants show unknown activity while keeping loaded results visible with a stale
notice. Today refreshes every 30 seconds while open and active (and once on return; pull to
refresh on iOS), skipping unchanged bodies via ETag.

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
the screen when an approval or question waits.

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

## Approvals, questions and steering

Approval cards show the requested action and choices: **Allow once**, **Allow for this
conversation**, and **Always allow** (under **More choices**, confirming the command pattern
before adding it to **Access > Always-allowed commands**). Anyone who sees the assistant can
remove an always-allowed pattern; only integration administrators can toggle **Auto-review
routine commands**. Notifications expose **Review** and **Decline** only. **Decline** stops the
step and prompts the composer for next instructions.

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
Only size, loading, and theme messages cross the boundary; no credentials are passed. This
isolates the app account, not all browser network channels (e.g., WebRTC/DNS hints; see the
[CSP WebRTC directive](https://www.w3.org/TR/CSP/#directive-webrtc) and
[Firefox bug 1783489](https://bugzilla.mozilla.org/show_bug.cgi?id=1783489)); never put
credentials in generated views. Format instructions are injected automatically on app turns
(add them to standalone routine prompts if needed).

## Routine recipes and trials

Morning brief, weekly meal plan, and VPS health digest presets create paused routines with
recipient selection (personal assistants deliver only to their owner) and a schedule preview
showing timezone and next three runs (or one for one-shots). **Try once** runs through
`NativeScheduler` with a durable request ID, keeping paused routines paused and blocking edits
until uncertain outcomes resolve.

## Work and learning

Assistant settings > **Automation** manages goals, tasks, and event triggers (never auto-replaying
uncertain mutations):

- **Standing goals:** saved paused with a continuation-turn budget; **Resume** uses durable
  admission (interrupted runs require review), **Pause**/**Clear** work mid-turn, and replacing a
  goal confirms before resetting progress.
- **Task board:** new tasks start blocked; supports instructions, priority, assignee, and
  same-owner dependencies before **Start**. Lists the newest 100 visible owner tasks (hiding
  private tasks/edges) and reconciles lost creates via **Refresh status**.
- **Event triggers:** target a routine on the same assistant, start disabled, and show their
  signing secret once (never persisted in clients). Managed by integration administrators.
- **Skills:** Behavior shows installed skills and locks; **Memory & learning** reviews pending
  diffs pinned to diff revision (oversized diffs cannot be approved). Integration administrators
  toggle whether skill writes require approval; ordinary editors can review pending diffs.
- **Routine Advanced options:** select skills, provider/model pin, toolsets, scripts, script-only
  mode (skips the script's model call, though chat delivery still runs a model turn), and context
  from the same assistant's other routines (cycles and cross-assistant sources are refused).
