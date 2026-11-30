import type { Bot } from "../shared/types";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";

export const MODEL_CHIP_CLASS =
  "model-chip relative inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-line bg-transparent px-2 text-xs leading-none text-muted-text after:absolute after:inset-[-10px_-4px] after:content-[''] [.chat-model-slot_&]:after:inset-[0_-4px_-8px] hover:enabled:bg-accent-soft hover:enabled:text-ink aria-expanded:bg-accent-soft aria-expanded:text-ink [&_svg]:flex-none";

/** The provider mark and the model's display name, which the server fills. The raw slug is the fallback for an older server. */
export function ModelChipFace({
  bot,
}: {
  bot: Pick<Bot, "model" | "modelName" | "provider" | "harness">;
}) {
  return (
    <>
      <ProviderIcon provider={bot.provider} harness={bot.harness} size={14} />
      <span className="model-chip-name min-w-0 truncate">{bot.modelName || bot.model}</span>
      <Icon name="chevron-down" size={12} className="model-chip-caret" />
    </>
  );
}
/** The exact provider and model identifiers, for someone who needs them. */
export const modelChipTitle = (bot: Pick<Bot, "model" | "provider" | "harness">) =>
  bot.provider
    ? `${bot.provider} / ${bot.model}`
    : bot.harness
      ? `${bot.harness} / ${bot.model}`
      : bot.model;
