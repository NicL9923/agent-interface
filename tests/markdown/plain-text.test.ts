import { expect, it } from "vitest";
import { markdownPlain, replyTitle, snippetPlain } from "../../src/shared/plain-text";

it("reads Markdown as the words a person sees", () => {
  expect(
    markdownPlain(
      "## Grocery Demo\n\n| Item | Aisle |\n|---|---|\n| Milk | Dairy |\n\nSaved to [notes.md](/home/nicolas/notes.md).",
    ),
  ).toBe("Grocery Demo Item · Aisle · Milk · Dairy Saved to notes.md.");
  expect(markdownPlain("- **Check** the gate\n- then the *fence*")).toBe(
    "Check the gate then the fence",
  );
  expect(markdownPlain('Done.\n\n```agent-ui\n{"version":1}\n```')).toBe("Done.");
  // A message of only code keeps that code rather than reading as empty.
  expect(markdownPlain("```\nls -la\n```")).toBe("ls -la");
});

it("keeps code, identifiers and literal punctuation exactly as written", () => {
  expect(markdownPlain("Call ``__init__`` and ``**kwargs``.")).toBe("Call __init__ and **kwargs.");
  expect(markdownPlain("Use `[docs](https://example.test)` and `|---|` literally.")).toBe(
    "Use [docs](https://example.test) and |---| literally.",
  );
  expect(markdownPlain("Use # for comments and ## for token pasting.")).toBe(
    "Use # for comments and ## for token pasting.",
  );
  expect(markdownPlain("Call café__init__ and foo__bar today.")).toBe(
    "Call café__init__ and foo__bar today.",
  );
  expect(markdownPlain("Run ls | sort, then see issue #42.")).toBe(
    "Run ls | sort, then see issue #42.",
  );
});

it("reads links by their words, whatever their destination holds", () => {
  expect(markdownPlain("See [docs](https://example.test/foo_(bar)) now.")).toBe("See docs now.");
  expect(markdownPlain(`[Docs](https://example.test "Reference")`)).toBe("Docs");
  // A paragraph the read limit would cut mid-link is left out rather than shown as raw Markdown.
  expect(
    markdownPlain(`Summary first.\n\n[Docs](https://example.test "${"x".repeat(4000)}")`),
  ).toBe("Summary first.");
  // CRLF and whitespace-only blank lines count as paragraph breaks too.
  expect(markdownPlain(`First.\r\n\r\n[Docs](https://example.test "${"x".repeat(3000)}")`)).toBe(
    "First.",
  );
  expect(markdownPlain(`First.\n  \n[Docs](https://example.test "${"x".repeat(3000)}")`)).toBe(
    "First.",
  );
});

it("reads the first 1,000 characters, so code that fills them previews as code", () => {
  // A deliberate bound: reaching words past a long code block would take far more parsing.
  expect(markdownPlain("```\n" + "y\n".repeat(3000) + "```\nSummary.")).toMatch(/^y y y/);
  // Words before the limit are found however much blank text follows them.
  const code = "```\ncode\n```\n\nActual summary.\n\n";
  expect(markdownPlain(code + " ".repeat(8000))).toBe("Actual summary.");
  expect(replyTitle(code + " ".repeat(8000))).toBe("Actual summary.");
});

it("keeps Markdown's own meaning across blocks", () => {
  expect(markdownPlain("[ref]: /url\n    <div>Important words</div>")).toBe("Important words");
  expect(markdownPlain("```\n```\n\n```\nls -la\n```")).toBe("ls -la");
});

it("keeps code-only replies readable however the code is written", () => {
  expect(markdownPlain("    ls -la")).toBe("ls -la");
  expect(markdownPlain("> ```\n> ls -la\n> ```")).toBe("ls -la");
});

it("reads fences inside lists and HTML comments by Markdown's own rules", () => {
  expect(replyTitle("- ```js\n  code\n  ```\n\nActual summary.")).toBe("Actual summary.");
  expect(markdownPlain("<!--\n```\n-->\nActual summary.")).toBe("Actual summary.");
});

