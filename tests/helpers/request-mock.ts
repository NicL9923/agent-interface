import { vi } from "vitest";
import {
  routeParts,
  routeUrl,
  type ApiParams,
  type ApiQuery,
  type ApiRoute,
} from "../../src/shared/api";

type Mocked = { api?: unknown; write?: unknown };
type Call = (...args: unknown[]) => unknown;
type Options = {
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
  keepalive?: boolean;
  plainJson?: boolean;
};

const unconfiguredCalls: string[] = [];
/** Unconfigured client-api calls seen since the last drain, oldest first. */
export function takeUnconfiguredClientApiCalls() {
  return unconfiguredCalls.splice(0);
}

/** Throws a descriptive error when a test triggers a client-api route it did not configure. */
export function unconfiguredClientApi(method: string, url: string): never {
  const entry = `${method.toUpperCase()} ${url}`;
  unconfiguredCalls.push(entry);
  throw new Error(`Unconfigured client-api ${entry}`);
}

async function strictApiDefault(url: string, init?: RequestInit): Promise<unknown> {
  return unconfiguredClientApi(init?.method ?? "GET", url);
}

async function strictWriteDefault(
  url: string,
  _value?: unknown,
  method = "POST",
  _init?: RequestInit,
): Promise<unknown> {
  return unconfiguredClientApi(method, url);
}

async function strictUploadFileDefault(
  url: string,
  _file?: File,
  _options?: { onProgress?: (sent: number) => void; signal?: AbortSignal },
): Promise<unknown> {
  return unconfiguredClientApi("POST", url);
}

/** The app's own background reports, which each have a test file of their own. */
const HEARTBEATS: ReadonlySet<ApiRoute> = new Set<ApiRoute>([
  "PUT /bots/:id/presence",
  "PUT /devices/activity",
]);
const heartbeatLog: { url: string; body: unknown }[] = [];
/** The reports `heartbeats: false` kept away from `write`, oldest first, emptied by this call. */
export function takeHeartbeats() {
  return heartbeatLog.splice(0);
}

/**
 * Adds a request() to a mocked client-api module. It calls the module's api and write with the
 * URL, method and body the real request() builds, so mocks keyed by path and assertions on those
 * calls see the mapped routes too. A route without a body is written with `{}`. A body sent as
 * plain JSON despite its route's media type gets `{ plainJson: true }` as a fourth argument.
 *
 * `heartbeats: false` answers the chat presence and device activity reports with `{}` without
 * calling `write`, so the real hooks run while the writes a test counts stay its own. A test that
 * wants them reads `takeHeartbeats()`; the tests of the hooks themselves read them through the default.
 */
export function withRequest<M extends Mocked>(
  mocked: M,
  { heartbeats = true }: { heartbeats?: boolean } = {},
) {
  return {
    ...mocked,
    request(route: ApiRoute, options: Options = {}) {
      const { method } = routeParts(route);
      const url = routeUrl(
        route,
        (options.params ?? {}) as ApiParams<ApiRoute>,
        options.query as ApiQuery<ApiRoute>,
      );
      if (!heartbeats && HEARTBEATS.has(route)) {
        heartbeatLog.push({ url, body: options.body });
        return Promise.resolve({});
      }
      if (method === "GET")
        return options.signal
          ? (mocked.api as Call)(url, { signal: options.signal })
          : (mocked.api as Call)(url);
      const body = options.body ?? {};
      return method === "POST"
        ? (mocked.write as Call)(url, body)
        : options.keepalive
          ? (mocked.write as Call)(url, body, method, { keepalive: true })
          : options.plainJson
            ? (mocked.write as Call)(url, body, method, { plainJson: true })
            : (mocked.write as Call)(url, body, method);
    },
  };
}

export type StrictClientApiOptions<M extends Record<string, unknown>> = {
  heartbeats?: boolean;
  overrides?: Partial<M>;
};

/**
 * Wraps the real `src/client-api` module with `withRequest()` and strict `vi.fn()` mocks for
 * `api`, `write`, and `uploadFile` that throw on any unconfigured route.
 */
export function strictClientApi<M extends Record<string, unknown>>(
  original: M,
  { heartbeats = true, overrides = {} }: StrictClientApiOptions<M> = {},
) {
  return withRequest(
    {
      ...original,
      api: vi.fn(strictApiDefault),
      write: vi.fn(strictWriteDefault),
      uploadFile: vi.fn(strictUploadFileDefault),
      clearResponseCache: vi.fn(),
      ...overrides,
    },
    { heartbeats },
  );
}

/**
 * Resets strict `client-api` mocks so call history and per-test implementations do not leak
 * between tests while keeping the strict throwing default for unconfigured calls.
 */
export function resetStrictClientApi(mocks: {
  api?: unknown;
  write?: unknown;
  uploadFile?: unknown;
  clearResponseCache?: unknown;
}) {
  if (vi.isMockFunction(mocks.api)) mocks.api.mockReset().mockImplementation(strictApiDefault);
  if (vi.isMockFunction(mocks.write))
    mocks.write.mockReset().mockImplementation(strictWriteDefault);
  if (vi.isMockFunction(mocks.uploadFile))
    mocks.uploadFile.mockReset().mockImplementation(strictUploadFileDefault);
  if (vi.isMockFunction(mocks.clearResponseCache)) mocks.clearResponseCache.mockReset();
}
