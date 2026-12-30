import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { precachePlan } from "../../scripts/precache-plan.ts";
import { collectClientFiles, precompressClient } from "../../scripts/build-worker.ts";

const manifest = {
  "index.html": {
    file: "assets/index-a.js",
    isEntry: true,
    css: ["assets/index-a.css"],
    assets: ["assets/font-f.woff2"],
    imports: ["_shared-s.js"],
  },
  // The iOS app's desktop viewer is a second HTML entry with its own graph.
  "native-computer.html": {
    file: "assets/native-n.js",
    isEntry: true,
    css: ["assets/native-n.css"],
    imports: ["_shared-s.js", "_native-only-o.js"],
  },
  "_shared-s.js": { file: "assets/shared-s.js" },
  "_native-only-o.js": { file: "assets/native-only-o.js" },
  "src/BotSettings.tsx": {
    file: "assets/BotSettings-b.js",
    isDynamicEntry: true,
    css: ["assets/BotSettings-b.css"],
    assets: ["assets/photo-p.png"],
    imports: ["_shared-s.js", "_lazy-shared-l.js"],
  },
  "_lazy-shared-l.js": { file: "assets/lazy-shared-l.js" },
  "node_modules/@novnc/novnc/core/rfb.js": {
    file: "assets/rfb-c.js",
    isDynamicEntry: true,
    imports: ["_shared-s.js", "_remote-r.js"],
  },
  "node_modules/@xterm/xterm/lib/xterm.mjs": { file: "assets/xterm-d.js", isDynamicEntry: true },
  "_remote-r.js": { file: "assets/remote-r.js" },
  // The math and diagram renderers. Pele loads one chunk per diagram type, each through a dynamic import.
  "src/components/math-render.ts": { file: "assets/math-render-k.js", isDynamicEntry: true },
  "src/components/mermaid-render.ts": {
    file: "assets/mermaid-render-m.js",
    isDynamicEntry: true,
    imports: ["_shared-s.js"],
    dynamicImports: ["node_modules/pele/dist/esm/chunks/FLOW.js"],
  },
  "node_modules/pele/dist/esm/chunks/FLOW.js": {
    file: "assets/FLOW-f.js",
    isDynamicEntry: true,
    imports: ["_pele-layout-y.js", "_lazy-shared-l.js"],
  },
  "_pele-layout-y.js": { file: "assets/pele-layout-y.js" },
};
const files = [
  "index.html",
  "native-computer.html",
  "manifest.webmanifest",
  "icon-192.png",
  "assets/index-a.js",
  "assets/index-a.css",
  "assets/font-f.woff2",
  "assets/native-n.js",
  "assets/native-n.css",
  "assets/shared-s.js",
  "assets/native-only-o.js",
  "assets/BotSettings-b.js",
  "assets/BotSettings-b.css",
  "assets/photo-p.png",
  "assets/lazy-shared-l.js",
  "assets/rfb-c.js",
  "assets/xterm-d.js",
  "assets/remote-r.js",
  "assets/math-render-k.js",
  "assets/mermaid-render-m.js",
  "assets/FLOW-f.js",
  "assets/pele-layout-y.js",
  "voice-previews/marin.m4a",
  "voice-previews/cedar.m4a",
].sort();

