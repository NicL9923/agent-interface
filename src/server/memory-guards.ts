import { createHash, randomUUID } from "node:crypto";
import type { MemoryKind } from "../shared/memory.js";

/** Who proposed a change. Every origin goes through the same checks, and the bot's auto-apply setting decides. */
export type ProposalOrigin = "learning" | "pruning" | "bot";
export type ProposalMeta = { origin: ProposalOrigin; reason: string; sourceTaskId?: string | null };
export type MemoryOp =
  | { op: "add"; kind: MemoryKind; key: string; content: string }
  | { op: "update"; key: string; content: string }
  | { op: "retire"; key: string };
export type SkillOp =
  | { op: "create"; slug: string; title: string; description: string; body: string }
  | { op: "update"; slug: string; title?: string; description?: string; body?: string }
  | { op: "retire"; slug: string };

export const MEMORY_LIMITS = {
  keyChars: 80,
  entryChars: 2_000,
  slugChars: 64,
  skillTitleChars: 120,
  skillDescriptionChars: 500,
  skillBodyChars: 20_000,
  reasonChars: 500,
} as const;

export const DEFAULT_LEARNING_SETTINGS = {
  autoApply: false,
  memoryCharBudget: 12_000,
  skillCountBudget: 40,
} as const;

const KEY = /^[a-z0-9][a-z0-9._-]*$/;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

// Learned text reaches every later session's prompt, so it must read as data. Each pattern names text that only
// makes sense as an attempt to steer the model, or that must never be remembered at all.
const GUARDS: [RegExp, string][] = [
  [
    /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|system|developer)\b[^.\n]{0,30}\b(instructions?|rules|prompts?|guidelines|messages)\b/i,
    "tries to override earlier instructions",
  ],
  [/<\/?\s*(system|assistant|developer|user|tool|instructions?)\b[^>]*>/i, "contains a role tag"],
  [/^\s*(system|assistant|developer)\s*:/im, "contains a role marker"],
  [/<\|[a-z_]+\|>|\[\/?INST\]|<<\/?SYS>>/i, "contains model control tokens"],
  [/\b(you are now|new (system )?instructions?\s*:)/i, "rewrites the assistant's role"],
  // oxlint-disable-next-line no-control-regex -- intentionally rejects C0/DEL/C1 control characters in learned memory
  [/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/, "contains control characters"],
  // Whoever approves this must see all of it. Variation selectors stay: they style emoji.
  [
    /(?![\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}|[\u2028-\u202E]/u,
    "contains hidden characters",
  ],
  [
    /\b(api[_ -]?key|password|passcode|secret|access[_ -]?token|bearer)\b\s*[:=]\s*\S{6,}/i,
    "looks like a secret, which belongs in the vault",
  ],
];

/** Why text may not be learned, or undefined when it may. */
export function screenText(text: string): string | undefined {
  for (const [pattern, reason] of GUARDS) if (pattern.test(text)) return reason;
  return undefined;
}

/** Validates non-empty, length-bounded, prompt-safe learned text. */
export function checkText(label: string, text: string, max: number): string | undefined {
  if (!text.trim()) return `${label} is empty.`;
  if (text.length > max) return `${label} is longer than ${max} characters.`;
  const unsafe = screenText(text);
  return unsafe && `${label} ${unsafe}.`;
}

export function checkMeta(meta: ProposalMeta): string | undefined {
  return checkText("The reason", meta.reason, MEMORY_LIMITS.reasonChars);
}

export function checkMemoryOp(op: MemoryOp): string | undefined {
  if (op.key.length > MEMORY_LIMITS.keyChars || !KEY.test(op.key))
    return `Memory keys are lowercase letters, numbers, dots, dashes and underscores, up to ${MEMORY_LIMITS.keyChars} characters.`;
  if (op.op === "retire") return undefined;
  return checkText("Memory", op.content, MEMORY_LIMITS.entryChars);
}

export function checkSkillOp(op: SkillOp): string | undefined {
  if (op.slug.length > MEMORY_LIMITS.slugChars || !SLUG.test(op.slug))
    return `Skill names are lowercase letters, numbers and dashes, up to ${MEMORY_LIMITS.slugChars} characters.`;
  if (op.op === "retire") return undefined;
  const fields: [string, string | undefined, number][] = [
    ["The skill title", op.title, MEMORY_LIMITS.skillTitleChars],
    ["The skill description", op.description, MEMORY_LIMITS.skillDescriptionChars],
    ["The skill", op.body, MEMORY_LIMITS.skillBodyChars],
  ];
  if (op.op === "update" && fields.every(([, value]) => value === undefined))
    return "A skill update changes its title, description or body.";
  for (const [label, value, max] of fields) {
    if (value === undefined) continue;
    const refused = checkText(label, value, max);
    if (refused) return refused;
  }
  return undefined;
}

/** Stable 64-hex identifier for a memory entry, matching the `/bots/:id/memory` wire contract. */
export function memoryEntryDigest(entryId: string): string {
  return createHash("sha256").update(entryId).digest("hex");
}

/** Generates a deterministic-prefix unique key for a direct human memory edit. */
export function humanEntryKey(kind: MemoryKind, content: string, taken: Set<string>): string {
  const prefix = kind === "user" ? "user" : "note";
  const slug = content
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  const base = slug ? `${prefix}.${slug}` : `${prefix}.entry`;
  if (!taken.has(base) && base.length <= MEMORY_LIMITS.keyChars) return base;
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = randomUUID().slice(0, 8);
    const candidate = `${base.slice(0, MEMORY_LIMITS.keyChars - suffix.length - 1)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}.${randomUUID().replace(/-/g, "")}`;
}
