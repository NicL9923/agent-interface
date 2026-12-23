import { useId, useState } from "react";
import { request } from "../client-api";
import { mainBot } from "../shared/main-assistant";
import type { Bootstrap, Bot, Preferences } from "../shared/types";
import { Button } from "../components/ui/button";
import { Dialog } from "../components/ui/dialog";
import { Icon } from "../components/Icon";
import { saveCheckIns, saveMorningBrief } from "./main-assistant";

export type MainChange = "changed" | "cancelled";
type Keep = { checkIns: boolean; morningBrief: boolean };

/** What leaving the current main assistant turns off or moves, or undefined when nothing does. */
function consequences(boot: Bootstrap, botId: string | null) {
  const previous = mainBot(boot.preferences, boot.bots);
  if (!previous || previous.id === botId) return undefined;
  const { checkIns, morningBrief } = boot.preferences;
  const channels = (boot.channels ?? []).flatMap((channel) => {
    if (channel.parentBotId !== previous.id) return [];
    const bot = boot.bots.find((item) => item.id === channel.botId);
    return bot ? [bot.name] : [];
  });
  if (!checkIns?.enabled && !morningBrief?.enabled && !channels.length) return undefined;
  return {
    previous,
    next: boot.bots.find((bot) => bot.id === botId),
    checkIns: checkIns?.enabled ? checkIns : undefined,
    morningBrief: morningBrief?.enabled ? morningBrief : undefined,
    channels,
  };
}
type Consequences = NonNullable<ReturnType<typeof consequences>>;

const clockTime = (timeOfDay: string) => {
  const [hours, minutes] = timeOfDay.split(":").map(Number);
  return new Date(2000, 0, 1, hours, minutes).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
};

/** Says exactly what a change of main assistant turns off, and offers to carry it over. */
function Confirmation({
  effects: { previous, next, checkIns, morningBrief, channels },
  onAnswer,
}: {
  effects: Consequences;
  onAnswer: (keep: Keep | null) => void;
}) {
  const titleId = useId();
  const [keep, setKeep] = useState<Keep>({ checkIns: true, morningBrief: true });
  const cancel = () => onAnswer(null);
  const option = (key: keyof Keep, label: string, to: Bot) => (
    <label className="m-0 flex min-h-11 flex-row items-center gap-3">
      <input
        type="checkbox"
        className="choice-check"
        checked={keep[key]}
        onChange={(event) => setKeep({ ...keep, [key]: event.target.checked })}
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {label} {to.name}
      </span>
    </label>
  );
  return (
    <Dialog
      className="settings-sheet main-change"
      aria-labelledby={titleId}
      initialFocus={`#${CSS.escape(titleId)}`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
    >
      <header className="sheet-header">
        <h2 id={titleId} tabIndex={-1} className="text-center [overflow-wrap:anywhere]">
          {next
            ? `Make ${next.name} your main assistant?`
            : `Stop using ${previous.name} as your main assistant?`}
        </h2>
        <Button className="sheet-close" aria-label="Close" onClick={cancel}>
          <Icon name="close" />
        </Button>
      </header>
      <div className="sheet-body [overflow-wrap:anywhere]">
        {(checkIns || morningBrief) && (
          <>
            <p className="mt-0">This turns off:</p>
            <ul className="pl-5">
              {checkIns && <li>Check-ins from {previous.name}</li>}
              {morningBrief && (
                <li>
                  {previous.name}'s morning brief at {clockTime(morningBrief.timeOfDay)}
                </li>
              )}
            </ul>
          </>
        )}
        {channels.length > 0 && (
          <p>
            {previous.name}'s channels move from Channels to your list of assistants:{" "}
            {channels.join(", ")}. Nothing is deleted.
          </p>
        )}
        {next && (checkIns || morningBrief) && (
          <div className="grid gap-1">
            {checkIns && option("checkIns", "Keep check-ins on with", next)}
            {morningBrief && option("morningBrief", "Keep the morning brief on with", next)}
          </div>
        )}
        <div className="actions mt-4 flex-wrap justify-end [&>button]:min-h-11">
          <Button onClick={cancel}>Cancel</Button>
          <Button className="primary" onClick={() => onAnswer(keep)}>
            {next ? "Switch" : "Stop using"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * The only way to change or clear the main assistant: when that turns something off, it says what
 * and waits for a yes. Render `confirmation` beside whatever called `change`.
 */
export function useMainChange(boot: Bootstrap, apply: (value: Preferences) => void) {
  const [asking, setAsking] = useState<{
    effects: Consequences;
    answer: (keep: Keep | null) => void;
  }>();

  const change = async (botId: string | null): Promise<MainChange> => {
    const effects = consequences(boot, botId);
    let keep: Keep | null = null;
    if (effects) {
      keep = await new Promise<Keep | null>((answer) => setAsking({ effects, answer }));
      setAsking(undefined);
      if (!keep) return "cancelled";
    }
    apply(await request("PUT /preferences/main", { body: { botId } }));
    if (!effects?.next || !keep) return "changed";

    // The server turns both off for a new main assistant; turn back on what was asked for.
    const { checkIns, morningBrief, next } = effects;
    const failed: string[] = [];
    if (checkIns && keep.checkIns)
      await saveCheckIns(checkIns, { timezone: checkIns.timezone }, apply).catch(() =>
        failed.push("check-ins"),
      );
    if (morningBrief && keep.morningBrief)
      await saveMorningBrief(morningBrief, { timezone: morningBrief.timezone }, apply).catch(() =>
        failed.push("the morning brief"),
      );
    if (failed.length)
      throw new Error(
        `${next.name} is now your main assistant, but ${failed.join(" and ")} didn't turn back on. Turn ${failed.length > 1 ? "them" : "that"} on from ${next.name}'s details.`,
      );
    return "changed";
  };

  const confirmation = asking && <Confirmation effects={asking.effects} onAnswer={asking.answer} />;
  return { change, confirmation };
}
