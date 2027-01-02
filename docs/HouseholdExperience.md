# Household experience

What members see on web and iOS. iOS-only behavior is in [ios/README.md](../ios/README.md).

## Personal assistants

Only the owner can see or open a personal assistant and its groups, including in search,
notifications and Today. Shared and unowned assistants remain household-visible. Chat headers
show **Only you** or **Household**. Removing the last personal assistant requires confirming
that the household can read earlier messages and notes. Roster changes invalidate confirmation.

Anyone can confirm making a shared assistant personal. Other viewers return home with a notice.
Only the owner can share it again.

### Privacy limits

Privacy keeps a personal assistant out of other members' everyday UI; it is not host isolation:

- An in-flight save, upload, or download started before an assistant becomes personal can finish.
- The shared computer is one household desktop [by design](SharedComputer.md); every member can
  use its tabs, sign-ins and files, and can see a personal assistant using it, with its name omitted.
- Guessing assistant IDs can still distinguish some hidden assistants from nonexistent IDs.
- After deletion, a former sender can still look up receipts for their own messages.
- Assistants on the same host without per-user isolation share the service account's OS access.

## Signed-out model accounts

When a model account is signed out, WildBots sends one **Reconnect** alert to its owner, or to
`INTEGRATION_ADMINS` for a household account or the shared assistants' sign-in, which every admin
manages. It runs the account check after a turn fails to sign
in, and daily for accounts that enabled routines use. A network error or rate limit never counts
as signed out. Reconnecting closes the alert.

## Main assistant

Choose or create your own personal assistant as **Main**. The picker offers conversion
for shared or unowned assistants, marks the current one, and leaves out topic channels; a channel
that is already Main keeps working until you switch. Changing or clearing Main first says what
turns off and offers to keep check-ins and the morning brief on. Dismiss the suggestion or use
**Make main** in details.
Main appears first on home, in the command palette and in iPad's switcher, where **Ask**
adds a draft. Deletion, sharing or losing access clears Main. Sharing requires confirmation
and stops check-ins before others gain access.

### Check-ins

**Check in with me** (off by default) runs one managed interval routine named Check-ins every 1
to 4 hours (default 2). The scheduler skips checks and deliveries from 10 PM until 7 AM
in the member's timezone. Checks consider due follow-ups and the last three alerts delivered
in 24 hours to avoid repeating news, plus saved notes and new messages. Nothing new or due means
no model call. The assistant replies `[SILENT]` when nothing needs attention. Silent, failed, or stopped
check-ins send no notification, unread dot, or Today entry (failed check-ins show a run card in
chat; non-silent ones post a message). Check-ins do not appear in Today's scheduled work.

The routine appears as managed in routine lists and cannot be edited, paused, or deleted there.
Turning the switch off, switching main assistants, sharing/deleting the assistant, or leaving the
household removes it.

### Hand-offs

Each hand-off is checked against who the sender may reach: a personal assistant sees
its owner's personal assistants plus shared assistants; a shared or unowned assistant sees only
shared assistants. Another member's personal assistant is never listed or reachable.

A main assistant's routines post only in its own chat; routines
targeting a group chat or another destination are refused, and an assistant
cannot be made main while any routine posts outside its own chat.

