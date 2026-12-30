/** Plan logic of .agents/tools/user-isolation.mjs over a temporary root with stubbed commands. */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import * as tool from "../../.agents/tools/user-isolation.mjs";
import { createLaunchPolicy } from "../../src/server/harness/launch-policy.js";
import { Store } from "../../src/server/store.js";

type Step = { what: string; argv?: string[]; sudoers?: string; floor?: boolean };
const base = "/home/svc/.local/share/agent-interface";
const bun = `${base}/runtime/bun-v1.4.5/bun`;
let root: string;
let env: string[];
let passwd: Record<string, [uid: number, home: string, groups: string]>;
let bots: { id: string; shared: number; osUser: string; email: string }[];
let calls: string[][];

const at = (path: string) => join(root, path);
function folder(path: string, mode = 0o755) {
  mkdirSync(at(path), { recursive: true });
  chmodSync(at(path), mode);
}
function file(path: string, mode = 0o644, text = "x") {
  folder(dirname(path), 0o755);
  writeFileSync(at(path), text);
  chmodSync(at(path), mode);
}

function system() {
  const fake = new tool.System(root);
  fake.requireRoot = () => {};
  fake.run = (argv: string[]) => {
    calls.push(argv);
    const ok = (stdout = "") => ({ returncode: 0, stdout, stderr: "" });
    const no = { returncode: 1, stdout: "", stderr: "" };
    if (argv[0] === "getent" && argv[1] === "passwd") {
      const found = passwd[argv[2]!];
      return found ? ok(`${argv[2]}:x:${found[0]}:${found[0]}::${found[1]}:/bin/bash\n`) : no;
    }
    if (argv[0] === "getent") return no;
    if (argv[0] === "id") return ok(`${passwd[argv[2]!]![2]}\n`);
    if (argv[0] === "setpriv") return ok(JSON.stringify(bots));
    return ok();
  };
  return fake;
}

