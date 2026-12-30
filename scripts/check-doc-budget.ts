import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const WORD_TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".private"]);
const isIgnoredSubtree = (relPath: string): boolean =>
  relPath === "mac/.build" || relPath.startsWith("mac/.build/");

export const AUTHORING_GUIDANCE =
  "Authoring rules: edit active docs in place for future readers, link to source or config instead of copying values, put diff rationale, rollout steps, and run IDs in the PR description, and never delete real requirements or safety rules to fit (raise the budget in scripts/doc-budget.json and justify it in the PR).";

export interface DocBudgetConfig {
  budgets: Record<string, number>;
  excluded: string[];
}

export interface DocBudgetMeasurement {
  file: string;
  words: number;
  budget: number;
}

export interface MarkdownLink {
  line: number;
  target: string;
}

export interface ApiRouteReference {
  line: number;
  method: string | null;
  path: string;
}

export interface DefinedApiRoutes {
  routes: Set<string>;
  paths: Set<string>;
}

export interface EnvVarReference {
  line: number;
  name: string;
}

export interface CommentPathReference {
  line: number;
  path: string;
  anchor: string | null;
}

export interface CommentPathAllowlistEntry {
  file: string;
  path: string;
  reason: string;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const toPosix = (p: string): string => (sep === "/" ? p : p.split(sep).join("/"));

/**
 * Counts word tokens in Markdown so table pipes, divider rows, and wrapping do not skew counts.
 */
export function countWords(markdown: string): number {
  return (markdown.match(WORD_TOKEN_RE) ?? []).length;
}

/**
 * Converts a Markdown heading's raw text into its GitHub GFM anchor slug.
 */
export function slugifyHeading(rawHeading: string): string {
  let text = rawHeading.trim();
  // Unwrap inline images and links to their visible text.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Unwrap inline code spans.
  text = text.replace(/`+([^`]*)`+/g, "$1");
  // Strip HTML tags.
  text = text.replace(/<[^>]+>/g, "");
  // Strip emphasis/strikethrough markers without touching underscores inside identifiers.
  text = text.replace(/\*\*|__|~~|\*/g, "");
  text = text.trim().toLowerCase();
  // Remove punctuation/symbols except letters, numbers, spaces, hyphens, and underscores.
  text = text.replace(/[^\p{L}\p{N} _-]/gu, "");
  return text.replace(/ /g, "-");
}

/**
 * Extracts all GitHub GFM heading anchor slugs from a Markdown document,
 * skipping fenced code blocks and adding -1/-2 suffixes for duplicate slugs.
 */
export function extractHeadingSlugs(markdown: string): Set<string> {
  const lines = markdown.split(/\r?\n/);
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const headingMatch = line.match(/^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/);
    if (!headingMatch) continue;

    const base = slugifyHeading(headingMatch[1] ?? "");
    if (!base) continue;

    let candidate = base;
    let suffix = counts.get(base) ?? 0;
    while (slugs.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    counts.set(base, suffix);
    slugs.add(candidate);
  }

  return slugs;
}

/**
 * Strips inline code spans from a single Markdown line while keeping line content outside code.
 */
function stripInlineCode(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
      const close = line.indexOf("`".repeat(ticks), i + ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      out += line.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    out += line[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Parses a Markdown inline link destination, handling angle brackets and optional titles.
 */
function parseLinkDestination(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end !== -1) return trimmed.slice(1, end).trim();
  }
  const spaceIdx = trimmed.search(/\s/);
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

/**
 * Extracts inline Markdown link destinations and line numbers outside fenced and inline code.
 */
