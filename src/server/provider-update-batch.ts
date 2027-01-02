import { randomUUID } from "node:crypto";
import type {
  ProviderMethodInfo,
  ProviderUpdateBatch,
  ProviderUpdatesOverview,
  ProviderUpdateResult,
} from "../shared/provider-accounts.js";
import { Conflict, NotFound } from "../shared/errors.js";
import type { ProviderAccountActor } from "./provider-accounts.js";
import type { HarnessDriver } from "./harness/driver.js";
import type { ProviderUpdater } from "./provider-updates.js";
import { httpError } from "./http-error.js";
import { compareSemver } from "./provider-updates.js";

export function requireUpdateAdmin(actor: ProviderAccountActor) {
  if (!actor.canManageHousehold)
    throw httpError(403, "Only a household admin can update provider CLIs.");
}

export function providerUpdateActions(
  registered: HarnessDriver[],
  updater: ProviderUpdater | undefined,
  methodFor: (
    driver: HarnessDriver,
    includeHostLogin: boolean,
    refresh?: boolean,
  ) => Promise<ProviderMethodInfo>,
) {
  let batch: ProviderUpdateBatch | undefined;
  let starting: Promise<ProviderUpdatesOverview> | undefined;
  let singleUpdates = 0;
  let finishedAt = 0;
  const busy = () =>
    batch?.items.some((item) => item.state === "running" || item.state === "queued");
  // The home page needs release information only. Never start account checks or probe host logins.
  const methods = () => Promise.all(registered.map((driver) => methodFor(driver, false)));
  const snapshot = (methods: ProviderMethodInfo[]): ProviderUpdatesOverview => ({
    methods,
    ...(batch ? { batch: structuredClone(batch) } : {}),
  });

  async function read(): Promise<ProviderUpdatesOverview> {
    // If the last installer finishes during a slow probe, poll once more for its verified version.
    const previous = busy() ? structuredClone(batch) : undefined;
    const current = await methods();
    if (previous && previous.id === batch?.id && !busy())
      return { methods: current, batch: previous };
    if (batch && !busy() && Date.now() - finishedAt > 15 * 60_000) batch = undefined;
    return snapshot(current);
  }

  async function install(
    driver: HarnessDriver,
    version: string | undefined,
    includeLogin: boolean,
  ): Promise<ProviderUpdateResult> {
    if (!updater) throw new Conflict("Provider updates are unavailable on this runtime.");
    const outcome = await updater.update(driver.id, version);
    driver.invalidateModels?.();
    const method = await methodFor(driver, includeLogin, true);
    if (!outcome.ok) throw new Conflict("The provider update failed.");
    return { method, message: outcome.message };
  }

  async function run(job: ProviderUpdateBatch, targets: ProviderMethodInfo[]) {
    // Several CLIs can share an npm prefix. Keep installers serialized even if the client leaves.
    for (const [index, item] of job.items.entries()) {
      item.state = "running";
      try {
        const target = targets[index]!;
        const driver = registered.find((driver) => driver.id === item.harness)!;
        const { method, message } = await install(driver, target.cliVersion, false);
        const cmp = compareSemver(method.cliVersion, target.update?.latestVersion);
        if (!method.cliAvailable || cmp === null || cmp < 0) {
          item.state = "failed";
          item.message = "Could not verify the new version. Refresh and try again.";
        } else {
          item.state = "succeeded";
          item.message = message;
        }
      } catch {
        item.state = "failed";
        item.message = "Update failed. Refresh and try again.";
      }
    }
    finishedAt = Date.now();
  }

  async function start() {
    const current = await methods();
    const targets = current.filter(
      (m) =>
        m.cliAvailable &&
        m.update?.canUpdate &&
        m.update.updateAvailable &&
        m.update.state !== "running",
    );
    batch = targets.length
      ? { id: randomUUID(), items: targets.map(({ harness }) => ({ harness, state: "queued" })) }
      : undefined;
    if (batch) void run(batch, targets);
    return snapshot(current);
  }

  return {
    async providerUpdates(actor: ProviderAccountActor) {
      requireUpdateAdmin(actor);
      return read();
    },
    async updateAllProviders(actor: ProviderAccountActor) {
      requireUpdateAdmin(actor);
      if (!updater) throw new Conflict("Provider updates are unavailable on this runtime.");
      if (singleUpdates) throw new Conflict("A provider update is already running.");
      if (starting) return starting;
      if (busy()) return read();
      starting = start().finally(() => {
        starting = undefined;
      });
      return starting;
    },
    async updateProvider(actor: ProviderAccountActor, harness: string) {
      requireUpdateAdmin(actor);
      if (starting || busy()) throw new Conflict("Provider updates are already running.");
      const driver = registered.find((driver) => driver.id === harness);
      if (!driver) throw new NotFound("Provider not found.");
      batch = undefined;
      singleUpdates++;
      try {
        const before = await methodFor(driver, false);
        return await install(driver, before.cliVersion, true);
      } finally {
        singleUpdates--;
      }
    },
  };
}
