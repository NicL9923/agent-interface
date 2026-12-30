import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkspaceFileStore } from "../../src/server/harness/workspace-files.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import { testFiles } from "../helpers/file-signer.js";

const directories: string[] = [];
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "wildbots-moved-"));
  directories.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const files = testFiles();
const bot = (id: string) => ({ id, shared: true }) as ManagedBotRecord;
function fileStore(workspaceRoot: string) {
  return createWorkspaceFileStore({
    workspaceRoot,
    files,
    getBot: bot,
    requireBot: bot,
    effectiveOsUserFor: () => undefined,
    isDeleting: () => false,
    isClosed: () => false,
    assertOpen: () => {},
    trackPreparation: (_botId, work) => work,
  });
}
const text = async (download: { body: ReadableStream<Uint8Array> }) =>
  await new Response(download.body).text();

describe("files after the workspace moved", () => {
  it("publishes complete staged chunks once, including retries after reopening the workspace", async () => {
    const root = await temporary();
    const paths = [join(root, "first"), join(root, "last")];
    await writeFile(paths[0]!, "north ");
    await writeFile(paths[1]!, "gate");
    const retry = { key: "a".repeat(64), fingerprint: "b".repeat(64) };
    const input = { name: "gate.txt", mime: "text/plain", data: { paths, length: 10, retry } };
    const store = fileStore(root);
    await expect(store.upload("ranch", { ...input, data: { paths, length: 9 } })).rejects.toThrow(
      "size",
    );
    expect(await readdir(join(root, "uploads", "ranch"))).toEqual([]);
    const [first, concurrent] = await Promise.all([
      store.upload("ranch", input),
      fileStore(root).upload("ranch", input),
    ]);
    expect(concurrent).toEqual(first);
    expect(await text(await store.download(first.id, 10, "ranch"))).toBe("north gate");
    const reopened = fileStore(root);
    expect(await reopened.upload("ranch", input)).toEqual(first);
    await expect(
      reopened.upload("ranch", {
        ...input,
        data: { ...input.data, retry: { ...retry, fingerprint: "c".repeat(64) } },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (await readdir(join(root, "uploads", "ranch"))).filter((entry) => entry.endsWith(".txt")),
    ).toHaveLength(1);
  });

  it("reads links signed at the old path from the restored workspace, only from its own folders", async () => {
    const original = await temporary();
    const uploaded = await fileStore(original).upload("ranch", {
      name: "gate.txt",
      mime: "text/plain",
      data: Buffer.from("north gate"),
    });
    const restored = await temporary();
    await cp(original, restored, { recursive: true });
    await rm(original, { recursive: true, force: true });

    const store = fileStore(restored);
    expect(await text(await store.download(uploaded.id, 100, "ranch"))).toBe("north gate");
    await expect(store.download(uploaded.id, 100, "other")).rejects.toMatchObject({
      code: "file_not_found",
    });

    // A signed path is only relocated when its tail is this assistant's own upload or artifact folder.
    const { path } = files.fileValue(uploaded.id);
    const name = path.slice(path.lastIndexOf("/") + 1);
    for (const signed of [
      `/anywhere/ranch/${name}`,
      `/anywhere/uploads/other/${name}`,
      `/anywhere/workspaces/ranch/${name}`,
      `/anywhere/uploads/ranch/nested/${name}`,
    ]) {
      const forged = files.signFile({
        path: signed,
        name: "gate.txt",
        mime: "text/plain",
        botId: "ranch",
        kind: "upload",
        version: 1,
      });
      await expect(store.download(forged.id, 100, "ranch"), signed).rejects.toMatchObject({
        code: "file_not_found",
      });
    }
  });

  it("relocates both artifact layouts, including an assistant whose id is the folder's name", async () => {
    const restored = await temporary();
    const store = fileStore(restored);
    const name = "0f9c2b1e-1111-4222-8333-abcdefabcdef.csv";
    const { mkdir, writeFile } = await import("node:fs/promises");
    for (const [botId, folder] of [
      ["ranch", ["artifacts", "ranch"]],
      ["ranch", ["artifacts"]],
      ["artifacts", ["artifacts"]],
      ["artifacts", ["artifacts", "artifacts"]],
    ] as const) {
      await mkdir(join(restored, ...folder), { recursive: true });
      await writeFile(join(restored, ...folder, name), folder.join("/"));
      const signed = files.signFile({
        path: join("/old/root/harness", ...folder, name),
        name: "herd.csv",
        mime: "text/csv",
        botId,
        kind: "artifact",
        version: 1,
      });
      expect(await text(await store.download(signed.id, 100, botId))).toBe(folder.join("/"));
      await rm(join(restored, ...folder, name));
    }
  });
});
