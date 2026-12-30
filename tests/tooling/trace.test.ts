import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { apiRouteManifest } from "../helpers/native-contract/manifest.ts";
import {
  extractApiRoutesFromSource,
  extractServerRoutesFromSource,
  findFixtures,
  findRegressionTests,
  findWebReferences,
  loadAllRoutes,
  parseRouteInput,
  resolveRoute,
  traceRoute,
  type DeclaredRoute,
} from "../../scripts/trace.ts";
import { cleanRoutePath, findSwiftReferences } from "../../scripts/trace-references.ts";
import { formatTrace } from "../../scripts/trace-format.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const tempDirs: string[] = [];

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "trace-tool-test-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("route parsing and matching", () => {
  it("normalizes /api prefixes, queries, fragments, and trailing slashes", () => {
    expect(cleanRoutePath("/api/bots/ranch/messages/?turns=10#top")).toBe("/bots/ranch/messages");
    expect(cleanRoutePath("bots/:id/draft")).toBe("/bots/:id/draft");
    expect(cleanRoutePath("/api")).toBe("/");
    expect(cleanRoutePath("/api/")).toBe("/");
  });

  it("parses quoted, split-token, lowercase, path-only, and flag inputs", () => {
    expect(parseRouteInput(["post /api/bots/ranch/messages?x=1", "--json"])).toEqual({
      method: "POST",
      path: "/bots/ranch/messages",
      rawQuery: "POST /bots/ranch/messages",
      json: true,
      list: false,
      help: false,
    });
    expect(parseRouteInput(["POST", "/bots/:id/messages"])).toEqual({
      method: "POST",
      path: "/bots/:id/messages",
      rawQuery: "POST /bots/:id/messages",
      json: false,
      list: false,
      help: false,
    });
    expect(parseRouteInput(["/bots/:id/draft"])).toMatchObject({
      method: null,
      path: "/bots/:id/draft",
    });
  });

  it("prefers static segments over parameter segments and rejects ambiguous or unknown routes", () => {
    const declared: DeclaredRoute[] = [
      {
        key: "GET /routines/:id",
        method: "GET",
        path: "/routines/:id",
        file: "src/shared/api.ts",
        line: 1,
        spec: "",
        source: "api-routes",
      },
      {
        key: "GET /routines/templates",
        method: "GET",
        path: "/routines/templates",
        file: "src/shared/api.ts",
        line: 2,
        spec: "",
        source: "api-routes",
      },
      {
        key: "PUT /bots/:id/draft",
        method: "PUT",
        path: "/bots/:id/draft",
        file: "src/shared/api.ts",
        line: 3,
        spec: "",
        source: "api-routes",
      },
      {
        key: "GET /bots/:id/draft",
        method: "GET",
        path: "/bots/:id/draft",
        file: "src/shared/api.ts",
        line: 4,
        spec: "",
        source: "api-routes",
      },
    ];

    expect(resolveRoute(parseRouteInput(["GET /routines/templates"]), declared).route?.key).toBe(
      "GET /routines/templates",
    );
    expect(resolveRoute(parseRouteInput(["GET /routines/abc"]), declared).route?.key).toBe(
      "GET /routines/:id",
    );

    const ambiguous = resolveRoute(parseRouteInput(["/bots/:id/draft"]), declared);
    expect(ambiguous.route).toBeUndefined();
    expect(ambiguous.error).toContain("Ambiguous");
    expect(ambiguous.suggestions).toEqual(["PUT /bots/:id/draft", "GET /bots/:id/draft"]);

    const unknown = resolveRoute(parseRouteInput(["DELETE /bots/:id/nope"]), declared);
    expect(unknown.route).toBeUndefined();
    expect(unknown.error).toContain("Unknown route");
    expect(unknown.suggestions.length).toBeGreaterThan(0);

    const malformed = resolveRoute(parseRouteInput(["not-a-route"]), declared);
    expect(malformed.error).toContain("Could not parse route");
  });
});

