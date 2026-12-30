/**
 * Which Unix account an assistant uses, and which accounts can never isolate one. The server and
 * user-isolation.mjs both decide through this file, so the files are copied for the same account
 * the assistant later runs as. Installed beside user-isolation.mjs on the host.
 */

import { readFileSync } from "node:fs";

export interface HostAccount {
  uid: number;
  groups: string[];
}

export const PRIVILEGED_GROUPS = ["root", "sudo", "admin", "wheel", "docker", "lxd", "adm", "disk"];

/**
 * With isolation off, only the account saved on the assistant applies. With it on, a saved account
 * is used only while it can still be the right one: the shared account and each member's account
 * follow from who the assistant belongs to now, so a record naming one of them is out of date.
 * Undefined means there is no account for it to run as.
 */
export function assistantAccount(
  {
    shared,
    savedAccount,
    ownerEmail,
  }: { shared: boolean; savedAccount?: string | undefined; ownerEmail?: string | undefined },
  {
    sharedOsUser,
    memberOsUsers = {},
  }: {
    sharedOsUser?: string | undefined;
    memberOsUsers?: Readonly<Record<string, string>> | undefined;
  },
): string | undefined {
  if (!sharedOsUser) return savedAccount || undefined;
  const own = shared ? undefined : ownerEmail ? memberOsUsers[ownerEmail.toLowerCase()] : undefined;
  const configured = [sharedOsUser, ...Object.values(memberOsUsers)];
  if (savedAccount && (!configured.includes(savedAccount) || savedAccount === own))
    return savedAccount;
  return shared ? sharedOsUser : own;
}

/**
 * Why `name` cannot keep an assistant apart from the rest of the host, completing "name is ...".
 * `found` is what the host knows about it; an account it does not have yet is not judged.
 */
export function accountRefusal(name: string, found: HostAccount | undefined): string | undefined {
  if (name === "root" || found?.uid === 0) return "the root account";
  if (!found) return undefined;
  if (found.uid < 1000 || found.uid === 65534) return "a system account";
  const privileged = found.groups.filter((group) => PRIVILEGED_GROUPS.includes(group));
  if (privileged.length) return `in ${privileged.join(", ")}, so it cannot isolate anything`;
  return undefined;
}

const rows = (path: string): string[][] => {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.split(":"));
  } catch {
    return [];
  }
};

/** A local account's uid and groups, or undefined when the host's files do not list it. */
export function hostAccount(
  name: string,
  { passwd = "/etc/passwd", group = "/etc/group" }: { passwd?: string; group?: string } = {},
): HostAccount | undefined {
  const user = rows(passwd).find((fields) => fields[0] === name);
  if (!user) return undefined;
  const [, , uid, gid] = user;
  return {
    uid: Number(uid),
    groups: rows(group)
      .filter((fields) => fields[2] === gid || fields[3]?.split(",").includes(name))
      .map((fields) => fields[0] ?? ""),
  };
}