export function extractMarkdownLinks(markdown: string): MarkdownLink[] {
  const lines = markdown.split(/\r?\n/);
  const links: MarkdownLink[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const clean = stripInlineCode(line);
    // Walk inline links [text](dest) supporting nested brackets and balanced parentheses.
    let i = 0;
    while (i < clean.length) {
      const openBracket = clean.indexOf("[", i);
      if (openBracket === -1) break;
      let bracketDepth = 0;
      let closeBracket = -1;
      let hasNestedBracket = false;
      for (let k = openBracket; k < clean.length; k += 1) {
        if (clean[k] === "\\") {
          k += 1;
          continue;
        }
        if (clean[k] === "[") {
          bracketDepth += 1;
          if (k > openBracket) hasNestedBracket = true;
        } else if (clean[k] === "]") {
          bracketDepth -= 1;
          if (bracketDepth === 0) {
            closeBracket = k;
            break;
          }
        }
      }
      if (closeBracket === -1) break;
      if (clean[closeBracket + 1] !== "(") {
        i = openBracket + 1;
        continue;
      }
      let depth = 0;
      let j = closeBracket + 2;
      let foundEnd = -1;
      while (j < clean.length) {
        const ch = clean[j];
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          if (depth === 0) {
            foundEnd = j;
            break;
          }
          depth -= 1;
        }
        j += 1;
      }
      if (foundEnd === -1) {
        i = openBracket + 1;
        continue;
      }
      const dest = parseLinkDestination(clean.slice(closeBracket + 2, foundEnd));
      if (dest) {
        links.push({ line: idx + 1, target: dest });
      }
      i = hasNestedBracket ? openBracket + 1 : foundEnd + 1;
    }

    // Also inspect reference-style link definitions: [label]: destination
    const refMatch = clean.match(/^\s{0,3}\[[^\]]+\]:\s*(\S+)/);
    if (refMatch) {
      const dest = parseLinkDestination(refMatch[1] ?? "");
      if (dest) {
        links.push({ line: idx + 1, target: dest });
      }
    }
  }

  return links;
}

const REPO_PATH_RE =
  /^(?:src|scripts|ios|tests|docs|mac|e2e|public|dist|\.agents|\.github|\.husky)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+$/;

// A file named without its folder. `.js` is left out because library names end in it.
const REPO_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:ts|tsx|mts|mjs|swift|sh|sbpl)$/;

/** Files a build or deploy writes, so docs may name them though they are never committed. */
const BUILD_OUTPUT_PATHS = new Set(["dist/previous-release.json", "dist/server/terminal-host.js"]);

const NON_CONFIG_ENV_ALLOWLIST = new Set(["APP_BASE", "SSH_CONNECTION"]);

const COMMENT_SOURCE_EXT_RE = /\.(?:ts|tsx|mjs|css|sh|swift)$/;

const COMMENT_REPO_PATH_RE =
  /(?<![A-Za-z0-9_./~-])((?:src|scripts|ios|tests|docs|mac|e2e|public|\.agents|\.github)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?:#([A-Za-z0-9_-]+))?/g;

/**
 * Repo-shaped paths inside source comments that intentionally do not resolve to a tracked file.
 * Keep this list short and state why each entry is exempt.
 */
export const COMMENT_PATH_ALLOWLIST: readonly CommentPathAllowlistEntry[] = [
  {
    file: "mac/tools/build-app.sh",
    path: "mac/build/WildBots.app",
    reason: "Build output written by the packaging script, not committed to git.",
  },
  {
    file: "src/server/harness/pi-driver.ts",
    path: "docs/rpc.md",
    reason: "Upstream Pi CLI protocol document outside this repository.",
  },
  {
    file: "tests/fixtures/harness/pi-mock-rpc.mjs",
    path: "docs/rpc.md",
    reason: "Upstream Pi CLI protocol document outside this repository.",
  },
];

function extractCommentSegments(
  source: string,
  ext: string,
): Array<{ line: number; text: string }> {
  const lines = source.split(/\r?\n/);
  const out: Array<{ line: number; text: string }> = [];
  if (ext === ".sh") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      let quote: string | null = null;
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j];
        if (quote) {
          if (ch === "\\" && quote === '"' && j + 1 < line.length) {
            j += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "\\" && j + 1 < line.length) {
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          continue;
        }
        if (ch === "#" && (j === 0 || /\s/.test(line[j - 1] ?? ""))) {
          out.push({ line: i + 1, text: line.slice(j + 1) });
          break;
        }
      }
    }
    return out;
  }

  const isCss = ext === ".css";
  const allowBacktickQuote = !isCss && ext !== ".swift";
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    let j = 0;
    let quote: string | null = null;
    while (j < line.length) {
      if (inBlock) {
        const end = line.indexOf("*/", j);
        if (end === -1) {
          out.push({ line: i + 1, text: line.slice(j) });
          break;
        }
        out.push({ line: i + 1, text: line.slice(j, end) });
        inBlock = false;
        j = end + 2;
        continue;
      }
      const ch = line[j];
      if (quote) {
        if (ch === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || (allowBacktickQuote && ch === "`")) {
        quote = ch;
        j += 1;
        continue;
      }
      if (!isCss && ch === "/" && line[j + 1] === "/") {
        out.push({ line: i + 1, text: line.slice(j + 2) });
        break;
      }
      if (ch === "/" && line[j + 1] === "*") {
        const end = line.indexOf("*/", j + 2);
        if (end === -1) {
          out.push({ line: i + 1, text: line.slice(j + 2) });
          inBlock = true;
          break;
        }
        out.push({ line: i + 1, text: line.slice(j + 2, end) });
        j = end + 2;
        continue;
      }
      j += 1;
    }
  }
  return out;
}

