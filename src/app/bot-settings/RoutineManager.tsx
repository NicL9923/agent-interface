import { UNATTENDED_HELP, UNATTENDED_LABEL } from "../unattended";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, request } from "../../client-api";
import type { Bootstrap, Routine } from "../../shared/types";
import { routineRoomChoices, type GroupCatalog } from "../../shared/collaboration";
import { useEditRevision, type useAction } from "../use-action";
import { takesLostFocus } from "../keep-focus";
import { useResource } from "../use-resource";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { RoutineScheduleFields, clockSchedule, scheduleLabel } from "./RoutineScheduleFields";
import { Textarea } from "../../components/ui/textarea";
import { When } from "../../components/When";
import {
  RoutineEnhancements,
  RoutineSchedulePreview,
  schedulePreviewKey,
  runTime,
} from "../../components/RoutineEnhancements";
import { AdvancedRoutineFields } from "../../components/AdvancedRoutineFields";
import { SettingsConfirmation } from "../../components/SettingsConfirmation";
import { useConfirmedAction } from "../../components/ConfirmIdentity";
import { routinePresets } from "../../shared/routine-presets";
import { limitMessage, ROUTINE_LIMITS } from "../../shared/limits";
import { runsHidden, withRunsShown } from "../../shared/routine-runs";
import {
  checkInFrequencyLabel,
  isManagedRoutine,
  scheduleMinutes,
} from "../../shared/main-assistant";
import type { EditPreferences } from "../use-preference-edits";

type RoutineDraft = Omit<Routine, "id">;

function routineDraftSnapshot(value: RoutineDraft) {
  return {
    name: value.name,
    prompt: value.prompt,
    schedule: value.schedule,
    timezone: value.timezone ?? "",
    enabled: Boolean(value.enabled),
    allowUnattendedActions: value.allowUnattendedActions === true,
    recipientIds: [...(value.recipientIds ?? [])].sort(),
    roomIds: value.roomIds === undefined ? null : [...value.roomIds].sort(),
    noAgent: value.noAgent === true,
    script: value.script ?? "",
    provider: value.provider ?? "",
    model: value.model ?? "",
    skills: [...(value.skills ?? [])].sort(),
    contextFrom: [...(value.contextFrom ?? [])].sort(),
    quietHours: value.quietHours
      ? { start: value.quietHours.start, end: value.quietHours.end }
      : null,
    missedPolicy: value.missedPolicy ?? "",
  };
}

function isRoutineDraftDirty(current: RoutineDraft, baseline: RoutineDraft) {
  return (
    JSON.stringify(routineDraftSnapshot(current)) !== JSON.stringify(routineDraftSnapshot(baseline))
  );
}

type RoutinePreset = (typeof routinePresets)[number];

type PendingEditorAction =
  | { kind: "recipe"; preset: RoutinePreset }
  | { kind: "edit"; routine: Routine }
  | { kind: "cancel"; routineId: string };

