import { useId, useState } from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import { Button } from "./ui/button";
import { Icon } from "./Icon";
import {
  GROUP_LIMITS,
  GROUP_NOTES_MAX_BYTES,
  GROUP_PURPOSE_MAX,
  isReservedGroupHandle,
  type GroupContext,
  type GroupMember,
} from "../shared/collaboration";
import type { Bot } from "../shared/types";

/** The server counts shared notes in UTF-8 bytes once trimmed. */
export function notesBytes(notes: string) {
  return new TextEncoder().encode(notes.trim()).length;
}

/**
 * A group chat's name, members, turn limit, purpose, shared notes, lead, and archive action.
 */
export function GroupSettings({
  roomId,
  name,
  members,
  availableBots,
  maxRounds: initialMaxRounds = GROUP_LIMITS.defaultMaxRounds,
  context,
  writable,
  onClose,
  onSaved,
  onArchived,
}: {
  roomId: string;
  name: string;
  members: GroupMember[];
  availableBots?: Bot[];
  maxRounds?: number;
  context: GroupContext;
  writable: boolean;
  onClose: () => void;
  onSaved: () => void;
  onArchived?: () => void;
}) {
  const titleId = useId();
  const action = useAction();
  const { busy, error } = action;
  const [roomName, setRoomName] = useState(name);
  const initialMemberIds = members.map((member) => member.profile);
  const [memberIds, setMemberIds] = useState<string[]>(initialMemberIds);
  const [maxRounds, setMaxRounds] = useState(initialMaxRounds);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [purpose, setPurpose] = useState(context.purpose);
  const [notes, setNotes] = useState(context.notes);
  // A lead who has left the room is no choice at all.
  const [lead, setLead] = useState(
    context.routing === "lead" &&
      members.some((member) => member.member_id === context.lead_member_id)
      ? context.lead_member_id
      : "",
  );
  const choosableBots = (availableBots ?? []).filter((bot) => !isReservedGroupHandle(bot.id));
  const effectiveMembers = availableBots
    ? memberIds.map((id) => {
        const existing = members.find((member) => member.profile === id);
        if (existing) return existing;
        const bot = choosableBots.find((item) => item.id === id);
        return {
          member_id: id,
          profile: id,
          handle: id,
          display_name: bot?.name || id,
        };
      })
    : members;
  const over = notesBytes(notes) - GROUP_NOTES_MAX_BYTES;
  const roomMetaChanged =
    roomName.trim() !== name.trim() ||
    maxRounds !== initialMaxRounds ||
    (availableBots &&
      JSON.stringify([...memberIds].sort()) !== JSON.stringify([...initialMemberIds].sort()));
  const hasPersonalMember = (availableBots ?? []).some(
    (bot) => memberIds.includes(bot.id) && !bot.shared && bot.ownerId,
  );
  const save = () =>
    action.run(async () => {
      if (roomMetaChanged) {
        await request("PATCH /groups/:roomId", {
          params: { roomId },
          body: {
            requestId: crypto.randomUUID(),
            ...(roomName.trim() !== name.trim() ? { name: roomName.trim() } : {}),
            ...(availableBots &&
            JSON.stringify([...memberIds].sort()) !== JSON.stringify([...initialMemberIds].sort())
              ? { botIds: memberIds }
              : {}),
            ...(maxRounds !== initialMaxRounds ? { maxRounds } : {}),
          },
        });
      }
      const nextLead = lead && memberIds.includes(lead) ? lead : null;
      await request("POST /groups/:roomId/context", {
        params: { roomId },
        body: {
          requestId: crypto.randomUUID(),
          purpose,
          notes,
          leadMemberId: nextLead,
        },
      });
      onSaved();
    });
  const archive = () =>
    action.run(async () => {
      await request("DELETE /groups/:roomId", { params: { roomId } });
      onArchived?.();
    });
  const toggleMember = (id: string) => {
    setMemberIds((current) => {
      if (current.includes(id)) return current.filter((item) => item !== id);
      if (current.length >= GROUP_LIMITS.maxMembers) return current;
      return [...current, id];
    });
  };
  return (
    <Dialog
      className="settings-sheet group-create-sheet"
      aria-labelledby={titleId}
      initialFocus="input"
      onCancel={onClose}
      onClose={onClose}
    >
      <header className="sheet-header">
        <Button className="sheet-close" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </Button>
        <h2 id={titleId}>Group settings</h2>
      </header>
      <form
        className="sheet-body group-create group-settings flex flex-col gap-3.5 pt-1 [&_.actions]:mb-0 [&_.actions]:justify-end [&_.actions_button]:min-h-[44px] [&_fieldset]:m-0 [&_fieldset_label]:mb-2.5 [&_fieldset_label]:flex [&_fieldset_label]:flex-row [&_fieldset_label]:items-center [&_fieldset_label]:gap-2.5 [&_fieldset_label:has(input:disabled)]:opacity-55 [&_select]:w-full [&_textarea]:w-full"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <p className="muted">
          Every assistant in {roomName || name} reads these from the next message on.
        </p>
        <label>
          Purpose
          <input
            value={purpose}
            maxLength={GROUP_PURPOSE_MAX}
            placeholder="What this group is for"
            disabled={busy || !writable}
            onChange={(event) => setPurpose(event.target.value)}
          />
        </label>
        <label>
          Shared notes
          <textarea
            rows={6}
            value={notes}
            placeholder="Facts every assistant should keep in mind"
            aria-describedby={over > 0 ? `${titleId}-notes` : undefined}
            disabled={busy || !writable}
            onChange={(event) => setNotes(event.target.value)}
          />
        </label>
        {over > 0 && (
          <p id={`${titleId}-notes`} className="form-error" role="status">
            These notes are too long. Remove about {over.toLocaleString()} characters.
          </p>
        )}
        <label>
          Lead assistant
          <select
            value={lead}
            disabled={busy || !writable}
            aria-describedby={`${titleId}-lead`}
            onChange={(event) => setLead(event.target.value)}
          >
            <option value="">No lead, every assistant answers</option>
            {effectiveMembers.map((member) => (
              <option key={member.member_id} value={member.member_id}>
                {member.display_name || member.profile}
              </option>
            ))}
          </select>
        </label>
        <p id={`${titleId}-lead`} className="muted">
          A lead picks who answers a message that names no one. Messages with an @mention always
          reach the assistants named.
        </p>
        <label>
          Group name
          <input
            value={roomName}
            maxLength={GROUP_LIMITS.maxName}
            placeholder="Group name"
            disabled={busy || !writable}
            onChange={(event) => setRoomName(event.target.value)}
          />
        </label>
        <label>
          Max turns per message
          <select
            value={String(maxRounds)}
            disabled={busy || !writable}
            onChange={(event) => setMaxRounds(Number(event.target.value))}
          >
            {[1, 2, 3, 4, 6, 8, 10, 12]
              .filter((count) => count <= GROUP_LIMITS.maxRounds)
              .map((count) => (
                <option key={count} value={count}>
                  {count} {count === 1 ? "turn" : "turns"}
                </option>
              ))}
          </select>
        </label>
        {choosableBots.length >= GROUP_LIMITS.minMembers && (
          <fieldset
            className="group-members-field m-0 grid gap-2 rounded-[14px] border border-line p-3"
            disabled={busy || !writable}
          >
            <legend>
              Assistants ({memberIds.length} of {GROUP_LIMITS.minMembers}–{GROUP_LIMITS.maxMembers})
            </legend>
            {choosableBots.map((bot) => (
              <label key={bot.id} className="group-member-option flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={memberIds.includes(bot.id)}
                  disabled={
                    !memberIds.includes(bot.id) && memberIds.length >= GROUP_LIMITS.maxMembers
                  }
                  onChange={() => toggleMember(bot.id)}
                />
                <span>{bot.name}</span>
              </label>
            ))}
            {hasPersonalMember && (
              <p className="muted">
                Only you will see this group because it includes your personal assistant.
              </p>
            )}
          </fieldset>
        )}
        {!writable && (
          <p className="capability-note">Reconnect to WildBots to change these settings.</p>
        )}
        <div className="actions">
          {onArchived &&
            (confirmArchive ? (
              <>
                <button
                  type="button"
                  className="danger"
                  disabled={busy || !writable}
                  onClick={() => void archive()}
                >
                  Confirm archive
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirmArchive(false)}>
                  Keep group
                </button>
              </>
            ) : (
              <button
                type="button"
                className="danger"
                disabled={busy || !writable}
                onClick={() => setConfirmArchive(true)}
              >
                Archive group
              </button>
            ))}
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={
              busy ||
              !writable ||
              over > 0 ||
              !roomName.trim() ||
              (choosableBots.length >= GROUP_LIMITS.minMembers &&
                memberIds.length < GROUP_LIMITS.minMembers)
            }
          >
            {busy ? "Saving…" : "Save settings"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
