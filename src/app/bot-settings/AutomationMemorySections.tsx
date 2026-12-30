import type { ReactNode } from "react";
import type { Bootstrap, Bot, Routine } from "../../shared/types";
import type { useAction } from "../use-action";
import type { EditPreferences } from "../use-preference-edits";
import { MemoryPanel } from "../../components/MemoryPanel";
import { LearningPanel } from "../../components/automation/SkillsLearning";
import { RoutineManager } from "./RoutineManager";

export function AutomationSection({
  existing,
  routines,
  reload,
  bootstrap,
  actions,
  editPreferences,
  advanced,
  unavailableRoutines,
  onDirtyChange,
  onOpenRoutine,
  onOpenDetails,
}: {
  existing: Bot;
  routines: Routine[];
  reload: () => Promise<void>;
  bootstrap: Bootstrap;
  actions: ReturnType<typeof useAction>;
  editPreferences?: EditPreferences | undefined;
  advanced: boolean;
  unavailableRoutines: ReactNode;
  onDirtyChange: (dirty: boolean) => void;
  onOpenRoutine?: ((botId: string, routineId: string) => void) | undefined;
  onOpenDetails?: (() => void) | undefined;
}) {
  return (
    <section className="settings-section" aria-labelledby="settings-routines-heading">
      <h2 id="settings-routines-heading">Routines</h2>
      {unavailableRoutines}
      <RoutineManager
        {...(onOpenRoutine !== undefined ? { onOpenRoutine } : {})}
        {...(onOpenDetails !== undefined ? { onOpenDetails } : {})}
        onDirtyChange={onDirtyChange}
        botId={existing.id}
        routines={routines}
        reload={reload}
        bootstrap={bootstrap}
        actions={actions}
        {...(editPreferences !== undefined ? { editPreferences } : {})}
        advanced={advanced}
      />
    </section>
  );
}

export function MemoryLearningSection({
  existing,
  onDirtyChange,
  onSavingChange,
}: {
  existing: Bot;
  onDirtyChange: (dirty: boolean) => void;
  onSavingChange: (saving: boolean) => void;
}) {
  return (
    <>
      <section className="settings-section">
        <MemoryPanel
          key={existing.id}
          botId={existing.id}
          name={existing.name}
          onDirtyChange={onDirtyChange}
          onSavingChange={onSavingChange}
        />
      </section>
      <section className="settings-section">
        <LearningPanel key={existing.id} botId={existing.id} />
      </section>
    </>
  );
}
