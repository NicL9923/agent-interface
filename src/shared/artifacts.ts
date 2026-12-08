import type { EarlierFiles } from "./history.js";
import { continueOrigins, isConversationReply, messageOrigin } from "./message-origin.js";
import type { FileRef, Message, MessageOrigin } from "./types.js";
import { normalizeMime } from "./uploads.js";

/**
 * Which files a conversation holds and which reply each one came with. The Artifacts panel and the
 * file chips under replies both read this, so a chip always names a file the panel lists, with the
 * same source. iOS mirrors it in `Artifacts.list` and `Artifacts.replyFiles`; the shared vectors in
 * ios/AgentInterfaceTests/Vectors/reply-artifacts.json hold both to the same answers.
 */
export type ArtifactSource = "Generated" | "Shared" | "Artifact";
export type Artifact = { file: FileRef; source: ArtifactSource; messageId?: string };
export type FileKind = "image" | "text" | "document" | "audio" | "video" | "other";
const rasterTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
]);
const textTypes = new Set(["text/plain", "text/markdown", "text/csv", "application/json"]);
export const AUDIO_MIME_TYPES = [
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/webm",
  "audio/flac",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/mp3",
] as const;
const audioTypes = new Set<string>(AUDIO_MIME_TYPES);
const videoTypes = new Set(["video/mp4", "video/webm", "video/ogg", "video/quicktime"]);
/**
 * Exact MIME types safe to serve inline with `X-Content-Type-Options: nosniff`.
 * Explicitly excludes active document formats such as HTML, SVG, XML, and JavaScript.
 */
export const SAFE_INLINE_MIME_TYPES: ReadonlySet<string> = new Set([
  ...rasterTypes,
  ...textTypes,
  "application/pdf",
  ...audioTypes,
  ...videoTypes,
]);
/**
 * Extension-to-MIME map aligned with `src/server/mcp/artifact-tools.ts` and `ios/AgentInterface/Artifacts.swift`.
 * Code and plain config formats map to `text/plain` so both clients open their syntax-highlighted
 * text preview (which selects the language from the filename extension). Active formats such as
 * HTML and SVG keep their true MIME type so clients refuse inline preview and the file route
 * serves them as safe downloads (`application/octet-stream` + `attachment`).
 */
export const ARTIFACT_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  // Raster images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  // Active image/document formats (never previewed or served inline)
  svg: "image/svg+xml",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  plist: "application/xml",
  // Text, structured data, and source code
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  jsonc: "application/json",
  json5: "application/json",
  geojson: "application/json",
  txt: "text/plain",
  log: "text/plain",
  tsv: "text/plain",
  yml: "text/plain",
  yaml: "text/plain",
  toml: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  py: "text/plain",
  js: "text/plain",
  mjs: "text/plain",
  cjs: "text/plain",
  jsx: "text/plain",
  ts: "text/plain",
  mts: "text/plain",
  cts: "text/plain",
  tsx: "text/plain",
  swift: "text/plain",
  rs: "text/plain",
  go: "text/plain",
  java: "text/plain",
  kt: "text/plain",
  kts: "text/plain",
  rb: "text/plain",
  php: "text/plain",
  c: "text/plain",
  h: "text/plain",
  cpp: "text/plain",
  cc: "text/plain",
  cxx: "text/plain",
  hpp: "text/plain",
  css: "text/plain",
  scss: "text/plain",
  less: "text/plain",
  sql: "text/plain",
  diff: "text/plain",
  patch: "text/plain",
  ics: "text/plain",
  vcf: "text/plain",
  // Documents
  pdf: "application/pdf",
  rtf: "application/rtf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  // Audio
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  webm: "audio/webm",
  flac: "audio/flac",
  // Video
  mp4: "video/mp4",
  ogv: "video/ogg",
  mov: "video/quicktime",
  // Archives
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
};

export const ARTIFACT_LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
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
    if (Object.hasOwn(ARTIFACT_LANGUAGE_BY_EXTENSION, ext))
      return ARTIFACT_LANGUAGE_BY_EXTENSION[ext];
  }
  const mime = normalizeMime(file.mime);
  if (mime === "application/json") return "json";
  if (mime === "text/markdown") return "markdown";
  return undefined;
}

/** Whether a text artifact should offer a Markdown Preview / Source toggle. */
export function isMarkdownArtifact(file: Pick<FileRef, "name" | "mime">): boolean {
  const mime = normalizeMime(file.mime);
  return mime === "text/markdown" || /\.(?:md|markdown)$/i.test(file.name);
}

/** Exact types only: HTML is not text and SVG is not an image, so neither previews as one. */
export function fileKind(file: Pick<FileRef, "mime">): FileKind {
  const mime = normalizeMime(file.mime);
  if (rasterTypes.has(mime)) return "image";
  if (textTypes.has(mime)) return "text";
  if (mime === "application/pdf") return "document";
  if (audioTypes.has(mime)) return "audio";
  if (videoTypes.has(mime)) return "video";
  return "other";
}
export const fileTypeNames: Record<FileKind, string> = {
  image: "Image",
  text: "Text",
  document: "PDF",
  audio: "Audio",
  video: "Video",
  other: "File",
};
/** Chips under one reply; past this many the last chip opens the whole list. */
export const REPLY_CHIP_LIMIT = 4;

