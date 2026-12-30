import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { createPortal } from "react-dom";
import type { CSSProperties, RefObject } from "react";
import { useEffect, useInsertionEffect, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import { ApiError, request } from "../client-api";
import type { ComputerStatus } from "../shared/computer";
import { desktopKeys, keysymsFor, limitPaste, pasteLimit } from "../lib/desktop-keys";
import { attachDesktopTouch, type DesktopTouch } from "../lib/desktop-touch";
import { computerSocketUrl } from "../lib/socket-url";
import { useMediaQuery } from "../app/use-browser";
import { connectionFailure, useReconnecting } from "../app/use-reconnecting";
import { ComputerHelp } from "./ComputerHelp";
import { Icon } from "./Icon";
import { cn } from "../lib/utils";

const socketUrl = computerSocketUrl;
const TRACKPAD_KEY = "computer.trackpad";

/** Trackpad mode is a per-device habit; storage can be missing or refuse, as in a private window. */
function storedTrackpad() {
  try {
    return localStorage.getItem(TRACKPAD_KEY) === "1";
  } catch {
    return false;
  }
}

function storeTrackpad(on: boolean) {
  try {
    if (on) localStorage.setItem(TRACKPAD_KEY, "1");
    else localStorage.removeItem(TRACKPAD_KEY);
  } catch {
    /* Only this session remembers it. */
  }
}

function ownerLabel(status: ComputerStatus | null, controlling: boolean) {
  if (controlling) return "You control the desktop";
  if (status?.control.kind === "human")
    return status.control.mine
      ? "Watching your desktop session"
      : `${status.control.name || "A household member"} has control`;
  if (status?.control.kind === "bot")
    return `${status.control.name || "An assistant"} is using the computer`;
  return "Watching the shared desktop";
}

export function DesktopView({
  leaseBar,
  status,
  onStatus,
  viewerIdRef,
  take,
}: {
  leaseBar: HTMLDivElement | null;
  status: ComputerStatus;
  onStatus: (status: ComputerStatus) => void;
  viewerIdRef: RefObject<string | undefined>;
  /** A take over request from the transcript, carried out once, as soon as the desktop connects. */
  take?: number | undefined;
}) {
  const screen = useRef<HTMLDivElement>(null);
  const textField = useRef<HTMLTextAreaElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [controlling, setControlling] = useState(false);
  const [viewerId, setViewerId] = useState<string>();
  const [askOverride, setAskOverride] = useState(false);
  const [wasMine, setWasMine] = useState(false);
  const [displacedBy, setDisplacedBy] = useState("");
  const [aspect, setAspect] = useState(1.6);
  const [submitting, setSubmitting] = useState(false);
  const [textOpen, setTextOpen] = useState(false);
  useEffect(() => {
    if (textOpen) textField.current?.focus();
  }, [textOpen]);
  const [typedText, setTypedText] = useState("");
  const [note, setNote] = useState("");
  const [trackpad, setTrackpad] = useState(storedTrackpad);
  const [zoomed, setZoomed] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const touchScreen = useMediaQuery("(any-pointer: coarse)");
  const touch = useRef<DesktopTouch | null>(null);
  const trackpadOn = useRef(trackpad);
  useInsertionEffect(() => {
    trackpadOn.current = trackpad;
  });
  /** The desktop's clipboard as it last told this viewer. It only tells a viewer with control. */
  const copied = useRef("");
  const attachmentEpoch = useRef(0);
  const { connection, error, setError, reconnect } = useReconnecting(
    async ({ signal, connected, retry, onCleanup }) => {
      let client: RFB | null = null;
      onCleanup(() => {
        attachmentEpoch.current++;
        // A control request the old attachment sent no longer decides anything for the new one.
        setSubmitting(false);
        rfb.current = null;
        client?.disconnect();
      });
      setControlling(false);
      const [{ default: RemoteFrameBuffer }, ticket] = await Promise.all([
        import("@novnc/novnc"),
        request("POST /computer/desktop", {
          body: viewerIdRef.current !== undefined ? { viewerId: viewerIdRef.current } : {},
          signal,
        }),
      ]);
      if (signal.aborted || !screen.current) return;
      if (!ticket.viewerId) throw new Error("The desktop did not provide an attachment identity.");
      viewerIdRef.current = ticket.viewerId;
      setViewerId(ticket.viewerId);
      client = new RemoteFrameBuffer(screen.current, socketUrl(ticket.path));
      rfb.current = client;
      client.viewOnly = true;
      client.scaleViewport = true;
      client.resizeSession = false;
      const layer = attachDesktopTouch(client, screen.current, { onZoom: setZoomed });
      layer?.setTrackpad(trackpadOn.current);
      touch.current = layer;
      onCleanup(() => {
        layer?.detach();
        if (touch.current === layer) touch.current = null;
        setZoomed(false);
      });
      copied.current = "";
      client.addEventListener("clipboard", (event) => {
        const text = (event as CustomEvent<{ text?: unknown }>).detail?.text;
        if (typeof text === "string") copied.current = text;
      });
      // noVNC's canvas keeps the remote framebuffer dimensions even when its CSS
      // viewport scales. Observe resolution changes without polling the desktop.
      const measure = () => {
        const canvas = screen.current?.querySelector("canvas");
        if (canvas && canvas.width > 0 && canvas.height > 0)
          setAspect(canvas.width / canvas.height);
      };
      const observer = new MutationObserver(measure);
      observer.observe(screen.current, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["width", "height"],
      });
      onCleanup(() => observer.disconnect());
      client.addEventListener("connect", () => {
        measure();
        connected();
      });
      client.addEventListener("disconnect", () =>
        retry("Desktop disconnected. Reconnecting in watch mode."),
      );
      client.addEventListener("securityfailure", () =>
        retry("The desktop connection was rejected. Reconnecting in watch mode."),
      );
    },
    {
      fallback: "Can't connect to the desktop. We'll keep trying.",
      // Local input stops at once, before the next attempt has a chance to start.
      pauseWhileHidden: true,
      onRetry: () => {
        attachmentEpoch.current++;
        setSubmitting(false);
        setControlling(false);
        if (rfb.current) rfb.current.viewOnly = true;
      },
    },
  );

  // Losing ownership must immediately remove local input, even before the server fences it.
  const ownsControl = status.control.kind === "human" && !!status.control.mine;
  const heldByOther = status.control.kind === "human" && !status.control.mine;
  const holder = status.control.name || "A household member";
  // The same person can move control to another of their screens; only that one has the input.
  const inputElsewhere =
    !!status.control.viewerId && !!viewerId && status.control.viewerId !== viewerId;
  if ((!ownsControl || inputElsewhere) && controlling) {
    setControlling(false);
  }
  if (wasMine !== ownsControl) {
    setWasMine(ownsControl);
    setDisplacedBy(!ownsControl && heldByOther ? holder : "");
  }
  if (!heldByOther && (askOverride || displacedBy)) {
    setAskOverride(false);
    setDisplacedBy("");
  }
  if ((!ownsControl || !controlling) && (textOpen || typedText || note)) {
    setTextOpen(false);
    setTypedText("");
    setNote("");
  }
  useEffect(() => {
    if ((!ownsControl || inputElsewhere) && rfb.current) {
      rfb.current.viewOnly = true;
    }
  }, [ownsControl, inputElsewhere]);
  useEffect(() => {
    touch.current?.setTrackpad(trackpad);
    storeTrackpad(trackpad);
  }, [trackpad]);

  const key = (keysym: number) => {
    if (controlling && connection === "connected") rfb.current?.sendKey(keysym);
  };

  /** Sets the desktop's clipboard and types the text, so it lands in the selected field either way. */
  const paste = (text: string) => {
    if (!controlling || connection !== "connected" || !rfb.current) return;
    const limited = limitPaste(text);
    rfb.current.clipboardPasteFrom(limited.text);
    for (const keysym of keysymsFor(limited.text)) key(keysym);
    setNote(
      limited.cut ? `Pasted the first ${pasteLimit} characters.` : "Pasted into the desktop.",
    );
  };
  const copyToDevice = async () => {
    const text = copied.current;
    if (!text) {
      setNote("Nothing is copied on the desktop yet. Copy there first, then try again.");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setNote("Copied the desktop's clipboard to this device.");
    } catch {
      setNote(
        "This browser didn't allow copying. Try again, or select the text on the desktop and type it here.",
      );
    }
  };
  const pasteFromDevice = async () => {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      // Some browsers only paste into a field. Type text's box takes a normal paste.
      setTextOpen(true);
      setNote("This browser didn't share its clipboard. Paste into the box below, then Send text.");
      return;
    }
    if (text) paste(text);
    else setNote("This device's clipboard is empty.");
  };

  const control = async (requestedAction?: "take" | "release", override?: boolean) => {
    if (submitting || connection !== "connected" || !viewerIdRef.current || !rfb.current) return;
    const epoch = attachmentEpoch.current;
    const client = rfb.current;
    const action = requestedAction || (controlling ? "release" : "take");
    setSubmitting(true);
    setError("");
    setAskOverride(false);
    setDisplacedBy("");
    // A failed release also returns this client to watch mode. Never replay a takeover.
    client.viewOnly = true;
    setControlling(false);
    try {
      const next = await request("POST /computer/control", {
        body: { action, viewerId: viewerIdRef.current, ...(override ? { override } : {}) },
      });
      if (epoch !== attachmentEpoch.current || client !== rfb.current) return;
      onStatus(next);
      const taken = action === "take" && next.control.kind === "human" && !!next.control.mine;
      setControlling(taken);
      client.viewOnly = !taken;
      if (taken) client.focus();
    } catch (cause) {
      if (epoch !== attachmentEpoch.current) return;
      if (cause instanceof ApiError && cause.code === "computer_control_held") {
        // Someone took it since the last status check. Show who, and ask before overriding.
        const next = await request("GET /computer").catch(() => undefined);
        if (epoch !== attachmentEpoch.current) return;
        if (next) {
          onStatus(next);
          setAskOverride(true);
          return;
        }
      }
      setError(
        connectionFailure(
          cause,
          "Couldn't confirm control. You are watching. Try Take over again.",
        ),
      );
    } finally {
      // A newer attachment already reset it, and may have a request of its own under way.
      if (epoch === attachmentEpoch.current) setSubmitting(false);
    }
  };

  // Each request takes over at most once. A failure leaves the person watching with the reason, like the button.
  const taken = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!take || taken.current === take || connection !== "connected" || submitting) return;
    taken.current = take;
    // Never takes it from another member; that is only ever the person's own choice.
    if (!controlling && !heldByOther) {
      queueMicrotask(() => {
        void control("take");
      });
    }
  });

  const hint = controlling
    ? "Assistants are paused while you use the desktop."
    : heldByOther
      ? "You are watching."
      : ownsControl
        ? "Take over to use it here."
        : "Take over to use the mouse and keyboard.";
  const toolbar = (
    <div className="computer-toolbar flex shrink-0 items-center justify-between gap-4 px-6 py-[15px] phone:gap-2 phone:px-3.5 phone:py-3 [&>button]:min-h-[44px] [&>button]:shrink-0 [&>button]:text-[0.8125rem] phone:[&>button]:px-2.5 phone:[&>button]:text-xs">
      <div
        className="computer-ownership grid min-w-0 grid-cols-[8px_minmax(0,1fr)] items-center gap-x-[9px] gap-y-[5px] text-[0.8125rem] phone:text-xs [&>span:not(.computer-state-dot)]:col-start-2 [&>span:not(.computer-state-dot)]:text-xs [&>span:not(.computer-state-dot)]:text-muted-text [&>span:not(.computer-state-dot)]:[overflow-wrap:anywhere] [&_strong]:font-semibold [&_strong]:[overflow-wrap:anywhere]"
        role="status"
      >
        <span
          className={cn(
            "computer-state-dot h-[7px] w-[7px] rounded-full bg-muted-text",
            connection === "connected" && "ready bg-brand",
          )}
        />
        <strong>{ownerLabel(status, controlling)}</strong>
        <span>{ownsControl && error ? error : hint}</span>
      </div>
      <div className="computer-control-actions flex shrink-0 gap-1.5 [&>button]:min-h-[44px] [&>button]:shrink-0 [&>button]:text-[0.8125rem] phone:[&>button]:px-2.5 phone:[&>button]:text-xs">
        {touchScreen && (
          <Button
            className="icon-button"
            aria-label="How to use the desktop"
            aria-haspopup="dialog"
            onClick={() => setHelpOpen(true)}
          >
            <Icon name="help" />
          </Button>
        )}
        {ownsControl && (
          <Button
            disabled={connection !== "connected" || submitting}
            onClick={() => void control("release")}
          >
            {submitting ? "Updating…" : "Hand back"}
          </Button>
        )}
        {!controlling && (
          <Button
            className="primary"
            disabled={connection !== "connected" || submitting}
            aria-expanded={heldByOther ? askOverride : undefined}
            onClick={() => (heldByOther ? setAskOverride(true) : void control("take"))}
          >
            {submitting ? "Updating control…" : "Take over"}
          </Button>
        )}
      </div>
    </div>
  );
  return (
    <div className="computer-view flex min-h-0 flex-1 flex-col">
      {ownsControl && leaseBar ? createPortal(toolbar, leaseBar) : toolbar}
      {askOverride && heldByOther && (
        <div
          className="computer-override-confirmation flex shrink-0 flex-wrap items-center gap-2 bg-rail px-6 py-2.5 text-xs phone:px-3.5 phone:py-3 [&>span]:min-w-[180px] [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere] phone:[&>span]:min-w-0 phone:[&>span]:basis-full [&_button]:min-h-[44px] [&_button]:text-xs phone:[&_button]:flex-1"
          role="alert"
        >
          <span>{holder} has control. Taking over stops their keyboard and mouse.</span>
          <Button disabled={submitting} onClick={() => setAskOverride(false)}>
            Keep watching
          </Button>
          <Button
            className="danger"
            disabled={connection !== "connected" || submitting}
            onClick={() => void control("take", true)}
          >
            Take over anyway
          </Button>
        </div>
      )}
      {displacedBy && !askOverride && (
        <p
          className="computer-notice m-0 shrink-0 bg-rail px-6 py-2.5 text-xs leading-normal text-attention [overflow-wrap:anywhere] phone:px-3.5"
          role="status"
        >
          {displacedBy} took over. You are watching.
        </p>
      )}
      {((!ownsControl && error) || status.reason) && (
        <p
          className="computer-notice m-0 shrink-0 bg-rail px-6 py-2.5 text-xs leading-normal text-attention [overflow-wrap:anywhere] phone:px-3.5"
          role="status"
        >
          {(!ownsControl && error) || status.reason}
        </p>
      )}
      {note && !error && (
        <p
          className="computer-notice is-info m-0 shrink-0 bg-rail px-6 py-2.5 text-xs leading-normal text-muted-text [overflow-wrap:anywhere] phone:px-3.5"
          role="status"
        >
          {note}
        </p>
      )}
      <div
        className={cn(
          "computer-screen-wrap desktop-stage relative mx-[18px] flex min-h-[100px] flex-1 overflow-hidden rounded-xl bg-[#151c18] phone:mx-2 phone:max-h-[60dvh] phone:min-h-0 phone:flex-none phone:rounded-lg phone:[aspect-ratio:var(--desktop-aspect,1.6)]",
          controlling && "is-controlling outline-2 outline-brand outline-offset-2",
        )}
        style={{ "--desktop-aspect": aspect } as CSSProperties}
      >
        <div
          className="computer-screen min-h-0 min-w-0 flex-1"
          ref={screen}
          role="group"
          aria-label={
            controlling ? "Shared desktop. You have control." : "Shared desktop. Watching."
          }
        />
        {connection !== "connected" && (
          <div
            className="computer-connection-overlay absolute inset-0 flex flex-col items-center justify-center gap-[15px] bg-[#151c18] p-6 text-center text-sm text-[#a6b4a7] [&_button]:border-[#3a483d] [&_button]:text-[#f1efdf] [&_button:hover]:bg-[#2a4435] [&_strong]:font-medium"
            role="status"
          >
            <Icon name="computer" size={30} />
            <strong>
              {connection === "failed"
                ? "Desktop connection unavailable"
                : connection === "reconnecting"
                  ? "Reconnecting desktop"
                  : "Opening desktop"}
            </strong>
            {connection === "failed" && <Button onClick={reconnect}>Reconnect</Button>}
          </div>
        )}
      </div>
      <div className="terminal-tools flex shrink-0 flex-wrap items-center gap-2 px-5 pt-3 pb-4 phone:gap-1.5 phone:px-3 phone:pt-2.5 phone:pb-[max(12px,env(safe-area-inset-bottom))] [&_button]:min-h-10 [&_button]:px-3 [&_button]:py-2 [&_button]:text-xs phone:[&_button]:min-h-[44px] [&_[aria-expanded='true']]:border-brand [&_[aria-expanded='true']]:bg-accent-soft [&_[aria-expanded='true']]:text-brand [&_[aria-pressed='true']]:border-brand [&_[aria-pressed='true']]:bg-accent-soft [&_[aria-pressed='true']]:text-brand">
        <Button
          disabled={!controlling}
          aria-expanded={textOpen}
          aria-controls="desktop-text"
          onClick={() => setTextOpen((value) => !value)}
        >
          Type text
        </Button>
        <Button disabled={!controlling} onClick={() => key(desktopKeys.enter)}>
          Enter
        </Button>
        <Button disabled={!controlling} onClick={() => key(desktopKeys.tab)}>
          Tab
        </Button>
        <Button disabled={!controlling} onClick={() => key(desktopKeys.backspace)}>
          Backspace
        </Button>
        <Button disabled={!controlling} onClick={() => void copyToDevice()}>
          Copy to device
        </Button>
        <Button disabled={!controlling} onClick={() => void pasteFromDevice()}>
          Paste from device
        </Button>
      </div>
      {touchScreen && (
        <div
          className="terminal-tools desktop-touch-tools flex shrink-0 flex-wrap items-center gap-2 px-5 pt-0 pb-4 phone:gap-1.5 phone:px-3 phone:pb-[max(12px,env(safe-area-inset-bottom))] [&_button]:inline-flex [&_button]:min-h-10 [&_button]:items-center [&_button]:gap-1.5 [&_button]:px-3 [&_button]:py-2 [&_button]:text-xs phone:[&_button]:min-h-[44px] [&_[aria-pressed='true']]:border-brand [&_[aria-pressed='true']]:bg-accent-soft [&_[aria-pressed='true']]:text-brand"
          role="group"
          aria-label="Touch"
        >
          <Button aria-pressed={trackpad} onClick={() => setTrackpad((value) => !value)}>
            <Icon name="trackpad" size={18} />
            Trackpad
          </Button>
          {trackpad && <Button onClick={() => touch.current?.recenter()}>Recenter pointer</Button>}
          {zoomed && <Button onClick={() => touch.current?.resetZoom()}>Reset zoom</Button>}
        </div>
      )}
      {textOpen && (
        <form
          id="desktop-text"
          className="terminal-paste mx-5 mb-4 shrink-0 phone:mx-3 phone:mb-[max(12px,env(safe-area-inset-bottom))] [&>label]:mb-1.5 [&>label]:text-xs [&_button]:min-h-[44px] [&_button]:shrink-0 [&_button]:text-xs [&_small]:text-xs [&_small]:text-muted-text phone:[&_textarea]:max-h-[100px] [&_.actions]:mt-2 [&_.actions]:justify-between [&_.actions]:gap-3 phone:[&_.actions]:flex-wrap phone:[&_.actions]:justify-end phone:[&_.actions_small]:basis-full"
          onSubmit={(event) => {
            event.preventDefault();
            if (!controlling || connection !== "connected") return;
            for (const keysym of keysymsFor(typedText)) key(keysym);
            setTypedText("");
            setTextOpen(false);
            rfb.current?.focus();
          }}
        >
          <label htmlFor="desktop-text-input">Type into the selected desktop field</label>
          <Textarea
            ref={textField}
            id="desktop-text-input"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={8192}
            rows={2}
            value={typedText}
            onChange={(event) => setTypedText(event.target.value)}
          />
          <div className="actions">
            <small>Select a field on the desktop first. Text is cleared after sending.</small>
            <Button type="submit" disabled={!controlling || !typedText}>
              Send text
            </Button>
          </div>
        </form>
      )}
      <p className="computer-footnote mx-6 mt-3 mb-4 shrink-0 text-xs text-muted-text phone:mx-3.5 phone:mb-[max(14px,env(safe-area-inset-bottom))] phone:leading-normal">
        The desktop and browser logins stay on the server when you close this panel.
      </p>
      {touchScreen && <ComputerHelp open={helpOpen} onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
