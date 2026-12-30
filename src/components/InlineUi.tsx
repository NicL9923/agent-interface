import { useContext, useId, useInsertionEffect, useLayoutEffect, useRef, useState } from "react";
import { sanitizeInlineDraft, type InlineDocument } from "../shared/inline-ui";
import { TranscriptTools } from "../app/ReplyActions";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Icon } from "./Icon";

function InlineUiFrame({
  document,
  generation,
  fullscreen = false,
  onStateChange,
  onDraft,
}: {
  document: InlineDocument;
  generation: number;
  fullscreen?: boolean;
  onStateChange?: (state: "loading" | "ready" | "failed") => void;
  onDraft?: (text: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const frameKey = `${generation}\0${document.html}`;
  const [measured, setMeasured] = useState<{ key: string; height: number } | null>(null);
  const height = measured?.key === frameKey ? measured.height : 240;
  const callbacks = useRef({ onStateChange, onDraft });
  useInsertionEffect(() => {
    callbacks.current = { onStateChange, onDraft };
  });
  useLayoutEffect(() => {
    callbacks.current.onStateChange?.("loading");
    const send = (data: unknown) => frame.current?.contentWindow?.postMessage(data, "*");
    const theme = () => {
      const style = getComputedStyle(window.document.documentElement);
      const names = {
        "--background": "--surface",
        "--foreground": "--ink",
        "--muted-foreground": "--muted",
        "--card": "--raised",
        "--border": "--line",
        "--primary": "--accent",
        "--primary-foreground": "--surface",
      };
      send({
        type: "wildbots-theme",
        colorScheme: style.colorScheme,
        variables: {
          ...Object.fromEntries(
            Object.entries(names).map(([name, source]) => [
              name,
              style.getPropertyValue(source).trim(),
            ]),
          ),
          "--radius": "12px",
        },
      });
    };
    const timeout = window.setTimeout(() => callbacks.current.onStateChange?.("failed"), 10000);
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const message = data as Record<string, unknown>;
      if (message.type === "wildbots-ready") send({ type: "wildbots-init", html: document.html });
      if (message.type === "wildbots-loaded") {
        clearTimeout(timeout);
        callbacks.current.onStateChange?.("ready");
        theme();
      }
      if (
        !fullscreen &&
        message.type === "wildbots-size" &&
        typeof message.height === "number" &&
        Number.isFinite(message.height)
      )
        setMeasured({
          key: frameKey,
          height: Math.max(80, Math.min(1600, Math.ceil(message.height))),
        });
      if (message.type === "wildbots-draft") {
        const text = sanitizeInlineDraft(message.text);
        if (text) callbacks.current.onDraft?.(text);
      }
    };
    window.addEventListener("message", receive);
    const observer = new MutationObserver(theme);
    observer.observe(window.document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style", "class"],
    });
    const media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", theme);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      observer.disconnect();
      media.removeEventListener("change", theme);
    };
  }, [document.html, generation, fullscreen, frameKey]);
  return (
    <iframe
      key={frameKey}
      ref={frame}
      src="/inline-ui"
      title={document.title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
      className={
        fullscreen
          ? "block min-h-[70vh] w-full flex-1 border-0 bg-transparent"
          : "block w-full border-0 bg-transparent"
      }
      style={fullscreen ? undefined : { height }}
    />
  );
}

