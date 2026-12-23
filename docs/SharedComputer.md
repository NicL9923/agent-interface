# Shared household computer

Open **Computer** in the web app to watch the household's persistent desktop and
browser. Every assistant uses this computer while keeping its own profile,
model, memory, and tool settings. Tabs and website sign-ins survive app reconnects.
Browser work uses one control lock across chats, scheduled work, and subagents.

Choose **Take over** before clicking or typing on the desktop. Assistants pause
their computer actions while a person controls it. Choose **Hand back** when done.
A second household member can watch; their input does nothing. Taking control
from them asks for **Take over anyway** first, and tells them.
After a lost connection, the desktop reconnects in watch mode; take over explicitly
to resume input. Closing the last desktop attachment normally hands control back.

On a phone or tablet, in the web app and the iOS app, touch works like this:

- Tap clicks where you tapped, and one finger drags. A quick second tap on the same
  spot double-clicks.
- Two-finger tap, or press and hold, right-clicks. Two fingers scroll.
- Pinch zooms the view, not the desktop. Zoomed in, two fingers pan instead of
  scrolling. **Reset zoom** zooms back out.
- **Trackpad mode** turns a finger into a trackpad: it moves a pointer, a tap
  clicks there, and double-tap and hold drags. **Recenter pointer** brings the
  pointer back on screen.
- **Copy to** this device copies what was last copied on the desktop. **Paste
  from** this device puts the device's clipboard on the desktop's clipboard and
  types it into the selected field, up to 8192 characters.

The **?** button explains these. On the web, the touch buttons sit below the
desktop; in the iOS app, the bottom bar holds the keyboard and clipboard, and its
**⋯** menu holds trackpad mode and zoom. Mouse and keyboard input are unchanged.

An assistant can ask for a person from the conversation with its
`computer_request_handoff` tool, for a CAPTCHA, a sign-in that needs a phone, a
purchase confirmation or a choice only a person should make. The tool needs a configured household computer. Its card shows the assistant's reason
and what it wants done. **Take over** opens the computer and takes control in one
step, on the web and in the iOS app. Handing the computer back from any screen, including closing the last desktop view, answers the request.
**Not now** declines it, and sending a message instead closes it. If someone else
has control, the card says who and only opens the computer; if the computer is
not running, it says why. A
request nobody takes over closes after 10 minutes. Each result tells the
assistant what happened; after a hand back it is told to look at the screen again
before acting, because the person may have changed it. Any takeover answers every
open handoff, since each asked a person to use the same computer.

Taking control stops the assistant's action part way.

While an assistant's running tool uses the browser or desktop, its live row in
the conversation offers **Watch**, which opens the computer without taking control.

The **Terminal** tab opens a real shell on the host VPS. Its host and starting
folder appear above it. Each terminal administrator gets a separate persistent tmux
session. Closing the panel or reconnecting preserves the shell and running commands,
and a page that reconnects within 30 seconds gets only the output it missed, scrollback intact;
its separate terminal supervisor also preserves them during app restarts and deployments.
**End shell** explicitly ends that session. This shell has the existing VPS service
account's access. The app's service/provider environment is removed before launch.

Only the shell is restricted. The shared desktop, including **Take over**, stays
available to every household member. `COMPUTER_TERMINAL_ADMINS` lists who may open
the shell. It defaults to the integration administrators, must be part of
`HOUSEHOLD_EMAILS` in production, and an empty value turns the shell off for
everyone. Other members see why the Terminal tab is unavailable. Routine scripts are host
commands, so they need the same.

Opening or reconnecting a shell needs a sign-in confirmed in the last 2 hours, in
the browser or app that opens it. Signing in counts. After that, the Terminal tab
asks you to confirm it's you with Google again. An open shell is not cut at the 2 hour mark; only a new
attachment asks again. Each attachment is logged with the person, address and
browser or app, never the ticket, and sends one "System terminal opened" alert to every
terminal administrator per confirmed sign-in, even during quiet hours. When the
app starts, it ends shells that belong to anyone who is no longer a terminal
administrator. It skips that cleanup until at least one administrator has signed
in, so a new database or a mistyped list cannot end the owner's shell.

The iOS app's **Settings > Computer** shows the desktop through `/native/computer`
and types with the system keyboard while the person has control. The page's
`desktopInput` sends nothing unless that viewer is connected with control. The
terminal opens in the app too, through `/native/terminal`, for terminal
administrators. The app first asks you to confirm it's you with Google in its own
sign-in sheet, which follows the same 2 hour rule. The page never shows the web
keyboard; the app's keyboard types, with Escape, Tab, Control, the arrows and Paste
above it. See [the native API](native-api.md#system-terminal).

## Host setup

Enable the native shared computer on the server with `COMPUTER_DESKTOP_ENABLED=true`.
The server supervises an `Xtigervnc` display and a persistent Chrome/Chromium
profile, and streams the desktop to web and iOS over `/api/computer/desktop/ws`
using session-bound, single-use 30-second tickets. Other host accounts reach
neither: VNC uses an owner-only socket in `COMPUTER_DESKTOP_DIR`, the X display
needs a cookie, and Chrome is driven over a private pipe. Neither has a port.
Chrome needs its [sandbox](Hosting.md#browser-sandbox).

By default, Chrome sends HTTP, HTTPS and WebSocket traffic from all tabs and workers
through a loopback proxy. It checks all resolved addresses and connects to a checked
IP, blocking local and private destinations even during manual desktop use.
To allow specific LAN or tailnet devices (such as a KVM), set
`COMPUTER_ALLOWED_PRIVATE_HOSTS` to a comma-separated list of hostnames, `*.domain`
wildcards, or non-loopback private IP literals. Any page can then reach them, but
loopback, link-local, multicast, cloud metadata addresses, and assistant navigations
redirected there from public pages stay blocked. If the display's socket is in use,
stop the other process first. The server leaves that process alone.

Control and attachment requests require household authentication, and terminal
attachments (`/api/computer/terminal/ws`) additionally require a terminal
administrator's confirmed sign-in within the last 2 hours. Keep the host's
[metadata egress floor](Hosting.md#metadata-egress-floor) active so browser and
terminal processes running under the service account cannot reach cloud metadata
endpoints.
