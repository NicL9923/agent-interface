export interface Areas {
  app: boolean;
  ios: boolean;
  mac: boolean;
}
export declare const IOS_INPUTS_OUTSIDE_IOS: readonly string[];
export declare function classify(files: string[]): Areas;
export declare function changedAreas(options: {
  event?: string;
  base?: string;
  cwd?: string;
}): Areas;