The main assistant delegates specialist work with `message_bot`. From any personal assistant, a
hand-off to a shared one shows its owner a card ("Send this to Ranch Hand? Everyone in the
household can read its chat") and sends only on **Send it**. With nobody present it is refused.
Hand-offs to the member's own personal assistants need no approval.
Transcripts render hand-offs as agent-exchange cards with **Open \<Name\>'s chat** when visible.

A turn that came from a member's personal assistant stays that member's, even through further
hand-offs. Others see only that a private message arrived, and nothing it said or did. They cannot
change or cancel it while it is queued, their messages wait instead of steering it, and no later
turn of theirs is given its text. Saved lists, tasks and reminders stay household-visible.

## Today

Today shows pending confirmations and questions, current work, tracked tasks, recorded results
since you last caught up, and recent attachments. **Mark caught up** advances the account's read
marker across web and iOS using the page's durable event frontier so late-arriving completions
stay unread; marking a page loads the next when more wait.

**Needs you** comes first: confirmations, questions, sign-ins, tasks waiting on you, drafts to
review and memory proposals, counted once, even when a follow-up is also due. Failed, interrupted
and unreachable assistants are **Problems**, not decisions. Due follow-ups and other tasks follow.
**Show more open tasks** continues past the first 50. Email drafts and calendar proposals stay
linked to their original replies. An explicit email revision replaces its predecessor and shows
changes. **Mark reviewed** clears only your copy across devices. It sends nothing and creates
no event. **Mark caught up** leaves outstanding reviews alone. Older proposals appear gradually
as Today indexes previous chats. The morning brief uses the scheduled timezone's current date and
includes that person's reminders due today or earlier and still open.

Unreachable assistants show unknown activity while keeping loaded results visible with a stale
notice. Today refreshes every 30 seconds while open and active (and once on return; pull to
refresh on iOS), skipping unchanged bodies via ETag.

## Lists

Named lists the whole household sees and changes, starting with **Groceries**: items show who
added and checked them, with **Undo** for removing, clearing checked and deleting a list.
Checklist cards offer **Save to a list**; checks on the card itself stay private. Screens refresh
every 5 seconds while open.

Assistants read and add for whoever asked. Unattended runs without **Let this routine sign in
and make changes** can only read. Removed and checked items age out with history.

## Drafts and search

Draft offline, then compare conflicting edits before sending. Interrupted attachments wait
for you to retry. **First unread** and **Resume reading** return to earlier messages.
**Find** steps through individual matches, including collapsed code. Search covers retained
messages, filenames and routine results, with older pages and warnings for incomplete results.

## Offline copies

Open an assistant's details, choose **Keep offline**, and save a snapshot of the loaded
messages. Download the files you need separately. A snapshot holds up to 2 MiB of messages
and the device allows 100 MiB total including files. Copies last up to seven days and belong
to the current sign-in. Remove individual files or the whole snapshot from the same screen.
On a shared browser, anyone using your signed-in profile can open **Offline copies** when
the app cannot connect. Sign out to clear them.

## Voice

Web requires HTTPS or localhost, microphone permission and `MediaRecorder`. Record up to
2 minutes or 8 MiB. **Stop and review** returns to the original draft across web navigation.
Leaving iOS chat stops recording and keeps the audio. Sending waits for transcription or
discard. On supported browsers, choose **Settings > Set up offline dictation** while
connected. Offline recordings use on-device transcription where available. Only an explicit
retry sends a failed recording to the server.

The speaker button on a completed reply plays server-generated speech through a short-lived,
single-use URL bound to the signed-in account. Pause or resume the current reply, drag to
another point, or choose a speed from 0.75× to 2×. **Stop speaking** releases the recording.
Server transcription (`gpt-transcribe`) and read-aloud (`gpt-realtime-2.1-mini`) use the
server's OpenAI API key. Spoken replies may paraphrase.

### Live Talk

**Talk** (beside Record voice) runs a live spoken conversation. A voice model listens and speaks;
the assistant gets each request as an ordinary message, never twice. While the assistant works, Talk plays a short
filler, speaks each new [progress line](#progress-lines) once briefly when idle, reads the final
answer (truncated at a sentence for long replies, pointing to chat), and asks the person to check
the screen when a confirmation or question waits.

The Talk panel shows connection/speaking state, latest words from each side, **Mute**, and
**End**. Starting Talk stops reply playback and disables recording/read-aloud until it ends. Talk
ends on **End**, switching assistants, leaving the chat/page, 5 quiet minutes, 30 total minutes,
or mobile web backgrounding. The voice model receives only the assistant's name and description.

Talk requires `OPENAI_API_KEY` (or `XAI_API_KEY` for Grok voices); see
[Hosting](Hosting.md#live-talk-and-voice). Each person can start it every 5 seconds and
20 times an hour.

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

Tool-free reviews read new messages in batches and propose changes, skipping ideas a person turned
down. Usage shows tokens by source. Managers can cap monthly background tokens (off by default):
routines, check-ins, briefs and learning then pause until next month (UTC). Chats and manual runs
continue.

## Confirmations, questions and steering

Chat and Today show the target, summary and fields. Only decision buttons submit. With
iOS biometric protection, approvals require fresh verification. Canceling leaves the request
pending. Declining needs no verification.

Only single-choice questions preselect **Recommended**. Mid-turn messages steer the task
("Added to the current task") or queue above the composer when steering is unavailable.
**Move to draft** checks attachment capacity before cancellation. If capacity changes during
the move, the whole message waits for space in its original draft.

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
Checklists, itineraries and forms wait for a saved message before accepting edits. Rapid
checklist changes save together. If a write fails, **Retry saving** keeps the latest choices.
Calendar events always
open for review (Google Calendar draft or ICS on web; system event editor on iOS).

### Email drafts and forms

Always enabled via system prompt instructions:

- `email`: title, body, optional `to`/`cc` lists, and `subject`, with **Open in Mail** (`mailto:`),
  **Open in Gmail**, and **Copy** (nothing sends from WildBots). Revised drafts encode lineage in
  `id` as `NEW__revises__EARLIER` (max 80 chars total; longer IDs render as code) and highlight
  word-level recipient, subject, and body diffs with **Hide changes** / **Show changes** (latest
  matching earlier card wins; >1,000,000 word pairs collapse the middle).
- `form`: title, optional description/submit label, and 1–20 fields (`text`, `textarea`,
  `number`, `date`, `select`, `choice`, `multi`, `toggle`; 1–20 options for selection kinds;
  optional `required` and starting `value`).

**Send answers** posts a user message ("Label: answer" lines) through durable admission without
touching the composer draft (carrying any interruption review tick). Every device admits a form
once, and a sent form folds into a read-only summary.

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
Nothing runs until the reader taps **Run view**; **View source** works before that. Height then grows
from 80 to 1,600 px (avoid `100vh`), with **Reset view**. Keep a plain-text summary outside the
fence for notifications.

Web renders in an opaque sandbox inside `/inline-ui` allowing only `about:` child frames; iOS
uses a nonpersistent `WKWebView` with the same nested sandbox and cancels external navigations.
Only size, loading, theme, and opt-in `wildbots-draft` composer-prefill messages (sanitized and
capped at 4,000 characters by `src/shared/inline-ui.ts`, never auto-sent) cross the boundary; no
credentials are passed. This isolates the app account, not all browser network channels (e.g., WebRTC/DNS hints; see the
[CSP WebRTC directive](https://www.w3.org/TR/CSP/#directive-webrtc) and
[Firefox bug 1783489](https://bugzilla.mozilla.org/show_bug.cgi?id=1783489)); never put
credentials in generated views. Format instructions are injected automatically on app turns
(add them to standalone routine prompts if needed).

## Routine recipes and manual runs

New routines and recipes start paused. Choose a day, time and timezone, or use **Custom**
for other schedules. The server previews the schedule before saving. Turn on **Run on
schedule** to see the next runs. Personal assistants deliver only to their owner.

Unattended runs fill no saved logins and get only custom MCP servers whose every tool is
marked read-only, unless **Let this routine sign in and make changes** is on. The owner or,
for shared assistants, a household administrator turns it on. Anyone else who changes what the
routine does or where it goes turns it off, as does a change of who the assistant belongs to.
Handoffs and group replies inherit it. WildBots tools work only while a session is answering. It
is not a sandbox: shell, keys and signed-in pages remain.

Check-ins and the morning brief have the same switch in the assistant's details, off by default.
Unattended work of a member with [Google connected](Integrations.md#google-calendar-and-gmail) may
only look at the shared computer while the switch is off.

**Run now** delivers results as usual. It replaces a one-time run and leaves recurring
schedules unchanged. The receipt survives restarts. If the outcome is unknown, check the
run status before starting another run.

## Tracked tasks and routine options

- **Tracked tasks:** Assistants and members track ongoing work, shown in Today. Only members complete or reopen tasks. **Assign** and **Ask to resume** send
  the task and notes in chat. Edits and **Reopen** only update tracking. The sender can retry
  unconfirmed or failed assignments from Today without adding feedback twice.
  Schedule, change or clear a follow-up in Today. Follow-ups appear when due and inform the
  assistant's enabled check-ins and morning brief. For an exact-time alert, add a reminder in Today
  or ask an assistant.
- **Routine Advanced options:** select skills, provider/model pin, scripts, script-only
  mode (no model runs; the script's output is posted as it is),
  quiet hours, missed-run policy, and context from the same assistant's other routines (cycles and
  cross-assistant sources are refused). After downtime, a routine up to 15 minutes late still
  runs unless quiet hours began. Older work follows its missed-run policy. A run that never starts
  is recorded as **Didn't run** and alerts, unless quiet hours would have held it
  or a stopped run covered it. Interrupted runs alert without rerunning. A group chat that
  can't take a post is named on the run. A run posts to the chats it started with, less any
  removed since. An owner with Google connected can't share the assistant while its routine
  runs.
