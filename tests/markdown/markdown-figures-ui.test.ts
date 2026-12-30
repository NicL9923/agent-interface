// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MessageMarkdown,
  StreamingMarkdown,
  resetMarkdownModulesForTest,
} from "../../src/components/MessageMarkdown";
import { sanitizeSvg } from "../../src/components/mermaid-render";
import {
  TABLE_IMAGE,
  layoutTableImage,
  tableToHtml,
  wrapText,
} from "../../src/components/table-export";
import { button, mountRoot } from "../ui-harness";

let container: HTMLDivElement;
let root: Root;
const writeText = vi.fn<(value: string) => Promise<void>>();
/** What `navigator.clipboard.write` received, with each type's data as text once it settled. */
let written: Record<string, { type: string; text: string }>[] = [];

/** A ClipboardItem that holds its data as given: a Blob, or a promise of one as Safari wants. */
class FakeClipboardItem {
  static supports = (type: string) => ["text/plain", "text/html", "image/png"].includes(type);
  constructor(readonly items: Record<string, Blob | Promise<Blob>>) {}
}
const write = vi.fn(async (items: FakeClipboardItem[]) => {
  const settled = [];
  for (const item of items) {
    const entry: Record<string, { type: string; text: string }> = {};
    for (const [type, data] of Object.entries(item.items)) {
      const blob = await data;
      entry[type] = { type: blob.type, text: await blob.text() };
    }
    settled.push(entry);
  }
  written = settled;
});

beforeEach(() => {
  resetMarkdownModulesForTest();
  writeText.mockReset().mockResolvedValue(undefined);
  write.mockClear();
  written = [];
  vi.stubGlobal("navigator", { clipboard: { writeText, write } });
  vi.stubGlobal("ClipboardItem", FakeClipboardItem);
  ({ container, root } = mountRoot());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function render(text: string) {
  await act(async () => root.render(createElement(MessageMarkdown, { text })));
}
async function stream(text: string) {
  await act(async () => root.render(createElement(StreamingMarkdown, { text })));
}
/** Lets lazy renderers load and draw. Pele loads a chunk per diagram type, so this may take a few rounds. */
async function until(done: () => boolean) {
  for (let round = 0; round < 50 && !done(); round++) {
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(done()).toBe(true);
}
const status = () => container.querySelector("[role=status]")?.textContent;
/** The first paint, before any lazy renderer has loaded: effects never run on the server. */
function firstPaint(text: string) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(MessageMarkdown, { text }));
  return host;
}

describe("Mermaid diagrams", () => {
  const source = "flowchart LR\n  A[North gate] --> B[Barn]";

  it("shows the source while drawing, then the diagram, with the source and a copy a click away", async () => {
    const pending = firstPaint("```mermaid\n" + source + "\n```").querySelector(
      "[aria-label='Mermaid source']",
    )!;
    expect(pending.textContent).toBe(source + "\n");
    expect(pending.getAttribute("aria-busy")).toBe("true");

    await render("```mermaid\n" + source + "\n```");
    await until(() => !!container.querySelector("[role=group] svg"));
    const diagram = container.querySelector("[role=group][aria-label='Mermaid diagram']")!;
    expect(diagram.textContent).toContain("North gate");
    expect(diagram.textContent).toContain("Barn");
    expect(container.querySelector("[aria-label='Mermaid source']")).toBeNull();

    const toggle = button("Show source");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await act(async () => toggle.click());
    expect(container.querySelector("[aria-label='Mermaid source']")?.textContent).toBe(
      source + "\n",
    );
    expect(container.querySelector("[role=group]")).toBeNull();
    expect(button("Show diagram").getAttribute("aria-pressed")).toBe("true");

    await act(async () => button("Copy source").click());
    expect(writeText).toHaveBeenCalledWith(source + "\n");
    expect(status()).toBe("Source copied.");
    await act(async () => button("Show diagram").click());
    expect(container.querySelector("[role=group] svg")).not.toBeNull();
  });

  it("explains a diagram it cannot draw and keeps its source readable", async () => {
    await render("```mermaid\nthis is not a diagram\n```");
    await until(() => !!container.querySelector("[role=alert]"));
    expect(container.querySelector("[role=alert]")?.textContent).toMatch(
      /^Couldn't draw this diagram\. \S/,
    );
    expect(container.querySelector("[aria-label='Mermaid source']")?.textContent).toBe(
      "this is not a diagram\n",
    );
    expect(
      container.querySelector("[aria-label='Mermaid source']")?.getAttribute("aria-busy"),
    ).toBeNull();
    expect([...container.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
      "Copy source",
    ]);
  });

  it("reports a denied copy", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    await render("```mermaid\n" + source + "\n```");
    await act(async () => button("Copy source").click());
    expect(status()).toBe("Couldn't copy. Select the source and copy it manually.");
  });

  it("leaves a Mermaid fence still streaming in as code", async () => {
    await stream("Here:\n\n```mermaid\nflowchart LR\n  A --> B");
    expect(container.querySelector("[data-figure]")).toBeNull();
    expect(container.querySelector("pre code")?.textContent).toBe("flowchart LR\n  A --> B\n");
  });
});

