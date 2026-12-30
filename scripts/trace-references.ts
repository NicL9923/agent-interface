import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { DeclaredRoute, FileRef } from "./trace.ts";
export const rel = (root: string, abs: string) => relative(root, abs).split(sep).join("/");
export const read = (p: string) => readFileSync(p, "utf8");
export const lineAt = (src: string, off = 0) => src.slice(0, off).split("\n").length;
export function listFiles(dir: string, pred: (r: string) => boolean, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      if (/^(node_modules|\.git|dist|build|\.build)$/.test(e.name)) return [];
      const full = join(dir, e.name);
      return e.isDirectory()
        ? listFiles(full, pred, base)
        : e.isFile() && pred(rel(base, full))
          ? [full]
          : [];
    })
    .sort();
}

export function dedupe(refs: FileRef[]): FileRef[] {
  const seen = new Set<string>();
  return refs
    .filter((r) => {
      const k = `${r.file}:${r.line}:${r.detail ?? ""}`;
      return seen.has(k) ? false : (seen.add(k), true);
    })
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function cleanRoutePath(raw: string): string {
  let s = (raw.split(/[?#]/, 1)[0] ?? "").trim();
  if (!s.startsWith("/")) s = `/${s}`;
  if (s === "/api" || s === "/api/") return "/";
  if (s.startsWith("/api/")) s = s.slice(4);
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

export const pathMatches = (cand: string, pat: string) => {
  const c = cleanRoutePath(cand).split("/"),
    p = cleanRoutePath(pat).split("/");
  return c.length === p.length && p.every((s, i) => s === c[i] || (s.startsWith(":") && !!c[i]));
};

function swiftParen(src: string, open: number): number {
  for (let i = open, d = 0; i < src.length; i++) {
    if (src[i] === "/" && src[i + 1] === "/") {
      if ((i = src.indexOf("\n", i + 2)) < 0) return -1;
    } else if (src[i] === '"')
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] !== "\\") continue;
        if (src[i + 1] !== "(") {
          i++;
          continue;
        }
        i = swiftParen(src, i + 1);
        if (i < 0) return -1;
      }
    else if (src[i] === "(") d++;
    else if (src[i] === ")" && --d === 0) return i;
  }
  return -1;
}

export const normSwift = (raw: string) => {
  let out = "";
  for (let i = 0; i < raw.length; i++)
    if (raw[i] === "\\" && raw[i + 1] === "(") {
      const e = swiftParen(raw, i + 1);
      if (e < 0) break;
      out += ":param";
      i = e;
    } else out += raw[i];
  return out;
};

export function findSwiftReferences(route: DeclaredRoute, root: string) {
  const calls: FileRef[] = [],
    pathRefs: FileRef[] = [],
    debugFixtures: FileRef[] = [];
  const re =
    /\b(?:api|client|context\.api|\$0\.api|requested)\.(get|changed|publicGet|publicWrite|write|delete|events|file|data|upload)\s*\(/g;
  for (const abs of listFiles(
    join(root, "ios"),
    (r) => r.endsWith(".swift") && !/^ios\/(AgentInterface(UI)?Tests|tools)\//.test(r),
    root,
  )) {
    const f = rel(root, abs),
      isDbg = /DebugFixtures\.swift$/i.test(f),
      src = read(abs),
      ranges: [number, number][] = [];
    for (const m of src.matchAll(re)) {
      const fn = m[1]!,
        close = swiftParen(src, m.index + m[0].length - 1);
      if (close < 0) continue;
      const body = src.slice(m.index + m[0].length, close);
      let t = body.trim().replace(/^path\s*:\s*/, "");
      if (fn === "data" && /^path\s*,/.test(t)) {
        const previousLine = src.slice(0, m.index).trimEnd().split("\n").slice(-2);
        const local = previousLine.join("\n").match(/\blet path\s*=\s*("[^\n]+")/);
        if (local?.[1]) t = local[1];
      }
      if (fn === "upload") {
        // Only uploads carrying an ID can take the chunked PUT path.
        if (
          route.path === "/bots/:id/uploads" &&
          (route.method === "POST" || (route.method === "PUT" && /\buploadId\s*:/.test(body)))
        )
          calls.push({ file: f, line: lineAt(src, m.index), detail: "api.upload" });
        continue;
      }
      const method =
        body.match(/\bmethod\s*:\s*"([A-Z]+)"/)?.[1] ??
        (/write/i.test(fn) ? "POST" : fn === "delete" ? "DELETE" : "GET");
      if (method !== route.method || !t.startsWith('"')) continue;
      let eq = 1;
      while (eq < t.length && t[eq] !== '"') {
        if (t[eq] === "\\" && t[eq + 1] === "(") {
          const end = swiftParen(t, eq + 1);
          if (end < 0) break;
          eq = end + 1;
        } else eq += t[eq] === "\\" ? 2 : 1;
      }
      if (t[eq] !== '"') continue;
      if (pathMatches(normSwift(t.slice(1, eq)), route.path)) {
        const s = lineAt(src, m.index);
        calls.push({ file: f, line: s, detail: `api.${fn}` });
        ranges.push([s, lineAt(src, close)]);
      }
    }
    src.split(/\r?\n/).forEach((line, i) => {
      const ln = i + 1,
        lm = line.match(/\bmethod\s*:\s*"([A-Z]+)"/)?.[1];
      if (
        /^\s*\/\//.test(line) ||
        !line.includes('"/') ||
        (!isDbg && ranges.some(([s, e]) => ln >= s && ln <= e))
      )
        return;
      for (const sm of line.matchAll(/"(\/(?:[^"\\]|\\.)*)"/g))
        if (pathMatches(normSwift(sm[1]!), route.path))
          if (isDbg) debugFixtures.push({ file: f, line: ln, detail: sm[1]! });
          else if (!lm || lm === route.method) pathRefs.push({ file: f, line: ln, detail: sm[1]! });
    });
  }
  return { calls: dedupe(calls), pathRefs: dedupe(pathRefs), debugFixtures: dedupe(debugFixtures) };
}
