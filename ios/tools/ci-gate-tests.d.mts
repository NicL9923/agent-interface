export declare const TEST_DIRECTORY: string;
export declare function gateClasses(directory?: string): string[];

export interface GateCheckOutcome {
  ok: boolean;
  reason: string;
  gateFailures: string[];
  missingGateClasses: string[];
  otherFailures: string[];
  warning: boolean;
}

export declare function evaluateGateResults(
  payload: unknown,
  requiredClasses: readonly string[],
  options?: { testExitFailed?: boolean },
): GateCheckOutcome;

export declare function readResultBundle(
  bundlePath: string,
  execFileSyncImpl?: (...args: unknown[]) => string,
): unknown;

export declare function runGateCheck(
  bundlePath: string,
  options?: {
    directory?: string;
    testExitFailed?: boolean;
    execFileSyncImpl?: (...args: unknown[]) => string;
    writeStdout?: (text: string) => void;
    writeStderr?: (text: string) => void;
  },
): number;