describe("Mermaid SVG sanitizing", () => {
  const svg = (body: string, attributes = "") =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"${attributes}>${body}</svg>`;

  it("drops scripts, foreign HTML, links, images, use and style sheets", () => {
    const clean = sanitizeSvg(
      svg(
        '<script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>' +
          '<a href="https://evil.test"><text>link</text></a><image href="https://evil.test/a.png"/>' +
          '<use xlink:href="#g"/><style>@import url(https://evil.test/a.css)</style><text>kept</text>',
      ),
    );
    for (const gone of ["script", "foreignObject", "<a", "image", "use", "style", "evil"]) {
      expect(clean).not.toContain(gone);
    }
    expect(clean).toContain("<text>kept</text>");
  });

  it("drops handlers and outside URLs from attributes but keeps same-document references", () => {
    const clean = sanitizeSvg(
      svg(
        '<rect onclick="alert(1)" style="fill:url(https://evil.test/x)" width="5"/>' +
          '<path marker-end="url(#arrow)" fill="javascript:alert(1)" d="M0 0"/>' +
          "<rect style=\"fill:url('#grad')\"/>",
        ' onload="alert(1)"',
      ),
    );
    expect(clean).not.toMatch(/onclick|onload|evil|javascript/);
    expect(clean).toContain('width="5"');
    expect(clean).toContain('marker-end="url(#arrow)"');
    expect(clean).toContain("url('#grad')");
  });

  // XML and HTML read `<!-->` and `<?…>` differently, so markup hidden in a comment or processing
  // instruction for the XML parser became live HTML once the SVG was set as innerHTML.
  it.each([
    ["an empty-looking comment", svg("<!--><img src=x onerror=alert(1)>-->")],
    ["a processing instruction", svg("<?x ><img src=x onerror=alert(1)>?>")],
    ["a comment inside text", svg("<text>a<!--><img src=x onerror=alert(1)>-->b</text>")],
    ["a CDATA section", svg("<text><![CDATA[<img src=x onerror=alert(1)>]]></text>")],
  ])("keeps nothing but elements and text, so %s cannot become HTML", (_, markup) => {
    const host = document.createElement("div");
    host.innerHTML = sanitizeSvg(markup);
    expect(host.querySelector("img")).toBeNull();
    expect(host.innerHTML).not.toMatch(/<!--|<\?|CDATA|onerror/);
    expect([...host.querySelectorAll("*")].map((element) => element.localName)).toEqual(
      markup.includes("<text>") ? ["svg", "text"] : ["svg"],
    );
  });

  it("keeps only drawing attributes and drawing style properties", () => {
    const clean = sanitizeSvg(
      svg(
        '<rect width="5" tabindex="1" formaction="x" data-x="1" xlink:title="x" ' +
          'style="position:fixed;inset:0;fill:#f96;stroke-width:2;--_x:var(--y,#fff);' +
          'background:red;max-width:100%"/>',
      ),
    );
    expect(clean).toContain(
      '<rect width="5" style="fill:#f96;stroke-width:2;--_x:var(--y,#fff);max-width:100%"/>',
    );
  });

  it("keeps every element and attribute a real diagram draws with", async () => {
    const { renderAsync } = await import("pele/lazy");
    const diagrams = [
      "flowchart LR\n  A[Start] -->|go| B{Choice}\n  B -.-> D[(DB)]\n  subgraph S [Group]\n  C ==> E>Flag]\n  end\n  classDef hot fill:#f96,stroke:#333\n  class C hot\n  style D fill:#bbf",
      "sequenceDiagram\n  participant A as Alice\n  actor B\n  A->>B: Hello\n  Note over A,B: note\n  loop Every\n    A-xB: x\n  end",
      "classDiagram\n  Animal <|-- Duck\n  Animal : +int age\n  Duck --> Egg : lays",
      "stateDiagram-v2\n  [*] --> Still\n  Still --> Moving\n  note right of Still : hi",
      "erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  CUSTOMER {\n    string name\n  }",
      "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Task1 :a1, 2024-01-01, 30d",
      'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85',
      "mindmap\n  root((mind))\n    A\n    B",
      "journey\n  title Day\n  section Go\n    Make tea: 5: Me",
      "gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev",
      "xychart-beta\n  x-axis [jan, feb]\n  bar [5000, 6000]\n  line [5000, 6000]",
      "architecture-beta\n  group api(cloud)[API]\n  service db(database)[Database] in api",
      // A described diagram points its root at its title and description for screen readers.
      "flowchart LR\n  accTitle: Deploy steps\n  accDescr: Build, then ship\n  A --> B",
    ];
    // Elements and attributes as a list, so anything the sanitizer drops shows as a difference.
    const shape = (markup: string) => {
      const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
      return [...doc.querySelectorAll("*")].map(
        (element) =>
          `${element.localName}[${[...element.attributes]
            .filter((attribute) => attribute.name !== "xmlns")
            .map((attribute) => `${attribute.name}=${attribute.value}`)
            .join(" ")}]`,
      );
    };
    for (const source of diagrams) {
      const { svg: drawn } = await renderAsync(source, {
        idPrefix: "m1",
        links: false,
        images: false,
        autoDirection: false,
      });
      expect(shape(sanitizeSvg(drawn)), source).toEqual(shape(drawn));
    }
  });

  it("refuses markup that is not an SVG", () => {
    expect(() => sanitizeSvg("<div>hi</div>")).toThrow("The diagram could not be read.");
    expect(() => sanitizeSvg("<svg")).toThrow("The diagram could not be read.");
  });
});

