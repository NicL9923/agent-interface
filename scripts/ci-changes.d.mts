export interface Areas {
  app: boolean;
  ios: boolean;
  mac: boolean;
}
export declare const IOS_INPUTS_OUTSIDE_IOS: readonly string[];
export declare const AREA_CHECK_RUNS: Readonly<Record<keyof Areas, readonly string[]>>;
export declare function classify(files: string[]): Areas;
export declare function changedAreas(options: {
  event?: string;
  base?: string;
  cwd?: string;
  repository?: string;
  token?: string;
  apiUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<Areas>;