it("flattens a search snippet, and escaped line breaks become spaces", () => {
  expect(snippetPlain("## Grocery Demo\\n* Free Grocery Coupons")).toBe(
    "Grocery Demo Free Grocery Coupons",
  );
  // A long snippet was cut, so its half-read last block stays out.
  expect(snippetPlain(`First.\n\n[Docs](https://example.test "${"x".repeat(3000)}")`)).toBe(
    "First.",
  );
  // Arrows in a message are its own words, not match markers.
  expect(snippetPlain("Shift with a >>> 2 <<< b")).toBe("Shift with a >>> 2 <<< b");
});

it("shows the words on a reply card, not its JSON, wherever the snippet cuts it", () => {
  const card = `{"version":1,"cards":[{"id":"vet","type":"event","title":"Vet visit","start":"2027-01-09T10:00:00-06:00","location":"Barn","description":"Yearly \\"shots\\"."}]}`;
  expect(snippetPlain(`Here you go.\n\n\`\`\`agent-ui\n${card}\n\`\`\`\n\nAll set.`)).toBe(
    'Here you go. Vet visit · Barn · Yearly "shots". All set.',
  );
  // Cut inside a time, and inside the last title.
  expect(
    snippetPlain(
      `…09T10:00:00-06:00","location":"Barn","description":"Yearly shots."},{"id":"reply","type":"email","title":"Reply to S…`,
    ),
  ).toBe("Barn · Yearly shots. · Reply to S…");
  expect(snippetPlain(`…meet at the barn"},{"id":"b","text":"Scrub the trough"}`)).toBe(
    "…meet at the barn Scrub the trough",
  );
  // A long value leaves room for one key, or for none that holds words.
  expect(snippetPlain(`…Appointment","body":"Hi, can we move the checkup to next Tuesday…`)).toBe(
    "…Appointment Hi, can we move the checkup to next Tuesday…",
  );
  expect(snippetPlain(`…09T10:00:00-06:00","description":"Yearly shots at the barn…`)).toBe(
    "Yearly shots at the barn…",
  );
  expect(
    snippetPlain(`…shots at the barn."},{"id":"vet","type":"event","start":"2027-01-09T…`),
  ).toBe("…shots at the barn.");
  expect(snippetPlain(`…","id":"vet","type":"event","start":"2027-01-09T…`)).toBe("…");
  expect(snippetPlain(`${`\`\`\`agent-ui\n${card}\n\`\`\``}\n\nRun \`git pull\` after.`)).toBe(
    'Vet visit · Barn · Yearly "shots". Run git pull after.',
  );
  // Cut only at the end, before any words.
  expect(
    snippetPlain(
      '```agent-ui\n{"version":1,"cards":[{"id":"vet","type":"event","start":"2027-01-09T…',
    ),
  ).toBe("…");
  expect(snippetPlain('…","id":"city","kind":"text","placeholder":"Austin","required":true…')).toBe(
    "Austin",
  );
  expect(
    snippetPlain('…","id":"trip","type":"form","submitLabel":"Send answers","fields":[…'),
  ).toBe("Send answers");
  expect(snippetPlain('…true,"help":"The day you prefer for the barn…')).toBe(
    "The day you prefer for the barn…",
  );
  expect(snippetPlain('…},{"id":"vet","title":"Vet visit"}')).toBe("Vet visit");
  expect(snippetPlain('…1,"help":"The day you prefer…')).toBe("The day you prefer…");
  expect(snippetPlain('…,"title":"Vet visit"}')).toBe("Vet visit");
  expect(snippetPlain('…{"title":"Vet visit"}')).toBe("Vet visit");
  expect(snippetPlain('…,"required":true}]}\n```')).toBe("…");
  // Cut inside a key.
  expect(
    snippetPlain('…version":1,"cards":[{"id":"vet","type":"event","start":"2027-01-09T…'),
  ).toBe("…");
  expect(snippetPlain('…itle":"Vet visit","location":"Barn","start":"2027-01-09T…')).toBe(
    "…Vet visit Barn",
  );
  expect(snippetPlain('…cards":[{"title":"Vet visit…')).toBe("Vet visit…");
  expect(snippetPlain('…items":[{"text":"Buy hay…')).toBe("Buy hay…");
  expect(snippetPlain('…cards":[{"id":"vet…')).toBe("…");
  expect(snippetPlain('…:"Preferred day","help":"Pick one"}')).toBe("…Preferred day Pick one");
  // JSON that is not a card, and a sentence that only quotes one key, stay as written.
  const quoting = 'She wrote "done", "text": "call the vet" in her notes.';
  expect(snippetPlain(quoting)).toBe(quoting);
  const counting = 'In step 1, "label": "Name" is optional.';
  expect(snippetPlain(counting)).toBe(counting);
  const plain = `{"port": 4310, "host": "localhost"}`;
  expect(snippetPlain(plain)).toBe(plain);
  expect(snippetPlain(`Set "title": "Barn" in the file`)).toBe(`Set "title": "Barn" in the file`);
  const other = `{"id": 7, "type": "horse"}`;
  expect(snippetPlain(other)).toBe(other);
});

