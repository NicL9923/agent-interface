import type { MemoryKind } from "../shared/memory.js";
import { MEMORY_LIMITS } from "./memory-guards.js";
import { asOneEntry } from "./speaker.js";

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
  `- [${entry.key}] ${asOneEntry(entry.content.trim())}`;

/** Saved text as part of one prompt line, so nothing in it can start a line of its own. */
export const oneLine = (text: string, max = Number.POSITIVE_INFINITY) => {
  const flat = text.replace(/[\s\u0085]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Prefer exact topic matches only when the normal memory snapshot would be clipped.
 * Preserve display order so a different question with the same facts doesn't resend them.
 */
function selectFacts(
  entries: readonly PromptMemoryEntry[],
  room: number,
  topic: string,
  headings: boolean,
) {
  const rows = entries.map((entry) => ({ entry, line: entryLine(entry) }));
  const heading = { user: "## About the people", memory: "## Notes" };
  const pack = (candidates: typeof rows) => {
    const kinds = new Set<MemoryKind>();
    const kept = new Set<PromptMemoryEntry>();
    let remaining = room;
    for (const { entry, line } of candidates) {
      const header = headings && !kinds.has(entry.kind) ? heading[entry.kind].length + 2 : 0;
      const cost = line.length + 1 + header;
      if (cost > remaining) continue;
      kept.add(entry);
      kinds.add(entry.kind);
      remaining -= cost;
    }
    return kept;
  };
  let kept = pack(rows);
  if (topic && kept.size < rows.length) {
    const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
    const terms = words(topic.slice(0, 2_000));
    const ranked = rows.map((row) => {
      const tokens = words(row.entry.key + " " + row.entry.content);
      let score = 0;
      for (const token of tokens) if (terms.has(token)) score++;
      return { ...row, score };
    });
    kept = pack(ranked.sort((a, b) => b.score - a.score));
  }
  const lines: string[] = [];
  let kind: MemoryKind | undefined;
  for (const { entry, line } of rows) {
    if (!kept.has(entry)) continue;
    if (headings && kind !== entry.kind)
      lines.push((lines.length ? "\n" : "") + heading[entry.kind]);
    lines.push(line);
    kind = entry.kind;
  }
  return { lines, omitted: rows.length - kept.size, shown: kept };
}

/** The memory section of a prompt, and which entries made it in. `canLookUp` says the reader has the
 * memory tools, so a note about left-out entries may name one. */
export function selectMemory(
  entries: readonly PromptMemoryEntry[],
  budget: number,
  topic = "",
  canLookUp = true,
): { markdown: string; shown: ReadonlySet<PromptMemoryEntry> } {
  if (!entries.length) return { markdown: "_No memory yet._", shown: new Set() };
  const ordered = [
    ...entries.filter((e) => e.kind === "user"),
    ...entries.filter((e) => e.kind === "memory"),
  ];
  const { lines, omitted, shown } = selectFacts(ordered, budget - 80, topic, true);
  if (omitted)
    lines.push(
      `\n_${omitted} more ${omitted === 1 ? "entry" : "entries"} not shown.${canLookUp ? " Use memory_search to find them." : ""}_`,
    );
  return { markdown: lines.join("\n"), shown };
}

export function formatMemoryMarkdown(
  entries: readonly PromptMemoryEntry[],
  budget: number,
  topic = "",
): string {
  return selectMemory(entries, budget, topic).markdown;
}

export const skillLine = (skill: PromptSkill) =>
  `- ${skill.slug}: ${oneLine(skill.title, MEMORY_LIMITS.skillTitleChars)}. ${oneLine(skill.description, 200)}`;

/** Formats active skills as a one-line-each index, cut to `budget`. */
export function formatSkillIndex(
  skills: readonly PromptSkill[],
  budget: number,
  canLookUp = true,
): string {
  if (!skills.length) return "_No skills yet._";
  const lines = skills.slice(0, budget).map(skillLine);
  if (skills.length > budget)
    lines.push(
      `_${skills.length - budget} more not shown.${canLookUp ? " Use skill_list to see them all." : ""}_`,
    );
  return lines.join("\n");
}

/**
 * Formats active personal facts (`kind = 'user'`) from sibling personal assistants, excluding keys
 * already defined by the target assistant and bounded by `charBudget`.
 */
export function selectSharedOwnerMemory(
  ownKeys: ReadonlySet<string>,
  siblingGroups: readonly (readonly PromptMemoryEntry[])[],
  charBudget = 4_000,
  topic = "",
): {
  markdown: string;
  eligible: readonly PromptMemoryEntry[];
  shown: ReadonlySet<PromptMemoryEntry>;
} {
  const seenKeys = new Set<string>(ownKeys);
  const eligible: PromptMemoryEntry[] = [];
  for (const group of siblingGroups) {
    for (const entry of group) {
      if (entry.kind !== "user" || seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      eligible.push(entry);
    }
  }
  const { lines, shown } = selectFacts(eligible, charBudget, topic, false);
  return { markdown: lines.join("\n"), eligible, shown };
}
