import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useResource } from "../app/use-resource";
import { useEarlierFiles } from "../app/use-earlier-files";
import type { EarlierFiles } from "../shared/history";
import {
  conversationArtifacts,
  fileKind,
  fileTypeNames as typeNames,
  replyArtifacts,
  type Artifact,
  type FileKind,
} from "../shared/artifacts";
import type { Bot, Conversation, FileRef } from "../shared/types";
import { Icon } from "./Icon";
import { MessageMarkdown, loadCodeHighlighter } from "./MessageMarkdown";
import { cn } from "../lib/utils";

const extensionLanguage: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  json: "json",
  jsonc: "json",
  json5: "json",
  py: "python",
  swift: "swift",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  rb: "ruby",
  php: "php",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  css: "css",
  scss: "css",
  less: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  sql: "sql",
  diff: "diff",
  patch: "diff",
  md: "markdown",
  markdown: "markdown",
};

/** Determines a highlight.js language from a file's extension or MIME type. */
export function artifactLanguage(file: Pick<FileRef, "name" | "mime">): string | undefined {
  const dot = file.name.lastIndexOf(".");
  if (dot > 0 && dot < file.name.length - 1) {
    const ext = file.name.slice(dot + 1).toLowerCase();
    if (Object.hasOwn(extensionLanguage, ext)) return extensionLanguage[ext];
  }
  const mime = file.mime.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "application/json") return "json";
  if (mime === "text/markdown") return "markdown";
  return undefined;
}

/** Whether a text artifact should offer a Markdown Preview / Source toggle. */
export function isMarkdownArtifact(file: Pick<FileRef, "name" | "mime">): boolean {
  const mime = file.mime.split(";", 1)[0]?.trim().toLowerCase();
  return mime === "text/markdown" || /\.(?:md|markdown)$/i.test(file.name);
}

