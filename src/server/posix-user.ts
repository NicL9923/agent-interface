import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";

export interface PosixUserInfo {
  username: string;
  homedir: string;
  shell: string;
}

const FALLBACK_SHELLS = ["/bin/bash", "/bin/zsh", "/bin/sh"] as const;

function isExecutableShell(candidate: string | null | undefined): candidate is string {
  if (!candidate || !candidate.startsWith("/") || candidate === "unknown") return false;
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readPasswdEntry(uid: number | undefined): Partial<PosixUserInfo> | undefined {
  if (uid === undefined) return undefined;
  try {
    const content = readFileSync("/etc/passwd", "utf8");
    const target = String(uid);
    for (const line of content.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const fields = line.split(":");
      if (fields.length < 7 || fields[2] !== target) continue;
      return {
        ...(fields[0] ? { username: fields[0] } : {}),
        ...(fields[5] ? { homedir: fields[5] } : {}),
        ...(fields[6]?.trim() ? { shell: fields[6].trim() } : {}),
      };
    }
  } catch {
    /* Non-POSIX host or unreadable passwd database. */
  }
  return undefined;
}

/**
 * Resolves the current OS account without relying on `USER` or `SHELL` in `process.env`.
 * Bun's `os.userInfo()` falls back to the literal string `"unknown"` for `username` and `shell`
 * when those environment variables are stripped (as when launching a sanitized terminal host),
 * which otherwise makes `tmux new-session ... unknown -l` exit immediately.
 */
export function resolvePosixUser(options?: {
  info?: () => { username?: string; homedir?: string; shell?: string | null; uid?: number };
  uid?: () => number | undefined;
  passwd?: (uid: number | undefined) => Partial<PosixUserInfo> | undefined;
  checkShell?: (path: string | null | undefined) => boolean;
}): PosixUserInfo {
  const getInfo = options?.info ?? userInfo;
  const getUid = options?.uid ?? (() => process.getuid?.());
  const lookupPasswd = options?.passwd ?? readPasswdEntry;
  const checkShell = options?.checkShell ?? isExecutableShell;

  let raw: { username?: string; homedir?: string; shell?: string | null; uid?: number } = {};
  try {
    raw = getInfo();
  } catch {
    /* Fall back to /etc/passwd and defaults. */
  }

  const needsPasswd =
    !raw.username ||
    raw.username === "unknown" ||
    !raw.homedir ||
    raw.homedir === "unknown" ||
    !checkShell(raw.shell);
  const uid = typeof raw.uid === "number" && raw.uid >= 0 ? raw.uid : getUid();
  const passwd = needsPasswd ? lookupPasswd(uid) : undefined;

  const username =
    raw.username && raw.username !== "unknown"
      ? raw.username
      : passwd?.username ||
        (process.env.USER && process.env.USER !== "unknown" ? process.env.USER : undefined) ||
        (uid !== undefined ? `uid-${uid}` : "user");

  const home =
    raw.homedir && raw.homedir !== "unknown" ? raw.homedir : passwd?.homedir || homedir() || "/";

  const shell =
    (checkShell(raw.shell) ? raw.shell! : undefined) ??
    (checkShell(passwd?.shell) ? passwd!.shell! : undefined) ??
    FALLBACK_SHELLS.find((candidate) => checkShell(candidate)) ??
    "/bin/sh";

  return { username, homedir: home, shell };
}
