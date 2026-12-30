#!/usr/bin/env tsx
/** Trace an API route across declaration, handler, access, clients, runtime, store, fixtures, and tests. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { formatTrace } from "./trace-format.ts";
import { parseSync } from "vite";
import type { ApiRoute } from "../src/shared/api.ts";
import {
  apiRouteManifest,
  matchesApiRoute,
  type ApiRouteContractEntry,
} from "../tests/helpers/native-contract/manifest.ts";

type Ast = Record<string, any>; // oxlint-disable-line @typescript-eslint/no-explicit-any
export interface FileRef {
  file: string;
  line: number;
  detail?: string;
}
export interface DeclaredRoute extends FileRef {
  key: string;
  method: string;
  path: string;
  spec: string;
  source: "api-routes" | "direct-fastify";
}
interface HandlerEntry {
  key: string;
  method: string;
  path: string;
  file: string;
  line: number;
  registration: "apiRoute" | "direct-fastify";
  beforeRef?: string;
  handlerNode: Ast;
}
interface Candidate {
  symbol: string;
  via: string;
  callFile: string;
  callLine: number;
  defs: FileRef[];
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ACCESS_FNS = new Set([
  "signedIn",
  "stillSignedIn",
  "visible",
  "visibleTo",
  "requireCapability",
  "assistantNotFoundError",
  "redactAgents",
  "visibleUser",
  "requireChangeable",
  "requireAdmin",
  "member",
]);
const rel = (root: string, abs: string) => relative(root, abs).split(sep).join("/");
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const read = (p: string) => readFileSync(p, "utf8");
const parse = (file: string, src: string): Ast =>
  parseSync(file, src, { sourceType: "module" }).program;
const str = (n: Ast | undefined): string | null =>
  n?.type === "Literal" && typeof n.value === "string" ? n.value : null;
const keyOf = (n: Ast | undefined): string | null => (n?.type === "Identifier" ? n.name : str(n));
const isFn = (n: Ast | undefined) => (n?.type ?? "").endsWith("FunctionExpression");
const unwrap = (n: Ast | undefined): Ast | undefined =>
  n && /^TS(As|Satisfies)Expression$/.test(n.type) ? unwrap(n.expression) : n;
const lineAt = (src: string, off = 0) => src.slice(0, off).split("\n").length;
function walk(node: unknown, fn: (n: Ast) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) return node.forEach((x) => walk(x, fn));
  const n = node as Ast;
  if (typeof n.type === "string") fn(n);
  for (const k of Object.keys(n)) if (!/^(start|end|loc|type)$/.test(k)) walk(n[k], fn);
}

const tplPath = (n: Ast | undefined): string | null =>
  str(n) ??
  (n?.type === "TemplateLiteral"
    ? (n.quasis as Ast[])
        .map((q, i) => (q.value?.cooked ?? "") + (i < n.expressions.length ? ":param" : ""))
        .join("")
    : null);

function importsOf(ast: Ast, from: string) {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const map = new Map<string, { file: string; imported: string }>();
  for (const st of ast.body ?? []) {
    const spec =
      st.type === "ImportDeclaration" && st.importKind !== "type" ? (str(st.source) ?? "") : "";
    if (!spec.startsWith(".")) continue;
    const parts: string[] = [];
    for (const p of `${dir ? dir + "/" : ""}${spec.replace(/\.js$/, "")}${spec.endsWith(".ts") ? "" : ".ts"}`.split(
      "/",
    ))
      if (p === "..") parts.pop();
      else if (p && p !== ".") parts.push(p);
    for (const sp of st.specifiers ?? []) {
      const imp =
        sp.importKind !== "type" && sp.type === "ImportSpecifier" ? keyOf(sp.imported) : null;
      if (imp && sp.local?.name) map.set(sp.local.name, { file: parts.join("/"), imported: imp });
    }
  }
  return map;
}

function listFiles(dir: string, pred: (r: string) => boolean, base = dir): string[] {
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

function dedupe(refs: FileRef[]): FileRef[] {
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

const pathMatches = (cand: string, pat: string) => {
  const c = cleanRoutePath(cand).split("/"),
    p = cleanRoutePath(pat).split("/");
  return c.length === p.length && p.every((s, i) => s === c[i] || (s.startsWith(":") && !!c[i]));
};

export function parseRouteInput(argv: string[]) {
  const flags = new Set(argv.filter((a) => a.startsWith("-")));
  const rawQuery = argv
    .filter((a) => !a.startsWith("-"))
    .join(" ")
    .trim();
  const tok = rawQuery.split(/\s+/);
  const base = {
    json: flags.has("--json"),
    list: flags.has("--list"),
    help: flags.has("-h") || flags.has("--help"),
  };
  if (tok.length >= 2 && METHODS.has(tok[0]!.toUpperCase())) {
    const method = tok[0]!.toUpperCase(),
      path = cleanRoutePath(tok.slice(1).join(" "));
    return { method, path, rawQuery: `${method} ${path}`, ...base };
  }
  const path = tok[0]?.startsWith("/") ? cleanRoutePath(tok[0]) : "";
  return { method: null, path, rawQuery: path || rawQuery, ...base };
}

export function extractApiRoutesFromSource(src: string, file = "src/shared/api.ts") {
  const routes: DeclaredRoute[] = [];
  walk(parse(file, src), (n) => {
    if (n.type !== "TSInterfaceDeclaration" || n.id?.name !== "ApiRoutes") return;
    for (const mem of n.body?.body ?? []) {
      const key = keyOf(mem.key),
        m = key?.match(/^([A-Z]+)\s+(\/.*)$/);
      if (key && m?.[1] && m[2])
        routes.push({
          key,
          method: m[1],
          path: m[2],
          file,
          line: lineAt(src, mem.start),
          spec: src
            .slice(mem.key.end + 1, mem.end)
            .trim()
            .replace(/[;\s]+/g, " ")
            .trim(),
          source: "api-routes",
        });
    }
  });
  return routes;
}

export function extractServerRoutesFromSource(src: string, file: string) {
  const entries: HandlerEntry[] = [],
    loops = new Map<string, string[]>();
  walk(parse(file, src), (n) => {
    if (n.type === "ForOfStatement" && unwrap(n.right)?.type === "ArrayExpression") {
      const id = n.left?.declarations?.[0]?.id?.name;
      if (id) loops.set(id, (unwrap(n.right)!.elements ?? []).map(str).filter(Boolean));
    } else if (n.type === "CallExpression" && n.callee?.name === "apiRoute" && n.arguments?.[3]) {
      const keys = str(n.arguments[1])
        ? [str(n.arguments[1])!]
        : (loops.get(n.arguments[1]?.name) ?? []);
      const bp = n.arguments[2]?.properties?.find((p: Ast) => keyOf(p.key) === "before");
      const beforeRef = bp ? (bp.value?.name ?? "before") : undefined;
      for (const key of keys) {
        const sp = key.indexOf(" ");
        if (sp > 0)
          entries.push({
            key,
            method: key.slice(0, sp),
            path: key.slice(sp + 1),
            file,
            line: lineAt(src, n.start),
            registration: "apiRoute",
            ...(beforeRef ? { beforeRef } : {}),
            handlerNode: n.arguments[3],
          });
      }
    } else if (
      n.type === "CallExpression" &&
      n.callee?.object?.name === "app" &&
      METHODS.has((n.callee?.property?.name ?? "").toUpperCase())
    ) {
      const raw = str(n.arguments?.[0]);
      if (!raw?.startsWith("/api/")) return;
      const method = n.callee.property.name.toUpperCase(),
        path = cleanRoutePath(raw);
      entries.push({
        key: `${method} ${path}`,
        method,
        path,
        file,
        line: lineAt(src, n.start),
        registration: "direct-fastify",
        handlerNode: n.arguments.at(-1) ?? n,
      });
    }
  });
  return entries;
}

function findDef(root: string, file: string, name: string): FileRef | undefined {
  if (!existsSync(join(root, file))) return undefined;
  const src = read(join(root, file));
  let hit: FileRef | undefined;
  walk(parse(file, src), (n) => {
    if (hit) return;
    if (
      ((n.type === "MethodDefinition" ||
        n.type === "Property" ||
        n.type === "PropertyDefinition") &&
        keyOf(n.key) === name &&
        (n.type === "MethodDefinition" || isFn(n.value))) ||
      (n.type === "FunctionDeclaration" && n.id?.name === name) ||
      (n.type === "VariableDeclarator" && n.id?.name === name && isFn(n.init))
    )
      hit = { file, line: lineAt(src, n.start) };
  });
  return hit;
}

function findFactory(root: string, file: string, name: string, d = 0): string | undefined {
  if (d > 2 || !existsSync(join(root, file))) return undefined;
  const ast = parse(file, read(join(root, file))),
    imps = importsOf(ast, file);
  if (imps.has(name)) return imps.get(name)!.file;
  let found: string | undefined;
  walk(ast, (n) => {
    if (found || n.type !== "VariableDeclarator") return;
    if (n.id?.name === name)
      found = imps.get(
        (n.init?.type === "AwaitExpression" ? n.init.argument : n.init)?.callee?.name,
      )?.file;
    else if (n.id?.properties?.some((p: Ast) => p.value?.name === name || keyOf(p.key) === name)) {
      const bag = findFactory(root, file, n.init?.name, d + 1);
      if (bag) found = findFactory(root, bag, name, d + 1);
    }
  });
  return found;
}

function findRuntimeDefs(root: string, method: string): FileRef[] {
  const defs: FileRef[] = [],
    types = "src/shared/types.ts",
    rt = "src/server/harness/runtime.ts";
  if (existsSync(join(root, types))) {
    const src = read(join(root, types));
    walk(parse(types, src), (n) => {
      if (n.type === "TSInterfaceDeclaration" && n.id?.name === "Runtime")
        for (const m of n.body?.body ?? [])
          if (keyOf(m.key) === method) defs.push({ file: types, line: lineAt(src, m.start) });
    });
  }
  if (!existsSync(join(root, rt))) return defs;
  const src = read(join(root, rt));
  walk(parse(rt, src), (n) => {
    if (n.type !== "VariableDeclarator" || n.id?.name !== "runtime") return;
    const p = unwrap(n.init)?.properties?.find((x: Ast) => keyOf(x.key) === method);
    if (!p) return;
    defs.push({ file: rt, line: lineAt(src, p.start) });
    const val = unwrap(p.value),
      obj = val?.object?.name,
      prop = val?.property?.name;
    if (val?.type === "MemberExpression" && obj && prop) {
      const f = findFactory(root, rt, obj);
      if (f) defs.push(findDef(root, f, prop) ?? { file: f, line: 1 });
      return;
    }
    const rets: Ast[] = [];
    if (val?.type === "ArrowFunctionExpression")
      walk(
        val.body,
        (r) =>
          r.type === "ReturnStatement" &&
          walk(r.argument, (c) => c.type === "CallExpression" && rets.push(c)),
      );
    for (const c of rets) {
      const f =
        c.callee?.name && c.callee.name !== method
          ? findFactory(root, rt, c.callee.name)
          : undefined;
      if (f) {
        defs.push(findDef(root, f, c.callee.name) ?? { file: f, line: 1 });
        break;
      }
    }
  });
  return defs;
}

function findGlobalAccess(route: DeclaredRoute, root: string) {
  const auth: FileRef[] = [],
    botAccess: FileRef[] = [];
  const apiPath = route.path.startsWith("/api/") ? route.path : `/api${route.path}`;
  if (existsSync(join(root, "src/server/auth.ts"))) {
    const src = read(join(root, "src/server/auth.ts")),
      ast = parse("src/server/auth.ts", src);
    walk(ast, (n) => {
      if (/^(publicApiRoutes|selfAuthenticatedRoutes)$/.test(n.id?.name ?? ""))
        for (const el of n.init?.elements ?? [])
          if (str(el) === apiPath)
            auth.push({
              file: "src/server/auth.ts",
              line: lineAt(src, el.start),
              detail: n.id.name,
            });
    });
    if (!auth.length)
      walk(
        ast,
        (n) =>
          n.callee?.property?.name === "addHook" &&
          str(n.arguments?.[0]) === "onRequest" &&
          auth.push({
            file: "src/server/auth.ts",
            line: lineAt(src, n.start),
            detail: "session required",
          }),
      );
  }
  if (existsSync(join(root, "src/server/bot-access.ts"))) {
    const src = read(join(root, "src/server/bot-access.ts"));
    if (/^\/api\/bots\/:\w+(?:\/|$)/.test(apiPath)) {
      const i = src.split(/\r?\n/).findIndex((l) => l.startsWith("const scoped ="));
      if (i >= 0)
        botAccess.push({
          file: "src/server/bot-access.ts",
          line: i + 1,
          detail: "bot-scoped guard",
        });
    } else
      walk(parse("src/server/bot-access.ts", src), (n) => {
        if (n.id?.name !== "assistantRoutes") return;
        for (const p of unwrap(n.init)?.properties ?? [])
          if (keyOf(p.key) === `${route.method} ${apiPath}` && str(p.value))
            botAccess.push({
              file: "src/server/bot-access.ts",
              line: lineAt(src, p.start),
              detail: `scope: "${str(p.value)}"`,
            });
      });
  }
  return { auth, botAccess };
}

function analyzeHandler(entry: HandlerEntry, root: string) {
  const repos = new Map<string, { className: string; file: string }>(),
    sAbs = join(root, "src/server/store.ts");
  if (existsSync(sAbs)) {
    const ast = parse("src/server/store.ts", read(sAbs)),
      imps = importsOf(ast, "src/server/store.ts");
    walk(ast, (n) => {
      if (n.type === "ClassDeclaration" && n.id?.name === "Store")
        for (const m of n.body?.body ?? []) {
          const cls = m.typeAnnotation?.typeAnnotation?.typeName?.name,
            prop = keyOf(m.key),
            info = cls ? imps.get(cls) : undefined;
          if (
            m.type === "PropertyDefinition" &&
            prop &&
            cls &&
            info?.file.startsWith("src/server/store-")
          )
            repos.set(prop, { className: cls, file: info.file });
        }
    });
  }
  const src = read(join(root, entry.file)),
    fns = new Map<string, { node: Ast; line: number }>(),
    aliases = new Map<string, string>();
  walk(parse(entry.file, src), (n) => {
    if (n.type === "FunctionDeclaration" && n.id?.name)
      fns.set(n.id.name, { node: n, line: lineAt(src, n.start) });
    else if (n.type === "VariableDeclarator" && n.id?.name && isFn(n.init))
      fns.set(n.id.name, { node: n.init, line: lineAt(src, n.start) });
    const cls = n.typeAnnotation?.typeAnnotation?.typeName?.name,
      nm = n.type === "Identifier" ? n.name : n.type === "TSPropertySignature" ? n.key?.name : null;
    if (cls && nm)
      for (const info of repos.values()) if (info.className === cls) aliases.set(nm, info.file);
  });
  const seen = new Set<string>(),
    helpers: FileRef[] = [],
    checks: FileRef[] = [],
    rt = new Map<string, Candidate>(),
    pers = new Map<string, Candidate>();
  const scan = (node: Ast, via: string, depth: number) => {
    const locals = new Set<string>();
    walk(node, (n) => {
      if (n.object?.object?.name === "req" && n.object?.property?.name === "user")
        checks.push({ file: entry.file, line: lineAt(src, n.start), detail: `req.user (${via})` });
      if (n.type !== "CallExpression") return;
      const c = n.callee,
        line = lineAt(src, n.start),
        m = c?.property?.name;
      if (c?.type === "Identifier") {
        if (ACCESS_FNS.has(c.name))
          checks.push({
            file: entry.file,
            line,
            detail: via === "handler" ? c.name : `${c.name} (${via})`,
          });
        else if (depth < 2 && fns.has(c.name)) locals.add(c.name);
      } else if (m && c.object?.name === "runtime" && !rt.has(`runtime.${m}`)) {
        rt.set(`runtime.${m}`, {
          symbol: `runtime.${m}`,
          via,
          callFile: entry.file,
          callLine: line,
          defs: findRuntimeDefs(root, m),
        });
      } else if (
        m &&
        ((c.object?.object?.name === "store" && repos.has(c.object?.property?.name)) ||
          aliases.has(c.object?.name))
      ) {
        const isStore = c.object?.object?.name === "store",
          sym = isStore ? `store.${c.object.property.name}.${m}` : `${c.object.name}.${m}`;
        const file = isStore
          ? repos.get(c.object.property.name)!.file
          : aliases.get(c.object.name)!;
        if (!pers.has(sym))
          pers.set(sym, {
            symbol: sym,
            via,
            callFile: entry.file,
            callLine: line,
            defs: findDef(root, file, m) ? [findDef(root, file, m)!] : [],
          });
      }
    });
    if (depth < 2)
      for (const fn of locals)
        if (!seen.has(fn) && fns.get(fn)!.line !== entry.line) {
          seen.add(fn);
          helpers.push({ file: entry.file, line: fns.get(fn)!.line, detail: fn });
          scan(fns.get(fn)!.node, fn, depth + 1);
        }
  };
  if (entry.beforeRef && fns.has(entry.beforeRef)) {
    seen.add(entry.beforeRef);
    helpers.push({
      file: entry.file,
      line: fns.get(entry.beforeRef)!.line,
      detail: `${entry.beforeRef} (before)`,
    });
    scan(fns.get(entry.beforeRef)!.node, entry.beforeRef, 1);
  }
  scan(entry.handlerNode, "handler", 0);
  return {
    helpers: dedupe(helpers),
    accessChecks: dedupe(checks),
    runtimeCandidates: [...rt.values()],
    persistenceCandidates: [...pers.values()],
  };
}

export function findWebReferences(route: DeclaredRoute, root: string) {
  const calls: FileRef[] = [],
    pathRefs: FileRef[] = [],
    typeRefs: FileRef[] = [];
  const last =
    route.path
      .split("/")
      .filter((s) => s && !s.startsWith(":"))
      .at(-1) ?? "";
  for (const abs of listFiles(
    join(root, "src"),
    (r) => /\.(ts|tsx)$/.test(r) && !/^src\/(server|shared)\//.test(r),
    root,
  )) {
    const f = rel(root, abs),
      src = read(abs);
    if (!src.includes(route.key) && !(last && src.includes(last))) continue;
    const ast = parse(f, src),
      typed = new Set(["request", "routeUrl"]),
      skip = new Set<Ast>();
    for (const [l, i] of importsOf(ast, f))
      if (
        /client-api\.ts$|shared\/api\.ts$/.test(i.file) &&
        /^(request|routeUrl)$/.test(i.imported)
      )
        typed.add(l);
    walk(ast, (n) => {
      if (skip.has(n)) return;
      if (
        n.type === "TSTypeReference" &&
        /^Api(Response|Body|Query|Params)$/.test(n.typeName?.name ?? "") &&
        str(n.typeArguments?.params?.[0]?.literal) === route.key
      )
        typeRefs.push({ file: f, line: lineAt(src, n.start), detail: "type ref" });
      else if (n.type === "CallExpression") {
        const fn = n.callee?.name,
          arg0 = n.arguments?.[0];
        if (fn && typed.has(fn) && str(arg0) === route.key) {
          calls.push({ file: f, line: lineAt(src, n.start), detail: fn });
          skip.add(arg0);
          return;
        }
        const p = tplPath(arg0);
        if (
          !p?.startsWith("/") ||
          !pathMatches(p, route.path) ||
          !/^(api|write|fetch|EventSource)$/.test(fn ?? "")
        )
          return;
        skip.add(arg0);
        const mp = n.arguments?.[1]?.properties?.find((x: Ast) => keyOf(x.key) === "method");
        const m =
          (mp && str(mp.value))?.toUpperCase() ??
          (fn === "write"
            ? (str(n.arguments?.[2])?.toUpperCase() ?? "POST")
            : fn === "EventSource"
              ? "GET"
              : null);
        if (m === route.method || (!m && route.method === "GET"))
          calls.push({ file: f, line: lineAt(src, n.start), detail: `${m ?? "GET"} literal` });
        else if (!m) pathRefs.push({ file: f, line: lineAt(src, n.start), detail: p });
      } else if (
        (n.type === "Literal" || n.type === "TemplateLiteral") &&
        tplPath(n)?.startsWith("/") &&
        tplPath(n) !== route.key &&
        pathMatches(tplPath(n)!, route.path)
      )
        pathRefs.push({ file: f, line: lineAt(src, n.start), detail: tplPath(n)! });
    });
  }
  return { calls: dedupe(calls), pathRefs: dedupe(pathRefs), typeRefs: dedupe(typeRefs) };
}

function swiftParen(src: string, open: number): number {
  for (let i = open, d = 0; i < src.length; i++) {
    if (src[i] === "/" && src[i + 1] === "/") {
      if ((i = src.indexOf("\n", i + 2)) < 0) return -1;
    } else if (src[i] === '"')
      for (i++; i < src.length && src[i] !== '"'; i++)
        i =
          src[i] === "\\" && src[i + 1] === "("
            ? swiftParen(src, i + 1)
            : i + (src[i] === "\\" ? 1 : 0);
    else if (src[i] === "(") d++;
    else if (src[i] === ")" && --d === 0) return i;
  }
  return -1;
}

const normSwift = (raw: string) => {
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
    /\b(?:api|client|context\.api|\$0\.api|requested)\.(get|changed|publicGet|publicWrite|write|delete|events|file)\s*\(/g;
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
      const body = src.slice(m.index + m[0].length, close),
        t = body.trim();
      const method =
        body.match(/\bmethod\s*:\s*"([A-Z]+)"/)?.[1] ??
        (/write/i.test(fn) ? "POST" : fn === "delete" ? "DELETE" : "GET");
      if (method !== route.method || !t.startsWith('"')) continue;
      let eq = 1;
      while (eq < t.length && t[eq] !== '"')
        eq =
          t[eq] === "\\" && t[eq + 1] === "("
            ? swiftParen(t, eq + 1) + 1
            : eq + (t[eq] === "\\" ? 2 : 1);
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

export function findFixtures(
  route: DeclaredRoute,
  root: string,
  manifest: Record<string, ApiRouteContractEntry> = apiRouteManifest,
) {
  const entry = manifest[route.key];
  const out: {
    manifestEntry?: ApiRouteContractEntry;
    manifestLine?: FileRef;
    primaryJson?: FileRef;
    swiftCheck?: FileRef;
    domainRefs: FileRef[];
    extraFixtures: FileRef[];
  } = { domainRefs: [], extraFixtures: [] };
  if (entry) {
    out.manifestEntry = entry;
    const mPath = join(root, "tests/helpers/native-contract/manifest.ts");
    const mIdx = existsSync(mPath)
      ? read(mPath)
          .split(/\r?\n/)
          .findIndex((l) => l.includes(`"${route.key}":`))
      : -1;
    if (mIdx >= 0)
      out.manifestLine = {
        file: "tests/helpers/native-contract/manifest.ts",
        line: mIdx + 1,
        detail: "fixture" in entry ? `fixture: ${entry.fixture}` : `exempt: ${entry.exempt}`,
      };
    if ("fixture" in entry) {
      const n = entry.fixture,
        jr = `ios/AgentInterfaceTests/Contract/${n}.json`,
        sw = join(root, "ios/AgentInterfaceTests/ContractFixtureTests.swift");
      out.primaryJson = {
        file: jr,
        line: 1,
        detail: existsSync(join(root, jr)) ? n : `${n} (missing)`,
      };
      const sIdx = existsSync(sw)
        ? read(sw)
            .split(/\r?\n/)
            .findIndex((l) => new RegExp(`^\\s*"${esc(n)}"\\s*:\\s*check\\(`).test(l))
        : -1;
      if (sIdx >= 0)
        out.swiftCheck = {
          file: "ios/AgentInterfaceTests/ContractFixtureTests.swift",
          line: sIdx + 1,
          detail: `check(${n})`,
        };
      for (const abs of listFiles(
        join(root, "tests/helpers/native-contract/domains"),
        (r) => r.endsWith(".ts"),
        root,
      ))
        read(abs)
          .split(/\r?\n/)
          .forEach(
            (l, i) =>
              l.includes(`"${n}"`) &&
              out.domainRefs.push({ file: rel(root, abs), line: i + 1, detail: n }),
          );
    }
  }
  const cDir = join(root, "ios/AgentInterfaceTests/Contract"),
    primary = entry && "fixture" in entry ? entry.fixture : null;
  if (route.source === "api-routes" && existsSync(cDir))
    for (const f of readdirSync(cDir).sort()) {
      if (!f.endsWith(".json") || f.slice(0, -5) === primary) continue;
      try {
        const req = (JSON.parse(read(join(cDir, f))) as { request?: unknown }).request;
        if (typeof req === "string" && matchesApiRoute(req, route.key as ApiRoute))
          out.extraFixtures.push({
            file: `ios/AgentInterfaceTests/Contract/${f}`,
            line: 1,
            detail: req,
          });
      } catch {
        /* ignore malformed JSON */
      }
    }
  return out;
}

