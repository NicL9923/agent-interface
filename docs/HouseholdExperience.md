# Household experience

The web and native iOS clients provide a Today overview, voice messages, editable
SQLite-backed memory, interactive replies and routine recipes. They use the existing
household sign-in and persistent SQLite conversations.

## Personal assistants

A personal assistant is private to its owner in WildBots. Nobody else sees it in
the assistant list, Today, search, saved items, automations, routines,
notifications or group chats, or can open it. A group that includes it exists
only for its owner. Shared assistants, and personal ones created before owners
were recorded, stay visible to everyone.

Anyone may make a shared assistant personal. Both clients first confirm that it
will disappear for the rest of the household. Only its owner can share it again.
Someone with that assistant open returns home with a short message.

### Privacy limits

Privacy here keeps a personal assistant out of other members' everyday use of
WildBots. It does not stop someone deliberately probing the host.

- A save, upload or download already under way when an assistant becomes
  personal can still finish for the person who started it.
- The shared computer is one household desktop. Anyone watching it can see a
  personal assistant using it; WildBots only leaves out the assistant's name.
- Someone guessing assistant IDs can still tell some hidden assistants apart
  from IDs that never existed.
- After an assistant is deleted, a former sender can still look up the receipt
  of their own message.
- Assistants running on the same host share the service account's OS trust
  boundary. Terminal, code or file tools can read files readable by that account.

<!-- Main assistant: begin -->

## Main assistant

Each member can make one of their own personal assistants their main assistant, on
web and iOS. Shared assistants and personal ones without a recorded owner can't be
one: routines, delivery and followers belong to the assistant's profile, so only an
owned personal assistant keeps check-ins private to that member. The picker says
why each other assistant can't be chosen and offers **Make it personal**, which
opens its settings.

The main assistant leads home, above the pinned ones, with a **Main** mark, and
appears nowhere else on home. It is first in the command palette and the iPad
"Go to…" switcher, whose **Ask** entry puts the typed words in the main
assistant's draft for review. A member without one sees a suggestion card,
"Choose a main assistant: it checks in on what's coming up and hands work to your
other assistants," until they choose or dismiss it. **Make main** in an
assistant's details sets or clears it in one tap. Deleting the assistant, sharing
it, or losing it any other way clears it. Sharing your main assistant asks first
and turns off its check-ins before anyone else can read its chat.

### Check-ins

**Check in with me** in the main assistant's details is off by default. On, the
server keeps one routine named Check-ins on that assistant, running every 1 to 4
hours (2 by default) on an interval schedule. Its instructions carry the
member's timezone and tell the assistant to stay silent overnight there, to look
over connected sources and the recent conversation, and to speak only for
something that clearly needs the member soon. When nothing does, it answers with
the `[SILENT]` marker. A silent, failed or stopped check-in sends no notification
and adds no Today entry, and no unread dot appears because nothing is delivered
to the chat. Only a failed check-in shows as a run card in the chat; one that
found something is its own message there. Check-ins are not listed in Today's
scheduled work.

The routine shows in routine lists as Check-ins, managed from the assistant's
details: it can't be edited, paused or deleted as a routine. Turning the switch
off, choosing another main assistant, sharing or deleting the assistant, and the
member leaving the household all remove it. The server records each check-in job
it creates and signs its instructions with the installation's secret. A check-in
delivers only to its own assistant's chat, with no failure delivery, rooms,
scripts or other overrides; any modified check-in is deleted and replaced once
no run is in progress.

### Hand-offs

Every assistant receives and is enforced against its own delegation roster via
`delegationPolicy`. A personal assistant's roster is its owner's other personal
assistants and the assistants the whole household sees; a shared assistant's,
or an older one's without an owner, is only the latter. Another member's personal
assistant is never listed or reached.

A main assistant's routines post only in its own chat. WildBots refuses a main
assistant's routine that targets another assistant's chat, a group chat, or any
external destination. An assistant cannot be made main while any of its routines
posts elsewhere or while a routine is running.

