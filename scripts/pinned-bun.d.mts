export interface PinnedBunOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
}

export declare const ROOT: string;
export declare const ARCHIVES: Readonly<Record<string, string>>;
export declare function readPin(root?: string): string;
export declare function bunVersion(binary: string, env?: NodeJS.ProcessEnv): string | null;
export declare function bunsOnPath(env?: NodeJS.ProcessEnv): string[];
export declare function cachedBun(env: NodeJS.ProcessEnv, version: string, platform: string): string;
export declare function findPinnedBun(options?: PinnedBunOptions): string | null;
export declare function missingBunMessage(root?: string, env?: NodeJS.ProcessEnv): string;
export declare function ensurePinnedBun(
  options?: PinnedBunOptions & { download?: (url: string) => Promise<Uint8Array> },
): Promise<string>;
