import { request } from "../client-api";
import type { InferenceSettings, ModelCatalog } from "../shared/types";
import { onAccountEnd } from "./account-epoch";

export interface ModelCatalogQuery {
  botId?: string;
  scope?: "bot" | "all";
  harness?: string;
  credentialId?: string;
  shared?: "1" | "0";
}

const catalogCache = new Map<string, ModelCatalog>();
const catalogInflight = new Map<string, Promise<ModelCatalog>>();
const inferenceCache = new Map<string, InferenceSettings>();
const inferenceInflight = new Map<string, Promise<InferenceSettings>>();

export function modelCatalogKey(query: ModelCatalogQuery): string {
  return JSON.stringify([
    query.botId ?? "",
    query.scope ?? "",
    query.harness ?? "",
    query.credentialId ?? "",
    query.shared ?? "",
  ]);
}

export function getCachedModelCatalog(key: string): ModelCatalog | undefined {
  return catalogCache.get(key);
}

export function setCachedModelCatalog(key: string, catalog: ModelCatalog): void {
  catalogCache.set(key, catalog);
}

export function prefetchModelCatalog(query: ModelCatalogQuery): Promise<ModelCatalog> {
  const key = modelCatalogKey(query);
  const existing = catalogInflight.get(key);
  if (existing) return existing;
  const work = request("GET /models", { query })
    .then((result) => {
      if (Array.isArray(result.providers)) {
        catalogCache.set(key, result);
      }
      return result;
    })
    .finally(() => {
      if (catalogInflight.get(key) === work) catalogInflight.delete(key);
    });
  catalogInflight.set(key, work);
  return work;
}

export function getCachedInferenceSettings(botId: string): InferenceSettings | undefined {
  return inferenceCache.get(botId);
}

export function setCachedInferenceSettings(botId: string, settings: InferenceSettings): void {
  inferenceCache.set(botId, settings);
}

export function prefetchInferenceSettings(botId: string): Promise<InferenceSettings> {
  const existing = inferenceInflight.get(botId);
  if (existing) return existing;
  const work = request("GET /bots/:id/inference", { params: { id: botId } })
    .then((value) => {
      inferenceCache.set(botId, value);
      return value;
    })
    .finally(() => {
      if (inferenceInflight.get(botId) === work) inferenceInflight.delete(botId);
    });
  inferenceInflight.set(botId, work);
  return work;
}

export function clearModelCache(): void {
  catalogCache.clear();
  catalogInflight.clear();
  inferenceCache.clear();
  inferenceInflight.clear();
}

onAccountEnd(clearModelCache);
