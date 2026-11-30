import { useEffect, useRef, useState } from "react";
import type { RuntimeStatus } from "../shared/types";
import { Avatar } from "./Avatar";
import { Icon } from "./Icon";
import { When } from "./When";
import { fire } from "../app/fire";

type Copy = { title: string; detail?: string; setup?: boolean };
/** What waiting cannot fix: someone has to set the installation up or repair it. */
const setups: Record<string, Copy> = {
  not_configured: {
    title: "Connect your household to its assistants",
    detail:
      "Set up the connection once on the computer running this app. Your existing assistants will appear here automatically.",
    setup: true,
  },
  invalid_config: {
    title: "The connection needs a small correction",
    detail:
      "The saved runtime address or token is incomplete. Run setup on the computer hosting this app to correct it.",
    setup: true,
  },
  unauthorized: {
    title: "The assistant runtime didn't accept the connection",
    detail: "The saved connection token needs to be updated. Your conversations are still saved.",
    setup: true,
  },
  incompatible: {
    title: "The assistant runtime and this app need matching versions",
    detail:
      "Run the connection check on the app's computer for the required version and update instructions.",
    setup: true,
  },
};
/** Whether the assistant runtime is down in a way that needs a person, so no retry of the app's own will bring it back. */
export const needsSetup = (connection: RuntimeStatus) =>
  !connection.connected && Object.hasOwn(setups, connection.code ?? "");

export function SetupCommand() {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div className="setup-command my-3.5 flex flex-wrap items-center gap-3 rounded-[10px] bg-rail p-3 [&_button]:text-xs [&_code]:flex-1 [&_code]:text-sm [&_code]:whitespace-nowrap [&_code]:text-ink [&_span]:basis-full [&_span]:text-xs">
      <code>pnpm run setup</code>
      <button
        type="button"
        onClick={fire(async () => {
          setCopied(false);
          setFailed(false);
          try {
            await navigator.clipboard.writeText("pnpm run setup");
            setCopied(true);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        })}
      >
        {copied ? "Copied" : "Copy command"}
      </button>
      {failed && <span role="status">Select the command to copy it.</span>}
    </div>
  );
}

export type ConnectionState = {
  connection: RuntimeStatus;
  offline?: boolean;
  appUnavailable?: boolean;
  /** The app answers, and only the open chat's reads fail. */
  chatOnly?: boolean;
  /** The app answers, but live updates stopped: replies and changes show late until they return. */
  liveOnly?: boolean;
  /** The loss has lasted, or is certain: the notice names its reason. Until then it is one plain line. See `useOutage`. */
  lasting?: boolean;
  /** Words or files wait in the message box. Only then does the notice say the draft is kept. */
  hasDraft?: boolean;
};
/** What the connection notice says, and what the app's one connection live region announces. */
export function connectionCopy({
  connection,
  offline = false,
  appUnavailable = false,
  chatOnly = false,
  liveOnly = false,
  lasting = false,
  hasDraft = false,
}: ConnectionState): Copy {
  const kept = hasDraft ? "Your draft is kept. " : "";
  if (offline)
    return {
      title: "You're offline",
      detail: `${hasDraft ? "Your draft is kept on this device. " : ""}We'll reconnect when you're back online.`,
    };
  if (liveOnly)
    return {
      title: "Live updates are delayed",
      detail: "New replies may take up to 30 seconds to show. Messages still send.",
    };
  const runtime = !appUnavailable && !chatOnly;
  if (runtime && needsSetup(connection)) return setups[connection.code!]!;
  // A server that just started is connecting for the first time; to the person every other loss is a reconnect.
  const connecting = runtime && connection.code === "connecting";
  if (!lasting) return { title: connecting ? "Connecting…" : "Reconnecting…" };
  if (appUnavailable) return { title: "Can't reach the app", detail: `${kept}We'll keep trying.` };
  if (chatOnly)
    return {
      title: "Can't refresh this chat",
      detail: `New messages may not show yet. ${kept}We'll keep trying.`,
    };
  if (connecting)
    return {
      title: "Connecting to your assistants",
      detail: "Checking the connection and restoring your assistants.",
    };
  return {
    title: "Your assistants aren't answering",
    detail: `Messages can't be sent until it's back. ${kept}We'll keep trying.`,
  };
}
/** The copy as one announcement. A title that already ends its sentence, as "Reconnecting…" does, gets no period. */
const spoken = ({ title, detail }: Copy) =>
  [/[.…]$/.test(title) ? title : `${title}.`, detail].filter(Boolean).join(" ");

