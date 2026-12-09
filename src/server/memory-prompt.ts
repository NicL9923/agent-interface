import type { MemoryKind } from "../shared/memory.js";
import { MEMORY_LIMITS } from "./memory-guards.js";

export interface PromptMemoryEntry {
  kind: MemoryKind;
  key: string;
  content: string;
}

export interface PromptSkill {
  slug: string;
  title: string;
  description: string;
}

/** The text a model sees for one entry: continuation lines indented so an entry stays one list item. */
export const entryLine = (entry: Pick<PromptMemoryEntry, "key" | "content">) =>
  `- [${entry.key}] ${entry.content.trim().replace(/\r?\n/g, "\n  ")}`;

export const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Formats active memory entries as Markdown for a session's prompt, facts about the people first,
 * newest first within each part, cut to `budget`. A cut says how many entries were left out.
 */
export function formatMemoryMarkdown(
  entries: readonly PromptMemoryEntry[],
  budget: number,
): string {
  const parts: [string, PromptMemoryEntry[]][] = [
    ["## About the people", entries.filter((entry) => entry.kind === "user")],
    ["## Notes", entries.filter((entry) => entry.kind === "memory")],
  ];
  // Leave room for the note that says entries were left out.
  const room = Math.max(0, budget - 80);
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const [heading, group] of parts) {
    if (!group.length) continue;
    let headed = false;
    for (const entry of group) {
      const line = entryLine(entry);
      const cost = line.length + 1 + (headed ? 0 : heading.length + 2);
      if (omitted || used + cost > room) {
        omitted++;
        continue;
      }
      if (!headed) {
        lines.push(lines.length ? `\n${heading}` : heading);
        headed = true;
      }
      lines.push(line);
      used += cost;
    }
  }
  if (!entries.length) return "_No memory yet._";
  if (omitted)
    lines.push(
      `\n_${omitted} more ${omitted === 1 ? "entry" : "entries"} not shown. Use memory_search to find them._`,
    );
  return lines.join("\n");
}

/** Formats active skills as a one-line-each index, cut to `budget`. */
export function formatSkillIndex(skills: readonly PromptSkill[], budget: number): string {
  if (!skills.length) return "_No skills yet._";
  const lines = skills
    .slice(0, budget)
    .map(
      (skill) =>
        `- ${skill.slug}: ${oneLine(skill.title, MEMORY_LIMITS.skillTitleChars)}. ${oneLine(skill.description, 200)}`,
    );
  if (skills.length > budget)
    lines.push(`_${skills.length - budget} more not shown. Use skill_list to see them all._`);
  return lines.join("\n");
}

/**
 * Formats active personal facts (`kind = 'user'`) from sibling personal assistants, excluding keys
 * already defined by the target assistant and bounded by `charBudget`.
 */
export function formatSharedOwnerMemoryMarkdown(
  ownKeys: ReadonlySet<string>,
  siblingGroups: readonly (readonly PromptMemoryEntry[])[],
  charBudget = 4_000,
): string {
  const seenKeys = new Set<string>(ownKeys);
  const lines: string[] = [];
  let used = 0;
  for (const group of siblingGroups) {
    for (const entry of group) {
      if (entry.kind !== "user" || seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      const line = entryLine(entry);
      if (used + line.length + 1 > charBudget) return lines.join("\n");
      lines.push(line);
      used += line.length + 1;
    }
  }
  return lines.join("\n");
}