describe("static scanners on synthetic repos", () => {
  it("extracts loop-registered apiRoute entries and direct Fastify /api routes", () => {
    const serverSource = `
      for (const route of ["PUT /bots/:id/memory/:target", "PATCH /bots/:id/memory/:target"] as const)
        apiRoute(app, route, { before: checkMem, body: memorySave }, async (req, body) => {
          return save(req.params.id, body);
        });
      const before = () => signedIn();
      apiRoute(app, "GET /sample", {before: () => requireCapability("sample")}, async () => ({}));
      app.get("/api/health/ready", async () => ({ ok: true }));
      app.get("/native/sign-in", async () => "ignored outside /api");
    `;
    const entries = extractServerRoutesFromSource(serverSource, "src/server/sample.ts");
    expect(entries.map((e) => `${e.key}:${e.registration}:${e.beforeRef ?? ""}`)).toEqual([
      "PUT /bots/:id/memory/:target:apiRoute:checkMem",
      "PATCH /bots/:id/memory/:target:apiRoute:checkMem",
      "GET /sample:apiRoute:",
      "GET /health/ready:direct-fastify:",
    ]);
  });

  it("extracts ApiRoutes keys while ignoring unrelated interfaces", () => {
    const source = `
      export interface Other { "GET /nope": { response: string }; }
      export interface ApiRoutes {
        "GET /items": { response: Item[] };
        "POST /items/:id": { body: Input; response: Item };
      }
      export type ApiRoute = keyof ApiRoutes;
    `;
    expect(extractApiRoutesFromSource(source).map((r) => `${r.key}@${r.line}`)).toEqual([
      "GET /items@4",
      "POST /items/:id@5",
    ]);
  });

  it("finds web import aliases and ignores conflicting methods", () => {
    const root = makeTempRepo({
      "src/app/feature.tsx": `
        import { request as apiRequest, routeUrl as buildUrl } from "../client-api";
        export function send(id: string) {
          const url = buildUrl("POST /bots/:id/messages", { id });
          return apiRequest("POST /bots/:id/messages", { params: { id }, body: { text: url } });
        }
      `,
      "src/app/other.ts": `
        import { write } from "../client-api";
        export const remove = (id: string) => write(\`/bots/\${id}/messages\`, {}, "DELETE");
      `,
      "src/app/typed.ts": `
        import type { ApiResponse } from "../shared/api";
        export type Receipt = ApiResponse<"POST /bots/:id/messages">;
      `,
    });
    const route: DeclaredRoute = {
      key: "POST /bots/:id/messages",
      method: "POST",
      path: "/bots/:id/messages",
      file: "src/shared/api.ts",
      line: 1,
      spec: "",
      source: "api-routes",
    };

    const web = findWebReferences(route, root);
    expect(web.calls.map((c) => `${c.file}:${c.line}`)).toEqual([
      "src/app/feature.tsx:4",
      "src/app/feature.tsx:5",
    ]);
    expect(web.pathRefs).toEqual([]);
    expect(web.typeRefs.map((t) => `${t.file}:${t.line}`)).toEqual(["src/app/typed.ts:3"]);
  });

  it("deduplicates multiline Swift api.write calls and separates DebugFixtures", () => {
    const root = makeTempRepo({
      "ios/AgentInterface/Drafts.swift": `
        func save(botId: String, draft: Draft) async throws -> SavedDraft {
          try await api.write(
            "/bots/\\(APIClient.component(botId))/draft", draft, method: "PUT")
        }
      `,
      "ios/AgentInterface/Unfinished.swift": 'api.write("/bots/\\(oops", draft)',
      "ios/AgentInterface/WrongMethod.swift": `
        func del(botId: String) async throws {
          try await api.write("/bots/\\(APIClient.component(botId))/draft", Empty(), method: "DELETE")
        }
      `,
      "ios/AgentInterface/DebugFixtures.swift": `
        if path == "/api/bots/ranch/draft" { return Data() }
      `,
    });
    const route: DeclaredRoute = {
      key: "PUT /bots/:id/draft",
      method: "PUT",
      path: "/bots/:id/draft",
      file: "src/shared/api.ts",
      line: 1,
      spec: "",
      source: "api-routes",
    };

    const swift = findSwiftReferences(route, root);
    expect(swift.calls).toEqual([
      { file: "ios/AgentInterface/Drafts.swift", line: 3, detail: "api.write" },
    ]);
    expect(swift.pathRefs).toEqual([]);
    expect(swift.debugFixtures).toEqual([
      {
        file: "ios/AgentInterface/DebugFixtures.swift",
        line: 2,
        detail: "/api/bots/ranch/draft",
      },
    ]);
  });

  it("discovers regression tests across nested subdirectories and skips conflicting methods and native-contract.test.ts", () => {
    const root = makeTempRepo({
      "tests/native-contract.test.ts": `const x = "POST /bots/:id/messages";`,
      "tests/server/messages.test.ts": `
        app.inject({
          method: "POST",
          url: "/api/bots/ranch/messages",
        });
      `,
      "tests/ui/composer.test.ts": `
        const hit = "/bots/shared/messages";
      `,
      "tests/server/wrong-method.test.ts": `
        app.inject({
          method: "DELETE",
          url: "/api/bots/ranch/messages",
        });
      `,
      "tests/nested/deep/retry.test.ts": `
        expect(route).toBe("POST /bots/:id/messages");
      `,
    });
    const route: DeclaredRoute = {
      key: "POST /bots/:id/messages",
      method: "POST",
      path: "/bots/:id/messages",
      file: "src/shared/api.ts",
      line: 1,
      spec: "",
      source: "api-routes",
    };

    const found = findRegressionTests(route, root);
    expect(found.exact.map((r) => r.file)).toEqual([
      "tests/nested/deep/retry.test.ts",
      "tests/server/messages.test.ts",
    ]);
    expect(found.pathOnly.map((r) => r.file)).toEqual(["tests/ui/composer.test.ts"]);
    expect(found.exact.some((r) => r.file.includes("wrong-method"))).toBe(false);
    expect(found.pathOnly.some((r) => r.file.includes("native-contract"))).toBe(false);
  });

  it("ignores malformed contract fixture JSON files while finding valid variant fixtures", () => {
    const root = makeTempRepo({
      "tests/helpers/native-contract/manifest.ts": `
        export const apiRouteManifest = {
          "PUT /bots/:id/draft": { fixture: "bot-draft-save" },
        };
      `,
      "ios/AgentInterfaceTests/Contract/bot-draft-save.json": JSON.stringify({
        request: "PUT /api/bots/home/draft",
      }),
      "ios/AgentInterfaceTests/Contract/bot-draft-conflict.json": JSON.stringify({
        request: "PUT /api/bots/home/draft",
      }),
      "ios/AgentInterfaceTests/Contract/broken.json": "{ not json",
      "ios/AgentInterfaceTests/ContractFixtureTests.swift": `
        "bot-draft-save": check(SavedDraft.self) { _ in },
      `,
      "tests/helpers/native-contract/domains/drafts.ts": `
        const fixtures = ["bot-draft-save"];
      `,
    });
    const route: DeclaredRoute = {
      key: "PUT /bots/:id/draft",
      method: "PUT",
      path: "/bots/:id/draft",
      file: "src/shared/api.ts",
      line: 1,
      spec: "",
      source: "api-routes",
    };

    const fixtures = findFixtures(route, root, {
      "PUT /bots/:id/draft": { fixture: "bot-draft-save" },
    });
    expect(fixtures.primaryJson?.file).toBe("ios/AgentInterfaceTests/Contract/bot-draft-save.json");
    expect(fixtures.swiftCheck?.line).toBe(2);
    expect(fixtures.domainRefs.map((r) => r.file)).toEqual([
      "tests/helpers/native-contract/domains/drafts.ts",
    ]);
    expect(fixtures.extraFixtures.map((r) => r.file)).toEqual([
      "ios/AgentInterfaceTests/Contract/bot-draft-conflict.json",
    ]);
  });
});