const kinds: { value: FileKind | "all"; label: string }[] = [
  { value: "all", label: "All types" },
  { value: "image", label: "Images" },
  { value: "text", label: "Text" },
  { value: "document", label: "Documents" },
  { value: "audio", label: "Audio" },
  { value: "video", label: "Video" },
  { value: "other", label: "Other files" },
];
/** A conversation window, which may count files that only its earlier, unloaded messages carry. */
type ConversationWindow = Conversation & { earlierFiles?: number };
function artifactsFor(
  conversation?: ConversationWindow | null,
  earlier: EarlierFiles["messages"] = [],
): Artifact[] {
  return conversation
    ? conversationArtifacts(conversation.messages, earlier, conversation.files)
    : [];
}
/** Only the app's authenticated file route can load a preview automatically. */
function managedFileUrl(file: FileRef): string | undefined {
  const path = `/api/files/${encodeURIComponent(file.id)}`;
  try {
    const url = new URL(file.url || path, location.origin);
    return url.origin === location.origin &&
      url.pathname === path &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
      ? path
      : undefined;
  } catch {
    return undefined;
  }
}
function sourceUrl(file: FileRef): string | undefined {
  if (!file.url) return undefined;
  try {
    const url = new URL(file.url, location.origin);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
function fileSize(size?: number) {
  if (size === undefined || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtifactsButton({
  bot,
  conversation,
  unavailable = false,
  onJumpToMessage,
  onAttachToDraft,
}: {
  bot: Bot;
  conversation?: ConversationWindow | null;
  unavailable?: boolean;
  onJumpToMessage?: (messageId: string) => void;
  onAttachToDraft?: (file: FileRef) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = conversation?.botId === bot.id ? conversation : undefined;
  const count =
    conversationArtifacts(current?.messages ?? [], [], current?.files).length +
    (current?.earlierFiles ?? 0);
  return (
    <>
      <Button
        className="icon-button artifacts-button"
        aria-label={`Artifacts (${count})`}
        title="Browse artifacts"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="artifacts-button-icon">
          <Icon name="file" />
          {!!count && (
            <span
              className="artifacts-count text-[0.625rem] leading-[1.2] text-brand"
              aria-hidden="true"
            >
              {count}
            </span>
          )}
        </span>
        <span className="artifacts-button-label">Artifacts</span>
      </Button>
      {open && (
        <ArtifactsPanel
          bot={bot}
          conversation={conversation}
          unavailable={unavailable}
          onJumpToMessage={onJumpToMessage}
          onAttachToDraft={onAttachToDraft}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/**
 * The conversation's files in a dialog, opened from the assistant's details or from a reply's file
 * chips. `focus` selects one file when it opens, with no search or type filter hiding it.
 */
export function ArtifactsPanel({
  bot,
  conversation,
  unavailable = false,
  focus,
  onJumpToMessage,
  onAttachToDraft,
  onClose,
}: {
  bot: Pick<Bot, "id" | "name">;
  conversation?: ConversationWindow | null;
  unavailable?: boolean;
  focus?: string;
  onJumpToMessage?: (messageId: string) => void;
  onAttachToDraft?: (file: FileRef) => void;
  onClose: () => void;
}) {
  const current = conversation?.botId === bot.id ? conversation : undefined;
  // The history before the loaded window, read while the list is open, from the same cache the reply
  // chips use. Opening the list again retries a failed read.
  const earlier = useEarlierFiles(bot.id, current, true, true);
  const older = earlier.messages;
  const artifacts = useMemo(() => {
    const listed = artifactsFor(current, older);
    if (!current) return listed;
    // Map tool-only artifacts to their visible reply row when available, so Jump to message lands
    // directly on the conversation turn's reply.
    const chips = replyArtifacts(current.messages, listed, older ?? []);
    const replyByFile = new Map<string, string>();
    for (const [replyId, items] of chips) {
      for (const item of items) replyByFile.set(item.file.id, replyId);
    }
    const toolIds = new Set(
      current.messages.filter((message) => message.role === "tool").map((message) => message.id),
    );
    return listed.map((artifact) => {
      const replyId = replyByFile.get(artifact.file.id);
      if (replyId && (!artifact.messageId || toolIds.has(artifact.messageId))) {
        return { ...artifact, messageId: replyId };
      }
      return artifact;
    });
  }, [current, older]);
  return (
    <ArtifactsView
      bot={bot}
      artifacts={artifacts}
      reloading={!current}
      focus={focus}
      earlier={
        !earlier.needed
          ? undefined
          : earlier.loading
            ? "loading"
            : earlier.failed
              ? "failed"
              : undefined
      }
      unavailable={unavailable}
      onJumpToMessage={onJumpToMessage}
      onAttachToDraft={onAttachToDraft}
      onClose={onClose}
    />
  );
}

function ArtifactsView({
  bot,
  artifacts,
  reloading,
  earlier,
  unavailable,
  focus,
  onJumpToMessage,
  onAttachToDraft,
  onClose,
}: {
  bot: Pick<Bot, "id" | "name">;
  artifacts: Artifact[];
  reloading: boolean;
  earlier?: "loading" | "failed";
  unavailable: boolean;
  focus?: string;
  onJumpToMessage?: (messageId: string) => void;
  onAttachToDraft?: (file: FileRef) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<FileKind | "all">("all");
  const [selectedId, setSelectedId] = useState(focus ?? artifacts[0]?.file.id);
  const filtered = artifacts.filter(
    ({ file }) =>
      file.name.toLowerCase().includes(query.trim().toLowerCase()) &&
      (kind === "all" || fileKind(file) === kind),
  );
  // Polling can add/remove files. Keep a selection only while it is in the current results.
  const selected = filtered.find(({ file }) => file.id === selectedId) || filtered[0];
  // Opened from a chip, the chosen file's row takes focus, so the list starts where the reader was.
  const focused =
    focus && artifacts.some(({ file }) => file.id === focus)
      ? `[data-file-id="${CSS.escape(focus)}"]`
      : undefined;
  // The dialog focuses without scrolling, and on a phone the list shows only its first rows. The
  // dialog opens after its children's effects run, so the row is brought into view a frame later.
  const list = useRef<HTMLElement>(null);
  const scrolledFocus = useRef(false);
  useEffect(() => {
    if (!focused || scrolledFocus.current) return;
    scrolledFocus.current = true;
    const frame = requestAnimationFrame(() =>
      list.current?.querySelector<HTMLElement>(focused)?.scrollIntoView?.({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [focused]);
  return (
    <Dialog
      className="artifacts-dialog @container right-[max(32px,env(safe-area-inset-right))] left-[max(32px,env(safe-area-inset-left))] h-[min(760px,calc(100dvh-64px))] max-h-none w-[min(1100px,calc(100vw-max(32px,env(safe-area-inset-left))-max(32px,env(safe-area-inset-right))))] max-w-none overflow-hidden rounded-[18px] border border-line bg-surface p-0 text-ink open:flex open:flex-col phone:right-0 phone:left-0 phone:m-0 phone:h-dvh phone:max-h-dvh phone:w-full phone:rounded-none phone:border-0 phone:[padding-top:env(safe-area-inset-top)] phone:[padding-bottom:env(safe-area-inset-bottom)] [@media(max-height:520px)_and_(width>620px)]:top-[max(12px,env(safe-area-inset-top))] [@media(max-height:520px)_and_(width>620px)]:right-[max(12px,env(safe-area-inset-right))] [@media(max-height:520px)_and_(width>620px)]:bottom-[max(12px,env(safe-area-inset-bottom))] [@media(max-height:520px)_and_(width>620px)]:left-[max(12px,env(safe-area-inset-left))] [@media(max-height:520px)_and_(width>620px)]:h-[calc(100dvh-max(12px,env(safe-area-inset-top))-max(12px,env(safe-area-inset-bottom)))] [@media(max-height:520px)_and_(width>620px)]:w-[calc(100vw-max(12px,env(safe-area-inset-left))-max(12px,env(safe-area-inset-right)))]"
      aria-labelledby={titleId}
      initialFocus={focused}
      onCancel={onClose}
      onClose={onClose}
    >
      <header className="artifacts-header flex shrink-0 items-center justify-between gap-4 px-[26px] pt-[22px] pb-4 phone:[padding:18px_max(18px,env(safe-area-inset-right))_16px_max(18px,env(safe-area-inset-left))] [@media(max-height:520px)_and_(width>620px)]:px-[18px] [@media(max-height:520px)_and_(width>620px)]:py-3">
        <div className="min-w-0">
          <p className="eyebrow m-0 mb-1.5 [overflow-wrap:anywhere] [@media(max-height:520px)_and_(width>620px)]:hidden">
            {bot.name}
          </p>
          <h2 id={titleId} className="m-0 text-2xl">
            Artifacts{" "}
            <span className="ml-[5px] text-sm font-normal text-muted-text">{artifacts.length}</span>
          </h2>
        </div>
        <Button className="icon-button" aria-label="Close artifacts" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <div className="artifacts-toolbar grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(130px,200px)] gap-3.5 border-b border-line px-[26px] pb-5 phone:grid-cols-[minmax(0,1fr)_minmax(110px,0.65fr)] phone:gap-2.5 phone:pr-[max(18px,env(safe-area-inset-right))] phone:pb-4 phone:pl-[max(18px,env(safe-area-inset-left))] [@media(max-height:520px)_and_(width>620px)]:px-[18px] [@media(max-height:520px)_and_(width>620px)]:pb-3 @max-[24rem]:grid-cols-[minmax(0,1fr)] [&_input]:mt-1.5 [&_input]:w-full [&_input]:min-w-0 [&_label]:m-0 [&_label]:min-w-0 [&_label]:text-sm [&_select]:mt-1.5 [&_select]:w-full [&_select]:min-w-0">
        <label htmlFor={searchId}>
          Search files
          <Input
            id={searchId}
            type="search"
            value={query}
            placeholder="Find a filename"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label>
          File type
          <NativeSelect
            value={kind}
            onChange={(event) => setKind(event.target.value as FileKind | "all")}
          >
            {kinds.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </label>
      </div>
      {unavailable && (
        <p
          className="artifacts-notice m-0 shrink-0 border-b border-line px-[26px] py-3 text-sm leading-normal text-attention phone:py-2.5 phone:pr-[max(18px,env(safe-area-inset-right))] phone:pl-[max(18px,env(safe-area-inset-left))]"
          role="status"
        >
          {artifacts.length
            ? "The connection is unavailable. These are the last reported files; opening one may need a reconnect."
            : "Files are unavailable until your assistant reconnects."}
        </p>
      )}
      {earlier && (
        <p
          className="artifacts-notice m-0 shrink-0 border-b border-line px-[26px] py-3 text-sm leading-normal text-attention phone:py-2.5 phone:pr-[max(18px,env(safe-area-inset-right))] phone:pl-[max(18px,env(safe-area-inset-left))]"
          role="status"
        >
          {earlier === "loading"
            ? "Loading files from earlier in the conversation…"
            : "Files from earlier in the conversation could not be loaded. Close and reopen this list to try again."}
        </p>
      )}
      {reloading ? (
        <div
          className="artifacts-empty m-auto min-h-0 max-w-[460px] overflow-auto px-6 py-8 text-center"
          role="status"
        >
          Artifacts are unavailable while this conversation reloads.
        </div>
      ) : !artifacts.length ? (
        <div className="artifacts-empty m-auto min-h-0 max-w-[460px] overflow-auto px-6 py-8 text-center [&>.icon]:mx-auto [&>.icon]:mb-5 [&>.icon]:text-muted-text [&_h3]:m-0 [&_h3]:mb-3 [&_h3]:text-lg [&_p]:text-sm [&_p]:leading-[1.6] [&_p]:text-muted-text">
          <Icon name="file" size={36} />
          <h3>No artifacts yet</h3>
          <p>Generated outputs and files shared in this conversation will appear here.</p>
        </div>
      ) : !filtered.length ? (
        <div
          className="artifacts-empty m-auto min-h-0 max-w-[460px] overflow-auto px-6 py-8 text-center [&_h3]:m-0 [&_h3]:mb-3 [&_h3]:text-lg [&_p]:text-sm [&_p]:leading-[1.6] [&_p]:text-muted-text"
          role="status"
        >
          <h3>No matching files</h3>
          <p>Try another filename or file type.</p>
          <Button
            onClick={() => {
              setQuery("");
              setKind("all");
            }}
          >
            Clear filters
          </Button>
        </div>
      ) : (
        <div className="artifacts-browser grid min-h-0 flex-1 grid-cols-[minmax(220px,0.85fr)_minmax(0,1.5fr)] phone:grid-cols-[minmax(0,1fr)] phone:grid-rows-[minmax(0,1fr)_minmax(0,1.5fr)]">
          <nav
            className="artifacts-list overflow-auto border-r border-line p-3 phone:border-r-0 phone:border-b phone:p-2"
            aria-label="Conversation files"
            ref={list}
          >
            {filtered.map((artifact) => {
              const isSelected = selected?.file.id === artifact.file.id;
              return (
                <Button
                  key={artifact.file.id}
                  data-file-id={artifact.file.id}
                  className={cn(
                    "artifact-item flex min-h-16 w-full items-start gap-2.5 border-transparent p-3 text-left phone:min-h-[58px] phone:p-2.5 [&_.icon]:mt-0.5 [&_.icon]:text-muted-text",
                    isSelected && "selected border-accent-soft bg-accent-soft",
                  )}
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => setSelectedId(artifact.file.id)}
                >
                  <Icon name="file" size={19} />
                  <span className="min-w-0">
                    <strong className="block text-base leading-[1.45] font-medium [overflow-wrap:anywhere]">
                      {artifact.file.name}
                    </strong>
                    <small
                      className={cn(
                        "mt-[5px] block text-sm text-muted-text",
                        isSelected && "text-message-meta",
                      )}
                    >
                      {artifact.source}
                      {fileSize(artifact.file.size) && ` · ${fileSize(artifact.file.size)}`}
                    </small>
                  </span>
                </Button>
              );
            })}
          </nav>
          {selected && (
            <ArtifactDetail
              key={`${selected.file.id}:${selected.file.url}:${selected.file.mime}`}
              artifact={selected}
              onJumpToMessage={onJumpToMessage}
              onAttachToDraft={onAttachToDraft}
              onClose={onClose}
            />
          )}
        </div>
      )}
    </Dialog>
  );
}

function ArtifactDetail({
  artifact,
  onJumpToMessage,
  onAttachToDraft,
  onClose,
}: {
  artifact: Artifact;
  onJumpToMessage?: (messageId: string) => void;
  onAttachToDraft?: (file: FileRef) => void;
  onClose: () => void;
}) {
  const { file, source, messageId } = artifact;
  const url = managedFileUrl(file);
  const external = url ? undefined : sourceUrl(file);
  const linkClass =
    "inline-flex min-h-[44px] items-center gap-[7px] rounded-[10px] border border-line px-3 py-2.5 text-sm text-ink no-underline hover:bg-accent-soft";
  return (
    <section
      className="artifact-detail flex min-h-0 min-w-0 flex-col overflow-auto"
      aria-label={`Preview of ${file.name}`}
    >
      <header className="shrink-0 px-6 pt-[22px] pb-3 phone:pt-[18px] phone:pr-[max(18px,env(safe-area-inset-right))] phone:pb-2 phone:pl-[max(18px,env(safe-area-inset-left))]">
        <h3 className="m-0 text-base [overflow-wrap:anywhere]">{file.name}</h3>
        <p className="mt-2 mb-0 text-sm leading-normal text-muted-text [overflow-wrap:anywhere]">
          {source} · {typeNames[fileKind(file)]}
          {fileSize(file.size) && ` · ${fileSize(file.size)}`}
        </p>
      </header>
      <div className="artifact-preview flex min-h-[100px] flex-[1_0_auto] flex-col items-center justify-center gap-3 px-6 py-3 has-[.artifact-pdf-preview]:justify-start has-[.artifact-text-preview]:justify-start phone:pr-[max(18px,env(safe-area-inset-right))] phone:pl-[max(18px,env(safe-area-inset-left))] [&>audio]:w-full [&>audio]:max-w-[440px] [&>img]:block [&>img]:max-h-[360px] [&>img]:max-w-full [&>img]:rounded-lg [&>img]:object-contain phone:[&>img]:max-h-[240px] [&>video]:block [&>video]:max-h-[360px] [&>video]:max-w-full [&>video]:rounded-lg [&>video]:object-contain phone:[&>video]:max-h-[240px] [&_p]:text-sm [&_p]:leading-[1.6] [&_p]:text-muted-text [&_p]:[overflow-wrap:anywhere]">
        {!url ? (
          <p>
            {external
              ? "This file is hosted outside the app. Open its source to view it."
              : "This file has no supported download address."}
          </p>
        ) : (
          <FilePreview file={file} url={url} />
        )}
      </div>
      <div className="artifact-actions flex shrink-0 flex-wrap gap-2.5 px-6 pt-4 pb-[22px] phone:pt-3 phone:pr-[max(18px,env(safe-area-inset-right))] phone:pb-[18px] phone:pl-[max(18px,env(safe-area-inset-left))]">
        {messageId && onJumpToMessage && (
          <Button
            type="button"
            className={cn(linkClass, "artifact-jump-button bg-transparent")}
            onClick={() => {
              onJumpToMessage(messageId);
              onClose();
            }}
          >
            <Icon name="up" size={17} /> Jump to message
          </Button>
        )}
        {onAttachToDraft && (
          <Button
            type="button"
            className={cn(linkClass, "artifact-attach-button bg-transparent")}
            onClick={() => {
              onAttachToDraft(file);
              onClose();
            }}
          >
            <Icon name="attach" size={17} /> Attach to draft
          </Button>
        )}
        {url && (
          <>
            <a className={linkClass} href={url} download={file.name}>
              <Icon name="download" size={17} /> Download
            </a>
            <a className={linkClass} href={url} target="_blank" rel="noopener noreferrer">
              <Icon name="external" size={17} /> Open file
            </a>
          </>
        )}
        {external && (
          <a className={linkClass} href={external} target="_blank" rel="noopener noreferrer">
            <Icon name="external" size={17} /> Open source
          </a>
        )}
      </div>
    </section>
  );
}

function FilePreview({ file, url }: { file: FileRef; url: string }) {
  const kind = fileKind(file);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const retry = () => {
    setFailed(false);
    setLoading(true);
    setAttempt((value) => value + 1);
  };
  const loaded = () => setLoading(false);
  const error = () => {
    setLoading(false);
    setFailed(true);
  };
  if (kind === "text") return <TextPreview file={file} url={url} />;
  if (kind === "document")
    return (
      <div className="artifact-pdf-preview flex w-full flex-col gap-2 self-stretch">
        <iframe
          src={url}
          title={`Preview of ${file.name}`}
          className="h-[min(420px,52dvh)] w-full rounded-[10px] border border-line bg-raised"
        />
        <p className="m-0 text-xs text-muted-text">
          If the PDF does not display inline, use Open file or Download below.
        </p>
      </div>
    );
  if (kind === "other")
    return (
      <div className="artifact-placeholder max-w-[340px] text-center [&>.icon]:mx-auto [&>.icon]:mb-4 [&>.icon]:text-muted-text">
        <Icon name="file" size={48} />
        <p>A preview is not available for this file type. Download it to use it in another app.</p>
      </div>
    );
  return (
    <>
      {loading && (
        <p className="artifact-preview-status m-0 !text-sm" role="status">
          Loading preview…
        </p>
      )}
      {failed ? (
        <div className="artifact-preview-error w-full [&_p]:!text-danger" role="alert">
          <p>
            We couldn’t load this preview. The file may be unavailable or your connection may have
            changed.
          </p>
          <Button onClick={retry}>Retry preview</Button>
        </div>
      ) : kind === "image" ? (
        <img
          key={attempt}
          src={url}
          alt={file.name}
          decoding="async"
          onLoad={loaded}
          onError={error}
        />
      ) : kind === "audio" ? (
        <audio
          key={attempt}
          src={url}
          controls
          preload="metadata"
          onLoadedMetadata={loaded}
          onError={error}
          aria-label={file.name}
        />
      ) : (
        <video
          key={attempt}
          src={url}
          controls
          preload="metadata"
          playsInline
          onLoadedMetadata={loaded}
          onError={error}
          aria-label={file.name}
        />
      )}
    </>
  );
}

const textPreviewLimit = 256 * 1024;
type TextContent = { text: string; truncated: boolean };
/** Reads the start of a file as text, up to the preview limit, and gives up after 20 seconds. */
async function readTextPreview(url: string, signal: AbortSignal): Promise<TextContent> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    controller.abort();
  }, 20_000);
  signal.addEventListener("abort", stop);
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? "Sign in again to open this file."
          : response.status === 404
            ? "This file is no longer available. Reload the chat to open it again."
            : "This file could not be loaded. Try again when the connection is restored.",
      );
    const chunks: Uint8Array[] = [];
    let length = 0;
    let truncated = false;
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = textPreviewLimit - length;
        chunks.push(value.slice(0, remaining));
        length += Math.min(value.length, remaining);
        if (value.length > remaining || length === textPreviewLimit) {
          truncated = true;
          await reader.cancel();
          break;
        }
      }
    } else {
      const value = new TextEncoder().encode(await response.text());
      chunks.push(value.slice(0, textPreviewLimit));
      length = Math.min(value.length, textPreviewLimit);
      truncated = value.length > textPreviewLimit;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { text: new TextDecoder().decode(bytes), truncated };
  } catch (error) {
    throw late ? new Error("The preview took too long to load. Try again.") : error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
function TextPreview({ file, url }: { file: FileRef; url: string }) {
  const preview = useResource<TextContent>(url, {
    load: readTextPreview,
    errorMessage: (cause) =>
      cause instanceof Error ? cause.message : "The preview could not be loaded.",
  });
  const markdown = isMarkdownArtifact(file);
  const language = artifactLanguage(file);
  const [mode, setMode] = useState<"preview" | "source">(markdown ? "preview" : "source");
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const text = preview.data?.text ?? "";

  useEffect(() => () => clearTimeout(copyTimer.current), []);
  useEffect(() => {
    if (!preview.data || !language || !text || (markdown && mode === "preview")) {
      setHtml(null);
      return;
    }
    const controller = new AbortController();
    loadCodeHighlighter().then(
      (module) => {
        if (!controller.signal.aborted) setHtml(module.highlight(text, language));
      },
      () => {
        /* Plain text still reads fine. */
      },
    );
    return () => {
      controller.abort();
    };
  }, [preview.data, text, language, markdown, mode]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setCopyStatus("Contents copied.");
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyStatus("Couldn't copy. Select the text and copy it manually.");
    }
  }

  return preview.error ? (
    <div className="artifact-preview-error w-full [&_p]:!text-danger" role="alert">
      <p>{preview.error}</p>
      <Button onClick={() => void preview.reload()}>Retry preview</Button>
    </div>
  ) : !preview.data ? (
    <p role="status">Loading preview…</p>
  ) : (
    <div className="artifact-text-preview flex w-full flex-col gap-2 self-stretch">
      <div className="artifact-text-toolbar flex flex-wrap items-center justify-between gap-2">
        {markdown ? (
          <div
            className="artifact-mode-toggle inline-flex rounded-lg border border-line bg-rail p-0.5"
            role="group"
            aria-label="Markdown view mode"
          >
            <Button
              type="button"
              className={cn(
                "min-h-8 rounded-md border-0 px-3 py-1 text-xs",
                mode === "preview"
                  ? "bg-surface font-semibold text-ink shadow-xs"
                  : "bg-transparent text-muted-text",
              )}
              aria-pressed={mode === "preview"}
              onClick={() => setMode("preview")}
            >
              Preview
            </Button>
            <Button
              type="button"
              className={cn(
                "min-h-8 rounded-md border-0 px-3 py-1 text-xs",
                mode === "source"
                  ? "bg-surface font-semibold text-ink shadow-xs"
                  : "bg-transparent text-muted-text",
              )}
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              Source
            </Button>
          </div>
        ) : (
          <span className="text-xs text-muted-text">{language ? language : "Plain text"}</span>
        )}
        <div className="flex items-center gap-2">
          <span className="sr-only" role="status">
            {copyStatus}
          </span>
          <Button
            type="button"
            className="artifact-copy-button inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1 text-xs text-ink hover:bg-accent-soft"
            onClick={() => void copy()}
          >
            <Icon name={copied ? "check" : "copy"} size={14} />
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>
      {markdown && mode === "preview" ? (
        <div
          aria-label={`Rendered preview of ${file.name}`}
          className="artifact-markdown-preview max-h-[400px] overflow-auto rounded-[10px] border border-line bg-raised p-4 text-ink"
        >
          {text ? (
            <MessageMarkdown text={text} bubbles={false} />
          ) : (
            <p className="m-0 text-sm text-muted-text">This file is empty.</p>
          )}
        </div>
      ) : (
        <pre
          aria-label={`Contents of ${file.name}`}
          className="m-0 max-h-[400px] overflow-auto whitespace-pre-wrap rounded-[10px] bg-rail p-4 font-mono text-sm leading-[1.6] [overflow-wrap:anywhere]"
        >
          {!text ? (
            "This file is empty."
          ) : html ? (
            <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <code>{text}</code>
          )}
        </pre>
      )}
      {preview.data.truncated && (
        <p className="artifact-preview-status m-0 !text-sm">
          Showing the first 256 KB. Download the file to read the rest.
        </p>
      )}
    </div>
  );
}