export function findRegressionTests(route: DeclaredRoute, root: string) {
  const exact: FileRef[] = [],
    pathOnly: FileRef[] = [],
    swiftTests: FileRef[] = [],
    keyRe = new RegExp(`["'\`]${esc(route.key)}["'\`]`);
  for (const abs of listFiles(
    join(root, "tests"),
    (r) => r.endsWith(".test.ts") && r !== "tests/native-contract.test.ts",
    root,
  )) {
    const f = rel(root, abs),
      lines = read(abs).split(/\r?\n/);
    let eL = 0,
      eC = 0,
      pL = 0,
      pC = 0;
    lines.forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return;
      if (keyRe.test(line)) {
        eC++;
        eL ||= i + 1;
        return;
      }
      for (const sm of line.matchAll(/(["'`])(\/(?:api\/)?[^"'`]+)\1/g)) {
        if (!pathMatches(sm[2]!.replace(/\$\{[^}]*\}/g, ":param"), route.path)) continue;
        const m = lines
          .slice(Math.max(0, i - 3), i + 4)
          .join(" ")
          .match(/\bmethod\s*:\s*["'](GET|POST|PUT|PATCH|DELETE)["']/i)?.[1]
          ?.toUpperCase();
        if (m && m !== route.method) continue;
        if (m === route.method) {
          eC++;
          eL ||= i + 1;
        } else {
          pC++;
          pL ||= i + 1;
        }
      }
    });
    if (eL)
      exact.push(eC > 1 ? { file: f, line: eL, detail: `${eC} matches` } : { file: f, line: eL });
    else if (pL)
      pathOnly.push({
        file: f,
        line: pL,
        detail:
          pC > 1 ? `${pC} path matches (method unverified)` : "path match (method unverified)",
      });
  }
  for (const abs of listFiles(
    join(root, "ios/AgentInterfaceTests"),
    (r) => r.endsWith(".swift") && !r.endsWith("/ContractFixtureTests.swift"),
    root,
  )) {
    let first = 0,
      count = 0;
    read(abs)
      .split(/\r?\n/)
      .forEach((line, i) => {
        for (const sm of line.matchAll(/"(\/(?:api\/)?(?:[^"\\]|\\.)*)"/g))
          if (pathMatches(normSwift(sm[1]!), route.path)) {
            count++;
            first ||= i + 1;
          }
      });
    if (first)
      swiftTests.push({
        file: rel(root, abs),
        line: first,
        detail:
          count > 1
            ? `${count} path matches (method unverified)`
            : "path match (method unverified)",
      });
  }
  return { exact: dedupe(exact), pathOnly: dedupe(pathOnly), swiftTests: dedupe(swiftTests) };
}

export function loadAllRoutes(root: string) {
  const api = existsSync(join(root, "src/shared/api.ts"))
    ? extractApiRoutesFromSource(read(join(root, "src/shared/api.ts")))
    : [];
  const serverRoutes = listFiles(join(root, "src/server"), (r) => r.endsWith(".ts"), root).flatMap(
    (a) => extractServerRoutesFromSource(read(a), rel(root, a)),
  );
  const byKey = new Map(api.map((r) => [r.key, r]));
  for (const s of serverRoutes)
    if (!byKey.has(s.key))
      byKey.set(s.key, {
        key: s.key,
        method: s.method,
        path: s.path,
        file: s.file,
        line: s.line,
        spec: "direct Fastify route",
        source: "direct-fastify",
      });
  return {
    declared: [...byKey.values()].sort(
      (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
    ),
    serverRoutes,
  };
}

export function resolveRoute(
  parsed: ReturnType<typeof parseRouteInput>,
  declared: DeclaredRoute[],
) {
  if (!parsed.path)
    return { error: `Could not parse route "${parsed.rawQuery}".`, suggestions: [] as string[] };
  const exact = parsed.method
    ? declared.find((r) => r.key === `${parsed.method} ${parsed.path}`)
    : undefined;
  if (exact) return { route: exact, suggestions: [] as string[] };
  const c = cleanRoutePath(parsed.path).split("/");
  const scored = declared
    .map((route) => {
      const p = cleanRoutePath(route.path).split("/");
      if ((parsed.method && route.method !== parsed.method) || c.length !== p.length)
        return { route, s: -1 };
      let s = 0;
      for (let i = 0; i < p.length; i++)
        if (p[i] === c[i]) s += 3;
        else if (p[i]?.startsWith(":") && c[i]) s += c[i]?.startsWith(":") ? 2 : 1;
        else return { route, s: -1 };
      return { route, s };
    })
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s);
  if (scored.length) {
    const best = scored.filter((x) => x.s === scored[0]!.s).map((x) => x.route);
    return best.length === 1
      ? { route: best[0]!, suggestions: [] as string[] }
      : {
          error: `Ambiguous route "${parsed.rawQuery}". Specify the HTTP method:`,
          suggestions: best.map((r) => r.key),
        };
  }
  const qSegs = new Set(c.filter((s) => s && !s.startsWith(":")));
  return {
    error: `Unknown route "${parsed.rawQuery}".`,
    suggestions: declared
      .map((r) => ({
        key: r.key,
        s:
          r.path.split("/").filter((x) => qSegs.has(x)).length +
          (parsed.method === r.method ? 0.5 : 0),
      }))
      .filter((x) => x.s >= 1)
      .sort((a, b) => b.s - a.s)
      .slice(0, 6)
      .map((x) => x.key),
  };
}

export function traceRoute(
  input: string | string[],
  opts: { repoRoot?: string; manifest?: Record<string, ApiRouteContractEntry> } = {},
) {
  const root = resolve(opts.repoRoot ?? fileURLToPath(new URL("..", import.meta.url))),
    parsed = parseRouteInput(Array.isArray(input) ? input : [input]);
  const { declared, serverRoutes } = loadAllRoutes(root),
    res = resolveRoute(parsed, declared);
  if (!res.route)
    throw new Error(
      `${res.error}${res.suggestions.length ? `\nDid you mean:\n${res.suggestions.map((s) => `  ${s}`).join("\n")}` : ""}`,
    );
  const route = res.route,
    handlers: { entry: FileRef; before?: FileRef; helpers: FileRef[] }[] = [],
    hChecks: FileRef[] = [],
    runtimeCandidates: Candidate[] = [],
    persistenceCandidates: Candidate[] = [];
  for (const h of serverRoutes.filter((s) => s.key === route.key)) {
    const a = analyzeHandler(h, root),
      before = h.beforeRef ? a.helpers.find((x) => x.detail?.includes("(before)")) : undefined;
    handlers.push({
      entry: { file: h.file, line: h.line, detail: h.registration },
      ...(before ? { before } : {}),
      helpers: a.helpers.filter((x) => x !== before),
    });
    hChecks.push(...a.accessChecks);
    runtimeCandidates.push(...a.runtimeCandidates);
    persistenceCandidates.push(...a.persistenceCandidates);
  }
  const g = findGlobalAccess(route, root);
  return {
    query: parsed.rawQuery,
    route,
    declaration:
      route.source === "api-routes"
        ? { file: route.file, line: route.line, detail: route.spec }
        : null,
    handlers,
    accessChecks: { auth: g.auth, botAccess: g.botAccess, handlerChecks: dedupe(hChecks) },
    web: findWebReferences(route, root),
    swift: findSwiftReferences(route, root),
    runtimeCandidates,
    persistenceCandidates,
    fixtures: findFixtures(route, root, opts.manifest ?? apiRouteManifest),
    tests: findRegressionTests(route, root),
  };
}

function main() {
  const args = process.argv.slice(2),
    parsed = parseRouteInput(args),
    root = fileURLToPath(new URL("..", import.meta.url));
  if (parsed.help)
    return console.log('Usage: pnpm trace "<METHOD> /path" [--json] | pnpm trace --list');
  if (parsed.list)
    return console.log(
      parsed.json
        ? JSON.stringify(
            loadAllRoutes(root).declared.map((r) => r.key),
            null,
            2,
          )
        : loadAllRoutes(root)
            .declared.map((r) => r.key)
            .join("\n"),
    );
  if (!parsed.rawQuery) {
    console.error('Usage: pnpm trace "<METHOD> /path" [--json] | pnpm trace --list');
    process.exit(1);
  }
  try {
    const res = traceRoute(args, { repoRoot: root });
    console.log(parsed.json ? JSON.stringify(res, null, 2) : formatTrace(res));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
)
  main();
