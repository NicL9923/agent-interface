import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { useCallback, useEffect, useRef, useState } from "react";
import { pollWhileVisible, request } from "../client-api";
import type { ComputerStatus } from "../shared/computer";
import { ConfirmIdentity } from "./ConfirmIdentity";
import { DesktopView } from "./DesktopView";
import { Icon } from "./Icon";
import { TerminalView } from "./TerminalView";

type Tab = "desktop" | "terminal";
/** The status poll's interval while the computer answers, and its ceiling while it does not. */
const STATUS_POLL_MS = 3000;
const MAX_STATUS_BACKOFF_MS = 30_000;

export function ComputerPanel({
  open,
  onClose,
  initialTab = "desktop",
  take,
  terminal: opening,
}: {
  open: boolean;
  onClose: () => void;
  initialTab?: Tab;
  take?: number;
  /** An assistant's terminal card opened the shell. Each opening has its own `at`; its command waits for the person to paste it, and is never run. */
  terminal?: { at: number; command?: string };
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [desktopOpened, setDesktopOpened] = useState(initialTab === "desktop");
  const [terminalOpened, setTerminalOpened] = useState(initialTab === "terminal");
  // Chosen once, so an open shell is not replaced when its confirmation ages past two hours.
  const [terminalStep, setTerminalStep] = useState<"confirm" | "shell" | null>(null);
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [leaseBar, setLeaseBar] = useState<HTMLDivElement | null>(null);
  // This is an attachment identity, never an authorization token. It lasts only for this signed-in user.
  const viewerId = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let loading = false;
    // Consecutive failures stretch the poll, so an unreachable computer is asked less often, not every 3 seconds.
    let failed = 0,
      notBefore = 0;
    const refresh = async (force = false) => {
      if (loading || navigator.onLine === false) return;
      if (!force && Date.now() < notBefore) return;
      loading = true;
      try {
        const next = await request("GET /computer", { signal: controller.signal });
        if (controller.signal.aborted) return;
        failed = 0;
        notBefore = 0;
        setStatus(next);
        setStatusError("");
      } catch {
        if (!controller.signal.aborted) {
          notBefore = Date.now() + Math.min(STATUS_POLL_MS * 2 ** failed++, MAX_STATUS_BACKOFF_MS);
          setStatusError("Can't reach the shared computer. We'll keep trying.");
        }
      } finally {
        loading = false;
      }
    };
    void refresh(true);
    // Polls only while the page shows, and reads at once when it shows again.
    const stopPolling = pollWhileVisible(() => void refresh(), STATUS_POLL_MS);
    const wake = () => {
      if (document.visibilityState !== "hidden") void refresh(true);
    };
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    return () => {
      controller.abort();
      stopPolling();
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
    };
  }, [open]);

  // Take over from an assistant's request in the transcript always lands on the desktop.
  const [prevTake, setPrevTake] = useState<number | undefined>(undefined);
  if (take !== prevTake) {
    setPrevTake(take);
    if (take) {
      setTab("desktop");
      setDesktopOpened(true);
    }
  }

  // Open terminal on an assistant's card always lands on the Terminal tab, even when the panel was already open.
  const [prevOpening, setPrevOpening] = useState<typeof opening>(undefined);
  if (opening !== prevOpening) {
    setPrevOpening(opening);
    if (opening) {
      setTab("terminal");
      setTerminalOpened(true);
    }
  }

  const terminal = status?.terminal;
  if (terminalOpened && terminalStep === null && terminal?.available) {
    setTerminalStep(terminal.confirmationRequired ? "confirm" : "shell");
  }
  const confirmTerminal = useCallback(() => setTerminalStep("confirm"), []);

  const changeTab = (next: Tab) => {
    setTab(next);
    if (next === "terminal") setTerminalOpened(true);
    else setDesktopOpened(true);
  };

  return (
    <Dialog
      open={open}
      initialFocus='[role="tab"][aria-selected="true"]'
      fallbackFocus={() =>
        document.querySelector<HTMLElement>(".bot-rail:not([inert]) [aria-label='Settings']") ??
        document.querySelector<HTMLElement>("[aria-label='Back to assistants']")
      }
      className="computer-panel h-[min(840px,calc(100dvh-40px))] max-h-none w-[min(1180px,calc(100vw-40px))] max-w-none overflow-hidden rounded-[22px] border border-line bg-raised p-0 text-ink shadow-[0_24px_90px_#14201940] backdrop:bg-[#101a1480] backdrop:backdrop-blur-[3px] open:flex open:flex-col phone:inset-0 phone:m-0 phone:h-dvh phone:w-full phone:overflow-y-auto phone:rounded-none phone:border-0 [&_.icon-button]:min-h-[44px] [&_.icon-button]:min-w-[44px]"
      aria-labelledby="computer-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="flex shrink-0 items-start justify-between gap-4 px-[26px] pt-6 pb-[18px] phone:gap-2 phone:px-4 phone:pt-[max(16px,env(safe-area-inset-top))] phone:pb-3.5">
        <div className="min-w-0">
          <p className="eyebrow m-0">Shared workspace</p>
          <h2
            id="computer-title"
            className="mt-[3px] mb-[7px] text-[1.4375rem] phone:text-[1.3125rem]"
          >
            Computer
          </h2>
          <p className="computer-subtitle m-0 text-[0.8125rem] text-muted-text phone:text-xs phone:leading-normal">
            Shared desktop. Your persistent shell.
          </p>
        </div>
        <Button className="icon-button" aria-label="Close computer" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <div ref={setLeaseBar} className="shrink-0" />
      <div
        className="computer-tabs flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-5 phone:px-2.5"
        role="tablist"
        aria-label="Computer views"
      >
        {(["desktop", "terminal"] as const).map((value) => (
          <Button
            key={value}
            id={`computer-tab-${value}`}
            role="tab"
            className="flex min-h-12 items-center gap-2 rounded-none border-0 border-b-2 border-b-transparent px-3.5 py-3 text-[0.8125rem] aria-selected:border-b-brand aria-selected:text-brand"
            aria-selected={tab === value}
            aria-controls={`computer-${value}`}
            tabIndex={tab === value ? 0 : -1}
            onClick={() => changeTab(value)}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === "Home"
                  ? "desktop"
                  : event.key === "End"
                    ? "terminal"
                    : tab === "desktop"
                      ? "terminal"
                      : "desktop";
              changeTab(next);
              document.getElementById(`computer-tab-${next}`)?.focus();
            }}
          >
            <Icon name={value === "desktop" ? "computer" : "terminal"} size={18} />
            {value === "desktop" ? "Desktop" : "Terminal"}
          </Button>
        ))}
        <span className="computer-host ml-auto pl-3.5 text-right text-xs text-muted-text [overflow-wrap:anywhere] phone:max-w-[38%] phone:text-[0.6875rem]">
          {status?.label || "WildBots host"}
        </span>
      </div>
      {statusError && (
        <p
          role="status"
          className="computer-notice m-0 shrink-0 bg-rail px-6 py-2.5 text-xs leading-normal text-attention [overflow-wrap:anywhere] phone:px-3.5"
        >
          {statusError}
        </p>
      )}
      <section
        id="computer-desktop"
        role="tabpanel"
        className="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
        aria-labelledby="computer-tab-desktop"
        hidden={tab !== "desktop"}
      >
        {open && desktopOpened && status?.available ? (
          <DesktopView
            leaseBar={leaseBar}
            status={status}
            onStatus={setStatus}
            viewerIdRef={viewerId}
            take={take}
          />
        ) : (
          <Unavailable
            icon="computer"
            title={!status ? "Connecting to the computer" : "Desktop unavailable"}
            detail={
              status?.reason ||
              (!status
                ? "Checking the shared desktop on the server."
                : "The shared desktop needs to be started on the server.")
            }
          />
        )}
      </section>
      <section
        id="computer-terminal"
        role="tabpanel"
        className="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
        aria-labelledby="computer-tab-terminal"
        hidden={tab !== "terminal"}
      >
        {open && terminalOpened && terminal?.available && terminalStep === "confirm" ? (
          <ConfirmIdentity
            icon="terminal"
            detail="The terminal is a real shell on the WildBots host. Sign in again to open it. This lasts 2 hours."
            onConfirmed={() => setTerminalStep("shell")}
          />
        ) : open && terminalOpened && terminal?.available && terminalStep === "shell" ? (
          <TerminalView
            target={terminal.target}
            active={tab === "terminal"}
            onReauthenticate={confirmTerminal}
            opening={opening}
          />
        ) : (
          <Unavailable
            icon="terminal"
            title={
              !status || terminal?.available ? "Checking the terminal" : "Terminal unavailable"
            }
            detail={
              terminal?.reason ||
              (terminal?.available
                ? "Checking your access to the system terminal."
                : "The system terminal is not available on this host yet.")
            }
          />
        )}
      </section>
    </Dialog>
  );
}

function Unavailable({
  icon,
  title,
  detail,
}: {
  icon: "computer" | "terminal";
  title: string;
  detail: string;
}) {
  return (
    <div
      className="computer-unavailable m-auto max-w-[480px] px-6 py-9 text-center [overflow-wrap:anywhere]"
      role="status"
    >
      <span className="computer-empty-icon mb-2 inline-grid h-[70px] w-[70px] place-items-center rounded-[20px] bg-accent-soft text-brand">
        <Icon name={icon} size={34} />
      </span>
      <h3 className="mt-[18px] mb-2.5 text-xl font-semibold">{title}</h3>
      <p className="text-[0.8125rem] leading-[1.7] text-muted-text">{detail}</p>
    </div>
  );
}
