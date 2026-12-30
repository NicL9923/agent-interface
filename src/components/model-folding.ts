/**
 * Which models a provider lists up front and which fold behind "Show more". The catalog carries no
 * release dates or legacy flags, so a model's ID says where it stands: its line, such as
 * `claude-opus` or `gpt-codex`, and its version, such as 4.5. A model folds when the same provider
 * lists a newer version of its line. Native clients follow the same rule.
 *
 * - The line is the ID's words; the version is its one- or two-digit numbers, in order:
 *   `claude-opus-4-5` and `claude-3-opus` are both the claude-opus line, at 4.5 and 3.
 * - A number joined to a letter splits the same way: `o3` is the o line at 3, `gpt-4o` the gpt-o
 *   line at 4. A size is a word, not a version: `32k`, `8m` and `70b` stay part of the line.
 * - Dates (`2025-08-07`, `20250807`) and snapshot stamps (four or more digits), a provider prefix
 *   (`anthropic/`), and the words latest, preview, exp, experimental and beta say nothing about the line.
 * - A model with no version, such as `default` or `sonnet`, never folds.
 */
export type ModelLineage = { line: string; version: number[] };

const NOISE = new Set(["latest", "preview", "exp", "experimental", "beta"]);
/** A release date, dashed or not, with the separator before it kept for the next token. */
const DATE = /(^|[-_.:@])20\d{2}[-_.]?[01]\d[-_.]?[0-3]\d(?=$|[-_.:@])/g;

export function modelLineage(id: string): ModelLineage {
  const words: string[] = [];
  const version: number[] = [];
  const name = (id.toLowerCase().split("/").pop() ?? "").replace(DATE, "$1");
  for (const token of name.split(/[-_.:@\s]+/)) {
    if (!token || NOISE.has(token)) continue;
    if (/^\d{4,}$/.test(token)) continue;
    if (/^\d{1,2}$/.test(token)) {
      version.push(Number(token));
      continue;
    }
    const lead = /^([a-z]+)(\d{1,2})$/.exec(token);
    if (lead?.[1] !== undefined) {
      words.push(lead[1]);
      version.push(Number(lead[2]));
      continue;
    }
    const trail = /^(\d{1,2})([ac-jln-z])$/.exec(token);
    if (trail?.[2] !== undefined) {
      version.push(Number(trail[1]));
      words.push(trail[2]);
      continue;
    }
    words.push(token);
  }
  return { line: words.join("-"), version };
}

/** Negative when `left` is the older version, comparing 4 as 4.0. */
export function compareVersions(left: readonly number[], right: readonly number[]) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/**
 * Splits a provider's models into those listed up front and the older ones, each in catalog order.
 * `keep` marks models that never fold, such as favorites.
 */
export function foldOlderModels<T extends { id: string }>(
  models: readonly T[],
  keep: (model: T) => boolean = () => false,
): { primary: T[]; older: T[] } {
  const lineages = models.map((model) => modelLineage(model.id));
  const newest = new Map<string, number[]>();
  for (const { line, version } of lineages) {
    if (!version.length) continue;
    const best = newest.get(line);
    if (!best || compareVersions(version, best) > 0) newest.set(line, version);
  }
  const primary: T[] = [];
  const older: T[] = [];
  models.forEach((model, index) => {
    const lineage = lineages[index];
    if (!lineage) return;
    const { line, version } = lineage;
    const best = newest.get(line);
    const outdated = !!version.length && !!best && compareVersions(version, best) < 0;
    (outdated && !keep(model) ? older : primary).push(model);
  });
  return { primary, older };
}