describe("math", () => {
  it("typesets inline math once KaTeX loads, showing TeX until then, and leaves prices alone", async () => {
    const text = "Area is $\\pi r^2$ and hay runs $5 to $10.";
    expect(firstPaint(text).querySelector(".markdown-math")?.textContent).toBe("$\\pi r^2$");
    await render(text);
    await until(() => !!container.querySelector(".markdown-math math"));
    expect(container.querySelector(".markdown-math math annotation")?.textContent).toBe("\\pi r^2");
    expect(container.textContent).toContain("hay runs $5 to $10.");
    expect(container.querySelectorAll(".markdown-math")).toHaveLength(1);
  });

  it("keeps TeX that would make links or HTML inert", async () => {
    await render("$\\href{javascript:alert(1)}{x}$ and $\\htmlId{a}{b}$");
    await until(() => !!container.querySelector(".markdown-math math"));
    expect(container.querySelector("a")).toBeNull();
    expect(container.innerHTML).not.toMatch(/href=|id="a"/);
  });

  it("typesets a math fence as a figure with its TeX a click away", async () => {
    const fence = "```math\n\\frac{a}{b}\n```";
    expect(firstPaint(fence).querySelector("[aria-label='TeX source']")?.textContent).toBe(
      "\\frac{a}{b}",
    );
    await render(fence);
    await until(() => !!container.querySelector("[data-figure=math] math"));
    expect(container.querySelector("[data-figure=math] math")?.getAttribute("display")).toBe(
      "block",
    );
    await act(async () => button("Show TeX").click());
    expect(container.querySelector("[aria-label='TeX source']")?.textContent).toBe("\\frac{a}{b}");
    expect(container.querySelector("[data-figure=math] math")).toBeNull();
    await act(async () => button("Copy TeX").click());
    expect(writeText).toHaveBeenCalledWith("\\frac{a}{b}");
    await act(async () => button("Show formula").click());
    expect(container.querySelector("[data-figure=math] math")).not.toBeNull();
  });

  it("typesets a `$$` block the same way", async () => {
    await render("Before\n\n$$\nE = mc^2\n$$");
    await until(() => !!container.querySelector("[data-figure=math] math"));
    expect(container.querySelector("[data-figure=math] annotation")?.textContent).toBe("E = mc^2");
  });

  it("explains TeX it cannot read and keeps the TeX", async () => {
    await render("```latex\n\\frac{a\n```");
    await until(() => !!container.querySelector(".markdown-figure-error"));
    expect(container.querySelector(".markdown-figure-error")?.textContent).toMatch(
      /^Couldn't typeset this formula\. \S/,
    );
    expect(container.querySelector("[aria-label='TeX source']")?.textContent).toBe("\\frac{a");
    expect(() => button("Show TeX")).toThrow('a "Show TeX" button');
  });

  it("shows a `$$` block still streaming in as TeX, without an error", async () => {
    await stream("Intro\n\n$$\nx = \\frac{1}{");
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector("[aria-label='TeX source']")?.textContent).toBe(
      "x = \\frac{1}{",
    );
    expect(container.querySelector(".markdown-figure-error")).toBeNull();
    expect(container.querySelector("math")).toBeNull();
  });
});