export function RoutineManager({
  onOpenRoutine,
  onOpenDetails,
  onDirtyChange,
  botId,
  routines,
  reload,
  bootstrap,
  actions,
  editPreferences,
  advanced,
}: {
  onOpenRoutine?: (botId: string, routineId: string) => void;
  onOpenDetails?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  editPreferences?: EditPreferences;
  /** Advanced presentation shows per-routine overrides; Simple keeps them as saved. */
  advanced: boolean;
  botId: string;
  routines: Routine[];
  reload: () => Promise<void>;
  bootstrap: Bootstrap;
  /** The settings sheet's own action, so its error banner and busy state cover routines too. */
  actions: ReturnType<typeof useAction>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  // Showing runs in chat is this person's view of the conversation, not part of the routine.
  const { preferences } = bootstrap;
  const commitPreferences: EditPreferences =
    editPreferences ?? (() => Promise.resolve("unchanged"));
  const editor = useRef<HTMLFormElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  /** A routine saved for the first time, whose row takes focus once the reloaded list shows it. */
  const newRoutine = useRef("");
  /** Stable creation ID reused across uncertain retries of the exact same new-routine payload. */
  const createAttempt = useRef<{ requestId: string; payloadKey: string } | null>(null);
  function focusRoutine(id: string) {
    const button = editButtons.current.get(id);
    button?.scrollIntoView({ block: "nearest" });
    button?.focus({ preventScroll: true });
  }
  const editorId = useId();
  const [editorSession, setEditorSession] = useState({ id: 0, focus: false });
  useEffect(() => {
    if (!editorSession.focus) return;
    editor.current?.scrollIntoView({ block: "start" });
    nameInput.current?.focus({ preventScroll: true });
  }, [editorSession]);
  const blank: RoutineDraft = {
    botId,
    name: "",
    prompt: "",
    schedule: "",
    enabled: false,
    recipientIds: [],
    roomIds: [],
    contextFrom: ["self"],
  };
  const [baseline, setBaseline] = useState<RoutineDraft>(blank);
  const [form, setFormState] = useState<RoutineDraft>(blank);
  const formEdits = useEditRevision();
  const setForm = (next: RoutineDraft) => {
    formEdits.bump();
    setFormState(next);
  };
  const [pendingAction, setPendingAction] = useState<PendingEditorAction | null>(null);
  const dirty = isRoutineDraftDirty(form, baseline);
  const activePendingAction = dirty ? pendingAction : null;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  function resetEditor() {
    formEdits.bump();
    createAttempt.current = null;
    onDirtyChange?.(false);
    setEditorSession(({ id }) => ({ id: id + 1, focus: false }));
    setEditing(null);
    setPendingAction(null);
    setPreviewedSchedule("");
    setBaseline(blank);
    setFormState(blank);
  }
  function applyEditorAction(next: PendingEditorAction) {
    createAttempt.current = null;
    if (next.kind === "recipe") {
      const recipe: RoutineDraft = {
        botId,
        name: next.preset.name,
        prompt: next.preset.prompt,
        schedule: next.preset.schedule,
        enabled: false,
        recipientIds: [bootstrap.user.id],
        roomIds: [],
        contextFrom: ["self"],
      };
      formEdits.bump();
      onDirtyChange?.(false);
      setEditing(null);
      setPendingAction(null);
      setPreviewedSchedule("");
      setEditorSession(({ id }) => ({ id: id + 1, focus: true }));
      setBaseline(recipe);
      setFormState(recipe);
      return;
    }
    if (next.kind === "edit") {
      formEdits.bump();
      onDirtyChange?.(false);
      setEditing(next.routine.id);
      setPendingAction(null);
      setEditorSession(({ id }) => ({ id: id + 1, focus: true }));
      setPreviewedSchedule("");
      setBaseline(next.routine);
      setForm(next.routine);
      return;
    }
    resetEditor();
    focusRoutine(next.routineId);
  }
  function requestEditorAction(next: PendingEditorAction) {
    if (dirty) setPendingAction(next);
    else applyEditorAction(next);
  }
  const { busy } = actions;
  const [deleteId, setDeleteId] = useState("");
  const [previewedSchedule, setPreviewedSchedule] = useState("");
  const enabling = form.enabled && !routines.find((routine) => routine.id === editing)?.enabled;
  const saveLabel = !form.enabled
    ? "Save paused routine"
    : enabling
      ? clockSchedule(form.schedule)?.mode === "Weekly"
        ? "Enable weekly routine"
        : "Enable routine"
      : "Save routine";
  const scheduleReady = previewedSchedule === schedulePreviewKey(form);
  function changeSchedule(changes: Partial<Pick<Routine, "schedule" | "timezone">>) {
    const next = { ...form, ...changes };
    if (schedulePreviewKey(next) !== schedulePreviewKey(form)) setPreviewedSchedule("");
    setForm(next);
  }
  const supported = bootstrap.capabilities.routines.supported;
  // Only its owner can receive a private assistant's results.
  const bot = bootstrap.bots.find((b) => b.id === botId);
  const recipients =
    bot && !bot.shared && bot.ownerId
      ? bootstrap.household.filter((user) => user.id === bot.ownerId)
      : bootstrap.household;
  const identity = useConfirmedAction(
    actions.run,
    "A routine script is a command that runs on the WildBots host. Sign in again to change it. This lasts 2 hours.",
  );
  const action = (work: () => Promise<unknown>) =>
    identity.perform(async () => {
      await work();
      await reload();
    });
  // Group chats a routine can post in. A routine whose rooms the server could not read has no roomIds,
  // and so does a form while the catalog loads: neither shows nor sends rooms, so a save never drops one.
  const groups = useResource<GroupCatalog>(supported ? "/groups" : null);
  const roomChoices = routineRoomChoices(groups.data, bot, bootstrap.bots);
  const roomNames = (ids: string[] = []) =>
    ids
      .map((id) => groups.data?.rooms.find((room) => room.room_id === id)?.name)
      .filter(Boolean)
      .join(", ");
  const roomsShown =
    !!groups.data?.routineDelivery &&
    form.roomIds !== undefined &&
    (roomChoices.length > 0 || form.roomIds.length > 0);
  return (
    <div className="routine-manager [&>form]:mt-6 [&>form]:scroll-mt-3 [&>form_button]:min-h-[44px] [&>h3]:mt-5 [&>h3]:mb-3 [&>h3]:text-[1.0625rem] [&>p.muted]:text-sm [&>p.muted]:leading-[1.6] [&_fieldset_.checkbox-label]:min-h-[44px] [&_fieldset_.checkbox-label]:text-base">
      <p className="muted">
        Routines keep working when you are away. Choose notification recipients explicitly.
      </p>
      <h3>Routine recipes</h3>
      <div className="routine-presets mb-6 grid gap-2.5" aria-label="Routine recipes">
        {routinePresets.map((preset) => (
          <Button
            type="button"
            className="routine-preset flex flex-col gap-[5px] text-left [&_small]:text-muted-text"
            key={preset.id}
            disabled={busy || !supported}
            onClick={() => requestEditorAction({ kind: "recipe", preset })}
          >
            <strong>{preset.name}</strong>
            <small>{preset.description}</small>
          </Button>
        ))}
      </div>
      {routines.length > 0 && <h3>Saved routines</h3>}
      {routines.map((routine) =>
        isManagedRoutine(routine) ? (
          // Managed check-ins / morning brief: edited from the assistant's details panel.
          <article
            className="routine-card routine-managed my-4 rounded-xl border border-line p-[18px] [&_h4]:mt-0 [&_h4]:mb-3 [&_h4]:text-[1.0625rem] [&_h4]:leading-[1.4] [&_p]:text-[0.8125rem] [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere]"
            key={routine.id}
          >
            <h4>{routine.name}</h4>
            <dl className="routine-meta m-0 grid gap-1.5 text-sm leading-[1.5] [&>div]:flex [&>div]:flex-wrap [&>div]:gap-x-3 [&>div]:gap-y-1.5 [&_code]:font-mono [&_code]:text-[inherit] [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:[overflow-wrap:anywhere] [&_dt]:min-w-[5rem] [&_dt]:text-muted-text">
              <div>
                <dt>Schedule</dt>
                <dd>
                  {routine.managed === "check-in"
                    ? (() => {
                        const hours = Math.round(scheduleMinutes(routine.schedule) / 60);
                        return Number.isFinite(hours) && hours > 0
                          ? checkInFrequencyLabel(hours)
                          : scheduleLabel(routine.schedule);
                      })()
                    : scheduleLabel(routine.schedule)}
                </dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <span className="routine-status">Active</span>
                </dd>
              </div>
              {routine.nextRunAt && (
                <div>
                  <dt>Next run</dt>
                  <dd>
                    {routine.timezone ? (
                      <time dateTime={routine.nextRunAt}>
                        {runTime(routine.nextRunAt, routine.timezone)}
                      </time>
                    ) : (
                      <When value={routine.nextRunAt} />
                    )}
                  </dd>
                </div>
              )}
            </dl>
            <p className="muted">
              {routine.managed === "morning-brief"
                ? `Morning brief for your main assistant. Change its schedule or turn it off in ${bootstrap.bots.find((bot) => bot.id === botId)?.name ?? "its"} details.`
                : `Check-ins for your main assistant. Change how often, or turn them off, in ${bootstrap.bots.find((bot) => bot.id === botId)?.name ?? "its"} details.`}
            </p>
            {onOpenDetails && (
              <div className="actions">
                <Button type="button" onClick={onOpenDetails}>
                  Open assistant details
                </Button>
              </div>
            )}
          </article>
        ) : (
          <article
            className="routine-card my-4 rounded-xl border border-line p-[18px] [&_h4]:mt-0 [&_h4]:mb-3 [&_h4]:text-[1.0625rem] [&_h4]:leading-[1.4] [&_p]:text-[0.8125rem] [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere]"
            key={routine.id}
          >
            <h4>{routine.name}</h4>
            <dl className="routine-meta m-0 grid gap-1.5 text-sm leading-[1.5] [&>div]:flex [&>div]:flex-wrap [&>div]:gap-x-3 [&>div]:gap-y-1.5 [&_code]:font-mono [&_code]:text-[inherit] [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:[overflow-wrap:anywhere] [&_dt]:min-w-[5rem] [&_dt]:text-muted-text">
              <div>
                <dt>Schedule</dt>
                <dd>
                  {scheduleLabel(routine.schedule)}
                  {routine.timezone ? ` (${routine.timezone})` : ""}
                </dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <span
                    className={
                      routine.enabled
                        ? "routine-status"
                        : "routine-status paused inline-block rounded-full border border-line bg-rail px-2 py-px font-semibold text-muted-text"
                    }
                  >
                    {routine.enabled ? "Active" : "Paused"}
                  </span>
                </dd>
              </div>
              {routine.nextRunAt && (
                <div>
                  <dt>Next run</dt>
                  <dd>
                    {routine.timezone ? (
                      <time dateTime={routine.nextRunAt}>
                        {runTime(routine.nextRunAt, routine.timezone)}
                      </time>
                    ) : (
                      <When value={routine.nextRunAt} />
                    )}
                  </dd>
                </div>
              )}
              {routine.lastStatus && (
                <div>
                  <dt>Last run</dt>
                  <dd>{routine.lastStatus}</dd>
                </div>
              )}
              {roomNames(routine.roomIds) && (
                <div>
                  <dt>Posts in</dt>
                  <dd>{roomNames(routine.roomIds)}</dd>
                </div>
              )}
              {routine.script && (
                <div>
                  <dt>Runs script</dt>
                  <dd>
                    <code>{routine.script}</code>
                    {routine.scriptOwner && (
                      <span className="muted block">{routine.scriptOwner}</span>
                    )}
                  </dd>
                </div>
              )}
            </dl>
            {(routine.lastError || routine.lastDeliveryError) && (
              <p className="form-error" role="status">
                {routine.lastError || routine.lastDeliveryError}
              </p>
            )}
            <p className="routine-prompt my-3 text-[0.9375rem] leading-[1.6]">{routine.prompt}</p>
            <RoutineEnhancements
              key={`${bootstrap.user.id}:${routine.id}`}
              routine={routine}
              userId={bootstrap.user.id}
              disabled={busy || !supported}
              onRun={() => void reload()}
              {...(onOpenRoutine ? { onOpenResults: () => onOpenRoutine(botId, routine.id) } : {})}
            />
            {editPreferences && (
              <label
                htmlFor={`${editorId}-runs-${routine.id}`}
                className="checkbox-label routine-chat-toggle mt-1 mb-3 items-start [&_input[type='checkbox']]:mt-[3px] [&_small]:text-xs [&_span]:grid [&_span]:gap-0.5"
              >
                <Input
                  id={`${editorId}-runs-${routine.id}`}
                  type="checkbox"
                  checked={!runsHidden(preferences, botId, routine.id)}
                  onChange={(event) => {
                    const shown = event.target.checked;
                    void commitPreferences(
                      (value) => withRunsShown(value, botId, routine.id, shown),
                      ["hiddenRoutineRuns"],
                    );
                  }}
                />
                <span>
                  Show runs in chat
                  <small className="muted">
                    Each run appears in{" "}
                    {bootstrap.bots.find((bot) => bot.id === botId)?.name ?? "this assistant"}'s
                    conversation for you.
                  </small>
                </span>
              </label>
            )}
            <div className="actions routine-management-actions mt-4 mb-0 gap-2.5 border-t border-line pt-4">
              <Button
                disabled={busy}
                onClick={() =>
                  void action(() =>
                    request("PATCH /routines/:id/state", {
                      params: { id: routine.id },
                      body: { enabled: !routine.enabled },
                    }),
                  )
                }
              >
                {routine.enabled ? "Pause" : "Resume"}
              </Button>
              <Button
                ref={(node) => {
                  if (node) {
                    editButtons.current.set(routine.id, node);
                    if (newRoutine.current !== routine.id) return;
                    newRoutine.current = "";
                    focusRoutine(routine.id);
                  } else editButtons.current.delete(routine.id);
                }}
                onClick={() => requestEditorAction({ kind: "edit", routine })}
              >
                Edit
              </Button>
              {routine.lastStatus === "running" && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void action(() =>
                      request("POST /routines/:id/stop", { params: { id: routine.id } }),
                    )
                  }
                >
                  Stop run
                </Button>
              )}
              {deleteId === routine.id ? (
                <>
                  <Button
                    className="danger"
                    onClick={() =>
                      void action(async () => {
                        await request("DELETE /routines/:id", { params: { id: routine.id } });
                        setDeleteId("");
                        if (editing === routine.id) resetEditor();
                      })
                    }
                  >
                    Confirm delete
                  </Button>
                  <Button ref={takesLostFocus} onClick={() => setDeleteId("")}>
                    Cancel
                  </Button>
                </>
              ) : (
                <Button
                  ref={takesLostFocus}
                  className="danger"
                  onClick={() => setDeleteId(routine.id)}
                >
                  Delete
                </Button>
              )}
            </div>
          </article>
        ),
      )}
      <form
        ref={editor}
        aria-labelledby={`${editorId}-heading`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!scheduleReady) {
            actions.setError("Preview the schedule before saving this routine.");
            return;
          }
          if (form.noAgent && !form.script?.trim()) {
            actions.setError("Script-only routines require a profile script.");
            return;
          }
          if (!form.prompt.trim() && !form.script?.trim() && !form.skills?.length) {
            actions.setError("Add instructions, a skill, or a profile script.");
            return;
          }
          const submittedRev = formEdits.capture();
          void action(async () => {
            const { roomIds: _omittedRoomIds, ...formRest } = form;
            const body = {
              ...formRest,
              recipientIds: [
                ...new Set(
                  (form.recipientIds || []).filter((id) =>
                    recipients.some((user) => user.id === id),
                  ),
                ),
              ],
              ...(roomsShown
                ? {
                    roomIds: [
                      ...new Set(
                        form.roomIds!.filter((id) =>
                          roomChoices.some((room) => room.room_id === id),
                        ),
                      ),
                    ],
                  }
                : {}),
            };
            const savedId = editing;
            let saved: Routine;
            if (savedId) {
              try {
                saved = await request("PUT /routines/:id", { params: { id: savedId }, body });
              } catch (error) {
                // Refresh the list for reopening, while keeping the draft on the version it edited.
                if (error instanceof ApiError && error.code === "routine_conflict") await reload();
                throw error;
              }
            } else {
              const payloadKey = JSON.stringify({
                ...routineDraftSnapshot({ ...body, roomIds: body.roomIds ?? [] }),
                botId: body.botId,
              });
              if (!createAttempt.current || createAttempt.current.payloadKey !== payloadKey) {
                createAttempt.current = {
                  requestId: crypto.randomUUID(),
                  payloadKey,
                };
              }
              try {
                saved = await request("POST /routines", {
                  body: { ...body, requestId: createAttempt.current.requestId },
                });
              } catch (error) {
                if (
                  error instanceof ApiError &&
                  (error.code === "routine_request_deleted" ||
                    error.code === "routine_request_conflict")
                )
                  createAttempt.current = null;
                throw error;
              }
              createAttempt.current = null;
            }
            if (formEdits.isCurrent(submittedRev)) {
              resetEditor();
              if (savedId) focusRoutine(savedId);
              else newRoutine.current = saved.id;
            } else {
              // Keep newer typing intact while associating the form with the saved routine.
              if (!savedId) setEditing(saved.id);
              setBaseline(saved);
              setFormState((current) => {
                if (saved.revision !== undefined) {
                  return { ...current, revision: saved.revision };
                }
                const { revision: _, ...rest } = current;
                return rest;
              });
              actions.setNotice("Saved earlier changes. Your newer edits are still unsaved.");
            }
          });
        }}
      >
        <h3 id={`${editorId}-heading`}>{editing ? "Edit routine" : "New routine"}</h3>
        <label htmlFor={`${editorId}-name`}>
          Name
          <Input
            id={`${editorId}-name`}
            ref={nameInput}
            required
            maxLength={ROUTINE_LIMITS.name}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <label htmlFor={`${editorId}-prompt`}>
          Instructions
          <Textarea
            id={`${editorId}-prompt`}
            required={!form.noAgent && !form.script?.trim() && !form.skills?.length}
            aria-invalid={form.prompt.length > ROUTINE_LIMITS.prompt || undefined}
            aria-describedby={
              limitMessage("Instructions are", form.prompt.length, ROUTINE_LIMITS.prompt)
                ? `${editorId}-prompt-limit`
                : undefined
            }
            rows={4}
            value={form.prompt}
            onChange={(e) => setForm({ ...form, prompt: e.target.value })}
          />
        </label>
        {(() => {
          const note = limitMessage("Instructions are", form.prompt.length, ROUTINE_LIMITS.prompt);
          const over = form.prompt.length > ROUTINE_LIMITS.prompt;
          return note ? (
            <p
              id={`${editorId}-prompt-limit`}
              className={over ? "form-error" : "muted"}
              role={over ? "alert" : "status"}
            >
              {note}
            </p>
          ) : null;
        })()}
        <RoutineScheduleFields
          key={editorSession.id}
          schedule={form.schedule}
          onChange={(schedule) => changeSchedule({ schedule })}
        />
        <label htmlFor={`${editorId}-timezone`}>
          Timezone (optional)
          <Input
            id={`${editorId}-timezone`}
            value={form.timezone ?? ""}
            onChange={(event) => changeSchedule({ timezone: event.target.value.trim() || null })}
            placeholder="Server default"
          />
        </label>
        <label className="checkbox-label">
          <Input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
          />{" "}
          Run on schedule
        </label>
        <label className="checkbox-label">
          <Input
            type="checkbox"
            checked={form.allowUnattendedActions === true}
            aria-describedby={`${editorId}-unattended`}
            onChange={(e) => setForm({ ...form, allowUnattendedActions: e.target.checked })}
          />{" "}
          {UNATTENDED_LABEL}
        </label>
        <p className="muted" id={`${editorId}-unattended`}>
          {UNATTENDED_HELP} For a shared assistant, only a household administrator can turn this on,
          and changes by anyone else turn it off.
        </p>
        <RoutineSchedulePreview
          key={`${editorSession.id}-${schedulePreviewKey(form)}`}
          botId={botId}
          schedule={form.schedule}
          {...(form.timezone !== undefined ? { timezone: form.timezone } : {})}
          enabled={form.enabled}
          autoPreview
          onReady={setPreviewedSchedule}
        />
        {advanced && (
          <AdvancedRoutineFields
            key={`advanced-${editing ?? "new"}`}
            value={form}
            onChange={setForm}
            routines={routines}
            editing={editing}
          />
        )}
        <fieldset>
          <legend>Notify these household members</legend>
          {recipients.map((user) => (
            <label className="checkbox-label" key={user.id}>
              <Input
                type="checkbox"
                checked={form.recipientIds?.includes(user.id) || false}
                onChange={(e) =>
                  setForm({
                    ...form,
                    recipientIds: e.target.checked
                      ? [...(form.recipientIds || []), user.id]
                      : (form.recipientIds || []).filter((id) => id !== user.id),
                  })
                }
              />
              {user.name}
            </label>
          ))}
        </fieldset>
        <p className="muted">
          No selected recipients means no completion notification. Routine results remain in the
          assistant conversation.
        </p>
        {roomsShown && (
          <>
            <fieldset>
              <legend>Also post results in these group chats</legend>
              {roomChoices.map((room) => (
                <label className="checkbox-label" key={room.room_id}>
                  <Input
                    type="checkbox"
                    checked={form.roomIds!.includes(room.room_id)}
                    onChange={(event) =>
                      setForm({
                        ...form,
                        roomIds: event.target.checked
                          ? [...form.roomIds!, room.room_id]
                          : form.roomIds!.filter((id) => id !== room.room_id),
                      })
                    }
                  />
                  {room.name}
                </label>
              ))}
            </fieldset>
            <p className="muted">
              Results appear in the group as a message from this routine. Assistants answer it only
              when it @mentions them.
            </p>
          </>
        )}
        <div className="actions">
          <Button
            type="submit"
            className="primary"
            disabled={
              busy ||
              !supported ||
              !scheduleReady ||
              !form.schedule.trim() ||
              form.prompt.length > ROUTINE_LIMITS.prompt
            }
          >
            {busy ? "Saving…" : saveLabel}
          </Button>
          {editing && (
            <Button
              type="button"
              onClick={() => requestEditorAction({ kind: "cancel", routineId: editing })}
            >
              Cancel edit
            </Button>
          )}
        </div>
      </form>
      {activePendingAction && (
        <SettingsConfirmation
          title="Discard routine edits?"
          detail="Your unsaved routine edits will be lost."
          confirmLabel="Discard edits"
          danger
          busy={false}
          fallbackFocus={() => nameInput.current}
          onCancel={() => setPendingAction(null)}
          onConfirm={() => applyEditorAction(activePendingAction)}
        />
      )}
      {identity.prompt}
    </div>
  );
}
