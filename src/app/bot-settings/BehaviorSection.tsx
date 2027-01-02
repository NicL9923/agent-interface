import type { ReactNode, SubmitEvent } from "react";
import type { Bootstrap, Bot } from "../../shared/types";
import type { BotForm } from "../harness";
import type { useCatalogDraft } from "../use-catalog-draft";
import { CatalogEditor } from "../../components/CatalogEditor";
import { SkillReader } from "../../components/automation/SkillsLearning";
import { BehaviorFields } from "./BotFields";

export function BehaviorSection({
  existing,
  form,
  setForm,
  busy,
  savedHarness,
  bootstrap,
  catalogRefresh,
  skillsDraft,
  unavailableConfig,
  unavailableSkills,
  onSubmit,
  onModelChange,
  onFavoritesSaved,
}: {
  existing: Bot;
  form: BotForm;
  setForm: (form: BotForm) => void;
  busy: boolean;
  savedHarness: string | undefined;
  bootstrap: Bootstrap;
  catalogRefresh: number;
  skillsDraft: ReturnType<typeof useCatalogDraft>;
  unavailableConfig: ReactNode;
  unavailableSkills: ReactNode;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onModelChange: () => void;
  onFavoritesSaved: () => void;
}) {
  return (
    <form onSubmit={onSubmit}>
      {unavailableConfig}
      <BehaviorFields
        form={form}
        setForm={setForm}
        busy={busy}
        profile={existing.id}
        savedHarness={savedHarness}
        existingCredential={existing.credential}
        fallbackDefault={existing.fallbackDefault}
        fallbackCount={existing.fallbackCount}
        bootstrap={bootstrap}
        refreshToken={catalogRefresh}
        onModelChange={onModelChange}
        onFavoritesSaved={onFavoritesSaved}
      />
      <SkillReader botId={existing.id}>
        {(extras, messages) => (
          <CatalogEditor
            draft={skillsDraft}
            supported={bootstrap.capabilities.skills.supported}
            note={
              <>
                {unavailableSkills}
                {messages}
              </>
            }
            busy={busy}
            extras={extras}
          />
        )}
      </SkillReader>
    </form>
  );
}