/**
 * Shows the connection state. It is not a live region: the app announces each change once, through
 * `ConnectionAnnouncer`, however many places show it.
 *
 * `compact` is the notice above the composer. While the loss may still end on its own it is one line,
 * because the app is already retrying and there is nothing to do; once it lasts, or when it needs a
 * person, it names the reason and adds the retry and the details. The full panel stands in for a whole
 * view, so it always says everything.
 */
export function ConnectionPanel({
  busy,
  retry,
  compact = false,
  ...state
}: ConnectionState & {
  busy: boolean;
  retry: () => void;
  compact?: boolean;
}) {
  const { connection, offline = false, liveOnly = false } = state;
  const copy = connectionCopy({ ...state, lasting: !compact || state.lasting });
  const action = !offline && (
    <button className={compact ? undefined : "primary"} disabled={busy} onClick={retry}>
      {busy ? "Checking connection…" : copy.setup ? "Check connection" : "Reconnect now"}
    </button>
  );
  const help = (
    <details className="connection-help text-xs text-muted-text [overflow-wrap:anywhere] [&_p]:my-2.5 [&_summary]:cursor-pointer [&_summary]:py-2">
      <summary>{copy.setup ? "Set up this installation" : "Connection details"}</summary>
      {connection.address && (
        <p>
          Runtime address: <code>{connection.address}</code>
        </p>
      )}
      {connection.detail && <p>{connection.detail}</p>}
      {connection.lastConnectedAt && (
        <p>
          Last connected <When value={connection.lastConnectedAt} inline />.
        </p>
      )}
      {copy.setup && (
        <>
          <p>On the computer running WildBots, open its project folder and run:</p>
          <SetupCommand />
          <p>
            Setup keeps the connection token on that computer. Restart this app after saving;
            everyone else can simply sign in.
          </p>
        </>
      )}
      <p>
        For a read-only connection check on that computer, run <code>pnpm run doctor</code>.
      </p>
    </details>
  );
  if (compact) {
    // A line with a reason has something to act on; the one-line "Reconnecting…" does not. The details
    // are the runtime's, so they stay out of a notice about the network, live updates or one chat.
    const explained = !!copy.detail;
    return (
      <section
        className="connection-panel compact max-h-[38dvh] shrink-0 overflow-auto rounded-none border-0 border-b border-line bg-raised px-[30px] py-[15px] phone:px-[18px] phone:py-3 [&_.connection-help]:mt-1 [&_.connection-help]:mr-0 [&_.connection-help]:mb-0 [&_.connection-help]:ml-[27px] [&_.connection-help_p]:my-1.5 [&_.connection-help_summary]:py-1 [&_button]:shrink-0 [&_button]:px-3 [&_button]:py-1.5 [&_button]:text-xs [&_h2]:m-0 [&_h2]:text-[0.8125rem] [&_h2]:leading-[1.4] [&_p]:mt-px [&_p]:mb-0 [&_p]:text-xs [&_p]:leading-[1.45] [&_p]:text-muted-text"
        aria-label="Assistant connection"
      >
        <div className="connection-line flex items-center gap-2.5 [&>.icon]:shrink-0 [&>.icon]:text-muted-text">
          <Icon
            name={offline ? "offline" : copy.setup ? "alert" : "spinner"}
            size={17}
            className={offline || copy.setup ? undefined : "spin"}
          />
          <div className="connection-copy min-w-0 flex-1">
            <h2>{copy.title}</h2>
            {copy.detail && <p>{copy.detail}</p>}
          </div>
          {explained && action}
        </div>
        {explained && !offline && !liveOnly && !state.chatOnly && help}
      </section>
    );
  }
  return (
    <section
      className="connection-panel setup mx-auto my-[clamp(12px,5vh,50px)] max-w-[610px] rounded-[18px] border border-line bg-raised p-[26px] phone:m-0 phone:p-[22px] [&>.avatar-wrap]:mb-7 [&_h2]:text-2xl [&_h2]:leading-[1.2] phone:[&_h2]:text-[1.4375rem] [&_p]:text-sm [&_p]:text-muted-text"
      aria-label="Assistant connection"
    >
      <Avatar size={84} state="disconnected" offline={offline} />
      <div className="connection-copy">
        <p className="eyebrow">Your household workspace</p>
        <h2>{copy.title}</h2>
        <p>{copy.detail}</p>
        {copy.setup && (
          <ol className="setup-steps my-[26px] list-none p-0 [&_li]:my-5 [&_li]:flex [&_li]:items-start [&_li]:gap-[13px] [&_li>span]:grid [&_li>span]:h-[27px] [&_li>span]:w-[27px] [&_li>span]:shrink-0 [&_li>span]:place-items-center [&_li>span]:rounded-full [&_li>span]:bg-accent-soft [&_li>span]:text-xs [&_li>span]:text-brand [&_small]:mt-1 [&_small]:block [&_small]:text-xs [&_small]:leading-[1.5] [&_small]:text-muted-text [&_strong]:block [&_strong]:text-sm [&_strong]:font-semibold">
            <li>
              <span aria-hidden="true">✓</span>
              <div>
                <strong>You're signed in</strong>
                <small>Your household account is ready.</small>
              </div>
            </li>
            <li>
              <span aria-hidden="true">2</span>
              <div>
                <strong>Connect the app to its assistants</strong>
                <small>
                  Guided setup checks the address, access and compatibility before saving.
                </small>
              </div>
            </li>
            <li>
              <span aria-hidden="true">3</span>
              <div>
                <strong>Pick up with your assistants</strong>
                <small>Their existing conversations stay saved.</small>
              </div>
            </li>
          </ol>
        )}
        {action && (
          <div className="connection-actions mt-[18px] mb-3 flex flex-wrap gap-2.5">{action}</div>
        )}
        {help}
      </div>
    </section>
  );
}

