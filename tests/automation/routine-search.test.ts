import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Store } from "../../src/server/store.js";
import { explainPrepared, growingTableScans } from "../helpers/query-plan.js";

it("indexes retained runs on upgrade, tracks settlement and deletion, and follows renamed routines", () => {
  const dir = mkdtempSync(join(tmpdir(), "wildbots-routine-search-"));
  const path = join(dir, "app.sqlite");
  let store = new Store(path);
  try {
    store.db.exec(`DROP TRIGGER routine_search_delete; DROP TRIGGER routine_search_insert;
      DROP TRIGGER routine_search_update; DROP TABLE routine_search;`);
    const routine = store.nativeRoutines.create(
      {
        botId: "barn",
        name: "Morning check",
        kind: "cron",
        scheduleExpr: "0 9 * * *",
        prompt: "Check",
      },
      Date.now(),
    );
    const { run } = store.nativeRoutines.claimManual(routine.id, 12);
    store.nativeRoutines.recordCompletion(run.id, 13, "Stored before upgrade", false);
    store.close();
    store = new Store(path);
    const search = (q: string) =>
      store.search
        .routineRuns(["barn"], q, {
          upTo: Number.MAX_SAFE_INTEGER,
          ownedBotIds: [],
          userId: "one",
        })
        .map((hit) => hit.id);
    const plans = explainPrepared(store, () => expect(search("fore up")).toEqual([run.id]));
    expect(growingTableScans(plans)).toEqual([]);
    expect(plans.some((plan) => /VIRTUAL TABLE INDEX .*M\d/.test(plan.detail))).toBe(true);

    const second = store.nativeRoutines.claimManual(routine.id, 14).run;
    store.nativeRoutines.recordCompletion(second.id, 15, 'Résumé\n  ready for "A+B" 東京', false);
    for (const query of ["RÉSUMÉ ready", '"A+B"', "東京", "sumé"])
      expect(search(query)).toEqual([second.id]);
    store.db.prepare("UPDATE native_routines SET name=? WHERE id=?").run("New name", routine.id);
    expect(search("morning")).toEqual([]);
    expect(search("new name")).toEqual([second.id, run.id]);
    store.db.prepare("DELETE FROM native_routine_runs WHERE id=?").run(second.id);
    expect(search("ready")).toEqual([]);
    store.db.exec("INSERT INTO routine_search(routine_search,rank) VALUES('integrity-check',1)");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