/** The parser reads at most this many characters of any input (READ_CHARS times two in plain-text.ts). */
const WINDOW = 2000;

/**
 * A text that hands out its length and slices and nothing else, and records the longest slice taken.
 * It counts what a reader takes from its input, so no clock is involved: a reader that scans the whole
 * text, through any other method or a longer slice, fails here whatever the machine's speed.
 */
function metered(text: string) {
  let longest = 0;
  const value = new Proxy(
    {},
    {
      get(_, key) {
        if (key === "length") return text.length;
        if (key !== "slice") throw new Error(`read the whole text through ${String(key)}`);
        return (start: number, end?: number) => {
          const part = text.slice(start, end);
          longest = Math.max(longest, part.length);
          return part;
        };
      },
    },
  ) as unknown as string;
  return { value, longest: () => longest };
}

it("takes no more than its window from adversarial text of any length", () => {
  const texts = [
    ("- ".repeat(120) + "x\n").padEnd(50_000, "x"),
    ("> ".repeat(120) + "x\n").padEnd(50_000, "x"),
    "> ".repeat(25_000),
    "-".repeat(50_000) + " status",
    "|".repeat(50_000),
    "*_".repeat(25_000),
    "#".repeat(50_000),
    "`".repeat(50_000),
    "[".repeat(50_000),
    "](".repeat(25_000),
    " ".repeat(50_000) + "x",
    "\\".repeat(50_000) + "!",
  ];
  for (const read of [markdownPlain, snippetPlain, replyTitle])
    for (const text of texts) {
      const input = metered(text);
      read(input.value);
      expect(input.longest()).toBe(WINDOW);
    }
});

it("parses a list nested as deep as the read window holds without stalling", () => {
  // The window bounds the input, not the cost of nesting inside it, which grows with its square. One parse takes about
  // 185 ms of CPU; 3 s of CPU, which a busy machine does not inflate, is a hang.
  const deepest = ("- ".repeat(498) + "x\n").padEnd(WINDOW, "x");
  const before = process.cpuUsage();
  markdownPlain(deepest);
  const { user, system } = process.cpuUsage(before);
  expect((user + system) / 1000).toBeLessThan(3000);
});

it("skips a horizontal rule when titling a reply", () => {
  expect(replyTitle("---\nActual summary.")).toBe("Actual summary.");
});

it("makes readable saved titles without changing identifiers inside them", () => {
  expect(replyTitle("## **Gate**")).toBe("Gate");
  expect(replyTitle("`binary_sensor.north_gate`")).toBe("binary_sensor.north_gate");
  expect(replyTitle("```\nls\n```")).toBe("Saved reply");
  expect(replyTitle("a".repeat(200))).toHaveLength(80);
});

it("makes saved reply titles from the first line without markdown or broken words", () => {
  expect(replyTitle("\n - **Check** `binary_sensor.north_gate`.\n- A second item")).toBe(
    "Check binary_sensor.north_gate.",
  );
  expect(replyTitle("1. `freezer_door` is ready\nNext steps")).toBe("freezer_door is ready");
  const title = replyTitle("A useful gate maintenance plan ".repeat(8));
  expect(title.length).toBeLessThanOrEqual(80);
  expect(title).toMatch(/(?:plan|gate|maintenance|useful|A)…$/);
});

it("titles a saved reply by the words a person reads first, never a code fence or a table divider", () => {
  expect(replyTitle('```agent-ui\n{"version":1}\n```\nGrocery run is ready.')).toBe(
    "Grocery run is ready.",
  );
  expect(replyTitle("| Item | Aisle |\n|---|---|\n| Milk | Dairy |")).toBe("Item · Aisle");
  expect(replyTitle("Call `__init__` first")).toBe("Call __init__ first");
});
