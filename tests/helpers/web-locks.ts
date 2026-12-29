/** The browser lock boundary shared by independently loaded tabs in jsdom. */
export function browserLocks() {
  const waiting = new Map<string, Promise<unknown>>();
  const held = new Set<string>();
  return {
    request<T>(
      name: string,
      optionsOrWork: LockOptions | (() => Promise<T> | T),
      maybeWork?: (lock: Lock | null) => Promise<T> | T,
    ): Promise<T> {
      if (
        name !== "agent-interface:auth-operation" &&
        name !== "agent-interface:auth-epoch" &&
        !name.startsWith("wildbots-upload-")
      )
        throw new Error(`Unconfigured browser lock: ${name}`);
      const options = typeof optionsOrWork === "function" ? {} : optionsOrWork;
      const work =
        typeof optionsOrWork === "function" ? optionsOrWork : (maybeWork ?? (() => undefined as T));
      if (options.ifAvailable && (held.has(name) || waiting.has(name))) {
        return Promise.resolve(work(null));
      }
      const run = async () => {
        held.add(name);
        try {
          return await work({ name, mode: options.mode ?? "exclusive" } as Lock);
        } finally {
          held.delete(name);
        }
      };
      const next = (waiting.get(name) ?? Promise.resolve()).catch(() => {}).then(run);
      waiting.set(name, next);
      void next.finally(() => {
        if (waiting.get(name) === next) waiting.delete(name);
      });
      return next;
    },
  };
}
