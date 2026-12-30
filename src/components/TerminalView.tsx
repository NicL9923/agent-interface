import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { request } from "../client-api";
import { computerSocketUrl } from "../lib/socket-url";
import { chunkInput, terminalOptions } from "../lib/terminal-input";
import { attachedMessage, terminalResumeUrl, type TerminalPosition } from "../lib/terminal-stream";
import { connectionFailure, useReconnecting } from "../app/use-reconnecting";
import { Icon } from "./Icon";
import { cn } from "../lib/utils";
import "@xterm/xterm/css/xterm.css";

const socketUrl = computerSocketUrl;

export function TerminalView({
  target,
  active,
  onReauthenticate,
  opening,
}: {
  target: string;
  active: boolean;
  onReauthenticate: () => void;
  opening?: { at: number; command?: string } | undefined;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const pasteField = useRef<HTMLTextAreaElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const fit = useRef<(() => void) | null>(null);
  const sessionId = useRef<string | undefined>(undefined);
  const [hasSession, setHasSession] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [ending, setEnding] = useState(false);
  const stopped = useRef(false);

  const send = useCallback((message: unknown) => {
    // Never queue input. Replaying shell commands after reconnection can execute them twice.
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  }, []);

  // The emulator outlives each connection, with its scrollback, and so does the place it reached in
  // the server's output: a reconnect asks for only what it missed.
  const position = useRef<TerminalPosition | null>(null);
  const shown = useRef(false);
  const fitting = useRef<{ fit(): void } | null>(null);
  useEffect(
    () => () => {
      terminal.current?.dispose();
      terminal.current = null;
      fitting.current = null;
    },
    [],
  );
  const { connection, setConnection, error, setError, reconnect, stop } = useReconnecting(
    async ({ signal, connected, retry, ended, reportError, onCleanup }) => {
      let client: WebSocket | undefined;
      let observer: ResizeObserver | undefined;
      let resize: (() => void) | undefined;
      onCleanup(() => {
        observer?.disconnect();
        if (resize) window.removeEventListener("resize", resize);
        socket.current = null;
        fit.current = null;
        client?.close();
        // The server-side tmux session intentionally continues after this attachment closes, and
        // the server keeps this attachment a little while for the reconnect.
      });
      stopped.current = false;
      const [{ Terminal: Emulator }, { FitAddon }, ticket] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        request("POST /computer/terminal", { body: {}, signal }),
      ]);
      if (signal.aborted || !surface.current) return;
      if (!ticket.sessionId) throw new Error("The terminal did not provide a shell session.");
      sessionId.current = ticket.sessionId;
      setHasSession(true);
      let emulator = terminal.current;
      if (!emulator) {
        emulator = new Emulator(terminalOptions);
        terminal.current = emulator;
        const addon = new FitAddon();
        emulator.loadAddon(addon);
        fitting.current = addon;
        emulator.open(surface.current);
        // xterm emits an entire paste at once. Keep each wire message bounded without queueing disconnected input.
        emulator.onData((data) => {
          for (const chunk of chunkInput(data)) send({ type: "input", data: chunk });
        });
      }
      resize = () => {
        if (!surface.current?.clientWidth || !surface.current.clientHeight) return;
        fitting.current?.fit();
        send({ type: "resize", columns: emulator.cols, rows: emulator.rows });
      };
      fit.current = resize;
      resize();
      client = new WebSocket(terminalResumeUrl(socketUrl(ticket.path), position.current));
      socket.current = client;
      client.addEventListener("open", () => {
        if (signal.aborted || stopped.current) return;
        connected();
        resize?.();
      });
      client.addEventListener("message", (event) => {
        if (signal.aborted || stopped.current) return;
        try {
          const parsed: unknown = JSON.parse(String(event.data));
          if (!parsed || typeof parsed !== "object") return;
          const message = parsed as Record<string, unknown>;
          const attached = attachedMessage(message);
          if (attached) {
            // A fresh attachment redraws the screen, and modes an earlier program left on must not
            // change what the next keys send.
            if (!attached.resumed && shown.current) emulator.reset();
            position.current = { stream: attached.stream, offset: attached.offset };
          } else if (message.type === "output" && typeof message.data === "string") {
            emulator.write(message.data);
            shown.current = true;
            if (position.current) position.current.offset += message.data.length;
          } else if (message.type === "error")
            reportError(
              typeof message.message === "string"
                ? message.message
                : "The shell reported an error.",
            );
          else if (message.type === "exit") {
            stopped.current = true;
            position.current = null;
            ended();
            client?.close();
          }
        } catch {
          reportError("The terminal returned an unreadable response.");
        }
      });
      client.addEventListener("close", () =>
        retry("Terminal disconnected. Reconnecting to your shell."),
      );
      client.addEventListener("error", () =>
        retry("Can't reach the terminal. Reconnecting to your shell."),
      );
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(resize);
        observer.observe(surface.current);
      }
      window.addEventListener("resize", resize);
    },
    {
      fallback: "Can't connect to the terminal. We'll keep trying.",
      onReauthenticate,
      canRetry: () => !stopped.current,
    },
  );

  useEffect(() => {
    if (active) fit.current?.();
  }, [active]);

  useEffect(() => {
    if (pasteOpen) pasteField.current?.focus();
  }, [pasteOpen]);

  const end = async () => {
    if (!sessionId.current || ending) return;
    setEnding(true);
    stopped.current = true;
    // The ended shell's output is no place to resume from.
    position.current = null;
    stop();
    socket.current?.close();
    try {
      await request("POST /computer/terminal/end", { body: { sessionId: sessionId.current } });
      stopped.current = true;
      socket.current?.close();
      setConnection("ended");
      setConfirmEnd(false);
      setError("");
    } catch (cause) {
      stopped.current = false;
      reconnect();
      setError(
        connectionFailure(
          cause,
          "Couldn't confirm whether your shell ended. Check the connection before trying again.",
        ),
      );
    } finally {
      setEnding(false);
    }
  };
  const connected = connection === "connected";
  // An assistant's suggested command waits beside the shell until the person pastes it. The persistent
  // shell may still be running a program waiting for one key, so text arriving on its own could answer
  // it. Pasting never runs the command: a command with a line break is never offered, and xterm uses
  // bracketed paste when the shell asked for it. Each card opening offers it once.
  const [dismissedOpeningAt, setDismissedOpeningAt] = useState<number | null>(null);
  const offered = useMemo(() => {
    const command = opening?.command;
    if (!opening || dismissedOpeningAt === opening.at) return null;
    if (typeof command !== "string" || command.length < 1 || command.length > 500) return null;
    for (let i = 0; i < command.length; i++) {
      const code = command.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return null;
    }
    return { at: opening.at, command };
  }, [opening, dismissedOpeningAt]);
  const pasteOffered = () => {
    if (!connected || !offered) return;
    terminal.current?.paste(offered.command);
    setDismissedOpeningAt(offered.at);
    terminal.current?.focus();
  };

  return (
    <div className="computer-view flex min-h-0 flex-1 flex-col">
      <div className="computer-toolbar flex shrink-0 items-center justify-between gap-4 px-6 py-[15px] phone:gap-2 phone:px-3.5 phone:py-3 [&>button]:min-h-[44px] [&>button]:shrink-0 [&>button]:text-[0.8125rem] phone:[&>button]:px-2.5 phone:[&>button]:text-xs">
        <div
          className="computer-ownership grid min-w-0 grid-cols-[8px_minmax(0,1fr)] items-center gap-x-[9px] gap-y-[5px] text-[0.8125rem] phone:text-xs [&>span:not(.computer-state-dot)]:col-start-2 [&>span:not(.computer-state-dot)]:text-xs [&>span:not(.computer-state-dot)]:text-muted-text [&>span:not(.computer-state-dot)]:[overflow-wrap:anywhere] [&_strong]:font-semibold [&_strong]:[overflow-wrap:anywhere]"
          role="status"
        >
          <span
            className={cn(
              "computer-state-dot h-[7px] w-[7px] rounded-full bg-muted-text",
              connected && "ready bg-brand",
            )}
          />
          <strong>
            {connection === "ended"
              ? "Shell ended"
              : connected
                ? "Your system terminal"
                : "Connecting to your terminal"}
          </strong>
          <span>{target}</span>
          {connection !== "ended" && (
            <span className="terminal-persistence">
              Closing this panel keeps your shell running.
            </span>
          )}
        </div>
        <Button
          disabled={!hasSession || connection === "ended" || ending}
          onClick={() => setConfirmEnd(true)}
        >
          End shell
        </Button>
      </div>
      {confirmEnd && (
        <div
          className="computer-end-confirmation flex shrink-0 flex-wrap items-center gap-2 bg-rail px-6 py-2.5 text-xs phone:px-3.5 phone:py-3 [&>span]:min-w-[180px] [&>span]:flex-1 phone:[&>span]:min-w-0 phone:[&>span]:basis-full [&_button]:min-h-[44px] [&_button]:text-xs phone:[&_button]:flex-1"
          role="alert"
        >
          <span>End this shell? Running commands will stop.</span>
          <Button disabled={ending} onClick={() => setConfirmEnd(false)}>
            Keep shell
          </Button>
          <Button disabled={ending} className="danger" onClick={() => void end()}>
            {ending ? "Ending…" : "End this shell"}
          </Button>
        </div>
      )}
      {error && (
        <p
          className="computer-notice m-0 shrink-0 bg-rail px-6 py-2.5 text-xs leading-normal text-attention [overflow-wrap:anywhere] phone:px-3.5"
          role="status"
        >
          {error}
        </p>
      )}
      <div className="computer-screen-wrap terminal-wrap relative mx-[18px] flex min-h-[100px] flex-1 overflow-hidden rounded-xl bg-[#151c18] pt-3 pr-2.5 pb-2 pl-3.5 [color-scheme:dark] phone:mx-2 phone:rounded-lg phone:pt-2.5 phone:pr-1.5 phone:pb-1.5 phone:pl-2">
        <div
          ref={surface}
          role="group"
          className="computer-terminal h-full min-h-0 w-full [&_.xterm]:h-full [&_.xterm-viewport]:bg-[#151c18]"
          aria-label="System terminal"
        />
        {connection !== "connected" && (
          <div
            className="computer-connection-overlay absolute inset-0 flex flex-col items-center justify-center gap-[15px] bg-[#151c18] p-6 text-center text-sm text-[#a6b4a7] [&_button]:border-[#3a483d] [&_button]:text-[#f1efdf] [&_button:hover]:bg-[#2a4435] [&_strong]:font-medium"
            role="status"
          >
            <Icon name="terminal" size={30} />
            <strong>
              {connection === "ended"
                ? "Your shell has ended"
                : connection === "failed"
                  ? "Terminal connection unavailable"
                  : connection === "reconnecting"
                    ? "Reconnecting terminal"
                    : "Opening your shell"}
            </strong>
            {(connection === "ended" || connection === "failed") && (
              <Button
                onClick={() => {
                  setConfirmEnd(false);
                  reconnect();
                }}
              >
                {connection === "ended" ? "Start terminal" : "Reconnect"}
              </Button>
            )}
          </div>
        )}
      </div>
      {offered && (
        <div
          className="terminal-offer mx-5 mt-3 grid shrink-0 gap-1.5 rounded-[10px] border border-line px-3 py-2.5 [&_button]:min-h-[44px] [&_button]:text-xs [&_code]:font-mono [&_code]:text-[0.8125rem] [&_code]:[overflow-wrap:anywhere] [&_small]:text-xs [&_small]:text-muted-text [&_.actions]:flex [&_.actions]:justify-end [&_.actions]:gap-2"
          role="group"
          aria-label="Assistant's command"
        >
          <code>{offered.command}</code>
          <small>
            Check the terminal is at a prompt first. Pasting doesn't run it; you press Enter.
          </small>
          <div className="actions">
            <Button onClick={() => setDismissedOpeningAt(offered.at)}>Dismiss</Button>
            <Button className="primary" disabled={!connected} onClick={pasteOffered}>
              Paste at prompt
            </Button>
          </div>
        </div>
      )}
      <div className="terminal-tools flex shrink-0 flex-wrap items-center gap-2 px-5 pt-3 pb-4 phone:gap-1.5 phone:px-3 phone:pt-2.5 phone:pb-[max(12px,env(safe-area-inset-bottom))] [&_button]:min-h-10 [&_button]:px-3 [&_button]:py-2 [&_button]:text-xs phone:[&_button]:min-h-[44px] [&_[aria-expanded='true']]:border-brand [&_[aria-expanded='true']]:bg-accent-soft [&_[aria-expanded='true']]:text-brand">
        <Button disabled={!connected} onClick={() => terminal.current?.focus()}>
          Keyboard
        </Button>
        <Button
          disabled={!connected}
          aria-label="Send Ctrl+C"
          onClick={() => send({ type: "input", data: "\u0003" })}
        >
          Ctrl+C
        </Button>
        <Button
          disabled={!connected}
          aria-expanded={pasteOpen}
          aria-controls="terminal-paste"
          onClick={() => setPasteOpen((value) => !value)}
        >
          Paste text
        </Button>
      </div>
      {pasteOpen && (
        <form
          id="terminal-paste"
          className="terminal-paste mx-5 mb-4 shrink-0 phone:mx-3 phone:mb-[max(12px,env(safe-area-inset-bottom))] [&>label]:mb-1.5 [&>label]:text-xs [&_button]:min-h-[44px] [&_button]:shrink-0 [&_button]:text-xs [&_small]:text-xs [&_small]:text-muted-text phone:[&_textarea]:max-h-[100px] [&_.actions]:mt-2 [&_.actions]:justify-between [&_.actions]:gap-3 phone:[&_.actions]:flex-wrap phone:[&_.actions]:justify-end phone:[&_.actions_small]:basis-full"
          onSubmit={(event) => {
            event.preventDefault();
            if (!connected || !pasteText) return;
            terminal.current?.paste(pasteText);
            setPasteText("");
            setPasteOpen(false);
            terminal.current?.focus();
          }}
        >
          <label htmlFor="terminal-paste-text">Paste into your terminal</label>
          <Textarea
            ref={pasteField}
            id="terminal-paste-text"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            rows={2}
            value={pasteText}
            onChange={(event) => setPasteText(event.target.value)}
          />
          <div className="actions">
            <small>Text is sent as typed. It is not saved in this browser.</small>
            <Button type="submit" disabled={!connected || !pasteText}>
              Send text
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