/** Every file in the conversation, earlier pages first, in conversation order. A person's file is Shared; the assistant's or a tool's is Generated. */
export function conversationArtifacts(
  messages: (Pick<Message, "role" | "files"> & { id?: string })[],
  earlier: EarlierFiles["messages"] = [],
  files: FileRef[] = [],
): Artifact[] {
  const byId = new Map<string, Artifact>();
  const messageRoles = new Map<string, string | undefined>();
  // Earlier files go first, keeping the list in conversation order.
  for (const message of earlier)
    for (const file of message.files || [])
      byId.set(file.id, { file, source: "Artifact", ...(message.id && { messageId: message.id }) });
  for (const file of files) if (!byId.has(file.id)) byId.set(file.id, { file, source: "Artifact" });
  for (const message of [...earlier, ...messages])
    for (const file of message.files || []) {
      const previous = byId.get(file.id);
      const source =
        message.role === "user" || previous?.source === "Shared"
          ? "Shared"
          : message.role === "assistant" || message.role === "tool"
            ? "Generated"
            : previous?.source || "Artifact";
      const prevRole = messageRoles.get(file.id);
      const visibleRole = message.role === "user" || message.role === "assistant";
      let messageId = previous?.messageId;
      if (message.id && (!messageId || (prevRole === "tool" && visibleRole))) {
        messageId = message.id;
        messageRoles.set(file.id, message.role);
      }
      byId.set(file.id, {
        file: { ...file, ...previous?.file },
        source,
        ...(messageId && { messageId }),
      });
    }
  return [...byId.values()];
}

/** A person's message or a scheduled prompt starts a turn; subagent and agent rows filed as user messages do not. */
const startsTurn = (message: Message) =>
  message.role === "user" &&
  [undefined, "human", "scheduled"].includes(messageOrigin(message)?.kind);

/**
 * The files each turn generated, keyed by the ID of the turn's last reply, where its chips go. A file
 * belongs to the turn it first appears in, and only Generated files count: a file the person shared
 * is theirs, even when the assistant hands it back. Files a reply row of the turn already shows as
 * its attachments are left out, so chips list only what the turn's work made out of sight. A turn with no reply yet has no chips. `earlier`
 * holds the file-bearing messages before `messages`, as the panel reads them.
 */
export function replyArtifacts(
  messages: Message[],
  artifacts: Artifact[],
  earlier: EarlierFiles["messages"] = [],
): Map<string, Artifact[]> {
  return finishReplyArtifacts(
    continueReplyArtifacts(startReplyArtifacts(artifacts, earlier), messages),
  );
}
/**
 * Where replyArtifacts stands part way through a conversation: the turns it closed, the open turn's
 * files, and the provenance the next message inherits. Continuing it with the messages after gives
 * what one call over all of them gives, as long as `listed` already holds every file they carry.
 */
export type ReplyArtifactsState = {
  listed: Map<string, Artifact>;
  seen: Set<string>;
  result: Map<string, Artifact[]>;
  files: Artifact[];
  shown: Set<string>;
  reply?: string;
  prompt?: MessageOrigin;
};
export function startReplyArtifacts(
  artifacts: Artifact[],
  earlier: EarlierFiles["messages"] = [],
): ReplyArtifactsState {
  // A file that first appeared before these messages belongs to that earlier turn.
  return {
    listed: new Map(artifacts.map((artifact) => [artifact.file.id, artifact])),
    seen: new Set(earlier.flatMap((message) => (message.files ?? []).map((file) => file.id))),
    result: new Map(),
    files: [],
    shown: new Set(),
  };
}
/** Reads `messages` after `state`, which it leaves as it was. */
export function continueReplyArtifacts(
  state: ReplyArtifactsState,
  messages: Message[],
): ReplyArtifactsState {
  const { listed } = state,
    seen = new Set(state.seen),
    result = new Map(state.result);
  let files = [...state.files],
    shown = new Set(state.shown),
    reply = state.reply;
  const close = () => {
    // A reply row shows its own files as attachments, so a chip would repeat them.
    const chips = files.filter((artifact) => !shown.has(artifact.file.id));
    if (reply && chips.length) result.set(reply, chips);
    files = [];
    shown = new Set();
    reply = undefined;
  };
  const read = continueOrigins(messages, state.prompt);
  for (const message of read.messages) {
    if (startsTurn(message)) close();
    for (const file of message.files || []) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      const artifact = listed.get(file.id);
      if (artifact?.source === "Generated") files.push(artifact);
    }
    if (isConversationReply(message)) {
      reply = message.id;
      for (const file of message.files || []) shown.add(file.id);
    }
  }
  return { listed, seen, result, files, shown, reply, prompt: read.prompt };
}
/** The chips, with the open turn closed. */
export function finishReplyArtifacts(state: ReplyArtifactsState): Map<string, Artifact[]> {
  const chips = state.files.filter((artifact) => !state.shown.has(artifact.file.id));
  if (!state.reply || !chips.length) return state.result;
  return new Map(state.result).set(state.reply, chips);
}

/**
 * The chips for a loaded window of a conversation, attributed exactly as the panel lists the same
 * files. A window that starts after the beginning needs the file-bearing messages before it
 * (`earlier`): until they are known it has no chips, since a file there may be the person's or an
 * earlier turn's.
 */
export function windowReplyArtifacts(
  window: { messages: Message[]; files: FileRef[]; earlier?: number; earlierFiles?: number },
  earlier?: EarlierFiles["messages"],
): Map<string, Artifact[]> {
  if (unknownEarlierFiles(window, earlier)) return new Map();
  const older = earlier ?? [];
  return replyArtifacts(
    window.messages,
    conversationArtifacts(window.messages, older, window.files),
    older,
  );
}
/** The window starts after the beginning and the file-bearing messages before it are not known yet. */
export const unknownEarlierFiles = (
  window: { earlier?: number; earlierFiles?: number },
  earlier?: EarlierFiles["messages"],
) => ((window.earlier ?? 0) > 0 || (window.earlierFiles ?? 0) > 0) && !earlier;
