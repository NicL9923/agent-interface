#!/usr/bin/env node
// Restores an off-host bundle into an empty folder and proves it is usable. See docs/Backups.md.
import { spawn } from "node:child_process";
import { createDecipheriv, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { createGunzip } from "node:zlib";
import { assertWildbotsDatabase, hasTable, removeIfPresent, vaultKey } from "./backup-lib.mjs";
import { decryptStream, readPrivateKey } from "./bundle-crypto.ts";

const usage =
  "Usage: node .agents/tools/restore-app.mjs --key PRIVATE_KEY_FILE --into EMPTY_FOLDER [--strict-uploads] BUNDLE";

async function extract(bundle, privateKey, target, env = process.env) {
  const tar = spawn(
    "tar",
    ["--extract", "--file=-", `--directory=${target}`, "--no-same-owner", "--preserve-permissions"],
    { env, stdio: ["pipe", "ignore", "pipe"] },
  );
  let errors = "";
  tar.stderr.setEncoding("utf8").on("data", (text) => (errors += text));
  const exited = new Promise((done, failed) => tar.on("error", failed).on("close", done));
  // tar may exit once it has the whole archive. The rest of the bundle is still read, so every chunk
  // is authenticated, and tar's exit code, not its closed pipe, says whether extracting worked.
  let closed = false,
    settle = () => {};
  tar.stdin
    .on("error", () => {})
    .on("close", () => {
      closed = true;
      settle();
    });
  // A pipe that closes mid-call may never run its callback, so its close event settles the call too.
  const forward = (call, done) => {
    settle = () => {
      settle = () => {};
      done();
    };
    if (closed) settle();
    else call(() => settle());
  };
  const toTar = new Writable({
    write: (chunk, _encoding, done) => forward((sent) => tar.stdin.write(chunk, sent), done),
    final: (done) => forward((ended) => tar.stdin.end(ended), done),
    destroy(error, done) {
      tar.stdin.destroy();
      done(error);
    },
  });
  const [piped, code] = await Promise.allSettled([
    pipeline(createReadStream(bundle), decryptStream(privateKey), createGunzip(), toTar),
    exited,
  ]);
  if (piped.status === "rejected") throw piped.reason;
  if (code.status === "rejected") throw code.reason;
  if (code.value !== 0) throw new Error(`tar failed (${code.value}): ${errors.trim()}`);
}

function checkSecret(database, key) {
  if (!hasTable(database, "bot_secrets")) return "no saved secrets in this database";
  const row = database
    .prepare("SELECT scope_kind,scope_id,name,ciphertext,iv,tag FROM bot_secrets LIMIT 1")
    .get();
  if (!row) return "the key matches; there are no saved secrets to decrypt";
  if (!key) throw new Error("Saved secrets exist but no vault key was restored.");
  const decipher = createDecipheriv("aes-256-gcm", key, row.iv);
  decipher.setAAD(Buffer.from(JSON.stringify([row.scope_kind, row.scope_id, row.name])));
  decipher.setAuthTag(row.tag);
  try {
    decipher.update(row.ciphertext);
    decipher.final();
  } catch {
    throw new Error("A saved secret does not decrypt with the restored vault key.");
  }
  return "one saved secret decrypted with the restored vault key";
}

/** Upload links the database still holds, verified with its own file keys as the app does. */
function referencedUploads(database) {
  const secrets = new Map();
  if (hasTable(database, "metadata"))
    for (const { key, value } of database
      .prepare("SELECT key,value FROM metadata WHERE key LIKE 'file\\_key:%' ESCAPE '\\'")
      .all())
      secrets.set(key.slice("file_key:".length), value);
  const uploads = new Map();
  for (const [table, column] of [
    ["transcript_messages", "files_json"],
    ["native_group_messages", "files_json"],
    ["bot_queue", "files"],
  ]) {
    if (!hasTable(database, table)) continue;
    const rows = database
      .prepare(`SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`)
      .iterate();
    for (const { value } of rows) {
      try {
        for (const { id } of JSON.parse(value)) {
          const [version, keyId, body, signature] = id.split(".");
          const secret = secrets.get(keyId);
          if (version !== "v2" || !secret) continue;
          const expected = createHmac("sha256", secret)
            .update(`v2.${keyId}.${body}`)
            .digest("base64url");
          if (expected !== signature) continue;
          const file = JSON.parse(Buffer.from(body, "base64url").toString());
          if (file.kind === "upload") uploads.set(file.path, file);
        }
      } catch {
        // The app skips rows it cannot read too.
      }
    }
  }
  return [...uploads.values()];
}

const opens = (path) =>
  readFile(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

async function checkUpload(database, workspace) {
  const uploads = join(workspace, "uploads");
  const referenced = referencedUploads(database);
  let present = 0;
  for (const file of referenced) {
    const path = join(uploads, basename(dirname(file.path)), basename(file.path));
    if (await opens(path)) present++;
  }
  if (referenced.length) {
    if (!present)
      throw new Error(
        `None of the ${referenced.length} uploads the database refers to are in the restore.`,
      );
    const missing = referenced.length - present;
    return {
      status: missing ? "incomplete" : "ok",
      missing,
      present,
      referenced: referenced.length,
      detail: `${present} linked upload(s) open${missing ? `; ${missing} linked upload(s) are missing` : ""}`,
    };
  }
  const entries = await readdir(uploads, { recursive: true, withFileTypes: true }).catch(
    (error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const found = entries.find((entry) => entry.isFile());
  if (!found)
    return {
      status: "ok",
      missing: 0,
      present: 0,
      referenced: 0,
      detail: "there are no uploads in this backup",
    };
  await readFile(join(found.parentPath, found.name));
  return {
    status: "ok",
    missing: 0,
    present: 1,
    referenced: 0,
    detail: "one upload file opens (no chat links to one)",
  };
}

async function verify(target) {
  const manifest = JSON.parse(
    await readFile(join(target, "wildbots-bundle/manifest.json"), "utf8"),
  );
  if (manifest.format !== 1) throw new Error(`Unknown bundle format ${manifest.format}.`);
  const at = (member) => join(target, member);
  const path = at(manifest.database);
  const env = parseEnv(await readFile(at(manifest.envFile), "utf8"));
  const results = [];
  let uploadCheck;
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = database.prepare("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0].integrity_check !== "ok")
      throw new Error("The restored database fails its integrity check.");
    assertWildbotsDatabase(database, "The restored database");
    results.push("database integrity check passed");
    // Shown so that an unexpectedly empty household is noticed before it replaces a full one.
    const count = (table) => Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    results.push(
      `it holds ${count("users")} people, ${count("managed_bots")} assistants and ${count("transcript_messages")} chat messages`,
    );
    results.push(checkSecret(database, vaultKey(database, env).key));
    uploadCheck = await checkUpload(database, at(manifest.workspaceRoot));
    results.push(uploadCheck.detail);
  } finally {
    database.close();
    for (const suffix of ["-shm", "-wal"]) await removeIfPresent(`${path}${suffix}`);
  }
  return { manifest, results, uploadCheck };
}

export async function restoreBundle(
  bundle,
  keyFile,
  into,
  { strictUploads = false, env = process.env } = {},
) {
  const privateKey = readPrivateKey(await readFile(keyFile, "utf8"));
  const target = resolve(into);
  await mkdir(target, { recursive: true, mode: 0o700 });
  if ((await readdir(target)).length)
    throw new Error(`${target} is not empty. Restore into an empty folder.`);
  await chmod(target, 0o700);
  try {
    await extract(resolve(bundle), privateKey, target, env);
  } catch (error) {
    // Nothing from a bundle that did not fully verify is left looking like a restore.
    for (const name of await readdir(target))
      await rm(join(target, name), { recursive: true, force: true });
    throw error;
  }
  const { manifest, results, uploadCheck } = await verify(target);
  const incomplete = uploadCheck.status === "incomplete";
  const heading = incomplete
    ? `Restore incomplete in ${target} (backed up ${manifest.createdAt}): ${uploadCheck.missing} of ${uploadCheck.referenced} linked upload(s) missing.`
    : `Restore verified in ${target} (backed up ${manifest.createdAt}).`;
  return {
    exitCode: incomplete && strictUploads ? 2 : 0,
    target,
    manifest,
    results,
    uploadCheck,
    heading,
    incomplete,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.umask(0o077);
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        key: { type: "string" },
        into: { type: "string" },
        "strict-uploads": { type: "boolean", default: false },
      },
    });
    if (!values.key || !values.into || positionals.length !== 1) throw new Error(usage);
    const outcome = await restoreBundle(positionals[0], values.key, values.into, {
      strictUploads: values["strict-uploads"],
    });
    console.log(outcome.heading);
    for (const result of outcome.results) console.log(`  - ${result}`);
    console.log(
      `Database: ${join(outcome.target, outcome.manifest.database)}\n` +
        `Settings: ${join(outcome.target, outcome.manifest.envFile)}\n` +
        `Workspace: ${join(outcome.target, outcome.manifest.workspaceRoot)}`,
    );
    if (outcome.exitCode === 2) {
      console.error("Strict upload check failed; salvageable restored files were kept.");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
