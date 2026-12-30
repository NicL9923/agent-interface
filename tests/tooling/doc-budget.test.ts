import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTHORING_GUIDANCE,
  COMMENT_PATH_ALLOWLIST,
  checkDocBudget,
  countWords,
  discoverMarkdownFiles,
  extractBacktickedApiRoutes,
  extractBacktickedEnvVars,
  extractCanonicalEnvKeys,
  extractCommentRepoPaths,
  extractDefinedApiRoutes,
  extractHeadingSlugs,
  normalizeApiRoutePath,
  slugifyHeading,
  validateDocApiRoutes,
  validateDocEnvVars,
  type DocBudgetConfig,
} from "../../scripts/check-doc-budget.ts";

const tempDirs: string[] = [];

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "doc-budget-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("documentation budget and Markdown link guard", () => {
  it("counts word tokens consistently regardless of table pipes, dividers, or line wrapping", () => {
    const tableDoc = [
      "| Key | Value |",
      "| --- | ----- |",
      "| `APP_ORIGIN` | https://example.test |",
      "| Don't | it’s café-ready |",
    ].join("\n");
    const wrapped = "Key Value\nAPP_ORIGIN https example test\nDon't it’s café-ready";

    expect(countWords(tableDoc)).toBe(countWords(wrapped));
    expect(countWords(tableDoc)).toBe(9);
    expect(countWords("--- | *** | !!!")).toBe(0);
  });

  it("slugifies GFM headings including ampersands, punctuation, inline formatting, and duplicates", () => {
    expect(slugifyHeading("Per-owner & shared Unix user isolation (opt-in)")).toBe(
      "per-owner--shared-unix-user-isolation-opt-in",
    );
    expect(slugifyHeading("Use `pnpm run build` with [Vite](https://vite.dev)")).toBe(
      "use-pnpm-run-build-with-vite",
    );

    const md = [
      "# Overview",
      "## Setup",
      "```md",
      "## Fake Heading Inside Backtick Fence",
      "```",
      "~~~markdown",
      "## Fake Heading Inside Tilde Fence",
      "~~~",
      "## Setup",
      "### Setup",
      "## Per-owner & shared Unix user isolation (opt-in)",
    ].join("\n");

    const slugs = extractHeadingSlugs(md);
    expect([...slugs]).toEqual([
      "overview",
      "setup",
      "setup-1",
      "setup-2",
      "per-owner--shared-unix-user-isolation-opt-in",
    ]);
  });

  it("passes at the exact word ceiling and fails with authoring guidance when over budget", () => {
    const body = "# Title\n\none two three four five\n";
    const words = countWords(body);
    const rootDir = makeTempRepo({ "README.md": body });

    const ok = checkDocBudget({
      rootDir,
      config: { budgets: { "README.md": words }, excluded: [] },
    });
    expect(ok).toEqual([{ file: "README.md", words, budget: words }]);

    expect(() =>
      checkDocBudget({
        rootDir,
        config: { budgets: { "README.md": words - 1 }, excluded: [] },
      }),
    ).toThrow(
      new RegExp(
        `README\\.md: ${words} words exceeds budget of ${words - 1} words \\(\\+1 words\\)[\\s\\S]*${AUTHORING_GUIDANCE.slice(0, 40)}`,
      ),
    );
  });

  it("ignores generated Playwright reports only at the project root", () => {
    const rootDir = makeTempRepo({
      "test-results/expected-failure/error-context.md": "Playwright trace",
      "playwright-report/data/output.md": "Playwright report",
      "docs/test-results/Guide.md": "Guide",
    });
    const config = { budgets: { "docs/test-results/Guide.md": 10 }, excluded: [] };
    expect(checkDocBudget({ rootDir, config })).toEqual([
      { file: "docs/test-results/Guide.md", words: 1, budget: 10 },
    ]);
  });

  it("rejects uncovered docs, stale entries, overlap, unsorted keys, and invalid config values", () => {
    const rootDir = makeTempRepo({
      "README.md": "# Root\n",
      "docs/Guide.md": "# Guide\n",
      "docs/Legacy.md": "# Legacy\n",
    });

    // Missing from config
    expect(() =>
      checkDocBudget({
        rootDir,
        config: { budgets: { "README.md": 50 }, excluded: ["docs/Legacy.md"] },
      }),
    ).toThrow(/Uncovered Markdown file "docs\/Guide\.md"/);

    // Stale entry in budgets and excluded
    expect(() =>
      checkDocBudget({
        rootDir,
        config: {
          budgets: { "README.md": 50, "docs/Gone.md": 50, "docs/Guide.md": 50 },
          excluded: ["docs/Legacy.md", "docs/Missing.md"],
        },
      }),
    ).toThrow(
      /Stale "budgets" entry "docs\/Gone\.md"[\s\S]*Stale "excluded" entry "docs\/Missing\.md"/,
    );

    // Overlap between budgets and excluded
    expect(() =>
      checkDocBudget({
        rootDir,
        config: {
          budgets: { "README.md": 50, "docs/Guide.md": 50, "docs/Legacy.md": 50 },
          excluded: ["docs/Legacy.md"],
        },
      }),
    ).toThrow(/"docs\/Legacy\.md" cannot appear in both "budgets" and "excluded"/);

    // Unsorted keys in budgets and unsorted/duplicate excluded
    expect(() =>
      checkDocBudget({
        rootDir,
        config: {
          budgets: { "docs/Guide.md": 50, "README.md": 50 },
          excluded: ["docs/Legacy.md", "docs/Legacy.md"],
        },
      }),
    ).toThrow(/"budgets" keys[\s\S]*sorted[\s\S]*"excluded" entries[\s\S]*sorted/);

    // Invalid budget values (0, negative, float, non-number)
    for (const badValue of [0, -10, 12.5, Number.NaN, "50" as unknown as number]) {
      expect(() =>
        checkDocBudget({
          rootDir,
          config: {
            budgets: { "README.md": badValue, "docs/Guide.md": 50 },
            excluded: ["docs/Legacy.md"],
          },
        }),
      ).toThrow(/Budget for "README\.md" must be a positive integer/);
    }

    // Invalid config structure
    expect(() =>
      checkDocBudget({
        rootDir,
        config: null as unknown as DocBudgetConfig,
      }),
    ).toThrow(/expected a JSON object/);
    expect(() =>
      checkDocBudget({
        rootDir,
        config: { budgets: { "README.md": 50 }, excluded: "nope" as unknown as string[] },
      }),
    ).toThrow(/"excluded" must be an array/);
  });

  it("rejects symlinks inside covered doc trees and symlinked Markdown files", () => {
    const fileLinkRepo = makeTempRepo({
      "README.md": "# Root\n",
      "docs/Guide.md": "# Guide\n",
    });
    symlinkSync(join(fileLinkRepo, "README.md"), join(fileLinkRepo, "docs/Alias.md"));

    expect(() =>
      checkDocBudget({
        rootDir: fileLinkRepo,
        config: { budgets: { "README.md": 50, "docs/Guide.md": 50 }, excluded: [] },
      }),
    ).toThrow(/Symlink is not allowed inside covered doc trees: docs\/Alias\.md/);

    const dirLinkRepo = makeTempRepo({
      "README.md": "# Root\n",
      "docs/Guide.md": "# Guide\n",
      "other/Notes.txt": "hello\n",
    });
    symlinkSync(join(dirLinkRepo, "other"), join(dirLinkRepo, "docs/linked-dir"));

    expect(() =>
      checkDocBudget({
        rootDir: dirLinkRepo,
        config: { budgets: { "README.md": 50, "docs/Guide.md": 50 }, excluded: [] },
      }),
    ).toThrow(/Symlink is not allowed inside covered doc trees: docs\/linked-dir/);
  });

  it("validates relative file links and heading anchors while ignoring fenced and inline code", () => {
    const rootDir = makeTempRepo({
      "README.md": [
        "# Main",
        "",
        "See [Guide](docs/Guide.md#per-owner--shared-isolation), [second setup](docs/Guide.md#setup-1),",
        "[directory](docs/), [external](https://example.test/broken), and [self](#main).",
        "",
        "Inline code `[not a link](docs/missing.md#nope)` is ignored.",
        "",
        "```markdown",
        "[fenced broken](docs/missing.md#nope)",
        "```",
        "",
        "~~~md",
        "[tilde fenced broken](#does-not-exist)",
        "~~~",
      ].join("\n"),
      "docs/Guide.md": [
        "# Guide",
        "",
        "## Setup",
        "",
        "## Setup",
        "",
        "### Per-owner & shared isolation",
        "",
        "Back to [README](../README.md#main).",
      ].join("\n"),
    });

    expect(() =>
      checkDocBudget({
        rootDir,
        config: { budgets: { "README.md": 200, "docs/Guide.md": 200 }, excluded: [] },
      }),
    ).not.toThrow();

    // Broken relative file link
    const brokenFileRepo = makeTempRepo({
      "README.md": "# Main\n\nSee [Missing](docs/DoesNotExist.md).\n",
    });
    expect(() =>
      checkDocBudget({
        rootDir: brokenFileRepo,
        config: { budgets: { "README.md": 50 }, excluded: [] },
      }),
    ).toThrow(/README\.md:3: broken relative link "docs\/DoesNotExist\.md"/);

    // Broken same-file and cross-file #heading anchors
    const brokenAnchorRepo = makeTempRepo({
      "README.md": "# Main\n\n[Bad self](#missing-heading) and [Bad cross](docs/Guide.md#wrong)\n",
      "docs/Guide.md": "# Guide\n",
    });
    expect(() =>
      checkDocBudget({
        rootDir: brokenAnchorRepo,
        config: { budgets: { "README.md": 50, "docs/Guide.md": 50 }, excluded: [] },
      }),
    ).toThrow(
      /README\.md:3: broken heading anchor "#missing-heading"[\s\S]*README\.md:3: broken heading anchor "#wrong" in "docs\/Guide\.md"/,
    );

    // Path escaping repository root
    const escapeRepo = makeTempRepo({
      "README.md": "# Main\n\n[Escape](../outside.md)\n",
    });
    expect(() =>
      checkDocBudget({
        rootDir: escapeRepo,
        config: { budgets: { "README.md": 50 }, excluded: [] },
      }),
    ).toThrow(/escapes repository root/);
  });

  it("rejects dead backticked repo file paths in budgeted docs while skipping placeholders, fences, and excluded docs", () => {
    const validRepo = makeTempRepo({
      "README.md": [
        "# Main",
        "",
        "Real files `src/app.ts` and `tests/app.test.ts` and `pnpm exec vitest run tests/app.test.ts` exist.",
        "Placeholders `ios/AgentInterfaceTests/Contract/*.json`, `docs/<name>.md`, `src/app.ts:42`, and `src/.../gone.ts` are skipped.",
        "",
        "```sh",
        "`src/fenced-missing.ts`",
        "```",
        "",
        "~~~md",
        "`docs/tilde-fenced-missing.md`",
        "~~~",
      ].join("\n"),
      "docs/Legacy.md": "# Legacy\n\nMentions deleted `src/removed-in-excluded.ts`.\n",
      "src/app.ts": "export const ok = true;\n",
      "tests/app.test.ts": "export {};\n",
    });

    expect(() =>
      checkDocBudget({
        rootDir: validRepo,
        config: { budgets: { "README.md": 200 }, excluded: ["docs/Legacy.md"] },
      }),
    ).not.toThrow();

    const deadPathRepo = makeTempRepo({
      "README.md": ["# Main", "", "See `src/missing-file.ts` and `tests/gone.test.ts`."].join("\n"),
    });

    expect(() =>
      checkDocBudget({
        rootDir: deadPathRepo,
        config: { budgets: { "README.md": 50 }, excluded: [] },
      }),
    ).toThrow(
      /README\.md:3: dead backticked path "src\/missing-file\.ts"[\s\S]*README\.md:3: dead backticked path "tests\/gone\.test\.ts"/,
    );
  });

  it("checks backticked paths under mac, e2e, .agents, and .github while ignoring home-directory ~/.agents paths", () => {
    const validRepo = makeTempRepo({
      "README.md": [
        "# Main",
        "",
        "Global tool `~/.agents/tools/mac-heavy-lock.sh` is outside the repo.",
        "Repo files `.agents/tools/publish-ios.mjs`, `.github/workflows/checks.yml`, `mac/Helper.swift`, and `e2e/smoke.spec.ts` exist.",
      ].join("\n"),
      ".agents/tools/publish-ios.mjs": "export {};\n",
      ".github/workflows/checks.yml": "name: Checks\n",
      "mac/Helper.swift": "struct Helper {}\n",
      "e2e/smoke.spec.ts": "export {};\n",
    });

    expect(() =>
      checkDocBudget({
        rootDir: validRepo,
        config: { budgets: { "README.md": 200 }, excluded: [] },
      }),
    ).not.toThrow();

    const missingDotPathsRepo = makeTempRepo({
      "README.md": [
        "# Main",
        "",
        "Home path `~/.agents/tools/mac-heavy-lock.sh` is ignored, but `.agents/tools/removed.mjs` and `.github/workflows/missing.yml` must exist.",
      ].join("\n"),
    });

    expect(() =>
      checkDocBudget({
        rootDir: missingDotPathsRepo,
        config: { budgets: { "README.md": 200 }, excluded: [] },
      }),
    ).toThrow(
      /README\.md:3: dead backticked path "\.agents\/tools\/removed\.mjs"[\s\S]*README\.md:3: dead backticked path "\.github\/workflows\/missing\.yml"/,
    );
  });

  it("checks public and dist paths and bare code file names, allowing only known build outputs", () => {
    const config = { budgets: { "README.md": 200 }, excluded: [] };
    const validRepo = makeTempRepo({
      "README.md": [
        "# Main",
        "",
        "The deploy writes `dist/previous-release.json`, which is built, not committed.",
        "`public/manifest.webmanifest` and `routines.ts` exist. `highlight.js` is a library.",
      ].join("\n"),
      "public/manifest.webmanifest": "{}\n",
      "src/server/routines.ts": "export {};\n",
    });
    expect(() => checkDocBudget({ rootDir: validRepo, config })).not.toThrow();

    const deadRepo = makeTempRepo({
      "README.md": [
        "# Main",
        "",
        "`public/gone.js`, `dist/gone.json`, `gone-helper.ts` and `Gone.swift` provide fast boot.",
      ].join("\n"),
    });
    expect(() => checkDocBudget({ rootDir: deadRepo, config })).toThrow(
      /"public\/gone\.js"[\s\S]*"dist\/gone\.json"[\s\S]*"gone-helper\.ts"[\s\S]*"Gone\.swift"/,
    );
  });

  it("refuses CLI flags such as --write so budget changes stay deliberate hand edits", () => {
    const scriptPath = fileURLToPath(new URL("../../scripts/check-doc-budget.ts", import.meta.url));
    let failed = false;
    try {
      execFileSync(process.execPath, [scriptPath, "--write"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      failed = true;
      const err = error as { status?: number; stderr?: string };
      expect(err.status).toBe(2);
      expect(err.stderr).toMatch(/no --write or auto-update flag/i);
    }
    expect(failed).toBe(true);
  });

  it("validates backticked /api/... routes against ApiRoutes and server routes while skipping prefixes and fences", () => {
    expect(normalizeApiRoutePath("/api/bots/:botId/messages?turns=10")).toBe(
      "/api/bots/:param/messages",
    );
    expect(normalizeApiRoutePath("/api/groups/:roomId/")).toBe("/api/groups/:param");

    const apiTs = [
      "export interface ApiRoutes {",
      '  "GET /bots/:id": { response: unknown };',
      '  "POST /bots/:id/messages": { body: unknown; response: unknown };',
      '  "GET /groups/:roomId/log": { response: unknown };',
      "}",
      "export type ApiRoute = keyof ApiRoutes;",
    ].join("\n");
    const serverTs = [
      'app.get("/api/events", async () => {});',
      'app.post("/api/auth/logout", async () => {});',
    ].join("\n");

    const defined = extractDefinedApiRoutes(apiTs, [serverTs]);
    const validDoc = [
      "# Native API",
      "",
      "Call `GET /api/bots/:id`, `POST /api/bots/:id/messages`, and `/api/groups/:id/log?since=1`.",
      "SSE stream `GET /api/events?ping=10` and `POST /api/auth/logout` are registered directly.",
      "Route prefixes `/api/` and `/api/auth/` are skipped.",
      "",
      "```http",
      "DELETE /api/fenced/nonexistent",
      "```",
    ].join("\n");

    expect(extractBacktickedApiRoutes(validDoc).map((r) => [r.method, r.path])).toEqual([
      ["GET", "/api/bots/:id"],
      ["POST", "/api/bots/:id/messages"],
      [null, "/api/groups/:id/log"],
      ["GET", "/api/events"],
      ["POST", "/api/auth/logout"],
    ]);
    expect(validateDocApiRoutes(validDoc, defined)).toEqual([]);

    const driftedDoc = [
      "# Native API",
      "",
      "Dead route `POST /api/bots/:id/legacy-hook`.",
      "Wrong method `DELETE /api/bots/:id`.",
      "Dead untyped path `/api/removed/endpoint`.",
    ].join("\n");

    expect(validateDocApiRoutes(driftedDoc, defined)).toEqual([
      'docs/native-api.md:3: unknown API route "POST /api/bots/:id/legacy-hook" not defined in API routes.',
      'docs/native-api.md:4: unknown API route "DELETE /api/bots/:id" not defined in API routes.',
      'docs/native-api.md:5: unknown API route "/api/removed/endpoint" not defined in API routes.',
    ]);

    // End-to-end inside checkDocBudget
    const driftedRepo = makeTempRepo({
      "docs/native-api.md": driftedDoc,
      "src/shared/api.ts": apiTs,
    });
    expect(() =>
      checkDocBudget({
        rootDir: driftedRepo,
        config: { budgets: { "docs/native-api.md": 200 }, excluded: [] },
      }),
    ).toThrow(/docs\/native-api\.md:3: unknown API route "POST \/api\/bots\/:id\/legacy-hook"/);
  });

  it("validates backticked env vars in docs/Hosting.md against canonical keys in src/server/config.ts", () => {
    const configTs = [
      "export const CONFIG_ENV_SPECS = [",
      '  { key: "APP_ORIGIN", section: "core" },',
      '  { key: "APP_DATABASE", section: "core" },',
      '  { key: "WILDBOTS_VAULT_KEY", section: "vault", secret: true },',
      "] as const;",
      "export function loadConfig(env: NodeJS.ProcessEnv) {",
      "  return { backup: env.APP_BACKUP_DIR };",
      "}",
    ].join("\n");

    const keys = extractCanonicalEnvKeys(configTs);
    expect([...keys].sort()).toEqual([
      "APP_BACKUP_DIR",
      "APP_DATABASE",
      "APP_ORIGIN",
      "WILDBOTS_VAULT_KEY",
    ]);

    const validHosting = [
      "# Hosting",
      "",
      "Everything lives under `APP_BASE` (`APP_BASE/backups/`) and uses `SSH_CONNECTION`.",
      "Configure `APP_ORIGIN`, `APP_DATABASE`, `APP_BACKUP_DIR`, and `WILDBOTS_VAULT_KEY=secret`.",
      "",
      "```sh",
      "`FENCED_ONLY_VAR=1`",
      "```",
    ].join("\n");

    expect(extractBacktickedEnvVars(validHosting).map((r) => r.name)).toEqual([
      "APP_ORIGIN",
      "APP_DATABASE",
      "APP_BACKUP_DIR",
      "WILDBOTS_VAULT_KEY",
    ]);
    expect(validateDocEnvVars(validHosting, keys)).toEqual([]);

    const driftedHosting = [
      "# Hosting",
      "",
      "Legacy `OLD_GATEWAY_URL` and `REMOVED_APP_FLAG=true` are no longer supported.",
    ].join("\n");
    expect(validateDocEnvVars(driftedHosting, keys)).toEqual([
      'docs/Hosting.md:3: unknown env var "OLD_GATEWAY_URL" is not defined in src/server/config.ts.',
      'docs/Hosting.md:3: unknown env var "REMOVED_APP_FLAG" is not defined in src/server/config.ts.',
    ]);

    // End-to-end inside checkDocBudget
    const driftedRepo = makeTempRepo({
      "docs/Hosting.md": driftedHosting,
      "src/server/config.ts": configTs,
    });
    expect(() =>
      checkDocBudget({
        rootDir: driftedRepo,
        config: { budgets: { "docs/Hosting.md": 200 }, excluded: [] },
      }),
    ).toThrow(/docs\/Hosting\.md:3: unknown env var "OLD_GATEWAY_URL"/);
  });

  it("validates repo paths and Markdown anchors in source comments while honoring the allowlist", () => {
    const config = { budgets: { "docs/Guide.md": 200 }, excluded: [] };
    const validRepo = makeTempRepo({
      "docs/Guide.md": ["# Guide", "", "## Chat style", "", "Body text."].join("\n"),
      "src/helper.ts": "export const ok = true;\n",
      "src/app.ts": [
        "// See src/helper.ts and docs/Guide.md#chat-style.",
        "/* Upstream apps/server/src/external.ts and bare missing.ts are ignored. */",
        'const notAComment = "src/not-tracked.ts";',
        "// Allowlisted upstream docs/upstream.md is skipped.",
      ].join("\n"),
      "scripts/run.sh": "#!/bin/sh\n# Reads src/helper.ts\necho 'src/in-string.ts'\n",
      "src/styles.css": "/* Matches docs/Guide.md#chat-style */\n.x { color: red; }\n",
      "ios/App.swift": '/// Matches src/helper.ts\nlet s = #"src/in-raw-string.ts"#\n',
    });

    expect(
      extractCommentRepoPaths(
        "// See src/helper.ts and docs/Guide.md#chat-style\nconst x = 'src/nope.ts';",
        "src/app.ts",
      ),
    ).toEqual([
      { line: 1, path: "src/helper.ts", anchor: null },
      { line: 1, path: "docs/Guide.md", anchor: "chat-style" },
    ]);

    expect(() =>
      checkDocBudget({
        rootDir: validRepo,
        config,
        commentPathAllowlist: [
          { file: "src/app.ts", path: "docs/upstream.md", reason: "Upstream doc." },
        ],
      }),
    ).not.toThrow();

    const brokenPathRepo = makeTempRepo({
      "docs/Guide.md": "# Guide\n",
      "src/app.ts": "// Missing src/deleted-helper.ts\n",
    });
    expect(() =>
      checkDocBudget({ rootDir: brokenPathRepo, config, commentPathAllowlist: [] }),
    ).toThrow(/src\/app\.ts:1: dead comment path "src\/deleted-helper\.ts"/);

    const brokenAnchorRepo = makeTempRepo({
      "docs/Guide.md": "# Guide\n\n## Real heading\n",
      "src/app.ts": "/* See docs/Guide.md#wrong-heading */\n",
    });
    expect(() =>
      checkDocBudget({ rootDir: brokenAnchorRepo, config, commentPathAllowlist: [] }),
    ).toThrow(
      /src\/app\.ts:1: broken comment heading anchor "#wrong-heading" in "docs\/Guide\.md"/,
    );

    for (const entry of COMMENT_PATH_ALLOWLIST) {
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("ignores generated SwiftPM mac/.build symlinks while rejecting symlinks in doc trees", () => {
    const repo = makeTempRepo({});
    mkdirSync(join(repo, "mac/.build/arm64-apple-macosx/debug"), { recursive: true });
    symlinkSync("arm64-apple-macosx/debug", join(repo, "mac/.build/debug"));
    symlinkSync("arm64-apple-macosx/release", join(repo, "mac/.build/release"));
    const discovered = discoverMarkdownFiles(repo, new Set(["docs", "mac"]));
    expect(discovered.symlinks).toEqual([]);

    mkdirSync(join(repo, "docs"), { recursive: true });
    symlinkSync("missing.md", join(repo, "docs/link.md"));
    expect(discoverMarkdownFiles(repo, new Set(["docs", "mac"])).symlinks).toEqual([
      "docs/link.md",
    ]);
  });

  it("passes on the real repository with scripts/doc-budget.json", () => {
    const rootDir = fileURLToPath(new URL("../../", import.meta.url));
    const config = JSON.parse(
      readFileSync(join(rootDir, "scripts/doc-budget.json"), "utf8"),
    ) as DocBudgetConfig;

    const results = checkDocBudget({ rootDir, config });
    expect(results.length).toBe(Object.keys(config.budgets).length);
    expect(results.length).toBeGreaterThanOrEqual(15);
    for (const item of results) {
      expect(item.words).toBeGreaterThan(0);
      expect(item.words).toBeLessThanOrEqual(item.budget);
    }
  });
});
