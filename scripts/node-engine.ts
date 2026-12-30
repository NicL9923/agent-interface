// Checks a Node version against package.json "engines.node". The repository only uses caret
// alternatives such as "^24.22.2 || ^26.13.0"; any other form is refused rather than guessed at,
// so editing the range can never quietly turn the check off.
const caret = /^\^(\d+)\.(\d+)\.(\d+)$/;

export function satisfiesEngine(version: string, range: string): boolean {
  const [major = NaN, minor = NaN, patch = NaN] = version.replace(/^v/, "").split(".").map(Number);
  return range
    .split("||")
    .map((part) => part.trim())
    .some((part) => {
      const match = caret.exec(part);
      if (!match)
        throw new Error(
          `engines.node uses "${part}"; scripts/node-engine.ts only understands ^MAJOR.MINOR.PATCH alternatives.`,
        );
      const wantMajor = Number(match[1]);
      const wantMinor = Number(match[2]);
      const wantPatch = Number(match[3]);
      return (
        major === wantMajor && (minor > wantMinor || (minor === wantMinor && patch >= wantPatch))
      );
    });
}
