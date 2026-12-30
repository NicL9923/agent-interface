import { SourceMap } from "node:module";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
// @ts-expect-error The build script is plain JavaScript without declarations.
import { asciiBundle } from "../../scripts/ascii-bundle.mjs";

type Map = {
  version: number;
  file: string;
  sources: string[];
  sourcesContent: string[];
  sourceRoot: string;
  names: string[];
  mappings: string;
};
const escape = asciiBundle as (
  code: string,
  map?: Map,
) => { code: string; map?: Map; escaped: number };
const ascii = (text: string) => !/[\u0080-\uffff]/.test(text);

describe("asciiBundle", () => {
  it("escapes every non-ASCII character so the code runs the same", () => {
    const code = [
      "/*! Jimmy Wärting */",
      'const greeting = "¡Howdy, partner! 🤠";',
      "const ranch = `Ünited ${'ñ'}`;",
      "const brand = /[é-ë]+/u.test('café');",
      "const ŝtar = 'Lone ★';",
      "({ greeting, ranch, brand, star: ŝtar, length: greeting.length })",
    ].join("\n");
    const { code: out, escaped } = escape(code);
    expect(ascii(out)).toBe(true);
    // One per UTF-16 code unit: the cowboy is a surrogate pair.
    expect(escaped).toBe(code.split("").filter((char) => char.charCodeAt(0) > 0x7f).length);
    expect(runInNewContext(out)).toEqual(runInNewContext(code));
  });

  it("returns ASCII code and its map untouched", () => {
    const map = { version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" } as unknown as Map;
    const result = escape("x();\ny();", map);
    expect(result).toEqual({ code: "x();\ny();", map, escaped: 0 });
    expect(result.map).toBe(map);
  });

  it("moves each generated column by the escapes before it on its own line", () => {
    // Line 0: `/*! ä */x();/*é*/y()`. x is at column 8 and y at 17, from source lines 0 and 1.
    // Line 1: `z()` at column 0, from source line 2, with nothing escaped before it.
    // Line 2: `ñ()` at column 0, from source line 3: the escape starts where the character did.
    const code = "/*! ä */x();/*é*/y()\nz()\nñ()";
    // [8,0,0,0] "QAAA", then [+9,0,+1,0] "SACA"; lines 1 and 2: [0,0,+1,0] "AACA".
    const map: Map = {
      version: 3,
      file: "ranch.js",
      sources: ["ranch.ts"],
      sourcesContent: [],
      sourceRoot: "",
      names: [],
      mappings: "QAAA,SACA;AACA;AACA",
    };
    const before = new SourceMap(map);
    expect(before.findEntry(0, 8)).toMatchObject({ originalLine: 0, originalColumn: 0 });
    expect(before.findEntry(0, 17)).toMatchObject({ originalLine: 1, originalColumn: 0 });

    const result = escape(code, map);
    expect(result.code).toBe("/*! \\u00e4 */x();/*\\u00e9*/y()\nz()\n\\u00f1()");
    const after = new SourceMap(result.map!);
    const column = (line: number, token: string) => result.code.split("\n")[line]!.indexOf(token);
    expect(column(0, "x")).toBe(13);
    expect(after.findEntry(0, column(0, "x"))).toMatchObject({
      generatedColumn: 13,
      originalLine: 0,
      originalColumn: 0,
    });
    expect(after.findEntry(0, column(0, "y"))).toMatchObject({
      generatedColumn: 27,
      originalLine: 1,
      originalColumn: 0,
    });
    expect(after.findEntry(1, 0)).toMatchObject({ originalLine: 2, originalColumn: 0 });
    expect(after.findEntry(2, 0)).toMatchObject({ generatedColumn: 0, originalLine: 3 });
    // Only the line that changed is rewritten.
    expect(result.map!.mappings.split(";")[1]).toBe("AACA");
  });

  it.each([
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
  ])("refuses %s, which ends a line comment where an escape would not", (_name, separator) => {
    expect(() => escape(`// note${separator}run()`)).toThrow(/line or paragraph separator/);
  });
});
