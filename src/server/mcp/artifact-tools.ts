import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ARTIFACT_MIME_BY_EXTENSION } from "../../shared/artifacts.js";
import { InvalidInput, NotFound } from "../../shared/errors.js";
import { validBotId, type FileRef } from "../../shared/types.js";
import {
  formatBytes,
  MAX_DOWNLOAD_BYTES,
  MAX_MIME_LENGTH,
  normalizeMime,
  validateDisplayFilename,
} from "../../shared/uploads.js";
import type { FileSigner } from "../file-signer.js";
import type {
  McpBotContext,
  McpToolDefinition,
  McpToolProvider,
  McpToolResult,
} from "./wildbots-mcp.js";

const MAX_INLINE_CONTENT_CHARS = 48_000;
const MAX_REDACT_TEXT_BYTES = 4 * 1024 * 1024;
const COPY_CHUNK_BYTES = 64 * 1024;
const SENSITIVE_SEGMENT = /(?:^|[^a-z])(?:credentials?|secrets?|tokens?|passwords?)(?:[^a-z]|$)/i;
const SAFE_DISK_EXTENSION = /^[a-z0-9]{1,10}$/;
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

export interface ArtifactMcpToolsOptions {
  /** Host-owned artifact directory. Keep it outside any bot's writable workspace. */
  outputDir: string;
  files: FileSigner;
  resolveWorkspaceDir: (botId: string) => string | Promise<string>;
  redactForBot?: (botId: string, text: string) => string;
  onArtifactCreated?: (event: { context: McpBotContext; file: FileRef }) => void;
  /** Coordinates in-flight artifact staging with bot deletion. */
  trackPreparation?: <T>(botId: string, work: () => Promise<T>) => Promise<T>;
  /** Test seam invoked right before opening a validated workspace path (for TOCTOU tests). */
  beforeOpen?: (resolvedPath: string) => void | Promise<void>;
  maxBytes?: number;
}

const definitions: readonly McpToolDefinition[] = [
  {
    name: "file_share",
    description:
      "Share a file with the user as a downloadable WildBots artifact. Provide either a workspace file 'path' (for any binary or large file you wrote in your workspace) or UTF-8 text 'content' together with 'name'. Returns a signed file reference with a '/api/files/...' url you can link in Markdown, and adds the file to the conversation's Outputs panel and reply chips.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1,
          maxLength: 1024,
          description:
            "Path to a regular file inside your current workspace directory (relative path like 'report.pdf' or absolute path inside your workspace). Symlinks outside the workspace and hidden or secret-named files are refused.",
        },
        content: {
          type: "string",
          maxLength: MAX_INLINE_CONTENT_CHARS,
          description:
            "UTF-8 text content to save and share directly (up to 48,000 characters; requires 'name'). For larger or binary files, write the file in your workspace and pass 'path' instead.",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 255,
          description:
            "Display filename including extension (for example 'budget-summary.md' or 'chart.png'). Required when passing 'content'; optional override when passing 'path'.",
        },
        mime: {
          type: "string",
          minLength: 3,
          maxLength: MAX_MIME_LENGTH,
          description:
            "Optional MIME type override (for example 'text/markdown' or 'application/pdf'). Usually inferred from the filename extension.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
];

function extractExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot >= filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}

export function inferArtifactMime(filename: string): string {
  const ext = extractExtension(filename);
  return (ext && ARTIFACT_MIME_BY_EXTENSION[ext]) || "application/octet-stream";
}

function diskExtension(filename: string): string {
  const ext = extractExtension(filename);
  return SAFE_DISK_EXTENSION.test(ext) ? ext : "bin";
}

function validateDisplayName(raw: unknown): string {
  if (typeof raw !== "string") throw new InvalidInput("Provide a valid filename.");
  const checked = validateDisplayFilename(raw);
  if (!checked.ok) throw new InvalidInput(checked.error);
  return checked.name;
}

function validateMime(raw: unknown, fallbackName: string): string {
  if (raw === undefined) return inferArtifactMime(fallbackName);
  const expected = `Provide a valid MIME type such as text/markdown, at most ${MAX_MIME_LENGTH} characters.`;
  if (typeof raw !== "string") throw new InvalidInput(expected);
  const normalized = normalizeMime(raw);
  if (!normalized || normalized.length > MAX_MIME_LENGTH || !MIME_TYPE_PATTERN.test(normalized)) {
    throw new InvalidInput(expected);
  }
  return normalized;
}

function isWithinRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function hasDisallowedSegment(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return true;
  const segments = rel.split(sep).filter(Boolean);
  return segments.some((segment) => segment.startsWith(".") || SENSITIVE_SEGMENT.test(segment));
}

