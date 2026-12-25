export declare const WORD_TOKEN_RE: RegExp;
export declare const AUTHORING_GUIDANCE: string;

export interface DocBudgetConfig {
  budgets: Record<string, number>;
  excluded: string[];
}

export interface DocBudgetMeasurement {
  file: string;
  words: number;
  budget: number;
}

export interface MarkdownLink {
  line: number;
  target: string;
}

export interface ApiRouteReference {
  line: number;
  method: string | null;
  path: string;
}

export interface DefinedApiRoutes {
  routes: Set<string>;
  paths: Set<string>;
}

export interface EnvVarReference {
  line: number;
  name: string;
}

export interface CommentPathReference {
  line: number;
  path: string;
  anchor: string | null;
}

export interface CommentPathAllowlistEntry {
  file: string;
  path: string;
  reason: string;
}

export declare const COMMENT_PATH_ALLOWLIST: readonly CommentPathAllowlistEntry[];

export declare function countWords(markdown: string): number;

export declare function slugifyHeading(rawHeading: string): string;

export declare function extractHeadingSlugs(markdown: string): Set<string>;

export declare function extractMarkdownLinks(markdown: string): MarkdownLink[];

export declare function normalizeApiRoutePath(routePath: string): string;

export declare function extractDefinedApiRoutes(
  apiTsSource: string,
  serverSources?: string[],
): DefinedApiRoutes;

export declare function extractBacktickedApiRoutes(markdown: string): ApiRouteReference[];

export declare function validateDocApiRoutes(
  markdown: string,
  definedRoutes: DefinedApiRoutes,
  file?: string,
): string[];

export declare function extractCanonicalEnvKeys(configTsSource: string): Set<string>;

export declare function extractBacktickedEnvVars(markdown: string): EnvVarReference[];

export declare function validateDocEnvVars(
  markdown: string,
  canonicalKeys: Set<string>,
  file?: string,
): string[];

export declare function discoverMarkdownFiles(
  rootDir: string,
  coveredRoots?: Set<string>,
): { files: string[]; symlinks: string[] };

export declare function extractCommentRepoPaths(
  source: string,
  file: string,
): CommentPathReference[];

export declare function validateCommentPaths(options: {
  rootDir: string;
  files: string[];
  headingsOf: (relPath: string) => Set<string>;
  allowlist?: readonly CommentPathAllowlistEntry[];
}): string[];

export declare function checkDocBudget(options: {
  rootDir: string;
  config: DocBudgetConfig;
  commentPathAllowlist?: readonly CommentPathAllowlistEntry[];
}): DocBudgetMeasurement[];