On each turn the main assistant reads its roster as guidance and can hand
specialist work to another assistant with `message_bot`. A message to a shared
assistant first asks the member, through the usual question card, "Send this to
Ranch Hand? Everyone in the household can read its chat," with the message shown;
nothing is sent unless they choose **Send it**. Hand-offs to the member's own
personal assistants need no approval. A hand-off in a transcript renders as an
agent-exchange card and offers **Open Ranch Hand's chat** when the reader can
open that chat.
<!-- Main assistant: end -->

## Today

Open Today in the assistant navigation. It shows pending approvals and questions,
current work, recorded results since you last caught up, and recent attachments.
Open a row to return to its assistant. Mark caught up advances the read marker for
your account across web and iOS, using the exact page's durable event frontier.
Late-arriving completions remain unread even if their original event time is
older. When more results are waiting, marking one page loads the next page.

An assistant that cannot be checked has unknown activity. Loaded results remain
visible after a failed refresh with an explanation that they may be out of date.
The overview checks again every 30 seconds while it is open and the page or app is in use, and once on return. Pull to refresh on iOS. "Checked" shows when this device last checked; an unchanged overview is not downloaded again.

## Voice

Web recording needs HTTPS or localhost, microphone permission, and a browser with
MediaRecorder support. Record up to two minutes or 8 MiB, then stop. The server
transcribes the audio into your draft. Review it before sending. Transcription
never submits a message. A failed web transcription keeps the recording for an
explicit retry or discard.

The speaker button in each assistant reply's action row uses the server's configured speech provider and
that stored, completed reply, one reply playing at a time. The server returns private audio through a
short-lived, single-use URL bound to the signed-in account. Stop speaking ends
playback. Provider credentials stay on the server. If no speech provider is available,
the app explains the missing configuration.

iOS records an M4A voice message and shows the transcription for review before
adding it to the draft. Listen to reply plays the same server audio as the web and
has a stop control. iOS cannot play Ogg or WebM speech and says so. Microphone and audio behavior on a physical phone require separate
device acceptance.

### Live Talk