/**
 * Extracts repo-root file paths (and optional Markdown `#anchor` fragments) from comment lines
 * in supported source files, ignoring bare file names and relative paths.
 */
export function extractCommentRepoPaths(source: string, file: string): CommentPathReference[] {
  const extMatch = file.match(COMMENT_SOURCE_EXT_RE);
  if (!extMatch) return [];
  const refs: CommentPathReference[] = [];
  for (const { line, text } of extractCommentSegments(source, extMatch[0])) {
    for (const match of text.matchAll(COMMENT_REPO_PATH_RE)) {
      const refPath = match[1];
      if (!refPath || refPath.includes("..")) continue;
      refs.push({ line, path: refPath, anchor: match[2] ?? null });
    }
  }
  return refs;
}

function discoverTrackedFiles(rootDir: string): string[] {
  if (existsSync(join(rootDir, ".git"))) {
    const raw = execFileSync("git", ["ls-files", "-z"], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return raw.split("\0").filter(Boolean).sort(cmp);
  }
  const files: string[] = [];
  const walk = (dir: string, relDir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (!relDir && (entry.name === "test-results" || entry.name === "playwright-report"))
        continue;
      const fullPath = join(dir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isIgnoredSubtree(relPath)) continue;
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(fullPath, relPath);
      else if (stat.isFile()) files.push(relPath);
    }
  };
  walk(rootDir, "");
  return files.sort(cmp);
}

/**
 * Validates repo-root paths and Markdown `#anchor` references inside comments of tracked source files.
 */
export function validateCommentPaths({
  rootDir,
  files,
  headingsOf,
  allowlist = COMMENT_PATH_ALLOWLIST,
}: {
  rootDir: string;
  files: string[];
  headingsOf: (relPath: string) => Set<string>;
  allowlist?: readonly CommentPathAllowlistEntry[] | undefined;
}): string[] {
  const trackedSet = new Set(files);
  const allowed = new Set(allowlist.map((entry) => `${entry.file}\0${entry.path}`));
  const failures: string[] = [];
  for (const file of files) {
    if (!COMMENT_SOURCE_EXT_RE.test(file)) continue;
    const fullPath = join(rootDir, file);
    if (!existsSync(fullPath)) continue;
    const source = readFileSync(fullPath, "utf8");
    for (const { line, path: refPath, anchor } of extractCommentRepoPaths(source, file)) {
      if (allowed.has(`${file}\0${refPath}`)) continue;
      if (!trackedSet.has(refPath)) {
        failures.push(
          `${file}:${line}: dead comment path "${refPath}" does not exist in tracked files.`,
        );
        continue;
      }
      if (anchor && refPath.endsWith(".md") && !headingsOf(refPath).has(anchor.toLowerCase())) {
        failures.push(
          `${file}:${line}: broken comment heading anchor "#${anchor}" in "${refPath}".`,
        );
      }
    }
  }
  return failures;
}

/**
 * Extracts inline backtick code spans and 1-based line numbers outside fenced code blocks.
 */
function extractInlineCodeSpans(markdown: string): Array<{ line: number; code: string }> {
  const lines = markdown.split(/\r?\n/);
  const spans: Array<{ line: number; code: string }> = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    let i = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        i += 1;
        continue;
      }
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
      const close = line.indexOf("`".repeat(ticks), i + ticks);
      if (close === -1) {
        i += ticks;
        continue;
      }
      spans.push({ line: idx + 1, code: line.slice(i + ticks, close) });
      i = close + ticks;
    }
  }

  return spans;
}