describe("repository integration", () => {
  it("follows spread and inline access hooks", () => {
    for (const route of ["PATCH /bots/:id/inference", "PUT /bots/:id/skills"]) {
      const result = traceRoute(route, { repoRoot });
      expect(result.handlers[0]?.before).toBeDefined();
      expect(
        result.accessChecks.handlerChecks.some((c) => c.detail?.includes("requireCapability")),
      ).toBe(true);
    }
  });
  it("follows services through member calls and conditional runtime spreads", () => {
    for (const [route, file] of [
      ["GET /groups", "native-groups.ts"],
      ["GET /computer", "native-computer.ts"],
    ] as const) {
      const result = traceRoute(route, { repoRoot });
      expect(result.runtimeCandidates.flatMap((c) => c.defs.map((d) => d.file))).toContain(
        "src/server/harness/" + file,
      );
    }
  });
  it("finds Swift uploads, labeled data requests and direct Fastify fixtures", () => {
    const { declared } = loadAllRoutes(repoRoot);
    const route = (key: string) => declared.find((r) => r.key === key)!;
    expect(
      findSwiftReferences(route("POST /bots/:id/uploads"), repoRoot).calls.some(
        (c) => c.detail === "api.upload",
      ),
    ).toBe(true);
    expect(
      findSwiftReferences(route("DELETE /google/client"), repoRoot).calls.some(
        (c) => c.detail === "api.data",
      ),
    ).toBe(true);
    expect(
      findFixtures(route("GET /auth/config"), repoRoot).extraFixtures.map((f) => f.file),
    ).toContain("ios/AgentInterfaceTests/Contract/auth-config.json");
  });
  it("traces POST /bots/:id/messages end to end with exact navigable locations", () => {
    const result = traceRoute("POST /bots/:id/messages", { repoRoot });
    expect(result.declaration?.file).toBe("src/shared/api.ts");
    expect(result.handlers[0]?.entry.file).toBe("src/server/conversation-routes.ts");
    expect(result.handlers[0]?.helpers.some((h) => h.detail === "submit")).toBe(true);

    expect(result.accessChecks.auth.some((r) => r.file === "src/server/auth.ts")).toBe(true);
    expect(result.accessChecks.botAccess.some((r) => r.file === "src/server/bot-access.ts")).toBe(
      true,
    );
    expect(
      result.accessChecks.handlerChecks.some((r) => r.detail?.includes("requireCapability")),
    ).toBe(true);

    expect(result.web.calls.some((r) => r.file === "src/app/use-submission.ts")).toBe(true);
    expect(result.web.calls.some((r) => r.file === "src/components/BrainDumpDialog.tsx")).toBe(
      true,
    );
    expect(
      result.swift.calls.some((r) => r.file === "ios/AgentInterface/AppStore+Sending.swift"),
    ).toBe(true);

    const submitRuntime = result.runtimeCandidates.find((c) => c.symbol === "runtime.submit");
    expect(submitRuntime?.defs.map((d) => d.file)).toEqual([
      "src/shared/types.ts",
      "src/server/harness/runtime.ts",
      "src/server/harness/submission-controller.ts",
    ]);
    expect(
      result.persistenceCandidates.some((c) =>
        c.defs.some((d) => d.file === "src/server/store-submissions.ts"),
      ),
    ).toBe(true);

    expect(result.fixtures.primaryJson?.file).toBe(
      "ios/AgentInterfaceTests/Contract/message-submit.json",
    );
    expect(result.fixtures.swiftCheck?.file).toBe(
      "ios/AgentInterfaceTests/ContractFixtureTests.swift",
    );
    expect(result.tests.exact.length).toBeGreaterThan(0);

    const formatted = formatTrace(result);
    expect(formatted).toContain("Trace: POST /bots/:id/messages");
    expect(formatted).toContain("Runtime candidates (static handler scan)");
    expect(formatted).toContain("Persistence candidates (static handler scan)");
  });

  it("resolves loop-registered, exempted, and direct Fastify routes", () => {
    const memory = traceRoute("PUT /bots/:id/memory/:target", { repoRoot });
    expect(memory.handlers[0]?.entry.file).toBe("src/server/experience.ts");
    expect(memory.fixtures.manifestEntry).toEqual({ exempt: "web-only" });
    expect(
      memory.runtimeCandidates.some(
        (c) =>
          c.symbol === "runtime.experienceRequest" &&
          c.defs.some((d) => d.file === "src/server/harness/native-experience.ts"),
      ),
    ).toBe(true);

    const health = traceRoute("GET /api/health", { repoRoot });
    expect(health.declaration).toBeNull();
    expect(health.handlers[0]?.entry.file).toBe("src/server/app.ts");
    expect(health.accessChecks.auth[0]?.detail).toContain("publicApiRoutes");
    expect(health.accessChecks.botAccess[0]?.detail).toContain('scope: "none"');
  });

  it("resolves every route in apiRouteManifest to a declaration and Fastify handler", () => {
    const { declared, serverRoutes } = loadAllRoutes(repoRoot);
    const declaredKeys = new Set(
      declared.filter((r) => r.source === "api-routes").map((r) => r.key),
    );
    const handlerKeys = new Set(serverRoutes.map((s) => s.key));

    const missingDeclared: string[] = [];
    const missingHandler: string[] = [];
    for (const key of Object.keys(apiRouteManifest)) {
      if (!declaredKeys.has(key)) missingDeclared.push(key);
      if (!handlerKeys.has(key)) missingHandler.push(key);
    }

    expect(missingDeclared).toEqual([]);
    expect(missingHandler).toEqual([]);
  });

  it("runs as a CLI with non-zero exit on unknown routes and valid JSON with --json", () => {
    const tsxBin = join(repoRoot, "node_modules/.bin/tsx");
    const scriptPath = join(repoRoot, "scripts/trace.ts");

    const ok = spawnSync(tsxBin, [scriptPath, "POST /bots/ranch/messages", "--json"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(ok.status, ok.stderr).toBe(0);
    const payload = JSON.parse(ok.stdout) as { route: { key: string } };
    expect(payload.route.key).toBe("POST /bots/:id/messages");

    const fail = spawnSync(tsxBin, [scriptPath, "POST /does/not/exist"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain("Unknown route");
  });
});
