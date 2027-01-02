/*
 * Adapted from pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import type { HarnessQuestion } from "./driver.js";
import { acpString, type AcpObject } from "./acp-protocol.js";
import { acpRecord } from "./json-rpc-stdio.js";

const QUESTION_ID_NUMERIC = /^q(\d+)$/;

type ElicitationChoiceOption = { readonly value: string; readonly label: string };
type ElicitationField =
  | { readonly kind: "text" }
  | { readonly kind: "number"; readonly integer: boolean }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly options: ElicitationChoiceOption[] }
  | {
      readonly kind: "multiChoice";
      readonly options: ElicitationChoiceOption[];
      readonly minItems: number;
      readonly maxItems: number;
    };

function parseElicitationEnumOptions(entries: unknown): ElicitationChoiceOption[] | undefined {
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !entries.every((value): value is string => typeof value === "string")
  ) {
    return undefined;
  }
  return entries.map((value) => ({ value, label: value.trim() || value }));
}

function parseElicitationTitledOptions(entries: unknown): ElicitationChoiceOption[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const result: ElicitationChoiceOption[] = [];
  for (const entry of entries) {
    const record = acpRecord(entry);
    const value = acpString(record?.const);
    if (value === undefined) return undefined;
    const label = acpString(record?.title)?.trim() || value.trim() || value;
    result.push({ value, label });
  }
  return result;
}

function parseElicitationField(property: AcpObject): ElicitationField | undefined {
  switch (property.type) {
    case "string": {
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        return { kind: "text" };
      }
      const options = Array.isArray(property.oneOf)
        ? parseElicitationTitledOptions(property.oneOf)
        : parseElicitationEnumOptions(property.enum);
      return options ? { kind: "choice", options } : undefined;
    }
    case "array": {
      const items = acpRecord(property.items);
      const options =
        items?.type === "string"
          ? parseElicitationEnumOptions(items.enum)
          : Array.isArray(items?.anyOf)
            ? parseElicitationTitledOptions(items.anyOf)
            : Array.isArray(items?.oneOf)
              ? parseElicitationTitledOptions(items.oneOf)
              : undefined;
      if (!options) return undefined;
      const minItems =
        typeof property.minItems === "number" && Number.isFinite(property.minItems)
          ? Math.max(0, Math.trunc(property.minItems))
          : 0;
      const maxItems =
        typeof property.maxItems === "number" && Number.isFinite(property.maxItems)
          ? Math.trunc(property.maxItems)
          : Infinity;
      if (maxItems <= 0 || minItems > maxItems) return undefined;
      return { kind: "multiChoice", options, minItems, maxItems };
    }
    case "boolean":
      return { kind: "boolean" };
    case "number":
    case "integer":
      return { kind: "number", integer: property.type === "integer" };
    default:
      return undefined;
  }
}

function matchElicitationOption(
  options: readonly ElicitationChoiceOption[],
  candidate: string,
): ElicitationChoiceOption | undefined {
  const exact = options.find((option) => option.value === candidate);
  if (exact) return exact;
  const byLabel = options.find((option) => option.label === candidate);
  if (byLabel) return byLabel;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  return options.find((option) => option.value === trimmed || option.label === trimmed);
}

function decodeMultiChoiceItems(
  raw: string,
  options: readonly ElicitationChoiceOption[],
): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.every((item): item is string => typeof item === "string")
      ) {
        return parsed.map((item) => item.trim()).filter(Boolean);
      }
    } catch {
      // Fall through to plain text matching.
    }
  }
  if (matchElicitationOption(options, raw)) return [raw];
  const split = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (
    split.length > 1 &&
    split.every((part) => matchElicitationOption(options, part) !== undefined)
  ) {
    return split;
  }
  return [trimmed];
}

function sortNumericQuestionFields<T extends { readonly id: string }>(entries: readonly T[]): T[] {
  const numericIndices: number[] = [];
  const numericItems: { readonly num: number; readonly item: T }[] = [];
  for (const [i, entry] of entries.entries()) {
    const match = QUESTION_ID_NUMERIC.exec(entry.id);
    if (!match) continue;
    numericIndices.push(i);
    numericItems.push({ num: Number(match[1]), item: entry });
  }
  if (numericItems.length <= 1) return [...entries];
  numericItems.sort((a, b) => a.num - b.num);
  const result = [...entries];
  for (const [i, targetIndex] of numericIndices.entries()) {
    const sorted = numericItems[i];
    if (sorted) result[targetIndex] = sorted.item;
  }
  return result;
}

export function parseElicitationForm(params: AcpObject): {
  readonly questions: HarnessQuestion[];
  readonly buildContent: (answers: Record<string, string>) => AcpObject | undefined;
} | null {
  if (params.mode !== "form") return null;
  const schema = acpRecord(params.requestedSchema);
  const properties = acpRecord(schema?.properties);
  if (!properties) return null;

  const required = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const parsedEntries: Array<{
    readonly id: string;
    readonly property: AcpObject;
    readonly field: ElicitationField;
  }> = [];
  const byId = new Map<
    string,
    { readonly property: AcpObject; readonly field: ElicitationField }
  >();

  for (const [id, rawProperty] of Object.entries(properties)) {
    const property = acpRecord(rawProperty);
    if (!property || id.trim() !== id || !id) return null;
    const field = parseElicitationField(property);
    if (!field) return null;
    const entry = { id, property, field };
    parsedEntries.push(entry);
    byId.set(id, entry);
  }

  // Fold optional `<id>_other` (title === "Other") and `<id>__other` text fields into their parent
  // choice or multi-choice question so custom answers route cleanly back to the companion field.
  const companions = new Map<string, string>();
  for (const { id, field } of parsedEntries) {
    if (field.kind !== "choice" && field.kind !== "multiChoice") continue;
    const singleOther = `${id}_other`;
    const doubleOther = `${id}__other`;
    const singleEntry = byId.get(singleOther);
    if (
      singleEntry &&
      singleEntry.field.kind === "text" &&
      !required.has(singleOther) &&
      acpString(singleEntry.property.title)?.trim() === "Other"
    ) {
      companions.set(id, singleOther);
      continue;
    }
    const doubleEntry = byId.get(doubleOther);
    if (doubleEntry && doubleEntry.field.kind === "text" && !required.has(doubleOther)) {
      companions.set(id, doubleOther);
    }
  }
  const folded = new Set(companions.values());
  const visibleEntries = sortNumericQuestionFields(
    parsedEntries.filter(({ id }) => !folded.has(id)),
  );
  if (visibleEntries.length === 0) return null;

  const fallbackMessage = acpString(params.message)?.trim();
  const questions: HarnessQuestion[] = visibleEntries.map(({ id, property, field }, index) => {
    const title = acpString(property.title)?.trim() || undefined;
    const description = acpString(property.description)?.trim() || undefined;
    const header =
      description !== undefined ? (title ?? `Question ${index + 1}`) : `Question ${index + 1}`;
    const question = description !== undefined ? description : (title ?? fallbackMessage ?? id);
    const options =
      field.kind === "choice" || field.kind === "multiChoice"
        ? field.options.map((option) => option.label)
        : field.kind === "boolean"
          ? ["Yes", "No"]
          : undefined;
    return {
      id,
      header,
      question,
      ...(options ? { options } : {}),
      multiple: field.kind === "multiChoice",
    };
  });

  return {
    questions,
    buildContent(answers: Record<string, string>): AcpObject | undefined {
      const contentEntries: [string, unknown][] = [];
      for (const { id, field } of visibleEntries) {
        const raw = Object.hasOwn(answers, id) ? acpString(answers[id]) : undefined;
        const companionId = companions.get(id);
        switch (field.kind) {
          case "text": {
            if (raw !== undefined && raw.length > 0) {
              contentEntries.push([id, raw]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "boolean": {
            const normalized = raw?.trim().toLowerCase();
            if (normalized === "true" || normalized === "yes") {
              contentEntries.push([id, true]);
            } else if (normalized === "false" || normalized === "no") {
              contentEntries.push([id, false]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "number": {
            const parsedNum =
              raw !== undefined && raw.trim().length > 0 ? Number(raw.trim()) : Number.NaN;
            if (Number.isFinite(parsedNum) && (!field.integer || Number.isInteger(parsedNum))) {
              contentEntries.push([id, parsedNum]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "choice": {
            if (raw === undefined || raw.trim().length === 0) {
              if (required.has(id)) return undefined;
              break;
            }
            const matched = matchElicitationOption(field.options, raw);
            if (matched) {
              contentEntries.push([id, matched.value]);
            } else if (companionId) {
              contentEntries.push([companionId, raw.trim()]);
            } else if (required.has(id)) {
              return undefined;
            }
            break;
          }
          case "multiChoice": {
            if (raw === undefined || raw.trim().length === 0) {
              if (required.has(id) && field.minItems > 0) return undefined;
              if (required.has(id)) contentEntries.push([id, []]);
              break;
            }
            const items = decodeMultiChoiceItems(raw, field.options);
            const selectedValues: string[] = [];
            const seenValues = new Set<string>();
            const customTexts: string[] = [];
            for (const item of items) {
              const matched = matchElicitationOption(field.options, item);
              if (matched) {
                if (!seenValues.has(matched.value)) {
                  seenValues.add(matched.value);
                  selectedValues.push(matched.value);
                }
              } else if (item.trim().length > 0) {
                customTexts.push(item.trim());
              }
            }
            if (selectedValues.length > field.maxItems) return undefined;
            if (selectedValues.length > 0) {
              if (selectedValues.length < field.minItems) return undefined;
              contentEntries.push([id, selectedValues]);
            }
            if (companionId && customTexts.length > 0) {
              contentEntries.push([companionId, customTexts.join(", ")]);
            }
            if (selectedValues.length === 0 && !(companionId && customTexts.length > 0)) {
              if (required.has(id)) return undefined;
            }
            break;
          }
        }
      }
      return Object.fromEntries(contentEntries);
    },
  };
}