describe("copying a table as HTML or an image", () => {
  const table = "| Gate | Battery |\n| --- | ---: |\n| a < b & west | 48% |";

  it("puts an HTML table and a Markdown fallback on the clipboard", async () => {
    await render(table);
    await act(async () => button("Copy as HTML").click());
    expect(written).toHaveLength(1);
    const item = written[0]!;
    expect(Object.keys(item).sort()).toEqual(["text/html", "text/plain"]);
    expect(item["text/html"]!.type).toBe("text/html");
    expect(item["text/html"]!.text).toContain("a &lt; b &amp; west");
    expect(item["text/html"]!.text).toMatch(/<th style="[^"]*text-align:right[^"]*">Battery<\/th>/);
    expect(item["text/plain"]!.text).toBe(
      "| Gate | Battery |\n| --- | --- |\n| a < b & west | 48% |",
    );
    expect(writeText).not.toHaveBeenCalled();
    expect(status()).toBe("Table copied as HTML.");
  });

  it("copies Markdown and says so where the browser can't copy HTML", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    await render(table);
    await act(async () => button("Copy as HTML").click());
    expect(writeText).toHaveBeenCalledWith(
      "| Gate | Battery |\n| --- | --- |\n| a < b & west | 48% |",
    );
    expect(status()).toBe("Table copied as Markdown. This browser can't copy HTML.");
  });

  it("says when the browser can't copy images, without copying anything", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    await render(table);
    await act(async () => button("Copy as image").click());
    expect(status()).toBe("This browser can't copy images. Copy as HTML or Markdown instead.");
    expect(writeText).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("draws the table and puts a PNG on the clipboard", async () => {
    const drawn: string[] = [];
    const target: Record<string | symbol, unknown> = {
      measureText: (text: string) => ({ width: text.length * 8 }),
      fillText: (text: string) => drawn.push(text),
    };
    const context = new Proxy(target, {
      get: (obj, key) => (key in obj ? obj[key] : () => {}),
    });
    let size = "";
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
      this: HTMLCanvasElement,
      done: BlobCallback,
    ) {
      size = `${this.width}x${this.height}`;
      done(new Blob(["png"], { type: "image/png" }));
    });
    await render(table);
    await act(async () => button("Copy as image").click());
    expect(Object.keys(written[0]!)).toEqual(["image/png"]);
    expect(written[0]!["image/png"]!.type).toBe("image/png");
    expect(drawn).toEqual(["Gate", "Battery", "a < b & west", "48%"]);
    // Twice the laid-out size, for crisp text.
    const layout = layoutTableImage(
      [
        ["Gate", "Battery"],
        ["a < b & west", "48%"],
      ],
      (text) => text.length * 8,
    );
    expect(size).toBe(`${layout.width * 2}x${layout.height * 2}`);
    expect(status()).toBe("Table copied as an image.");
  });

  it("says so when the canvas can't draw, and points to the other copies", async () => {
    await render(table);
    await act(async () => button("Copy as image").click());
    expect(status()).toBe(
      "This browser can't draw the table as an image. Copy as HTML or Markdown instead.",
    );
  });
});

describe("table export helpers", () => {
  const measure = (text: string) => text.length * 10;

  it.each([
    ["fits", "one two", 100, ["one two"]],
    ["wraps at spaces", "one two three", 80, ["one two", "three"]],
    ["breaks a word wider than the line", "abcdefghij", 40, ["abcd", "efgh", "ij"]],
    ["keeps an empty cell one line tall", "", 40, [""]],
  ])("wrapText %s", (_case, text, max, lines) => {
    expect(wrapText(text, max, measure)).toEqual(lines);
  });

  it("sizes columns to their widest cell within limits and rows to their tallest cell", () => {
    const { paddingX, paddingY, lineHeight, maxColumn, minColumn } = TABLE_IMAGE;
    const long = "word ".repeat(40).trim();
    const layout = layoutTableImage([["A", "Notes"], ["x", long], ["yy"]], measure);
    expect(layout.columns).toEqual([minColumn + paddingX * 2, maxColumn + paddingX * 2]);
    expect(layout.lines[2]).toEqual([["yy"], [""]]);
    const wrapped = layout.lines[1]![1]!.length;
    expect(wrapped).toBeGreaterThan(1);
    expect(layout.rowHeights).toEqual([
      lineHeight + paddingY * 2,
      wrapped * lineHeight + paddingY * 2,
      lineHeight + paddingY * 2,
    ]);
    expect(layout.width).toBe(layout.columns[0]! + layout.columns[1]! + 1);
  });

  it("builds an escaped, aligned HTML table padded to the widest row", () => {
    expect(tableToHtml([["a", 'b"<'], ["1"]], ["left", "center"])).toBe(
      '<table style="border-collapse:collapse"><thead><tr>' +
        '<th style="border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:left;background:#f3f4f6;font-weight:600">a</th>' +
        '<th style="border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:center;background:#f3f4f6;font-weight:600">b&quot;&lt;</th>' +
        "</tr></thead><tbody><tr>" +
        '<td style="border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:left">1</td>' +
        '<td style="border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:center"></td>' +
        "</tr></tbody></table>",
    );
    expect(tableToHtml([])).toBe("");
  });
});