/**
 * Extracts backticked repository file paths and code file names outside fenced code blocks,
 * skipping placeholders containing `*`, `<`, `>`, `:`, or `..`.
 */
export function extractBacktickedRepoPaths(
  markdown: string,
): Array<{ line: number; path: string }> {
  const refs: Array<{ line: number; path: string }> = [];
  for (const { line, code } of extractInlineCodeSpans(markdown)) {
    for (const rawToken of code.split(/[\s"'(),;=]+/)) {
      const token = rawToken.replace(/\.+$/, "");
      if (!token) continue;
      if (
        token.includes("*") ||
        token.includes("<") ||
        token.includes(">") ||
        token.includes(":") ||
        token.includes("..")
      ) {
        continue;
      }
      if (REPO_PATH_RE.test(token) || REPO_FILE_NAME_RE.test(token)) {
        refs.push({ line, path: token });
      }
    }
  }
  return refs;
}

/**
 * Normalizes an `/api/...` route path by dropping query/hash, stripping trailing slashes,
 * and collapsing named path parameters (`:id`, `:roomId`, etc.) to `:param`.
 */
export function normalizeApiRoutePath(routePath: string): string {
  const withoutQuery = routePath.split(/[?#]/, 1)[0] ?? "";
  const trimmed = withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, "") : withoutQuery;
  return trimmed.replace(/:[A-Za-z0-9_]+/g, ":param");
}

/**
 * Extracts defined `/api/...` routes from `src/shared/api.ts` (`ApiRoutes`) and optional
 * Fastify `app.<method>("/api/...")` server route source files.
 */
export function extractDefinedApiRoutes(
  apiTsSource: string,
  serverSources: string[] = [],
): DefinedApiRoutes {
  const routes = new Set<string>();
  const paths = new Set<string>();

  if (apiTsSource) {
    const start = apiTsSource.indexOf("export interface ApiRoutes");
    const end =
      start !== -1 ? apiTsSource.indexOf("export type ApiRoute", start) : apiTsSource.length;
    const block =
      start !== -1 ? apiTsSource.slice(start, end === -1 ? apiTsSource.length : end) : apiTsSource;
    for (const match of block.matchAll(/"(GET|POST|PUT|PATCH|DELETE)\s+(\/[^"]+)":/g)) {
      const method = match[1];
      const pathPart = match[2];
      if (!method || !pathPart) continue;
      const normalized = normalizeApiRoutePath(`/api${pathPart}`);
      routes.add(`${method} ${normalized}`);
      paths.add(normalized);
    }
  }

  for (const source of serverSources) {
    for (const match of source.matchAll(
      /\bapp\.(get|post|put|patch|delete)\(\s*"(\/api\/[^"]+)"/g,
    )) {
      const method = match[1];
      const pathPart = match[2];
      if (!method || !pathPart) continue;
      const normalized = normalizeApiRoutePath(pathPart);
      routes.add(`${method.toUpperCase()} ${normalized}`);
      paths.add(normalized);
    }
  }

  return { routes, paths };
}

/**
 * Extracts backticked `/api/...` route references outside fenced code blocks, ignoring bare
 * prefix references ending in `/` (e.g. `/api/`, `/api/auth/`) and placeholders.
 */
export function extractBacktickedApiRoutes(markdown: string): ApiRouteReference[] {
  const refs: ApiRouteReference[] = [];
  for (const { line, code } of extractInlineCodeSpans(markdown)) {
    for (const match of code.matchAll(
      /(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\/api\/[A-Za-z0-9_:/-]*)/g,
    )) {
      const rawPath = match[2];
      if (!rawPath || rawPath.endsWith("/")) continue;
      if (rawPath.includes("<") || rawPath.includes(">") || rawPath.includes("*")) continue;
      refs.push({ line, method: match[1] ?? null, path: rawPath });
    }
  }
  return refs;
}

/**
 * Validates backticked `/api/...` route references in a Markdown document against defined routes.
 */
export function validateDocApiRoutes(
  markdown: string,
  definedRoutes: DefinedApiRoutes,
  file = "docs/native-api.md",
): string[] {
  const failures: string[] = [];
  for (const { line, method, path: rawPath } of extractBacktickedApiRoutes(markdown)) {
    const normalized = normalizeApiRoutePath(rawPath);
    const matched = method
      ? definedRoutes.routes.has(`${method} ${normalized}`)
      : definedRoutes.paths.has(normalized);
    if (!matched) {
      const display = method ? `${method} ${rawPath}` : rawPath;
      failures.push(`${file}:${line}: unknown API route "${display}" not defined in API routes.`);
    }
  }
  return failures;
}

/**
 * Extracts canonical application environment variable names from `src/server/config.ts`.
 */
export function extractCanonicalEnvKeys(configTsSource: string): Set<string> {
  const keys = new Set<string>();
  const specsStart = configTsSource.indexOf("export const CONFIG_ENV_SPECS");
  if (specsStart !== -1) {
    const specsEnd = configTsSource.indexOf("] as const", specsStart);
    const block =
      specsEnd !== -1
        ? configTsSource.slice(specsStart, specsEnd)
        : configTsSource.slice(specsStart);
    for (const match of block.matchAll(/\bkey:\s*"([A-Z][A-Z0-9_]+)"/g)) {
      if (match[1]) keys.add(match[1]);
    }
  }
  for (const match of configTsSource.matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)) {
    if (match[1]) keys.add(match[1]);
  }
  return keys;
}

