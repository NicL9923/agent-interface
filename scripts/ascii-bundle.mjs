// JavaScriptCore keeps a script's source as 8-bit Latin-1 only when every character fits; a single
// wider one stores the whole bundle as UTF-16, doubling what the server holds resident for its
// source. Bun's bundler has no ASCII charset option and keeps legal comments verbatim, so this
// escapes every non-ASCII UTF-16 code unit as `\uXXXX` and moves the source map's generated
// columns to match.
//
// `\uXXXX` means the same character in strings, templates, regular expressions, and identifiers, and
// is inert text in comments. A template's `String.raw` reading would see the escape instead of the
// character; Bun already escapes the non-ASCII characters in the literals it emits, so in practice
// only comments reach this pass.

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGIT = new Map(Array.from(BASE64, (char, index) => [char, index]));

/** Decodes one line of a source map's `mappings` into segments of absolute-or-relative fields as written. */
function decodeLine(line) {
  const segments = [];
  for (const text of line.split(",")) {
    if (!text) continue;
    const fields = [];
    let value = 0,
      shift = 0;
    for (const char of text) {
      const digit = DIGIT.get(char);
      if (digit === undefined) throw new Error(`Invalid source map character ${char}`);
      value += (digit & 31) << shift;
      if (digit & 32) shift += 5;
      else {
        fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
        value = 0;
        shift = 0;
      }
    }
    segments.push(fields);
  }
  return segments;
}

function encodeValue(value) {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1,
    text = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    text += BASE64[digit];
  } while (vlq > 0);
  return text;
}

function encodeLine(segments) {
  return segments.map((fields) => fields.map(encodeValue).join("")).join(",");
}

/**
 * Escapes `code`'s non-ASCII characters. With `map`, a parsed version 3 source map for `code`,
 * returns the map with each generated column moved by the escapes before it on its line.
 * Returns the inputs unchanged when `code` is already ASCII.
 */
export function asciiBundle(code, map) {
  if (!/[\u0080-\uffff]/.test(code)) return { code, map, escaped: 0 };
  // These end a line comment, and an escape would not: the code after one would become comment text.
  if (/[\u2028\u2029]/.test(code))
    throw new Error("The bundle has a raw line or paragraph separator; escape it at its source.");
  const lines = code.split("\n");
  // For each line that changes, the original columns of its escaped code units, in order.
  const shifts = new Map();
  let escaped = 0;
  const out = lines.map((line, index) => {
    let result = "",
      from = 0;
    const columns = [];
    for (let column = 0; column < line.length; column++) {
      const unit = line.charCodeAt(column);
      if (unit <= 0x7f) continue;
      result += line.slice(from, column) + `\\u${unit.toString(16).padStart(4, "0")}`;
      from = column + 1;
      columns.push(column);
    }
    if (!columns.length) return line;
    escaped += columns.length;
    shifts.set(index, columns);
    return result + line.slice(from);
  });
  if (!map) return { code: out.join("\n"), map, escaped };
  // Each escape replaces one code unit with six, so a column moves five for each escape before it.
  const mappings = map.mappings.split(";").map((line, index) => {
    const columns = shifts.get(index);
    if (!columns) return line;
    let absolute = 0;
    const segments = decodeLine(line).map((fields) => {
      absolute += fields[0];
      let before = 0;
      while (before < columns.length && columns[before] < absolute) before++;
      return [absolute + 5 * before, ...fields.slice(1)];
    });
    // Generated columns are relative within a line; the other fields carry on across lines unchanged.
    let previous = 0;
    return encodeLine(
      segments.map(([column, ...rest]) => {
        const relative = column - previous;
        previous = column;
        return [relative, ...rest];
      }),
    );
  });
  return { code: out.join("\n"), map: { ...map, mappings: mappings.join(";") }, escaped };
}