/** How long the live region says the connection is back before it empties again. */
export const RESTORED_MS = 5_000;
/**
 * The app's one connection live region. Announces connection outages and briefly announces
 * recovery when a shown outage clears.
 */
export function ConnectionAnnouncer({
  shown,
  recoveries = 0,
  ...state
}: ConnectionState & {
  shown: boolean;
  recoveries?: number;
}) {
  const news = shown ? spoken(connectionCopy({ ...state, hasDraft: false })) : "";
  const said = useRef({ news: "", text: "" });
  if (said.current.news !== news)
    said.current = { news, text: shown ? spoken(connectionCopy(state)) : "" };
  const [restored, setRestored] = useState("");
  const clear = useRef<ReturnType<typeof setTimeout>>(undefined);
  const counted = useRef(recoveries);
  useEffect(() => {
    const recovered = recoveries > counted.current;
    counted.current = recoveries;
    if (!recovered && !shown) return;
    clearTimeout(clear.current);
    setRestored(shown ? "" : "Connected again.");
    if (!shown) clear.current = setTimeout(() => setRestored(""), RESTORED_MS);
  }, [shown, recoveries]);
  useEffect(() => () => clearTimeout(clear.current), []);
  return (
    <p className="sr-only" role="status" data-connection-announcer="">
      {shown ? said.current.text : restored}
    </p>
  );
}
