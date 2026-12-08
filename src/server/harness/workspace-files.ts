import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import {
  InvalidInput,
  NotFound,
  assistantNotFoundMessage,
  fileNotFoundMessage,
} from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type { FileRef } from "../../shared/types.js";
import {
  MAX_ATTACHMENTS,
  MAX_UPLOAD_BYTES,
  normalizeMime,
  UPLOAD_MIME_TYPES,
  validateDisplayFilename,
} from "../../shared/uploads.js";
import type { FileSigner, RegisteredFile } from "../file-signer.js";
import { httpError } from "../http-error.js";
import type { HarnessTurnInput } from "./driver.js";
import { otherHarnessUser } from "./process-spawn.js";

const runFile = promisify(execFile);

const missingBot = () => new NotFound(assistantNotFoundMessage, "assistant_not_found");
const missingFile = () => new NotFound(fileNotFoundMessage, "file_not_found");

const extensions: Record<(typeof UPLOAD_MIME_TYPES)[number], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "text/plain": "txt",
};

const attachmentName =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif|pdf|txt)$/;
const artifactName =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/;

export function ensureWorkspaceDirectory(path: string, mode = 0o700) {
  try {
    mkdirSync(path, { mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new Error("Invalid harness workspace directory.");
  return stat;
}

export async function allowUserAcl(path: string, user: string, permissions: string) {
  // The server owns the directory or file. Grant only this Unix account access, without
  // exposing uploads or workspaces to the other bot accounts.
  await runFile("/usr/bin/setfacl", ["-m", `u:${user}:${permissions}`, "--", path], {
    env: { PATH: "/usr/bin:/bin" },
  });
}

/** Node's and Bun's file handles keep the checked inode open even if the pathname changes. */
async function openRegular(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (stat.isFile() && stat.nlink === 1) return { file, stat };
    } catch (error) {
      await file.close();
      throw error;
    }
    await file.close();
  } catch (error) {
    if (
      !["ENOENT", "ENOTDIR", "ELOOP", "EACCES"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  }
  throw missingFile();
}

export interface WorkspaceFileStoreOptions {
  workspaceRoot: string;
  files: FileSigner;
  grantAcl?: (path: string, user: string, permissions: string) => Promise<void>;
  getBot: (id: string) => ManagedBotRecord | undefined;
  requireBot: (id: string) => ManagedBotRecord;
  effectiveOsUserFor: (bot: Pick<ManagedBotRecord, "ownerOsUser" | "shared">) => string | undefined;
  isDeleting: (botId: string) => boolean;
  isClosed: () => boolean;
  assertOpen: () => void;
  trackPreparation: <T>(botId: string, work: Promise<T>) => Promise<T>;
}

export function createWorkspaceFileStore({
  workspaceRoot,
  files,
  grantAcl = allowUserAcl,
  getBot,
  requireBot,
  effectiveOsUserFor,
  isDeleting,
  isClosed,
  assertOpen,
  trackPreparation,
}: WorkspaceFileStoreOptions) {
  const root = resolve(workspaceRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const workspace = realpathSync(root);
  const workspaces = join(workspace, "workspaces");
  const uploads = join(workspace, "uploads");
  const artifacts = join(workspace, "artifacts");
  // Isolated CLI sign-ins, one private directory per provider account, never inside a workspace.
  const authRoot = join(workspace, "auth");
  ensureWorkspaceDirectory(workspaces);
  ensureWorkspaceDirectory(uploads);
  ensureWorkspaceDirectory(artifacts);
  ensureWorkspaceDirectory(authRoot);

  const grantedCwdAcls = new Map<string, string>();
  const botCwdAclKeys = new Map<string, Set<string>>();

  const attachmentDirectory = (bot: Pick<ManagedBotRecord, "id">) => join(uploads, bot.id);
  const artifactDirectory = (bot: Pick<ManagedBotRecord, "id">) => join(artifacts, bot.id);

  function ownsFile(file: RegisteredFile, bot: ManagedBotRecord): boolean {
    if (file.botId !== bot.id) return false;
    const base = basename(file.path);
    if (file.kind === "upload")
      return attachmentName.test(base) && dirname(file.path) === attachmentDirectory(bot);
    if (file.kind === "artifact") {
      if (!artifactName.test(base)) return false;
      const dir = dirname(file.path);
      return dir === artifacts || dir === artifactDirectory(bot);
    }
    return false;
  }

  function verifiedFile(id: string, bot?: ManagedBotRecord) {
    const file = files.fileValue(id);
    const owner = bot ?? getBot(file.botId);
    if (!owner || !ownsFile(file, owner)) throw missingFile();
    return file;
  }

  function normalizedFiles(bot: ManagedBotRecord, supplied: FileRef[]) {
    if (supplied.length > MAX_ATTACHMENTS) throw new InvalidInput("Too many message attachments.");
    return supplied.map(({ id }) => {
      const { path, name, mime } = verifiedFile(id, bot);
      let stat;
      try {
        stat = lstatSync(path);
      } catch (error) {
        if (
          ["ENOENT", "ENOTDIR", "ELOOP", "EACCES"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw missingFile();
        throw error;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw missingFile();
      if (stat.size > MAX_UPLOAD_BYTES)
        throw new InvalidInput("Attachment is too large.", "file_too_large");
      return { id, name, mime, url: `/api/files/${encodeURIComponent(id)}` };
    });
  }

  async function grantTraversal(path: string, user: string, parent: string) {
    await grantAcl(workspace, user, "--x");
    await grantAcl(parent, user, "--x");
    await grantAcl(path, user, "--x");
  }

  async function cwdFor(bot: ManagedBotRecord) {
    // A changed Unix account gets its own workspace. It cannot inherit the previous owner's files.
    const parent = join(workspaces, bot.id);
    const parentStat = ensureWorkspaceDirectory(parent);
    const effectiveUser = effectiveOsUserFor(bot);
    const cwd = join(parent, effectiveUser ? `owner-${effectiveUser}` : "server");
    const cwdStat = ensureWorkspaceDirectory(cwd);
    const user = otherHarnessUser(effectiveUser);
    if (user) {
      const slot = `${cwd}\0${user}`;
      const fingerprint = `${parentStat.dev}:${parentStat.ino}\0${cwdStat.dev}:${cwdStat.ino}`;
      if (grantedCwdAcls.get(slot) !== fingerprint) {
        await grantTraversal(parent, user, workspaces);
        await grantAcl(cwd, user, "rwx");
        if (!isDeleting(bot.id) && !isClosed()) {
          grantedCwdAcls.set(slot, fingerprint);
          const keys = botCwdAclKeys.get(bot.id) ?? new Set<string>();
          keys.add(slot);
          botCwdAclKeys.set(bot.id, keys);
        }
      }
    }
    return cwd;
  }

  async function openAttachment(path: string, rootDir = uploads) {
    // Unlike a workspace, an attachment or artifact directory is never writable by the harness.
    const parent = dirname(path);
    const dirs = parent === rootDir ? [rootDir] : [rootDir, parent];
    for (const dir of dirs) {
      if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) throw missingFile();
    }
    return openRegular(path);
  }

  async function driverInput(
    bot: ManagedBotRecord,
    input: {
      text: string;
      files: FileRef[];
      senderName: string;
    },
    runId: string,
  ): Promise<HarnessTurnInput> {
    const user = otherHarnessUser(effectiveOsUserFor(bot));
    const attachments = await Promise.all(
      input.files.map(async ({ id }) => {
        const { path, name, mime, kind } = verifiedFile(id, bot);
        const rootDir = kind === "artifact" ? artifacts : uploads;
        const { file, stat } = await openAttachment(path, rootDir);
        await file.close();
        if (stat.size > MAX_UPLOAD_BYTES)
          throw new InvalidInput("Attachment is too large.", "file_too_large");
        if (user) {
          const parent = dirname(path);
          if (parent === rootDir) {
            await grantAcl(workspace, user, "--x");
            await grantAcl(rootDir, user, "--x");
          } else {
            await grantTraversal(parent, user, rootDir);
          }
          await grantAcl(path, user, "r--");
        }
        return { id, path, name, mime };
      }),
    );
    return { turnId: runId, text: input.text, attachments, senderName: input.senderName };
  }

  async function upload(
    botId: string,
    { name, mime, data }: { name: string; mime: string; data: Buffer },
  ) {
    assertOpen();
    const bot = requireBot(botId);
    const checkedName = validateDisplayFilename(name);
    if (!checkedName.ok) throw new InvalidInput("Invalid attachment name.");
    const normalizedMime = normalizeMime(mime);
    if (!Object.hasOwn(extensions, normalizedMime))
      throw new InvalidInput("Unsupported attachment type.");
    if (data.length > MAX_UPLOAD_BYTES)
      throw new InvalidInput("Attachment is too large.", "file_too_large");
    return trackPreparation(
      botId,
      (async () => {
        const parent = attachmentDirectory(bot);
        ensureWorkspaceDirectory(parent);
        const path = join(
          parent,
          `${randomUUID()}.${extensions[normalizedMime as keyof typeof extensions]}`,
        );
        const file = await open(path, "wx", 0o600);
        try {
          await file.writeFile(data);
        } catch (error) {
          await rm(path, { force: true });
          throw error;
        } finally {
          await file.close();
        }
        if (!getBot(botId)) throw missingBot();
        return {
          ...files.signFile({
            path,
            name: checkedName.name,
            mime: normalizedMime,
            botId,
            kind: "upload",
            version: 1,
          }),
          size: data.length,
        };
      })(),
    );
  }

  function fileBotId(id: string) {
    try {
      return verifiedFile(id).botId;
    } catch (error) {
      if (error instanceof NotFound) return undefined;
      throw error;
    }
  }

  async function download(id: string, maxBytes: number, botId?: string) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw new InvalidInput("Invalid download size limit.");
    const owner = botId === undefined ? undefined : getBot(botId);
    if (botId !== undefined && !owner) throw missingFile();
    const { path, name, mime, kind } = verifiedFile(id, owner);
    const { file, stat } = await openAttachment(path, kind === "artifact" ? artifacts : uploads);
    if (stat.size > maxBytes) {
      await file.close();
      throw httpError(413, "This attachment exceeds the download size limit.", {
        code: "file_too_large",
      });
    }
    if (stat.size === 0) {
      await file.close();
      return {
        name,
        mime,
        size: 0,
        body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      };
    }
    const body = Readable.toWeb(
      file.createReadStream({ end: stat.size - 1 }),
    ) as unknown as ReadableStream<Uint8Array>;
    return { name, mime, size: stat.size, body };
  }

  async function removeBotFiles(id: string) {
    const aclKeys = botCwdAclKeys.get(id);
    if (aclKeys) {
      for (const key of aclKeys) grantedCwdAcls.delete(key);
      botCwdAclKeys.delete(id);
    }
    // Reused bot IDs must not reopen an old file, queue, or transcript.
    await rm(join(workspaces, id), { recursive: true, force: true });
    await rm(join(uploads, id), { recursive: true, force: true });
    await rm(join(artifacts, id), { recursive: true, force: true });
  }

  function clearAclCache() {
    grantedCwdAcls.clear();
    botCwdAclKeys.clear();
  }

  return {
    authRoot,
    workspaces,
    uploads,
    artifacts,
    cwdFor,
    normalizedFiles,
    driverInput,
    upload,
    fileBotId,
    download,
    removeBotFiles,
    clearAclCache,
  };
}