/**
 * Extracts backticked uppercase env-var identifiers (`FOO_BAR`) outside fenced code blocks,
 * excluding documented non-config host/shell placeholders (`APP_BASE`, `SSH_CONNECTION`).
 */
export function extractBacktickedEnvVars(markdown: string): EnvVarReference[] {
  const refs: EnvVarReference[] = [];
  for (const { line, code } of extractInlineCodeSpans(markdown)) {
    for (const match of code.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)) {
      const name = match[1];
      if (!name || NON_CONFIG_ENV_ALLOWLIST.has(name)) continue;
      refs.push({ line, name });
    }
  }
  return refs;
}

/**
 * Validates backticked env var references in a Markdown document against canonical config env keys.
 */
export function validateDocEnvVars(
  markdown: string,
  canonicalKeys: Set<string>,
  file = "docs/Hosting.md",
): string[] {
  const failures: string[] = [];
  for (const { line, name } of extractBacktickedEnvVars(markdown)) {
    if (!canonicalKeys.has(name)) {
      failures.push(
        `${file}:${line}: unknown env var "${name}" is not defined in src/server/config.ts.`,
      );
    }
  }
  return failures;
}

function isExternalTarget(target: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith("//");
}

function isValidConfigPath(relPath: string): boolean {
  if (typeof relPath !== "string" || !relPath) return false;
  if (relPath.includes("\\") || relPath.startsWith("/") || relPath.startsWith("./")) return false;
  const parts = relPath.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function isSortedUnique(list: readonly string[]): boolean {
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1] ?? "";
    const curr = list[i] ?? "";
    if (cmp(prev, curr) >= 0) return false;
  }
  return true;
}

function hasSymlinkSegment(rootDir: string, relPath: string): boolean {
  const parts = relPath.split("/");
  let current = rootDir;
  for (const part of parts) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Discovers all Markdown files under `rootDir` (ignoring build/VCS directories)
 * and records any symlinks inside covered doc trees or Markdown paths.
 */
export function discoverMarkdownFiles(
  rootDir: string,
  coveredRoots: Set<string> = new Set(["docs"]),
): { files: string[]; symlinks: string[] } {
  const files: string[] = [];
  const symlinks: string[] = [];

  const walk = (dir: string, relDir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      // Even a passing run leaves Markdown for cases marked test.fail().
      if (!relDir && (entry.name === "test-results" || entry.name === "playwright-report"))
        continue;
      const fullPath = join(dir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isIgnoredSubtree(relPath)) continue;
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        let pointsToDir = false;
        try {
          pointsToDir = statSync(fullPath).isDirectory();
        } catch {
          // Broken symlink: treat conservatively as disallowed if under a covered doc tree or .md.
          pointsToDir = true;
        }
        const topDir = relPath.split("/")[0] ?? "";
        if (entry.name.endsWith(".md") || pointsToDir || coveredRoots.has(topDir)) {
          symlinks.push(relPath);
        }
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, relPath);
      } else if (stat.isFile() && entry.name.endsWith(".md")) {
        files.push(relPath);
      }
    }
  };

  walk(rootDir, "");
  return { files: files.sort(cmp), symlinks: symlinks.sort(cmp) };
}