const options = () => ({
  command: "plan",
  service: "svc",
  appBase: base,
  members: { "one@example.invalid": "wb-one" },
});
const plan = () => {
  const sys = system();
  return tool.steps(sys, tool.readSettings(sys, options())) as Step[];
};
const commands = (list: Step[]) => list.flatMap((step) => (step.argv ? [step.argv.join(" ")] : []));
const snapshot = () => readdirSync(root, { recursive: true }).map(String).sort();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "user-isolation-"));
  chmodSync(root, 0o755);
  calls = [];
  env = ["APP_DATABASE=../shared/data/app.db", "APP_BACKUP_DIR=../backups"];
  passwd = { svc: [1000, "/home/svc", "svc sudo"] };
  bots = [];
  folder("/home");
  folder("/home/svc", 0o750);
  file("/home/svc/notes.txt", 0o644);
  file("/home/svc/.ssh/id", 0o600);
  chmodSync(at("/home/svc/.ssh"), 0o700);
  file("/home/svc/projects/other/.env", 0o644);
  file(bun, 0o755);
  folder(`${base}/releases/r1`);
  symlinkSync("releases/r1", at(`${base}/current`));
  file(`${base}/shared/data/app.db`, 0o644);
  folder(`${base}/shared/data/harness`, 0o700);
  folder(`${base}/backups`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const writeEnv = () => file(`${base}/shared/app.env`, 0o644, env.join("\n"));

describe("user-isolation plan", () => {
  it("opens only the path to Bun and the workspace, and shuts everything beside it", () => {
    writeEnv();
    const list = commands(plan());
    const passed = list
      .filter((line) => line.startsWith("setfacl -m g:wildbots-agents:--x "))
      .map((line) => line.split(" ").at(-1));
    expect(passed).toEqual([
      "/home/svc",
      "/home/svc/.local",
      "/home/svc/.local/share",
      base,
      `${base}/runtime`,
      `${base}/runtime/bun-v1.4.5`,
      `${base}/shared`,
      `${base}/shared/data`,
    ]);
    for (const path of ["/home/svc/notes.txt", "/home/svc/projects", `${base}/releases`])
      expect(list).toContain(`setfacl -m g:wildbots-agents:--- ${path}`);
    // Already closed to everyone else, or a link: nothing to add.
    expect(list.join("\n")).not.toContain("/home/svc/.ssh");
    expect(list).not.toContain(`setfacl -m g:wildbots-agents:--- ${base}/current`);
    expect(list).toContain(`setfacl -m g:wildbots-agents:r-x ${bun}`);
  });

  it("closes the app's secrets to every other account", () => {
    writeEnv();
    const list = commands(plan());
    for (const path of [`${base}/shared/app.env`, `${base}/shared/data/app.db`, `${base}/backups`])
      expect(list).toContain(`chmod o-rwx ${path}`);
  });

  it("names every installed Bun exactly in the sudo rule", () => {
    file(`${base}/runtime/bun-v1.5.0/bun`, 0o755);
    writeEnv();
    const rule = plan().find((step) => step.sudoers)!.sudoers!;
    expect(rule).toContain(
      `svc ALL=(wildbots-shared,wb-one) NOPASSWD: SETENV: ${bun}, ${base}/runtime/bun-v1.5.0/bun\n`,
    );
    expect(rule).not.toContain("*");
    expect(rule).not.toContain("NOPASSWD: ALL");
  });

  it("changes nothing: it only reads", () => {
    writeEnv();
    const before = snapshot();
    plan();
    expect(snapshot()).toEqual(before);
    // Lookups only; the one program run as the app's user opens the database read-only.
    expect(
      [...new Set(calls.map((argv) => argv[0]))].sort((a, b) => (a ?? "").localeCompare(b ?? "")),
    ).toEqual(["getent", "setpriv", "sh"]);
    expect(calls.find((argv) => argv[0] === "setpriv")!.join(" ")).toContain("readOnly: true");
  });

  it("copies each assistant's files to its account once", () => {
    writeEnv();
    const workspaces = `${base}/shared/data/harness/workspaces`;
    file(`${workspaces}/shared-bot/server/memory.md`);
    file(`${workspaces}/own-bot/server/memory.md`);
    file(`${workspaces}/done-bot/server/memory.md`);
    file(`${workspaces}/done-bot/server.copy`, 0o644, "copied for wildbots-shared\n");
    bots = [
      { id: "shared-bot", shared: 1, osUser: "", email: "one@example.invalid" },
      { id: "own-bot", shared: 0, osUser: "", email: "One@example.invalid" },
      // Copied once already, to whoever had it then. Its next owner does not get those files.
      { id: "done-bot", shared: 0, osUser: "", email: "one@example.invalid" },
      { id: "../elsewhere", shared: 1, osUser: "", email: "one@example.invalid" },
    ];
    const list = commands(plan());
    // The app sets access rules on the folder itself, which only its owner may do.
    for (const line of list.filter((line) => line.includes("chown -R")))
      expect(line).toContain("-mindepth 1 -maxdepth 1");
    const copies = list.filter((line) => line.startsWith("cp ") || line.startsWith("mv "));
    const expected = ["shared-bot wildbots-shared", "own-bot wb-one"].flatMap((pair) => {
      const [bot, account] = pair.split(" ");
      const staging = `${workspaces}/${bot}/staging-${account}`;
      return [
        `cp -a --reflink=auto -T ${workspaces}/${bot}/server ${staging}`,
        `mv -T ${staging} ${workspaces}/${bot}/owner-${account}`,
      ];
    });
    expect(copies).toEqual(expected);
    expect(list.join("\n")).not.toContain("elsewhere/server");
  });

  it.each([
    ["a private assistant still naming the shared account", false, "wildbots-shared", "wb-two"],
    ["a private assistant still naming another member", false, "wb-one", "wb-two"],
    ["a private assistant with a sign-in account of its own", false, "two-login", "two-login"],
    ["a shared assistant still naming a member", true, "wb-one", "wildbots-shared"],
    ["a shared assistant with a sign-in account of its own", true, "house-login", "house-login"],
    ["a shared assistant naming nothing", true, "", "wildbots-shared"],
  ])("copies and runs %s under the same account", (_, shared, saved, expected) => {
    writeEnv();
    const workspaces = `${base}/shared/data/harness/workspaces`;
    file(`${workspaces}/bot/server/memory.md`);
    const members = { "one@example.invalid": "wb-one", "two@example.invalid": "wb-two" };
    bots = [{ id: "bot", shared: Number(shared), osUser: saved, email: "Two@example.invalid" }];

    const sys = system();
    const settings = tool.readSettings(sys, { ...options(), members });
    // An account the app was never set up with is left to whoever set it up.
    const copies = commands(tool.steps(sys, settings) as Step[]).filter((line) =>
      line.startsWith("mv -T "),
    );
    expect(copies.map((line) => line.split("/owner-")[1])).toEqual(
      settings.accounts.includes(expected) ? [expected] : [],
    );

    const store = new Store(":memory:");
    store.accounts.user({ id: "two", name: "Two", email: "two@example.invalid" });
    const policy = createLaunchPolicy({
      store,
      drivers: {},
      authRoot: at("/auth"),
      sharedOsUser: "wildbots-shared",
      memberOsUsers: members,
      extraEnvForBot: () => ({}),
    });
    expect(policy.effectiveOsUserFor({ shared, ownerId: "two", ownerOsUser: saved })).toBe(
      expected,
    );
    store.close();
  });

  it("reuses the accounts app.env already names", () => {
    env.push(
      "WILDBOTS_SHARED_OS_USER=wb-house",
      "WILDBOTS_MEMBER_OS_USERS=two@example.invalid=wb-two",
    );
    writeEnv();
    const sys = system();
    expect(tool.readSettings(sys, options()).accounts).toEqual(["wb-house", "wb-two", "wb-one"]);
  });

  it("refuses an account that would not isolate anything", () => {
    writeEnv();
    const sys = system();
    const read = (member: string) =>
      tool.readSettings(sys, { ...options(), members: { "one@example.invalid": member } });
    expect(() => read("svc")).toThrow("the account the app runs as");
    passwd["admin"] = [1001, "/home/admin", "admin sudo"];
    expect(() => read("admin")).toThrow("cannot isolate");
    passwd["daemon1"] = [120, "/nonexistent", "daemon1"];
    expect(() => read("daemon1")).toThrow("system account");
    passwd["toor"] = [0, "/root", "toor"];
    expect(() => read("toor")).toThrow("root");
    expect(() => read("root")).toThrow("root");
    expect(() => read("bad name; rm")).toThrow("not a valid account name");
  });

  it("refuses a Bun that is a link, which the sudo rule would not cover", () => {
    writeEnv();
    rmSync(at(bun));
    file(`${base}/runtime/bun-v1.4.5/bun.native`, 0o755);
    symlinkSync("bun.native", at(bun));
    expect(plan).toThrow("is a link");
  });

  it("will not remove the accounts' access while the app still uses them", () => {
    env.push("WILDBOTS_SHARED_OS_USER=wildbots-shared");
    writeEnv();
    const sys = system();
    expect(() => tool.remove(sys, tool.readSettings(sys, options()))).toThrow("Remove WILDBOTS_");
  });

  it("removes every assistant account from the group, named or not, before the floor", () => {
    writeEnv();
    for (const [name, uid] of [
      ["wildbots-shared", 2001],
      ["wb-gone", 2002],
    ] as const)
      passwd[name] = [uid, `/home/${name}`, `${name} wildbots-agents`];
    const sys = system();
    const lookups = sys.run;
    sys.run = (argv: string[]) =>
      argv[0] === "getent" && argv[1] === "group"
        ? { returncode: 0, stdout: "wildbots-agents:x:990:wildbots-shared,wb-gone\n", stderr: "" }
        : lookups(argv);
    const done = tool.remove(
      sys,
      tool.readSettings(sys, { ...options(), members: {} }),
    ) as string[];
    const removed = calls.filter((argv) => argv[0] === "gpasswd").map((argv) => argv[2]);
    expect(removed.sort((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual([
      "wb-gone",
      "wildbots-shared",
    ]);
    expect(done.at(-1)).toContain("wb-gone");
  });

  it("closes the shared computer's default folder when the desktop is on", () => {
    env.push("COMPUTER_DESKTOP_ENABLED=true");
    writeEnv();
    folder(`${base}/shared/data/computer`, 0o755);
    expect(commands(plan())).toContain(`chmod o-rwx ${base}/shared/data/computer`);
  });

  it("reads members and refuses a malformed one", () => {
    const parse = (member: string) =>
      tool.parseArguments(["plan", "--service", "svc", "--app-base", base, "--member", member]);
    expect(parse("One@Example.invalid=wb-one").members).toEqual({
      "one@example.invalid": "wb-one",
    });
    expect(() => parse("wb-one")).toThrow("EMAIL=ACCOUNT");
    expect(() => tool.parseArguments(["plan", "--service", "svc"])).toThrow("--app-base");
  });
});

/**
 * The copy itself, run for real over the temporary root. Only ownership is pretended, by inode, so
 * moves and links keep it the way the kernel would, and the programs that need root are skipped.
 */
describe("copying an assistant's files", () => {
  const SERVICE = 1000;
  const ACCOUNT = 2001;
  const owners = new Map<number, number>();
  const bot = `${base}/shared/data/harness/workspaces/bot`;
  const from = `${bot}/server`;
  const to = `${bot}/owner-wb-one`;
  let failOn: ((line: string) => boolean) | undefined;

  const inode = (path: string) => lstatSync(path).ino;
  const give = (path: string, uid: number) => owners.set(inode(path), uid);
  const ownerOf = (path: string) => owners.get(inode(at(path))) ?? SERVICE;
  const tree = (path: string): string[] => [
    path,
    ...(lstatSync(path).isDirectory()
      ? readdirSync(path).flatMap((entry) => tree(join(path, entry)))
      : []),
  ];
  const text = (path: string) => readFileSync(at(path), "utf8");

  let stderr = "";
  function execute(argv: string[]): number {
    const real = () => {
      const env = { ...process.env, LC_ALL: "C" };
      const done = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", env });
      stderr = done.stderr;
      return done.status ?? 1;
    };
    const [program] = argv;
    if (["cp", "mv", "rm", "chmod"].includes(program!)) return real();
    if (program === "chown") {
      give(argv.at(-1)!, SERVICE);
      return 0;
    }
    if (program === "find" && argv.includes("chown")) {
      const only = argv.find((part) => part.startsWith("--from="))?.slice(7);
      for (const top of readdirSync(argv[1]!))
        for (const path of tree(join(argv[1]!, top)))
          if (only === undefined || (owners.get(inode(path)) ?? SERVICE) === Number(only))
            give(path, ACCOUNT);
      return 0;
    }
    if (program === "find" && argv.includes("-execdir")) {
      const command = argv.slice(argv.indexOf("-execdir") + 1, -1);
      for (const path of tree(argv[1]!))
        if (lstatSync(path).isFile() && owners.get(inode(path)) === 0) {
          const [mv, ...args] = command.map((part) => part.replace("{}", `./${basename(path)}`));
          spawnSync(mv!, args, { cwd: dirname(path) });
        }
      return 0;
    }
    if (program === "find" && argv.includes("cp")) return real();
    return 0;
  }

  function copyHost() {
    const sys = system();
    const lookups = sys.run;
    sys.run = (argv: string[]) => {
      if (argv[0] === "setpriv" && argv.includes("-e")) return lookups(argv);
      if (["getent", "id", "sh"].includes(argv[0]!)) return lookups(argv);
      // What the assistant's account runs itself, without the switch of account.
      const command = argv[0] === "setpriv" ? argv.slice(argv.indexOf("--") + 1) : argv;
      const failed = failOn?.(command.join(" "));
      stderr = "";
      const returncode = failed ? 1 : execute(command);
      return { returncode, stdout: "", stderr: failed ? "interrupted" : stderr };
    };
    const stat = sys.stat.bind(sys);
    sys.stat = (path: string) => {
      const found = stat(path);
      return found && { ...found, uid: owners.get(inode(sys.path(path))) ?? SERVICE };
    };
    // The commands are run over the temporary root, so their paths are moved under it.
    const run = sys.run;
    sys.run = (argv: string[]) =>
      run(argv.map((part) => (part.startsWith("/home/") ? at(part) : part)));
    return sys;
  }
  const apply = () => {
    const sys = copyHost();
    tool.apply(sys, tool.readSettings(sys, options()));
  };
  const unfinished = () => {
    const sys = copyHost();
    const found = tool.check(sys, tool.readSettings(sys, options())) as { problems: string[] };
    return found.problems.filter((problem) => problem.includes("not all copied"));
  };

  beforeEach(() => {
    owners.clear();
    failOn = undefined;
    passwd["wb-one"] = [ACCOUNT, "/home/wb-one", "wb-one wildbots-agents"];
    bots = [{ id: "bot", shared: 0, osUser: "", email: "one@example.invalid" }];
    folder("/home/wb-one", 0o700);
    folder("/home/wildbots-shared", 0o700);
    writeEnv();
    file(`${from}/memory.md`, 0o644, "before isolation");
    file(`${from}/notes/trip.md`, 0o644, "trip");
    file(`${from}/notes/list.md`, 0o644, "list");
  });

  const copiedInFull = () => {
    expect(text(`${to}/memory.md`)).toBeTruthy();
    expect(text(`${to}/notes/trip.md`)).toBe("trip");
    expect(text(`${to}/notes/list.md`)).toBe("list");
    for (const path of ["memory.md", "notes", "notes/trip.md", "notes/list.md"])
      expect([path, ownerOf(`${to}/${path}`)]).toEqual([path, ACCOUNT]);
    // The app keeps the folder itself.
    expect(ownerOf(to)).toBe(SERVICE);
    expect(readdirSync(at(bot)).sort()).toEqual(["owner-wb-one", "server", "server.copy"]);
    expect(unfinished()).toEqual([]);
  };

  it("copies everything, and reports it until it has", () => {
    expect(unfinished()).toHaveLength(1);
    apply();
    copiedInFull();
  });

  it.each(["cp -a", "chmod 700 ", "find ", "setfacl -R", "mv -T"])(
    "is safe to run again after being interrupted at %s",
    (step) => {
      failOn = (line) => line.startsWith(step) && line.includes("staging-wb-one");
      expect(apply).toThrow("interrupted");
      expect(unfinished()).toHaveLength(1);
      failOn = undefined;
      apply();
      copiedInFull();
    },
  );

  /** What the older tool left when it stopped part way, and what the assistant did since. */
  function halfCopied() {
    file(`${to}/memory.md`, 0o644, "written since");
    give(at(`${to}/memory.md`), ACCOUNT);
    file(`${to}/notes/trip.md`, 0o644, "tr");
    give(at(`${to}/notes/trip.md`), 0);
    file(`${to}/new.md`, 0o644, "new");
    give(at(`${to}/new.md`), ACCOUNT);
  }

  it("finishes a half done copy without touching what the assistant wrote", () => {
    halfCopied();
    expect(unfinished()).toHaveLength(1);
    apply();
    expect(text(`${to}/memory.md`)).toBe("written since");
    expect(text(`${to}/new.md`)).toBe("new");
    expect(text(`${to}/notes/trip.md`)).toBe("trip");
    expect(text(`${to}/notes/trip.md.unfinished`)).toBe("tr");
    expect(text(`${to}/notes/list.md`)).toBe("list");
    expect(ownerOf(`${to}/notes/list.md`)).toBe(ACCOUNT);
    expect(unfinished()).toEqual([]);
  });

  it.each(["find ", "rm -rf"])(
    "still knows the copy is unfinished when finishing stops at %s",
    (step) => {
      halfCopied();
      failOn = (line) => line.startsWith(step);
      expect(apply).toThrow("interrupted");
      expect(unfinished()).toHaveLength(1);
      failOn = undefined;
      apply();
      expect(text(`${to}/memory.md`)).toBe("written since");
      expect(text(`${to}/notes/list.md`)).toBe("list");
    },
  );

  it("leaves a complete older copy alone, including what the assistant deleted", () => {
    file(`${to}/memory.md`, 0o644, "written since");
    give(at(`${to}/memory.md`), ACCOUNT);
    expect(unfinished()).toEqual([]);
    apply();
    expect(readdirSync(at(to))).toEqual(["memory.md"]);
    expect(text(`${to}/memory.md`)).toBe("written since");
    expect(text(`${bot}/server.copy`)).toBe("copied for wb-one\n");
  });

  it("never copies or writes through a link an assistant planted", () => {
    file("/home/svc/secret/key", 0o600, "secret");
    halfCopied();
    rmSync(at(`${to}/notes`), { recursive: true });
    symlinkSync(at("/home/svc/secret"), at(`${to}/notes`));
    symlinkSync(at("/home/svc/secret/key"), at(`${bot}/server.copy.new`));
    rmSync(at(`${from}/memory.md`));
    file(`${from}/later.md`, 0o644, "later");
    // The assistant's link stays where it put it, and the rest of the copy is finished.
    apply();
    expect(readdirSync(at("/home/svc/secret"))).toEqual(["key"]);
    expect(text("/home/svc/secret/key")).toBe("secret");
    expect(ownerOf("/home/svc/secret/key")).toBe(SERVICE);
    expect(text(`${to}/later.md`)).toBe("later");
    expect(unfinished()).toEqual([]);
  });

  it("does not move a half written file through a link left where it would be set aside", () => {
    file("/home/svc/secret/key", 0o600, "secret");
    halfCopied();
    symlinkSync(at("/home/svc/secret"), at(`${to}/notes/trip.md.unfinished`));
    try {
      apply();
    } catch {
      // Refusing is fine. Moving a file there as root is not.
    }
    expect(readdirSync(at("/home/svc/secret"))).toEqual(["key"]);
  });

  it("copies nothing into an account folder that is a link, and says so", () => {
    folder("/home/svc/secret");
    symlinkSync(at("/home/svc/secret"), at(to));
    apply();
    expect(readdirSync(at("/home/svc/secret"))).toEqual([]);
    const sys = copyHost();
    const found = tool.check(sys, tool.readSettings(sys, options())) as { problems: string[] };
    expect(found.problems.join()).toContain("is not a folder");
  });

  it("records the copy so remove can take its access rules away", () => {
    apply();
    const manifest = JSON.parse(text("/etc/agent-interface/user-isolation.json")) as {
      acls: string[];
    };
    expect(manifest.acls).toContain(to);
  });

  it("warns when one person's files are also where the household can read them", () => {
    passwd["wildbots-shared"] = [2002, "/home/wildbots-shared", "wildbots-shared"];
    file(`${bot}/owner-wildbots-shared/diary.md`);
    const sys = copyHost();
    const found = tool.check(sys, tool.readSettings(sys, options())) as { warnings: string[] };
    expect(found.warnings.join()).toContain("belongs to one person");
  });
});