Talk, beside Record voice in the composer on the web and in the iOS app, holds a live spoken conversation
with the open assistant. A voice model listens and speaks; the assistant does the
work. Each real request goes to the assistant as an ordinary message from the
person speaking, in their words, so it appears in the chat, uses the same
admission and steering as typing, and never sends twice for one spoken request.
While the assistant works, the voice says a short filler. When the assistant says
what it is checking (a [progress line](#progress-lines)), the voice passes that on
in one short sentence as soon as it exists, and again for each later line, once each
and only when it is not already speaking. If the answer arrives first, the voice
reads only the answer. It then reads the answer back briefly. Long answers end at a sentence and point to the chat. When
an approval or a question is waiting, the voice asks the person to check the
screen, and reads the answer once they decide.

The panel above the composer shows whether Talk is connecting, listening,
thinking, working or speaking, the latest words from each side, Mute and End.
Starting Talk stops a reply being read aloud and turns off recording and read
aloud until it ends. Talk ends when you press End, switch assistants, leave the
chat or the page, after five quiet minutes, after 30 minutes, and in a phone's
browser when the page goes to the background. The voice knows only this
assistant's name and description.

Talk needs `OPENAI_API_KEY` (or `XAI_API_KEY` for Grok voices) on the server; see [Hosting](Hosting.md#live-talk-and-voice). When it is
unavailable, Talk shows why. A denied microphone, a rejected API key
and a lost connection each have their own message. Each person can start Talk
once every five seconds and 20 times an hour.

Each assistant has a Talk voice in its settings, under **Voice**: Alloy, Ash,
Ballad, Coral, Echo, Sage, Shimmer, Verse, Marin (the default) and Cedar. Each
has a short sample to play; one plays at a time, and closing settings stops it.
Choosing a voice saves it for the household with the assistant's profile.

In the iOS app, Talk sits beside Record voice whenever the keyboard is down, and
the Talk to assistant control in Control Center, on the Lock Screen and on the
Action button starts it, or a voice message when live Talk is unavailable.
Talk keeps going with the screen locked, and Apple's voice processing cancels
the voice's own echo, so you can interrupt it without headphones. A phone call
or another app taking the audio ends it.

## Memory

Assistant settings > **Memory & learning** reads the assistant's SQLite-backed
notes and user facts. Correct entries or forget them, then save. Each document
has a revision guard so if another person or tool changes it first, your edits
stay available for review instead of overwriting newer memory.

WildBots shows a personal assistant's memory only to its owner. Edits refresh
the assistant's memory at its next turn boundary; a running turn keeps its
current snapshot.

## Approvals, questions and steering

An approval card shows what the assistant asks to run and the available choices.
**Allow once** runs this command. **Allow for this conversation** lets the
assistant run that kind of command in this chat without asking again. **Always
allow**, under **More choices**, asks first: it names the kind of command, such
as "recursive delete", and says the assistant will run any command of that kind
without asking, in every conversation, until someone removes it in the
assistant's Access settings under **Always-allowed commands**. Anyone who can
see the assistant can remove one. Only an integration administrator can turn on
**Auto-review routine commands**. Notifications keep Review and Decline only.

**Decline** stops that step. The card folds to "Declined. The assistant stopped
that step." and the message box asks what to do instead, until the next message
is sent.

When an assistant recommends one answer to a question, the card tags it
**Recommended** and, for a single choice, chooses it already, so one tap sends
it. Several choices are never chosen for the person.

A message sent while the assistant is working joins the task it is on (or queues
above the composer on harnesses without native mid-turn steering). Once admitted
into the running turn, it shows "Added to the current task" on every device.

## Progress lines

Before slow work, an assistant can say what it understood and what it will check
first, in one short plain sentence such as "I'll look up today's forecast for
Austin." The server keeps interim commentary apart from the final reply and the
app shows it in the chat as that assistant talking, in a quieter voice than the
answer, with no time or reply actions. A progress line is never the reply. It is
not read aloud, copied or counted as new, and a turn that ended after only a
progress line has no answer.

## Interactive replies

In assistant Details, choose Enable interactive replies and save. This adds
readable schema instructions to the assistant's editable instructions. It does
not replace existing instructions or silently change other assistants.

Replies can include a fenced `agent-ui` JSON document with `version: 1` and a
`cards` array. Supported card types are:

- `checklist`, with a title and items containing an ID and text.
- `itinerary`, with a title and items containing an ID, title, optional time,
  detail and HTTP or HTTPS link. Add personal timing or travel notes to an item.
- `event`, with a title, an ISO timestamp with an explicit timezone offset,
  optional later end timestamp, location and description.

IDs contain letters, numbers, underscores or hyphens. Documents are limited to
eight cards and 60 items per card. Invalid JSON, unsupported fields, ambiguous
IDs or invalid dates remain readable code. The server takes a card only from
a fence at the margin, and the app shows an indented one, such as one inside
a list item, as code in its place. The web does too, unless a valid fence at
the margin elsewhere in the same reply carries a card with the same ID. Cards never run arbitrary HTML or script.

Checklist selections and itinerary notes are saved for your account. The original
assistant proposal stays in the canonical conversation. The server verifies card
and item IDs against that message before saving state. Calendar proposals require
review. Web opens an editable Google Calendar draft or downloads an ICS file;
iOS opens the system event editor, where you choose whether to save.

### Email drafts and forms

Two more card types need no setting. Assistants receive their format with the inline
view instructions in every WildBots conversation.

- `email`, with a title, a body, and optional `to` and `cc` address lists and
  subject. **Open in Mail** opens a `mailto:` draft in the device's mail app,
  **Open in Gmail** opens Gmail's compose window, and **Copy** copies the whole
  draft as text. Nothing is sent from WildBots.
  <!-- BEGIN draft revisions -->
  A revised draft names the draft it revises in its `id`: `NEW__revises__EARLIER`,
  where EARLIER is the earlier card's id up to any `__revises__`. The card shape
  is unchanged, because the first clients with email cards refuse any other field.
  An id holds at most 80 characters, lineage included, or the whole block shows as
  code; the guidance asks for short draft ids and, when a revision id would be too
  long, a new short id without lineage, which keeps the email without highlights.
  A card that revises an earlier email card in the same conversation shows the
  recipients, subject and body words it added and removed, with **Hide changes**
  and **Show changes**. Only that explicit lineage links drafts; subjects and
  recipients are never matched. When several earlier cards share the name, the
  latest wins; a card cannot revise itself or a later card. Changes compare word
  by word: runs of spaces, tabs and line breaks, and runs of everything else. Past
  a million compared word pairs the changed middle shows as replaced whole. The
  rules are in `src/shared/draft-diff.ts`, mirrored by iOS's `DraftDiff.swift`
  with shared vectors in `ios/AgentInterfaceTests/Vectors/draft-diff.json`;
  `tests/fixtures/reply-cards-c2fae16.ts` keeps the released parser to prove
  older clients still show these cards.
  <!-- END draft revisions -->
- `form`, with a title, optional description and submit label, and 1 to 20
  fields. Field kinds are `text`, `textarea`, `number`, `date`, `select`,
  `choice`, `multi` and `toggle`. `select`, `choice` and `multi` carry 1 to 20
  options. A field can be `required` and can suggest a starting `value`.

**Send answers** posts the answers as your own message, written as the form's
title and one "Label: answer" line per answered field. It goes through the same
durable admission as the message box and never reads or changes your draft. If
you ticked "I've reviewed the task's last actions" after an interruption, the
answers go under that review too.

The request ID is derived from a key only your devices receive, the message, the
card and an attempt number, so every tab and device sends the same request, the
server admits it once, and nobody else can work out the ID to claim it first. An
answer whose outcome is unknown is checked by that ID, across reloads, until
the server settles it. Answers you have typed are kept on the device until you send
them. A refusal before admission keeps the same attempt; a refusal after moves to
the next one. A server restart marks the request interrupted, which does not say
whether the answers arrived, so the card asks you to check the conversation and
offers to send them again as a new attempt. A sent form folds into a read-only
list of your answers. Another tab or device that opens the form skips refused
attempts and finds the one that was sent or interrupted.

Web and iOS show both types. iOS opens a draft in Mail or Gmail and sends a form's
answers under the same request IDs as the web, so a form sent from one is shown as
sent on the other.

### T3 Code threads

An assistant connected to T3 Code's MCP server can start a T3 Code thread with
`t3_thread_launch`. The conversation then shows a card between the turn's folded
work and its reply: the thread's title, the start of its first prompt, the model,
the workspace and **Open in T3 Code**. While the launch runs, the card says the
thread is starting; a failed launch shows T3 Code's reason. WildBots does not read
T3 Code, so the card describes the launch, not the thread's later progress.

T3 Code gives outside MCP clients a hosted `https://app.t3.codes/threads/...`
link, which offers the desktop app, the mobile app or the browser. A
`t3-thread://v2/` link is rewritten to that hosted link. Any other link, or one
that is not HTTPS, opens nothing. The card recognizes the tool under any MCP
server name the harness gives it, such as `mcp_t3code_t3_thread_launch`. See
[connecting T3 Code](Integrations.md#t3-code).

## Inline views

Web and iOS conversations render an assistant's `wildbots-html` fence as an
interactive view. Ordinary `html` fences, user messages, tool output, invalid
documents and unfinished fences stay readable code. The JSON has exactly three
fields and a 100,000 UTF-16 code unit limit, including JSON syntax:

````text
```wildbots-html
{"version":1,"title":"Supply calculator","html":"<!doctype html><html><body><label>Bales <input id='bales' type='number' min='0' value='12'></label><p id='days'>24 days</p><script>bales.oninput=()=>days.textContent=(Number(bales.value)*2)+' days'</script></body></html>"}
```
````

Use self-contained HTML, inline CSS, vanilla JavaScript, SVG and data images.
External libraries, fonts and images cannot load. A view has no app API access,
cookies, local storage or action bridge to the server. Controls can calculate,
filter, expand or draw within the view. They cannot send messages, approve work,
or save changes. Use the existing checklist, itinerary and calendar cards when
those saved actions are needed, and a form card to collect answers. Keep a short text explanation outside the view
for notifications and other clients.

The host supplies `--background`, `--foreground`, `--muted-foreground`, `--card`,
`--border`, `--primary`, `--primary-foreground` and `--radius`. Use fluid widths,
accessible labels and content-driven height. The frame grows from 80 to 1,600
pixels and scrolls for longer content. Avoid `100vh` in generated content.
Reset view reruns the document. View source exposes the original HTML.

The web uses an opaque sandbox inside a static relay at `/inline-ui`. The relay
allows only `about:` child frames, which also blocks the generated frame from
navigating to an external page. The app keeps its existing script policy. iOS
uses a nonpersistent WebKit view with the same nested sandbox and a navigation
delegate that cancels external loads. The only host messages report view size,
loading and theme. Generated views never receive application credentials.

This isolates the application account; it is not a complete browser network
sandbox. Browser channels such as WebRTC are outside `connect-src`, and support
for CSP's separate WebRTC restriction varies. DNS hints can also sit outside
ordinary resource loading. The shell turns off DNS prefetch and the agent
instructions prohibit those APIs, but those measures are not a network security
guarantee. See the [CSP WebRTC directive](https://www.w3.org/TR/CSP/#directive-webrtc)
and its [browser implementation issue](https://bugzilla.mozilla.org/show_bug.cgi?id=1783489).
Do not put credentials in a generated view.

The server supplies the format instructions in the assistant's system prompt on
app-submitted turns. Standalone scheduled jobs need the format in their routine
prompt if they should produce a view.

## Routine recipes and trials

Morning brief, weekly meal plan and VPS health digest presets fill the existing
routine editor. New recipes start paused. Choose notification recipients; a
personal assistant's results reach only its owner. Then preview the schedule
before enabling it. The preview reports the routine's timezone and its next
three runs, or the one scheduled run for a one-shot. Presets use connected
sources and do not authorize purchases or server changes.

**Try once** executes the saved instructions through `NativeScheduler`. It
records a durable request ID before admission. Paused recurring routines remain
paused. Rechecking or retrying that same ID cannot create another trial. An
uncertain outcome requires review. The app does not silently start another run,
and it blocks routine edits while a trial's outcome remains unconfirmed.

## Work and learning

Assistant settings > **Automation** provides goals, tasks and event triggers on
web and iOS. Refresh status after an uncertain response; the clients never
replay a mutation on their own.

A standing goal saves paused with a continuation-turn budget. **Resume** starts
a task through the app's durable admission journal. **Pause** and **Clear**
remain available during execution. An interrupted task requires explicit review
before another admission. Replacing a goal requires confirmation because it
resets progress.

The task board lists this assistant's work. New tasks start blocked. Choose a
visible assistant, edit instructions and priority, add same-owner dependencies,
then **Start**. Tasks assigned to a hidden personal assistant and private
dependency edges remain hidden. The overview shows the newest 100 visible owner
tasks and reports when older tasks were omitted. If a create response is lost,
**Refresh status** checks for a new task with the same title. A possible match
locks the draft for review; nothing is resent automatically.

Event triggers target an existing routine on the same assistant. New triggers
start disabled and return a signing secret once. Copy it to the event sender
before leaving; the clients never persist it. An integration administrator can
create, edit, enable or delete triggers. A lost creation response cannot reveal
the secret again; inspect the disabled trigger and replace it if needed.

Behavior's skill rows show installed skill documents and their locks. **Memory &
learning** shows pending changes. Read the actual diff before approving or
rejecting it. The decision names that diff's revision, so a changed skill
requires another review. Oversized diffs cannot be approved here. Integration
administrators control whether skill writes require approval; ordinary assistant
editors can review pending changes.

Routine **Advanced** options select skills, a provider/model pin, toolsets, an
existing script, script-only execution, and previous results from this
assistant's other routines. Script-only execution skips its model call, but
delivery to chat starts a separate model turn. Context sources supply their
latest saved outputs and do not impose execution order. Cycles and cross-assistant
dependencies are refused.