async function ensureArtifactBotDir(outputDir: string, botId: string): Promise<string> {
  if (!validBotId(botId)) throw new Error("Invalid assistant ID.");
  const rootDir = resolve(outputDir);
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  if (!(await lstat(rootDir)).isDirectory()) throw new Error("Invalid artifact output directory.");
  const destination = join(await realpath(rootDir), botId);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  if (!(await lstat(destination)).isDirectory())
    throw new Error("Invalid artifact output directory.");
  return realpath(destination);
}

function textResult(value: Record<string, unknown>): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

export function createArtifactMcpTools({
  outputDir,
  files,
  resolveWorkspaceDir,
  redactForBot,
  onArtifactCreated,
  trackPreparation = (_botId, work) => work(),
  beforeOpen,
  maxBytes = MAX_DOWNLOAD_BYTES,
}: ArtifactMcpToolsOptions): McpToolProvider {
  async function stageFromContent(
    ctx: McpBotContext,
    content: string,
    rawName: unknown,
    rawMime: unknown,
    signal: AbortSignal,
  ): Promise<FileRef> {
    if (content.length > MAX_INLINE_CONTENT_CHARS) {
      throw new InvalidInput(
        `Inline content exceeds ${MAX_INLINE_CONTENT_CHARS} characters. Write the file inside your workspace directory and call file_share with its path instead.`,
      );
    }
    const name = validateDisplayName(rawName);
    const mime = validateMime(rawMime, name);
    const body = Buffer.from(redactForBot ? redactForBot(ctx.botId, content) : content, "utf8");
    if (body.length > maxBytes) {
      throw new InvalidInput(
        `${name} exceeds the ${formatBytes(maxBytes)} shared file size limit.`,
      );
    }
    signal.throwIfAborted();
    const directory = await ensureArtifactBotDir(outputDir, ctx.botId);
    const stagedPath = join(directory, `${randomUUID()}.${diskExtension(name)}`);
    const handle = await open(stagedPath, "wx", 0o600);
    try {
      await handle.writeFile(body);
      await handle.close();
      signal.throwIfAborted();
      const file: FileRef = {
        ...files.signFile({
          path: stagedPath,
          name,
          mime,
          botId: ctx.botId,
          kind: "artifact",
          version: 1,
        }),
        size: body.length,
      };
      onArtifactCreated?.({ context: ctx, file });
      return file;
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(stagedPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function stageFromWorkspacePath(
    ctx: McpBotContext,
    rawPath: string,
    rawName: unknown,
    rawMime: unknown,
    signal: AbortSignal,
  ): Promise<FileRef> {
    const trimmedPath = rawPath.trim();
    if (!trimmedPath || trimmedPath.length > 1024 || trimmedPath.includes("\0")) {
      throw new InvalidInput("Provide a valid workspace file path.");
    }
    signal.throwIfAborted();
    const workspaceDir = await resolveWorkspaceDir(ctx.botId);
    const workspaceReal = await realpath(workspaceDir);
    const candidate = isAbsolute(trimmedPath)
      ? resolve(trimmedPath)
      : resolve(workspaceReal, trimmedPath);
    if (!isWithinRoot(workspaceReal, candidate)) {
      throw new InvalidInput(
        "Only regular files inside your workspace directory can be shared. Save the file in your current working directory first, then call file_share with its relative path.",
      );
    }
    if (hasDisallowedSegment(workspaceReal, candidate)) {
      throw new InvalidInput("Hidden files and secret-named paths cannot be shared.");
    }
    let sourceReal: string;
    try {
      sourceReal = await realpath(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new NotFound("File not found in your workspace directory.");
      }
      if (code === "EACCES") {
        throw new InvalidInput(
          "Could not read that file from your workspace directory (permission denied).",
        );
      }
      throw error;
    }
    if (!isWithinRoot(workspaceReal, sourceReal)) {
      throw new InvalidInput(
        "Only regular files inside your workspace directory can be shared. Save the file in your current working directory first, then call file_share with its relative path.",
      );
    }
    if (hasDisallowedSegment(workspaceReal, sourceReal)) {
      throw new InvalidInput("Hidden files and secret-named paths cannot be shared.");
    }

    const name = validateDisplayName(rawName === undefined ? basename(sourceReal) : rawName);
    const mime = validateMime(rawMime, name);

    if (beforeOpen) await beforeOpen(sourceReal);

    let sourceHandle;
    try {
      sourceHandle = await open(
        sourceReal,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new NotFound("File not found in your workspace directory.");
      }
      if (code === "ELOOP") {
        throw new InvalidInput("Only regular files inside your workspace directory can be shared.");
      }
      if (code === "EACCES") {
        throw new InvalidInput(
          "Could not read that file from your workspace directory (permission denied).",
        );
      }
      throw error;
    }

    let stagedPath: string | undefined;
    let destHandle;
    try {
      // Re-verify the actually opened file descriptor so a parent-directory symlink swap between
      // realpath() and open() can never read files outside this bot's workspace.
      if (process.platform === "linux") {
        let openedReal: string;
        try {
          openedReal = await realpath(`/proc/self/fd/${sourceHandle.fd}`);
        } catch {
          throw new InvalidInput(
            "Only regular files inside your workspace directory can be shared.",
          );
        }
        if (!isWithinRoot(workspaceReal, openedReal)) {
          throw new InvalidInput(
            "Only regular files inside your workspace directory can be shared. Save the file in your current working directory first, then call file_share with its relative path.",
          );
        }
        if (hasDisallowedSegment(workspaceReal, openedReal)) {
          throw new InvalidInput("Hidden files and secret-named paths cannot be shared.");
        }
      }
      const stat = await sourceHandle.stat();
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new InvalidInput("Only regular files inside your workspace directory can be shared.");
      }
      if (stat.size > maxBytes) {
        throw new InvalidInput(
          `${name} is larger than ${formatBytes(maxBytes)}, the maximum shared file size.`,
        );
      }
      signal.throwIfAborted();
      const directory = await ensureArtifactBotDir(outputDir, ctx.botId);
      stagedPath = join(directory, `${randomUUID()}.${diskExtension(name)}`);
      destHandle = await open(stagedPath, "wx", 0o600);

      let writtenBytes = 0;
      if (redactForBot && stat.size <= MAX_REDACT_TEXT_BYTES) {
        // Decide text vs binary from the actual bytes (no NUL bytes anywhere in the file), so
        // overriding `mime` or `name` cannot skip secret redaction while binary formats stay intact.
        const raw = await sourceHandle.readFile();
        if (raw.length > maxBytes) {
          throw new InvalidInput(
            `${name} is larger than ${formatBytes(maxBytes)}, the maximum shared file size.`,
          );
        }
        const payload = raw.includes(0)
          ? raw
          : Buffer.from(redactForBot(ctx.botId, raw.toString("utf8")), "utf8");
        if (payload.length > maxBytes) {
          throw new InvalidInput(
            `${name} is larger than ${formatBytes(maxBytes)}, the maximum shared file size.`,
          );
        }
        await destHandle.writeFile(payload);
        writtenBytes = payload.length;
      } else {
        const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
        for (;;) {
          signal.throwIfAborted();
          const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.length, null);
          if (bytesRead === 0) break;
          writtenBytes += bytesRead;
          if (writtenBytes > maxBytes) {
            throw new InvalidInput(
              `${name} is larger than ${formatBytes(maxBytes)}, the maximum shared file size.`,
            );
          }
          let offset = 0;
          while (offset < bytesRead) {
            const { bytesWritten } = await destHandle.write(chunk, offset, bytesRead - offset);
            if (bytesWritten <= 0) throw new Error("Failed to write artifact file.");
            offset += bytesWritten;
          }
        }
      }
      await destHandle.close();
      destHandle = undefined;
      await sourceHandle.close();
      sourceHandle = undefined;
      signal.throwIfAborted();
      const file: FileRef = {
        ...files.signFile({
          path: stagedPath,
          name,
          mime,
          botId: ctx.botId,
          kind: "artifact",
          version: 1,
        }),
        size: writtenBytes,
      };
      onArtifactCreated?.({ context: ctx, file });
      return file;
    } catch (error) {
      await destHandle?.close().catch(() => undefined);
      await sourceHandle?.close().catch(() => undefined);
      if (stagedPath) await rm(stagedPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  return {
    listTools: () => definitions,
    async callTool(ctx, name, args, signal) {
      if (name !== "file_share") {
        return { content: [{ type: "text", text: "Unknown artifact tool." }], isError: true };
      }
      const hasPath = args.path !== undefined;
      const hasContent = args.content !== undefined;
      if (hasPath === hasContent) {
        throw new InvalidInput(
          "Provide either 'path' (a workspace file) or 'content' (UTF-8 text with 'name'), not both.",
        );
      }
      if (hasPath) {
        if (typeof args.path !== "string") {
          throw new InvalidInput("Provide a valid workspace file path.");
        }
        const rawPath = args.path;
        const file = await trackPreparation(ctx.botId, () =>
          stageFromWorkspacePath(ctx, rawPath, args.name, args.mime, signal),
        );
        return textResult({ file });
      }
      if (typeof args.content !== "string") {
        throw new InvalidInput("Provide UTF-8 text for 'content'.");
      }
      if (args.name === undefined) {
        throw new InvalidInput("Provide 'name' (including file extension) when sharing 'content'.");
      }
      const rawContent = args.content;
      const file = await trackPreparation(ctx.botId, () =>
        stageFromContent(ctx, rawContent, args.name, args.mime, signal),
      );
      return textResult({ file });
    },
  };
}
