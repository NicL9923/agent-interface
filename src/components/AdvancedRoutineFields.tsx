import { useEffect, useState } from "react";
import { request } from "../client-api";
import { formatModelSlugName } from "../shared/model-name";
import type { ModelCatalog, Routine, Skill } from "../shared/types";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Draft = Omit<Routine, "id">;
/** Native overrides stay untouched until a control explicitly changes them. */
export function AdvancedRoutineFields({
  value,
  onChange,
  routines,
  editing,
}: {
  value: Draft;
  onChange: (next: Draft) => void;
  routines: Routine[];
  editing: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{
    key: string;
    skills?: Skill[];
    catalog?: ModelCatalog;
    errors: string[];
  }>({ key: "", errors: [] });
  const [retry, setRetry] = useState(0);
  const loadKey = open ? `${value.botId}:${retry}` : "";
  useEffect(() => {
    if (!open || !loadKey) return;
    const controller = new AbortController();
    const params = { id: value.botId },
      signal = controller.signal;
    void Promise.allSettled([
      request("GET /bots/:id/skills", { params, signal }).then((rows) => {
        if (!Array.isArray(rows)) throw new Error("Unreadable skills catalog");
        if (!controller.signal.aborted)
          setLoaded((prev) =>
            prev.key === loadKey
              ? { ...prev, skills: rows }
              : { key: loadKey, skills: rows, errors: [] },
          );
      }),
      request("GET /models", { query: { botId: value.botId }, signal }).then((rows) => {
        if (!Array.isArray(rows.providers)) throw new Error("Unreadable model catalog");
        if (!controller.signal.aborted)
          setLoaded((prev) =>
            prev.key === loadKey
              ? { ...prev, catalog: rows }
              : { key: loadKey, catalog: rows, errors: [] },
          );
      }),
    ]).then((results) => {
      if (!controller.signal.aborted) {
        const nextErrors = results.flatMap((result, index) =>
          result.status === "rejected"
            ? [
                `Could not load ${["skills", "models"][index]}. ${result.reason instanceof Error ? result.reason.message : "Try again."}`,
              ]
            : [],
        );
        setLoaded((prev) =>
          prev.key === loadKey
            ? { ...prev, errors: nextErrors }
            : { key: loadKey, errors: nextErrors },
        );
      }
    });
    return () => controller.abort();
  }, [open, loadKey, value.botId]);
  const skills = loaded.key === loadKey ? loaded.skills : undefined;
  const catalog = loaded.key === loadKey ? loaded.catalog : undefined;
  const errors = loaded.key === loadKey ? loaded.errors : [];
  const set = (patch: Partial<Draft>) => onChange({ ...value, ...patch });
  const toggle = (items: string[], id: string, checked: boolean) =>
    checked ? [...items, id] : items.filter((item) => item !== id);
  const selectedProvider = catalog?.providers.find(
    (row) => row.id === value.provider || row.aliases?.includes(value.provider ?? ""),
  );
  const refs = value.contextFrom ?? [];
  const sameProfile = routines.filter((row) => row.botId === value.botId && row.id !== editing);
  const names = (rows: { id: string; name: string }[] | undefined, selected: string[]) => [
    ...(rows ?? []),
    ...selected
      .filter((id) => !rows?.some((row) => row.id === id))
      .map((id) => ({ id, name: `${id} (saved, unavailable)` })),
  ];
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary style={{ minHeight: 44, paddingBlock: 10, cursor: "pointer" }}>Advanced</summary>
      {open && (
        <div>
          <p className="muted">
            Overrides apply only to this routine. Saved settings stay in place unless you change
            them.
          </p>
          {errors.length > 0 && (
            <div role="alert">
              {errors.map((error) => (
                <p key={error}>{error}</p>
              ))}
              <Button type="button" onClick={() => setRetry((n) => n + 1)}>
                Retry advanced choices
              </Button>
            </div>
          )}
          <label className="checkbox-label">
            <Input
              type="checkbox"
              checked={value.noAgent === true}
              onChange={(event) => set({ noAgent: event.target.checked })}
            />
            Run the script without a model
          </label>
          <label>
            Profile script
            <Input
              value={value.script ?? ""}
              onChange={(event) => set({ script: event.target.value || null })}
              placeholder="reports/morning.py"
              required={value.noAgent === true}
            />
          </label>
          <p className="muted">
            An existing file inside this assistant's scripts directory. With the agent, its output
            becomes context. Script-only execution skips the model, but delivery to Bot Chat starts
            a separate model turn. Shell commands are not supported.
          </p>
          <fieldset disabled={value.noAgent === true}>
            <legend>Agent settings</legend>
            {value.noAgent && (
              <p className="muted">
                These settings are kept and are used when the agent is enabled.
              </p>
            )}
            <label>
              Provider
              <select
                value={value.provider ?? ""}
                onChange={(event) => set({ provider: event.target.value || null, model: null })}
              >
                <option value="">Use assistant provider</option>
                {value.provider && !selectedProvider && (
                  <option value={value.provider}>{value.provider} (saved)</option>
                )}
                {catalog?.providers.map((row) => (
                  <option key={row.id} value={row.id} disabled={!row.authenticated}>
                    {row.name}
                    {row.authenticated ? "" : " (disconnected)"}
                  </option>
                ))}
                {selectedProvider && selectedProvider.id !== value.provider && (
                  <option value={value.provider!}>{value.provider} (saved alias)</option>
                )}
              </select>
            </label>
            <label>
              Model
              <select
                value={value.model ?? ""}
                disabled={!selectedProvider}
                onChange={(event) => set({ model: event.target.value || null })}
              >
                <option value="">Use assistant model</option>
                {value.model && !selectedProvider?.models.some((row) => row.id === value.model) && (
                  <option value={value.model}>{formatModelSlugName(value.model)} (saved)</option>
                )}
                {selectedProvider?.models.map((row) => (
                  <option key={row.id} value={row.id} disabled={!row.available}>
                    {row.name}
                    {row.available ? "" : " (unavailable)"}
                  </option>
                ))}
              </select>
            </label>
            {!catalog && !errors.length && <p role="status">Loading model choices...</p>}
            {catalog?.providers.length === 0 && (
              <p className="muted">No providers reported. Existing pins are preserved.</p>
            )}
            <Button type="button" onClick={() => set({ provider: null, model: null })}>
              Use assistant model and provider
            </Button>
            <fieldset>
              <legend>Skills to load</legend>
              {!skills && !errors.length && <p role="status">Loading skills...</p>}
              {skills?.length === 0 && (
                <p className="muted">No skills reported for this assistant.</p>
              )}
              {names(skills, value.skills ?? []).map((row) => (
                <label className="checkbox-label" key={row.id}>
                  <Input
                    type="checkbox"
                    checked={value.skills?.includes(row.id) ?? false}
                    onChange={(event) =>
                      set({ skills: toggle(value.skills ?? [], row.id, event.target.checked) })
                    }
                  />
                  {row.name}
                </label>
              ))}
            </fieldset>
            <fieldset>
              <legend>Context from previous runs</legend>
              <label className="checkbox-label">
                <Input
                  type="checkbox"
                  checked={refs.includes("self")}
                  onChange={(event) =>
                    set({ contextFrom: toggle(refs, "self", event.target.checked) })
                  }
                />
                Include this routine's previous result
              </label>
              <p className="muted">
                Include the latest result from other routines for this assistant. This does not
                change when they run.
              </p>
              {sameProfile.length === 0 && (
                <p className="muted">No other routines for this assistant.</p>
              )}
              {names(
                sameProfile,
                refs.filter((ref) => ref !== "self"),
              ).map((row) => (
                <label className="checkbox-label" key={row.id}>
                  <Input
                    type="checkbox"
                    checked={refs.includes(row.id)}
                    onChange={(event) =>
                      set({ contextFrom: toggle(refs, row.id, event.target.checked) })
                    }
                  />
                  {row.name}
                </label>
              ))}
            </fieldset>
            <fieldset>
              <legend>Schedule &amp; quiet hours</legend>
              <label>
                Timezone (optional)
                <Input
                  value={value.timezone ?? ""}
                  onChange={(event) => set({ timezone: event.target.value || undefined })}
                  placeholder="America/Chicago"
                />
              </label>
              <label>
                Quiet hours start (optional)
                <Input
                  type="time"
                  value={value.quietHours?.start ?? ""}
                  onChange={(event) => {
                    const start = event.target.value;
                    if (!start && !value.quietHours?.end) {
                      set({ quietHours: null });
                    } else {
                      set({
                        quietHours: {
                          start,
                          end: value.quietHours?.end ?? "07:00",
                        },
                      });
                    }
                  }}
                />
              </label>
              <label>
                Quiet hours end (optional)
                <Input
                  type="time"
                  value={value.quietHours?.end ?? ""}
                  onChange={(event) => {
                    const end = event.target.value;
                    if (!end && !value.quietHours?.start) {
                      set({ quietHours: null });
                    } else {
                      set({
                        quietHours: {
                          start: value.quietHours?.start ?? "22:00",
                          end,
                        },
                      });
                    }
                  }}
                />
              </label>
              <label>
                If a scheduled run is missed
                <select
                  value={value.missedPolicy ?? ""}
                  onChange={(event) =>
                    set({
                      missedPolicy:
                        (event.target.value as Routine["missedPolicy"] | "") || undefined,
                    })
                  }
                >
                  <option value="">Server default (skip)</option>
                  <option value="skip">Skip missed run</option>
                  <option value="run_once">Run once when back online</option>
                </select>
              </label>
            </fieldset>
          </fieldset>
        </div>
      )}
    </details>
  );
}