describe("service worker precache plan", () => {
  it("installs the pages and both entries' static graphs, so the app opens offline", () => {
    const { install } = precachePlan(manifest, files);
    expect(install).toEqual([
      "assets/font-f.woff2",
      "assets/index-a.css",
      "assets/index-a.js",
      "assets/native-n.css",
      "assets/native-n.js",
      "assets/native-only-o.js",
      "assets/shared-s.js",
      "icon-192.png",
      "index.html",
      "manifest.webmanifest",
      "native-computer.html",
    ]);
  });

  it("warms lazy screens and what only they import, without installing them", () => {
    const { warm, install } = precachePlan(manifest, files);
    expect(warm).toEqual([
      "assets/BotSettings-b.css",
      "assets/BotSettings-b.js",
      "assets/lazy-shared-l.js",
      "assets/photo-p.png",
    ]);
    expect(install).not.toContain("assets/BotSettings-b.js");
  });

  it("leaves the terminal, remote desktop, math and diagram code to first use", () => {
    const { onDemand, install, warm } = precachePlan(manifest, files);
    expect(onDemand).toEqual([
      "assets/FLOW-f.js",
      "assets/math-render-k.js",
      "assets/mermaid-render-m.js",
      "assets/pele-layout-y.js",
      "assets/remote-r.js",
      "assets/rfb-c.js",
      "assets/xterm-d.js",
    ]);
    expect([...install, ...warm].filter((file) => onDemand.includes(file))).toEqual([]);
    // A chunk a diagram shares with a lazy screen stays warm, so the screen still opens offline.
    expect(warm).toContain("assets/lazy-shared-l.js");
  });

  it("fails the build when the math or diagram renderer is not its own chunk, instead of warming it again", () => {
    const { "src/components/math-render.ts": _math, ...withoutMath } = manifest;
    expect(() => precachePlan(withoutMath, files)).toThrow(/math and diagram renderer/);
  });

  it("caches self-hosted fonts on first use instead of eagerly precaching them", () => {
    const withFonts = [
      ...files,
      "fonts/Inter-Variable.woff2",
      "fonts/Inter-Variable-Italic.woff2",
      "fonts/JetBrainsMono-Variable.woff2",
    ];
    const { onDemand, install, warm } = precachePlan(manifest, withFonts);
    expect(onDemand).toContain("fonts/Inter-Variable.woff2");
    expect(onDemand).toContain("fonts/Inter-Variable-Italic.woff2");
    expect(onDemand).toContain("fonts/JetBrainsMono-Variable.woff2");
    expect([...install, ...warm]).not.toContain("fonts/Inter-Variable.woff2");
    expect([...install, ...warm]).not.toContain("fonts/Inter-Variable-Italic.woff2");
    expect([...install, ...warm]).not.toContain("fonts/JetBrainsMono-Variable.woff2");
  });

  it("leaves voice previews to the network, so no visit downloads them unasked", () => {
    const { network } = precachePlan(manifest, files);
    expect(network).toEqual(["voice-previews/cedar.m4a", "voice-previews/marin.m4a"]);
  });

  it("puts every built file in exactly one group", () => {
    const { install, warm, onDemand, network } = precachePlan(manifest, files);
    expect([...install, ...warm, ...onDemand, ...network].sort()).toEqual(files);
  });

  it("fails the build when no admin-only chunk is found, instead of quietly precaching them again", () => {
    const {
      "node_modules/@novnc/novnc/core/rfb.js": _rfb,
      "node_modules/@xterm/xterm/lib/xterm.mjs": _xterm,
      ...app
    } = manifest;
    expect(() => precachePlan(app, files)).toThrow(/terminal or remote desktop/);
  });

  it("finds the terminal and remote desktop chunks when node_modules is a symlink, which Vite records by the path it resolved", () => {
    const base = mkdtempSync(join(tmpdir(), "precache-symlink-"));
    try {
      // A shared install outside the project, linked in as the project's node_modules.
      const project = join(base, "project"),
        shared = join(base, "shared/node_modules");
      for (const file of ["@novnc/novnc/core/rfb.js", "@xterm/xterm/lib/xterm.mjs"]) {
        mkdirSync(join(shared, file, ".."), { recursive: true });
        writeFileSync(join(shared, file), "");
      }
      mkdirSync(project);
      symlinkSync(shared, join(project, "node_modules"));
      const keyFor = (file: string, form: "plain" | "absolute" | "relative") => {
        const resolved = realpathSync(join(project, "node_modules", file));
        expect(resolved.startsWith(realpathSync(project))).toBe(false); // the link really leads outside the project
        return form === "plain"
          ? `node_modules/${file}`
          : form === "absolute"
            ? resolved
            : relative(realpathSync(project), resolved);
      };
      const withKeys = (form: "plain" | "absolute" | "relative") =>
        Object.fromEntries(
          Object.entries(manifest).map(([key, entry]) => {
            const file = key.replace(/^node_modules\//, "");
            return [
              /^node_modules\/@(?:novnc|xterm)\//.test(key) ? keyFor(file, form) : key,
              entry,
            ];
          }),
        );
      const plain = precachePlan(withKeys("plain"), files);
      expect(plain.onDemand).toEqual(precachePlan(manifest, files).onDemand);
      expect(precachePlan(withKeys("absolute"), files)).toEqual(plain);
      expect(precachePlan(withKeys("relative"), files)).toEqual(plain);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("does not take a package that merely has a similar name for an admin-only one", () => {
    const lookalikes = {
      ...manifest,
      "node_modules/@xterm-lookalike/x/index.js": {
        file: "assets/look-l.js",
        isDynamicEntry: true,
      },
      "src/my_node_modules/@xterm/y.js": { file: "assets/my-m.js", isDynamicEntry: true },
    };
    const { onDemand } = precachePlan(
      lookalikes,
      [...files, "assets/look-l.js", "assets/my-m.js"].sort(),
    );
    expect(onDemand).not.toContain("assets/look-l.js");
    expect(onDemand).not.toContain("assets/my-m.js");
  });

  it("fails the build when there is no HTML entry, instead of installing nothing", () => {
    const lazyOnly = Object.fromEntries(
      Object.entries(manifest).filter(([, entry]) => !("isEntry" in entry)),
    );
    expect(() => precachePlan(lazyOnly, files)).toThrow(/no HTML entries/);
  });

  it("keeps compressed variants out of collected client files and is idempotent across repeated runs", async () => {
    const base = mkdtempSync(join(tmpdir(), "precache-compress-"));
    try {
      mkdirSync(join(base, "assets"), { recursive: true });
      const big = "x".repeat(2048);
      writeFileSync(join(base, "index.html"), `<html>${big}</html>`);
      writeFileSync(join(base, "assets/index-a.js"), `export const a = "${big}";`);
      writeFileSync(join(base, "assets/index-a.css"), `body { content: "${big}"; }`);
      writeFileSync(join(base, "assets/tiny-a.js"), "export const x = 1;");
      writeFileSync(join(base, "icon.svg"), `<svg>${big}</svg>`);
      writeFileSync(join(base, "icon-192.png"), big);

      const firstFiles = await collectClientFiles(base);
      const firstNames = firstFiles.map((f) => relative(base, f).split("\\").join("/"));
      const count1 = await precompressClient(firstFiles);
      expect(count1).toBe(4);
      expect(existsSync(join(base, "assets/index-a.js.br"))).toBe(true);
      expect(existsSync(join(base, "assets/index-a.js.gz"))).toBe(true);
      expect(existsSync(join(base, "assets/tiny-a.js.br"))).toBe(false);
      expect(existsSync(join(base, "icon-192.png.br"))).toBe(false);

      // A second run sees the exact same file list and never creates .br.br or .br.gz variants.
      const secondFiles = await collectClientFiles(base);
      const secondNames = secondFiles.map((f) => relative(base, f).split("\\").join("/"));
      expect(secondNames).toEqual(firstNames);
      const count2 = await precompressClient(secondFiles);
      expect(count2).toBe(4);
      expect(existsSync(join(base, "assets/index-a.js.br.br"))).toBe(false);
      expect(existsSync(join(base, "assets/index-a.js.br.gz"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