export function InlineUi({ document }: { document: InlineDocument }) {
  const tools = useContext(TranscriptTools);
  const dialogTitleId = useId();
  const view = useRef<HTMLDivElement>(null);
  // The code a person chose to run. Another document in the same place waits for its own tap.
  const [started, setStarted] = useState<string | null>(null);
  const running = started === document.html;
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [generation, setGeneration] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [copiedSource, setCopiedSource] = useState<"idle" | "copied" | "failed">("idle");
  const handleDraft = (text: string) => {
    setExpanded(false);
    tools?.draftUpdate?.(text, "Added to your message.");
  };
  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(document.html);
      setCopiedSource("copied");
      tools?.announce("Source copied.");
    } catch {
      setCopiedSource("failed");
    }
  };
  const run = () => {
    // The button goes away, so keyboard and screen reader focus moves to what replaces it.
    view.current?.focus();
    setExpanded(false);
    setStarted(document.html);
  };
  return (
    <div className="inline-ui my-4 min-w-0">
      <div ref={view} tabIndex={-1} role="group" aria-label={document.title}>
        {running ? (
          <>
            {state === "loading" && (
              <p className="muted" role="status">
                Loading interactive view…
              </p>
            )}
            {state === "failed" && (
              <p role="status">This view couldn't load. You can retry or inspect its source.</p>
            )}
            <InlineUiFrame
              document={document}
              generation={generation}
              onStateChange={setState}
              onDraft={handleDraft}
            />
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-line bg-raised p-3.5">
            <p className="m-0 min-w-0 flex-1 basis-48 text-sm">
              This interactive view runs code from the reply, which can reach the internet.
            </p>
            <Button className="primary shrink-0 coarse:min-h-[44px]" onClick={run}>
              Run view
            </Button>
          </div>
        )}
      </div>
      <div className="inline-ui-controls mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-text">
        <span>{document.title} · Generated view</span>
        {running && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="shrink-0 coarse:min-h-[44px]"
              onClick={() => setGeneration((value) => value + 1)}
            >
              {state === "failed" ? "Retry view" : "Reset view"}
            </button>
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-1 coarse:min-h-[44px]"
              onClick={() => setExpanded(true)}
              aria-label={`Expand ${document.title}`}
            >
              <Icon name="expand" size={14} /> Expand
            </button>
          </div>
        )}
      </div>
      <details className="mt-2 text-xs text-muted-text">
        <summary>View source</summary>
        <div className="mt-2 flex items-center justify-end gap-2">
          <Button
            type="button"
            className="inline-flex min-h-8 items-center gap-1.5 px-2.5 py-1 text-xs coarse:min-h-[44px]"
            onClick={() => void copySource()}
          >
            <Icon name={copiedSource === "copied" ? "check" : "copy"} size={14} />
            {copiedSource === "copied" ? "Copied" : "Copy source"}
          </Button>
        </div>
        {copiedSource === "failed" && (
          <p role="alert" className="form-error mt-1">
            This browser didn't allow copying. Select the source to copy it instead.
          </p>
        )}
        <pre
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
          tabIndex={0}
          className="mt-1.5 max-h-[360px] overflow-auto rounded-lg bg-rail p-3 whitespace-pre-wrap text-ink"
        >
          {document.html}
        </pre>
      </details>
      {running && expanded && (
        <Dialog
          open={expanded}
          className="inline-ui-dialog m-auto flex h-[min(88dvh,920px)] w-[min(1120px,calc(100vw-32px))] flex-col overflow-hidden rounded-[22px] border border-line bg-surface p-0 text-ink backdrop:bg-[#101a1480] backdrop:backdrop-blur-[3px]"
          aria-labelledby={dialogTitleId}
          onCancel={() => setExpanded(false)}
          onClose={() => setExpanded(false)}
        >
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3">
            <h2 id={dialogTitleId} className="m-0 truncate text-base font-semibold">
              {document.title}
            </h2>
            <Button
              type="button"
              className="inline-flex min-h-9 shrink-0 items-center gap-1.5 px-3 py-1.5 coarse:min-h-[44px]"
              aria-label="Close expanded view"
              onClick={() => setExpanded(false)}
            >
              <Icon name="close" size={16} /> Close
            </Button>
          </header>
          <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
            <InlineUiFrame
              document={document}
              generation={generation}
              fullscreen
              onDraft={handleDraft}
            />
          </div>
        </Dialog>
      )}
    </div>
  );
}
