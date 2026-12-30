import { useId, type ReactNode, type SubmitEvent } from "react";
import { BOT_LIMITS } from "../../shared/limits";
import type { Avatar as AvatarConfig, Bootstrap, Bot } from "../../shared/types";
import type { BotForm } from "../harness";
import { AvatarEditor } from "../../components/AvatarEditor";
import { VoicePicker } from "../../components/VoicePicker";
import { Input } from "../../components/ui/input";
import { DeleteBot, DescriptionField, SharingField } from "./BotFields";

export function ProfileSection({
  existing,
  savedName,
  form,
  setForm,
  avatar,
  setAvatar,
  busy,
  bootstrap,
  unavailableConfig,
  unavailableUploads,
  onSubmit,
  onUploadPortrait,
  onVoiceSaved,
  onDelete,
}: {
  existing: Bot;
  savedName: string;
  form: BotForm;
  setForm: (form: BotForm) => void;
  avatar: AvatarConfig;
  setAvatar: (avatar: AvatarConfig) => void;
  busy: boolean;
  bootstrap: Bootstrap;
  unavailableConfig: ReactNode;
  unavailableUploads: ReactNode;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onUploadPortrait: (file: File | undefined) => void;
  onVoiceSaved: () => void;
  onDelete: () => void;
}) {
  const portraitId = useId();
  return (
    <form
      onSubmit={onSubmit}
      className="settings-profile [&>.settings-profile-group]:mt-3 [&>.settings-profile-group]:border-t [&>.settings-profile-group]:border-line [&>.settings-profile-group]:pt-[22px] [&>.settings-profile-heading]:mt-3 [&>.settings-profile-heading]:mb-0 [&>.settings-profile-heading]:border-t [&>.settings-profile-heading]:border-line [&>.settings-profile-heading]:pt-[22px] [&>.settings-profile-heading]:text-lg [&_.settings-danger-zone]:mt-7"
    >
      {unavailableConfig}
      <label htmlFor="assistant-name">
        Name
        <Input
          id="assistant-name"
          required
          maxLength={BOT_LIMITS.name}
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
      </label>
      <DescriptionField form={form} setForm={setForm} />
      <SharingField form={form} setForm={setForm} />
      <h2 className="settings-profile-heading">Avatar</h2>
      <AvatarEditor
        compactPreview
        avatar={avatar}
        onChange={setAvatar}
        name={savedName}
        portraitControls={
          avatar.mode === "portrait" && (
            <div className="avatar-portrait-group">
              <p className="muted">
                Portraits stay still. Activity appears in a separate state indicator.
              </p>
              <fieldset className="avatar-portrait-group">
                <legend>Upload a portrait</legend>
                <label htmlFor={portraitId}>
                  Image file
                  <Input
                    id={portraitId}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={busy || !bootstrap.capabilities.uploads?.supported}
                    onChange={(e) => {
                      const file = e.currentTarget.files?.[0];
                      e.currentTarget.value = "";
                      onUploadPortrait(file);
                    }}
                  />
                </label>
                <p className="muted">PNG, JPEG, or WebP, up to 15 MB.</p>
                {unavailableUploads}
              </fieldset>
            </div>
          )
        }
      />
      <div className="settings-profile-group">
        <VoicePicker
          key={existing.id}
          botId={existing.id}
          name={savedName}
          {...(existing.voice !== undefined ? { voice: existing.voice } : {})}
          liveVoice={bootstrap.capabilities.liveVoice}
          onSaved={onVoiceSaved}
        />
      </div>
      <div className="settings-danger-zone mt-[22px] border-t border-line pt-[18px]">
        <DeleteBot
          bot={{ ...existing, name: savedName }}
          busy={busy}
          supported={bootstrap.capabilities.botConfiguration.supported}
          remove={onDelete}
        />
      </div>
    </form>
  );
}