/** The name of every file in the repository, for docs that leave out the folder. */
function repoFileNames(rootDir: string): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string, relDir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isIgnoredSubtree(relPath)) continue;
      if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
      else names.add(entry.name);
    }
  };
  walk(rootDir, "");
  return names;
}

/**
 * Validates doc word budgets, config hygiene, symlink rejection, and relative Markdown links/anchors.
 */
export function checkDocBudget({
  rootDir,
  config,
  commentPathAllowlist = COMMENT_PATH_ALLOWLIST,
}: {
  rootDir: string;
  config: DocBudgetConfig;
  commentPathAllowlist?: readonly CommentPathAllowlistEntry[] | undefined;
}): DocBudgetMeasurement[] {
  const resolvedRoot = resolve(rootDir);
  const failures: string[] = [];

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`Invalid doc budget config: expected a JSON object.\n\n${AUTHORING_GUIDANCE}`);
  }
  if (!config.budgets || typeof config.budgets !== "object" || Array.isArray(config.budgets)) {
    throw new Error(
      `Invalid doc budget config: "budgets" must be an object.\n\n${AUTHORING_GUIDANCE}`,
    );
  }
  if (!Array.isArray(config.excluded)) {
    throw new Error(
      `Invalid doc budget config: "excluded" must be an array.\n\n${AUTHORING_GUIDANCE}`,
    );
  }

  const budgetKeys = Object.keys(config.budgets);
  const excludedList = config.excluded;

  if (!isSortedUnique(budgetKeys)) {
    failures.push(`"budgets" keys in scripts/doc-budget.json must be sorted lexicographically.`);
  }
  if (!isSortedUnique(excludedList)) {
    failures.push(
      `"excluded" entries in scripts/doc-budget.json must be sorted lexicographically with no duplicates.`,
    );
  }

  const budgetSet = new Set(budgetKeys);
  const excludedSet = new Set(excludedList);
  const coveredRoots = new Set(["docs"]);

  for (const key of budgetKeys) {
    if (!isValidConfigPath(key)) {
      failures.push(`Invalid budget path "${key}" in scripts/doc-budget.json.`);
      continue;
    }
    const limit = config.budgets[key];
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
      failures.push(
        `Budget for "${key}" must be a positive integer, got ${JSON.stringify(limit)}.`,
      );
    }
    if (excludedSet.has(key)) {
      failures.push(`"${key}" cannot appear in both "budgets" and "excluded".`);
    }
    const parts = key.split("/");
    if (parts.length > 1 && parts[0]) coveredRoots.add(parts[0]);
  }

  for (const key of excludedList) {
    if (!isValidConfigPath(key)) {
      failures.push(`Invalid excluded path "${key}" in scripts/doc-budget.json.`);
      continue;
    }
    const parts = key.split("/");
    if (parts.length > 1 && parts[0]) coveredRoots.add(parts[0]);
  }

  const { files, symlinks } = discoverMarkdownFiles(resolvedRoot, coveredRoots);
  for (const linkPath of symlinks) {
    failures.push(`Symlink is not allowed inside covered doc trees: ${linkPath}`);
  }

  const discoveredSet = new Set(files);

  for (const file of files) {
    if (!budgetSet.has(file) && !excludedSet.has(file)) {
      failures.push(
        `Uncovered Markdown file "${file}" is missing from scripts/doc-budget.json ("budgets" or "excluded").`,
      );
    }
  }

  for (const key of budgetKeys) {
    if (!isValidConfigPath(key)) continue;
    if (hasSymlinkSegment(resolvedRoot, key)) {
      failures.push(`Budgeted doc traverses a symlink: ${key}`);
      continue;
    }
    if (!discoveredSet.has(key)) {
      failures.push(`Stale "budgets" entry "${key}" does not exist.`);
    }
  }

  for (const key of excludedList) {
    if (!isValidConfigPath(key)) continue;
    if (hasSymlinkSegment(resolvedRoot, key)) {
      failures.push(`Excluded doc traverses a symlink: ${key}`);
      continue;
    }
    if (!discoveredSet.has(key)) {
      failures.push(`Stale "excluded" entry "${key}" does not exist.`);
    }
  }

  const contentsCache = new Map<string, string>();
  const headingsCache = new Map<string, Set<string>>();
  const readDoc = (relPath: string): string => {
    const cached = contentsCache.get(relPath);
    if (cached !== undefined) return cached;
    const text = readFileSync(join(resolvedRoot, relPath), "utf8");
    contentsCache.set(relPath, text);
    return text;
  };
  const headingsOf = (relPath: string): Set<string> => {
    const cached = headingsCache.get(relPath);
    if (cached !== undefined) return cached;
    const slugs = extractHeadingSlugs(readDoc(relPath));
    headingsCache.set(relPath, slugs);
    return slugs;
  };

  const measurements: DocBudgetMeasurement[] = [];

  for (const key of budgetKeys) {
    if (!discoveredSet.has(key)) continue;
    const limit = config.budgets[key];
    if (limit === undefined) continue;
    const words = countWords(readDoc(key));
    measurements.push({ file: key, words, budget: limit });
    if (typeof limit === "number" && Number.isInteger(limit) && limit > 0 && words > limit) {
      failures.push(
        `${key}: ${words} words exceeds budget of ${limit} words (+${words - limit} words).`,
      );
    }
  }

  // Verify relative file links and #heading anchors across all discovered Markdown files.
  for (const file of files) {
    const links = extractMarkdownLinks(readDoc(file));
    for (const { line, target } of links) {
      if (isExternalTarget(target)) continue;

      const hashIndex = target.indexOf("#");
      const rawPathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
      const rawFragment = hashIndex === -1 ? "" : target.slice(hashIndex + 1);
      const pathWithoutQuery = rawPathPart.split("?")[0] ?? "";

      let decodedPath = pathWithoutQuery;
      try {
        decodedPath = decodeURIComponent(pathWithoutQuery);
      } catch {
        failures.push(`${file}:${line}: malformed percent-encoding in link "${target}".`);
        continue;
      }

      let decodedFragment = rawFragment;
      if (rawFragment) {
        try {
          decodedFragment = decodeURIComponent(rawFragment).toLowerCase();
        } catch {
          failures.push(`${file}:${line}: malformed percent-encoding in anchor "${target}".`);
          continue;
        }
      }

      if (!decodedPath) {
        if (!decodedFragment) continue;
        if (!headingsOf(file).has(decodedFragment)) {
          failures.push(`${file}:${line}: broken heading anchor "${target}".`);
        }
        continue;
      }

      if (decodedPath.startsWith("/")) {
        failures.push(`${file}:${line}: root-relative link "${target}" is not allowed.`);
        continue;
      }

      const targetFull = resolve(dirname(join(resolvedRoot, file)), decodedPath);
      const relFromRoot = toPosix(relative(resolvedRoot, targetFull));
      if (!relFromRoot || relFromRoot === ".." || relFromRoot.startsWith("../")) {
        failures.push(`${file}:${line}: link "${target}" escapes repository root.`);
        continue;
      }

      if (hasSymlinkSegment(resolvedRoot, relFromRoot)) {
        failures.push(`${file}:${line}: link "${target}" traverses a symlink.`);
        continue;
      }

      let targetStat: Stats;
      try {
        targetStat = lstatSync(targetFull);
      } catch {
        failures.push(`${file}:${line}: broken relative link "${target}" (${relFromRoot}).`);
        continue;
      }

      if (decodedFragment) {
        if (!targetStat.isFile() || !relFromRoot.endsWith(".md")) {
          failures.push(
            `${file}:${line}: anchor "${target}" targets a non-Markdown path (${relFromRoot}).`,
          );
          continue;
        }
        const normalizedTarget = posix.normalize(relFromRoot);
        if (!headingsOf(normalizedTarget).has(decodedFragment)) {
          failures.push(
            `${file}:${line}: broken heading anchor "#${rawFragment}" in "${relFromRoot}".`,
          );
        }
      }
    }
  }

  // Verify backticked repo file paths in budgeted active docs exist on disk.
  let fileNames: Set<string> | undefined;
  for (const file of budgetKeys) {
    if (!discoveredSet.has(file)) continue;
    for (const { line, path: refPath } of extractBacktickedRepoPaths(readDoc(file))) {
      if (BUILD_OUTPUT_PATHS.has(refPath)) continue;
      if (!refPath.includes("/")) {
        fileNames ??= repoFileNames(resolvedRoot);
        if (!fileNames.has(refPath)) {
          failures.push(`${file}:${line}: no file named "${refPath}" exists in the repository.`);
        }
        continue;
      }
      const targetFull = resolve(resolvedRoot, refPath);
      const relFromRoot = toPosix(relative(resolvedRoot, targetFull));
      if (!relFromRoot || relFromRoot === ".." || relFromRoot.startsWith("../")) continue;
      if (hasSymlinkSegment(resolvedRoot, relFromRoot)) {
        failures.push(`${file}:${line}: backticked path "${refPath}" traverses a symlink.`);
        continue;
      }
      try {
        lstatSync(targetFull);
      } catch {
        failures.push(`${file}:${line}: dead backticked path "${refPath}" does not exist.`);
      }
    }
  }

  // Verify backticked /api/... routes in docs/native-api.md against src/shared/api.ts (+ src/server/*.ts).
  if (budgetSet.has("docs/native-api.md") && discoveredSet.has("docs/native-api.md")) {
    const apiTsPath = join(resolvedRoot, "src/shared/api.ts");
    let apiTsSource: string | null = null;
    try {
      apiTsSource = readFileSync(apiTsPath, "utf8");
    } catch {
      apiTsSource = null;
    }
    if (apiTsSource !== null) {
      const serverSources: string[] = [];
      const serverDir = join(resolvedRoot, "src/server");
      try {
        for (const name of readdirSync(serverDir).sort(cmp)) {
          if (!name.endsWith(".ts")) continue;
          const full = join(serverDir, name);
          if (lstatSync(full).isFile()) {
            serverSources.push(readFileSync(full, "utf8"));
          }
        }
      } catch {
        // Optional when testing against minimal fixture repos containing only src/shared/api.ts.
      }
      const definedRoutes = extractDefinedApiRoutes(apiTsSource, serverSources);
      failures.push(...validateDocApiRoutes(readDoc("docs/native-api.md"), definedRoutes));
    }
  }

  // Verify backticked env vars in docs/Hosting.md against canonical keys in src/server/config.ts.
  if (budgetSet.has("docs/Hosting.md") && discoveredSet.has("docs/Hosting.md")) {
    const configTsPath = join(resolvedRoot, "src/server/config.ts");
    let configTsSource: string | null = null;
    try {
      configTsSource = readFileSync(configTsPath, "utf8");
    } catch {
      configTsSource = null;
    }
    if (configTsSource !== null) {
      const canonicalKeys = extractCanonicalEnvKeys(configTsSource);
      failures.push(...validateDocEnvVars(readDoc("docs/Hosting.md"), canonicalKeys));
    }
  }

  // Verify repo paths and Markdown heading anchors named in tracked source comments.
  const trackedFiles = discoverTrackedFiles(resolvedRoot);
  failures.push(
    ...validateCommentPaths({
      rootDir: resolvedRoot,
      files: trackedFiles,
      headingsOf,
      allowlist: commentPathAllowlist,
    }),
  );

  if (failures.length > 0) {
    throw new Error(
      `Documentation budget/link check failed:\n- ${failures.join("\n- ")}\n\n${AUTHORING_GUIDANCE}`,
    );
  }

  return measurements;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) {
    console.error(
      `[doc-budget] Unexpected arguments (${process.argv.slice(2).join(" ")}). This check has no --write or auto-update flag; edit scripts/doc-budget.json by hand and justify changes in the PR.`,
    );
    process.exit(2);
  }
  const rootDir = fileURLToPath(new URL("../", import.meta.url));
  const config = JSON.parse(
    readFileSync(join(rootDir, "scripts/doc-budget.json"), "utf8"),
  ) as DocBudgetConfig;
  try {
    const results = checkDocBudget({ rootDir, config });
    const totalWords = results.reduce((sum, item) => sum + item.words, 0);
    const totalBudget = results.reduce((sum, item) => sum + item.budget, 0);
    for (const item of results) {
      console.log(`[doc-budget] ${item.file}: ${item.words}/${item.budget} words`);
    }
    console.log(
      `[doc-budget] OK: ${results.length} docs checked (${totalWords}/${totalBudget} total words), all relative links and anchors valid.`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
