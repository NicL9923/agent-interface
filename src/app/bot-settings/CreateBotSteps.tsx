import type { ReactNode, SubmitEvent } from "react";
import { BOT_LIMITS } from "../../shared/limits";
import type { Avatar as AvatarConfig, Bootstrap } from "../../shared/types";
import type { BotForm } from "../harness";
import { Avatar } from "../../components/Avatar";
import { AvatarEditor } from "../../components/AvatarEditor";
import { Icon } from "../../components/Icon";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { BehaviorFields, DescriptionField, DisclosureSummary, SharingField } from "./BotFields";

export function CreateBotLookStep({
  form,
  setForm,
  avatar,
  setAvatar,
  bootstrap,
  unavailable,
  setError,
  onNext,
  focusNameInput,
}: {
  form: BotForm;
  setForm: (form: BotForm) => void;
  avatar: AvatarConfig;
  setAvatar: (avatar: AvatarConfig) => void;
  bootstrap: Bootstrap;
  unavailable: ReactNode;
  setError: (message: string) => void;
  onNext: () => void;
  focusNameInput: () => void;
}) {
  return (
    <form
      className="create-look"
      onSubmit={(e) => {
        e.preventDefault();
        const name = form.name.trim();
        const taken = bootstrap.bots.some(
          (item) => item.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase(),
        );
        if (!name || taken) {
          setError(
            name
              ? "An assistant with this name already exists. Choose another name."
              : "Give your assistant a name.",
          );
          focusNameInput();
          return;
        }
        setError("");
        onNext();
      }}
    >
      {unavailable}
      <label htmlFor="create-name">
        Name
        <Input
          id="create-name"
          maxLength={BOT_LIMITS.name}
          autoComplete="off"
          placeholder="Like Ranch hand or Homework helper"
          value={form.name}
          onChange={(e) => {
            setForm({ ...form, name: e.target.value });
            setError("");
          }}
        />
      </label>
      <DescriptionField
        form={form}
        setForm={setForm}
        label="What is it for?"
        placeholder="Like planning easy dinners and keeping the shopping list"
      />
      <details className="create-look-options group">
        <DisclosureSummary>
          <Avatar avatar={avatar} state="idle" size={44} name="" reducedMotion />
          Change look
        </DisclosureSummary>
        <AvatarEditor
          avatar={avatar}
          onChange={setAvatar}
          name={form.name.trim() || "New assistant"}
          portraitControls={
            avatar.mode === "portrait" && (
              <p className="muted">
                Portraits are stored with the assistant, so you'll upload one right after you create
                it.
              </p>
            )
          }
        />
      </details>
      <div className="actions sticky-actions settings-save-actions sticky -bottom-[26px] z-[1] -mx-[26px] mt-0 -mb-[26px] justify-end bg-[linear-gradient(to_bottom,transparent,var(--surface)_30%)] px-[26px] pt-3.5 pb-[18px] phone:-bottom-5 phone:-mx-5 phone:-mb-5 phone:px-5 phone:pt-3.5 phone:pb-4 [&>.primary]:min-h-[44px] [&>.primary]:min-w-[6rem]">
        <Button
          type="submit"
          className="primary"
          aria-label="Next: role and model"
          disabled={!bootstrap.capabilities.botConfiguration.supported}
        >
          Next
        </Button>
      </div>
    </form>
  );
}

export function CreateBotRoleStep({
  form,
  setForm,
  busy,
  bootstrap,
  catalogRefresh,
  unavailable,
  onSubmit,
  onBack,
  onModelChange,
  onFavoritesSaved,
}: {
  form: BotForm;
  setForm: (form: BotForm) => void;
  busy: boolean;
  bootstrap: Bootstrap;
  catalogRefresh: number;
  unavailable: ReactNode;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onBack: () => void;
  onModelChange: () => void;
  onFavoritesSaved: () => void;
}) {
  return (
    <form onSubmit={onSubmit}>
      {unavailable}
      <BehaviorFields
        form={form}
        setForm={setForm}
        busy={busy}
        profile={undefined}
        savedHarness={undefined}
        bootstrap={bootstrap}
        refreshToken={catalogRefresh}
        onModelChange={onModelChange}
        onFavoritesSaved={onFavoritesSaved}
      />
      <SharingField form={form} setForm={setForm} />
      <div className="actions sticky-actions settings-save-actions sticky -bottom-[26px] z-[1] -mx-[26px] mt-0 -mb-[26px] justify-end bg-[linear-gradient(to_bottom,transparent,var(--surface)_30%)] px-[26px] pt-3.5 pb-[18px] phone:-bottom-5 phone:-mx-5 phone:-mb-5 phone:px-5 phone:pt-3.5 phone:pb-4 [&>.primary]:min-h-[44px] [&>.primary]:min-w-[6rem]">
        <Button type="button" disabled={busy} onClick={onBack}>
          Back
        </Button>
        <Button
          type="submit"
          data-settings-save
          aria-label={busy ? "Creating assistant" : "Create assistant"}
          className="primary with-progress"
          disabled={
            busy ||
            !form.model ||
            form.instructions.length > BOT_LIMITS.instructions ||
            !bootstrap.capabilities.botConfiguration.supported
          }
        >
          {busy ? (
            <>
              <Icon name="spinner" className="spin" size={16} />
              Creating…
            </>
          ) : (
            "Create"
          )}
        </Button>
      </div>
    </form>
  );
}
