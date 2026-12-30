import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM generator script without .d.ts
import { checkProjectSync, writeProject } from "../../ios/tools/generate-project.mjs";

const tempDirs: string[] = [];

function makeTempIosRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ios-project-sync-test-"));
  tempDirs.push(dir);
  for (const sub of [
    "AgentInterface",
    "AgentInterfaceShare",
    "AgentInterfaceWidgets",
    "AgentInterfaceNotifications",
    "AgentInterfaceWatch",
    "AgentInterfaceWatchWidgets",
    "AgentInterfaceTests",
    "AgentInterfaceUITests",
    "Shared",
    "Shared/Core",
    "Shared/Share",
    "Shared/Snapshots",
    "Shared/Widgets",
    "Shared/Watch",
    "Shared/Notifications",
  ]) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  writeFileSync(
    join(dir, "version.json"),
    JSON.stringify({ MARKETING_VERSION: "1.0", CURRENT_PROJECT_VERSION: "48" }, null, 2) + "\n",
    "utf8",
  );
  writeFileSync(join(dir, "AgentInterface", "App.swift"), "struct App {}\n", "utf8");
  writeFileSync(join(dir, "Shared", "Model.swift"), "struct Model {}\n", "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ios/tools/generate-project.mjs sync guard", () => {
  it("reports the repository Xcode project as in sync", () => {
    expect(checkProjectSync()).toEqual({ ok: true, staleFiles: [] });
  });

  it("passes when freshly generated and detects pbxproj and scheme drift", () => {
    const iosRoot = makeTempIosRoot();
    writeProject(iosRoot);
    expect(checkProjectSync(iosRoot)).toEqual({ ok: true, staleFiles: [] });

    // Adding a Swift source file without regenerating drifts project.pbxproj.
    writeFileSync(join(iosRoot, "AgentInterface", "NewView.swift"), "struct NewView {}\n", "utf8");
    const afterAdd = checkProjectSync(iosRoot);
    expect(afterAdd.ok).toBe(false);
    expect(afterAdd.staleFiles).toEqual(["ios/AgentInterface.xcodeproj/project.pbxproj"]);

    // Regenerating brings it back into sync.
    writeProject(iosRoot);
    expect(checkProjectSync(iosRoot)).toEqual({ ok: true, staleFiles: [] });

    // Modifying a scheme or deleting a generated file is reported by exact label.
    const appSchemePath = join(
      iosRoot,
      "AgentInterface.xcodeproj",
      "xcshareddata",
      "xcschemes",
      "AgentInterface.xcscheme",
    );
    const watchSchemePath = join(
      iosRoot,
      "AgentInterface.xcodeproj",
      "xcshareddata",
      "xcschemes",
      "AgentInterfaceWatch.xcscheme",
    );
    writeFileSync(appSchemePath, "<Scheme/>", "utf8");
    rmSync(watchSchemePath);

    const afterSchemeDrift = checkProjectSync(iosRoot);
    expect(afterSchemeDrift.ok).toBe(false);
    expect(afterSchemeDrift.staleFiles).toEqual([
      "ios/AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterface.xcscheme",
      "ios/AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterfaceWatch.xcscheme",
    ]);
  });

  it("exits 0 for --check on the repository and exits 2 on unknown CLI flags", () => {
    const scriptPath = fileURLToPath(
      new URL("../../ios/tools/generate-project.mjs", import.meta.url),
    );
    const stdout = execFileSync(process.execPath, [scriptPath, "--check"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(stdout.trim()).toBe("Xcode project is in sync.");

    let status: number | undefined;
    try {
      execFileSync(process.execPath, [scriptPath, "--unknown"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      status = (error as { status?: number }).status;
    }
    expect(status).toBe(2);
  });
});
