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

export declare function countWords(markdown: string): number;

export declare function slugifyHeading(rawHeading: string): string;

export declare function extractHeadingSlugs(markdown: string): Set<string>;

export declare function extractMarkdownLinks(markdown: string): MarkdownLink[];

export declare function discoverMarkdownFiles(
  rootDir: string,
  coveredRoots?: Set<string>,
): { files: string[]; symlinks: string[] };

export declare function checkDocBudget(options: {
  rootDir: string;
  config: DocBudgetConfig;
}): DocBudgetMeasurement[];
