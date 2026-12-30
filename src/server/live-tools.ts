import type { ToolCall } from "../shared/types.js";

// Only snapshots we create are immutable. A fallback runtime may edit its array or calls in place.
const snapshots = new WeakSet<ToolCall[]>();

export function isToolSnapshot(calls: ToolCall[]): boolean {
  return snapshots.has(calls);
}

/** One live turn. Each tool update replaces a flat call and retires the last snapshot. */
export class LiveTools {
  private readonly calls = new Map<string, ToolCall>();
  private current?: ToolCall[] | undefined;

  get size() {
    return this.calls.size;
  }

  get(id: string) {
    return this.calls.get(id);
  }

  values() {
    return this.calls.values();
  }

  set(call: ToolCall) {
    this.calls.set(call.id, Object.freeze(call));
    this.current = undefined;
  }

  snapshot(): ToolCall[] {
    if (!this.current) {
      this.current = [...this.calls.values()];
      Object.freeze(this.current);
      snapshots.add(this.current);
    }
    return this.current;
  }
}
