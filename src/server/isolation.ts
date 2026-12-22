/**
 * Whether each assistant really runs under its own Unix account. The half set up state, isolation
 * on while an assistant would still run as the app's own account, stops the server at startup. What
 * only the host can get wrong (a missing account, sudo rule or ACL package, a readable database)
 * fails readiness, so a deploy rolls back.
 */
import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import {
  accountRefusal,
  assistantAccount,
  hostAccount,
  type HostAccount,
} from "../../.agents/tools/assistant-account.mjs";
import { execFile } from "./child-process.js";
import { childEnv } from "./child-env.js";
import { allowedIdentity, type Config } from "./config.js";
import type { Store } from "./store.js";

type IsolationConfig = Pick<
  Config,
  "nativeHarness" | "householdEmails" | "localDevAuth" | "production"
>;
export type IsolationCheck = { status: "ok" | "warn" | "fail"; detail: string };
/** Why the app cannot run a program as this account, or undefined when it can. */
export type AccountProbe = (account: string) => Promise<string | undefined>;

const personFor = (config: IsolationConfig, store: Store, userId: string) => {
  const user = userId ? store.accounts.getUser(userId) : undefined;
  return user && allowedIdentity(config, user) ? user : undefined;
};

const liveBots = (store: Store) =>
  store.managedBots.listManagedBots().filter((bot) => bot.archivedAt === undefined);

/** How the host describes an account, so tests can stand in for /etc/passwd. */
type AccountLookup = (account: string) => HostAccount | undefined;

/** The account each live assistant will run as, by the same rule that starts its sessions. */
function liveAccounts(config: IsolationConfig, store: Store) {
  const { sharedOsUser, memberOsUsers } = config.nativeHarness ?? {};
  return liveBots(store).map((bot) => ({
    bot,
    account: assistantAccount(
      {
        shared: bot.shared,
        savedAccount: bot.ownerOsUser,
        ownerEmail: bot.ownerId ? store.accounts.getUser(bot.ownerId)?.email : undefined,
      },
      { sharedOsUser, memberOsUsers },
    ),
  }));
}

/** What is missing before every assistant leaves the app's account. Empty when complete or off. */
export function isolationGaps(
  config: IsolationConfig,
  store: Store,
  service = userInfo().username,
  lookup: AccountLookup = hostAccount,
) {
  const harness = config.nativeHarness;
  if (!harness?.userIsolation) return [];
  const { sharedOsUser, memberOsUsers = {} } = harness;
  const unusable = (account: string) => {
    if (account === service) return "which the app itself runs as.";
    const why = accountRefusal(account, lookup(account));
    return why && `which is ${why}.`;
  };
  const gaps: string[] = [];
  if (!sharedOsUser)
    gaps.push("Set WILDBOTS_SHARED_OS_USER to the Unix account that shared assistants run as.");
  else if (unusable(sharedOsUser))
    gaps.push(`WILDBOTS_SHARED_OS_USER is ${sharedOsUser}, ${unusable(sharedOsUser)}`);
  for (const [email, account] of Object.entries(memberOsUsers))
    if (unusable(account))
      gaps.push(`WILDBOTS_MEMBER_OS_USERS gives ${email} ${account}, ${unusable(account)}`);
  for (const { bot, account } of liveAccounts(config, store)) {
    // An assistant saved under some other privileged account ran that way before this check, so
    // it is reported by readiness instead of stopping the server. Root and the app never do.
    if (
      account === service ||
      (account && accountRefusal(account, lookup(account))?.includes("root account"))
    ) {
      gaps.push(`Assistant "${bot.name}" is set to run as ${account}, ${unusable(account)}`);
      continue;
    }
    if (account || bot.shared) continue;
    const owner = personFor(config, store, bot.ownerId);
    if (owner)
      gaps.push(
        `Personal assistant "${bot.name}" belongs to ${owner.email}, who has no account. Add ${owner.email}=ACCOUNT to WILDBOTS_MEMBER_OS_USERS.`,
      );
  }
  return gaps;
}

/** Every account assistants run under while isolation is on. */
export function isolationAccounts(config: Config, store: Store) {
  const harness = config.nativeHarness;
  if (!harness?.sharedOsUser) return [];
  return [
    ...new Set([
      harness.sharedOsUser,
      ...Object.values(harness.memberOsUsers ?? {}),
      ...liveAccounts(config, store).flatMap(({ account }) => account ?? []),
    ]),
  ].sort();
}

const succeeds = (command: string, args: string[]) =>
  new Promise<boolean>((done) => {
    execFile(command, args, { env: childEnv(), timeout: 15_000 }, (error) => done(!error));
  });

/** Runs this runtime as the account, the same way a session starts, so the sudo rule is proved. */
export const probeAccount: AccountProbe = async (account) => {
  if (!(await succeeds("setfacl", ["--version"]))) return "The acl package is not installed.";
  const started = await succeeds("sudo", [
    "-n",
    "-u",
    account,
    "--preserve-env=LANG",
    "--",
    process.execPath,
    "-e",
    "0",
  ]);
  return started ? undefined : `The app cannot run programs as ${account}.`;
};

/** True when any account on the host can open the file. */
async function openToEveryone(path: string) {
  if (!((await stat(path)).mode & 0o004)) return false;
  for (let folder = dirname(resolve(path)); ; folder = dirname(folder)) {
    if (!((await stat(folder)).mode & 0o001)) return false;
    if (folder === dirname(folder)) return true;
  }
}

export async function checkIsolation(
  config: Config,
  store: Store,
  probe: AccountProbe,
  lookup: AccountLookup = hostAccount,
): Promise<IsolationCheck> {
  const members = config.householdEmails.length;
  if (!config.nativeHarness?.userIsolation)
    return members > 1
      ? {
          status: "warn",
          detail: `All assistants share one system account, so one of the ${members} household members can have their assistant open another member's files and the app's own data. Set up separate accounts (docs/Hosting.md).`,
        }
      : { status: "ok", detail: "Separate accounts are not needed for one household member" };
  const problems = isolationGaps(config, store, undefined, lookup);
  const accounts = isolationAccounts(config, store);
  for (const account of accounts) {
    const problem = await probe(account);
    if (problem) problems.push(problem);
  }
  if (config.database !== ":memory:" && (await openToEveryone(config.database)))
    problems.push("Every account on this host can read the app database.");
  if (problems.length)
    return {
      status: "fail",
      detail: `Separate accounts are not working. ${[...new Set(problems)].join(" ")}`,
    };
  const privileged = liveAccounts(config, store).flatMap(({ bot, account }) => {
    const why = account && accountRefusal(account, lookup(account));
    return why ? `"${bot.name}" runs as ${account}, which is ${why}.` : [];
  });
  if (privileged.length) return { status: "warn", detail: privileged.join(" ") };
  const waiting = config.householdEmails.filter(
    (email) => !config.nativeHarness!.memberOsUsers?.[email],
  );
  return {
    status: "ok",
    detail: `Assistants run under ${accounts.length} separate accounts${
      waiting.length ? `. No personal account yet for ${waiting.join(", ")}` : ""
    }`,
  };
}
