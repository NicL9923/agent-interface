// @vitest-environment jsdom
/**
 * A seeded property test: random replies built from hostile pieces must render only allowlisted
 * markup through every path a reply takes (MessageMarkdown, StreamingMarkdown, and the bare HTML
 * renderer with TeX), whole and cut off mid-stream. The checker proves it catches each kind of break
 * first, and coverage counters prove the run reached math, highlighting, links, tables, task lists
 * and footnotes, so a pass is never vacuous. A bigger local run:
 * `MD_SEED=7 MD_CASES=20000 pnpm exec vitest run tests/markdown/markdown-fuzz.test.ts`.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it } from "vitest";
import {
  MessageMarkdown,
  StreamingMarkdown,
  loadCodeHighlighter,
  loadMath,
} from "../../src/components/MessageMarkdown";
import { parseMarkdown } from "../../src/components/markdown-parser";
import { blockHtml } from "../../src/components/markdown-render";
import { typeset } from "../../src/components/math-render";

const SEED = Number(process.env.MD_SEED ?? 20261210);
// Sized to add about two seconds to the suite.
const CASES = Number(process.env.MD_CASES ?? 400);

/** mulberry32: a small, fast, seeded generator, so any failure replays from its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOSTILE = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "<svg onload=alert(1)>",
  '"><img src=x onerror=alert(1)>',
  "'><b onmouseover=alert(1)>x</b>",
  "</code></pre><img src=x onerror=alert(1)>",
  '<a href="javascript:alert(1)">x</a>',
  "<!--",
  "-->",
  "<!-->",
  "<?x ?>",
  "<![CDATA[<img src=x onerror=alert(1)>]]>",
  "&lt;script&gt;",
  "&#60;img src=x onerror=alert(1)&#62;",
  "&#x3C;svg onload=alert(1)&#x3E;",
  "&amp;lt;b&amp;gt;",
  "\\<script>",
  "&quot;",
  "&#34;",
  "&#0;",
  "&#x110000;",
  "\u0000",
  "\u2028",
  "\t",
  "onmouseover=alert(1)",
  'style="x:expression(alert(1))"',
  "__proto__",
  "constructor",
  "$",
  "`",
  "*",
  "_",
  "~",
  "[",
  "]",
  "(",
  ")",
  "|",
  "\\|",
  "\\",
  "<",
  ">",
  '"',
  "'",
  "&",
  "</textarea><img src=x onerror=alert(1)>",
  "<style>*{display:none}</style>",
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  "plain words",
];
const URLS = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  " javascript:alert(1)",
  "java\tscript:alert(1)",
  "java%09script:alert(1)",
  "&#106;avascript:alert(1)",
  "&#x6A;avascript&#x3A;alert(1)",
  "javascript&#58;alert(1)",
  "javascript&colon;alert(1)",
  "jav&#x09;ascript:alert(1)",
  "jav&#10;ascript:alert(1)",
  "%6Aavascript:alert(1)",
  "\u0001javascript:alert(1)",
  "\\javascript:alert(1)",
  "java\\script:alert(1)",
  "javascript\\:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "DATA:text/html;base64,PHNjcmlwdD4=",
  "vbscript:msgbox(1)",
  "blob:https://a.example/x",
  "file:///etc/passwd",
  "//evil.example",
  "/\\evil.example",
  "\\\\evil.example",
  'https://ok.example/"onmouseover="alert(1)',
  "https://ok.example/<script>",
  "https://ok.example/'x",
  "/api/files/../../x",
  "/api/files/%2e%2e/x",
  "/api/files/a.png",
  '/api/files/a.png" onerror="alert(1)',
  '#"><img src=x>',
  '?x"y',
  "/?view=today",
  'mailto:a@b.example"onmouseover=x',
  'tel:1"x',
  "xmpp:x",
  "irc:x",
  "https:javascript:alert(1)",
  "http://a.example/(javascript:alert(1))",
  "",
];
const TEX = [
  "\\href{javascript:alert(1)}{x}",
  "\\url{javascript:alert(1)}",
  "\\htmlClass{x}{y}",
  "\\htmlId{x}{y}",
  "\\htmlStyle{color:red}{y}",
  "\\htmlData{onload=alert(1)}{y}",
  "\\includegraphics{https://evil.example/x.png}",
  "\\text{<img src=x onerror=alert(1)>}",
  '\\color{red" onmouseover="x}{y}',
  "\\textcolor{#fff;x}{y}",
  "\\mathrm{</math><img src=x onerror=1>}",
  "\\def\\a{\\a\\a}\\a",
  "\\operatorname{<script>}",
  "\\verb|<img src=x>|",
  '\\char"3C',
  "x^{<svg/onload=alert(1)>}",
  "\\frac{a}{b}",
  "\\begin{matrix}a&b\\\\c&d\\end{matrix}",
  "\\tag{<b>}",
  '\\label{"x}',
];

function generator(seed: number) {
  const r = rng(seed);
  const pick = <T>(list: T[]) => list[Math.floor(r() * list.length)];
  const h = () => {
    let out = "";
    for (let i = 0, n = 1 + Math.floor(r() * 3); i < n; i++) out += pick(HOSTILE);
    return out;
  };
  const u = () => pick(URLS);
  const t = () => pick(TEX)! + (r() < 0.3 ? pick(HOSTILE)! : "");
  const deep = (open: string, close = "") => {
    const n = 1 + Math.floor(r() * 150);
    return open.repeat(n) + h() + close.repeat(n);
  };
  const pieces: (() => string)[] = [
    () => `[${h()}](${u()})`,
    () => `[${h()}](${u()} "${h()}")`,
    () => `[${h()}](<${u()}> '${h()}')`,
    () => `![${h()}](${u()} (${h()}))`,
    () => `![${h()}](${u()})`,
    () => `<${u()}>`,
    () => `<${h()}@${h()}.example>`,
    () => `[${h()}][r]\n\n[r]: ${u()} "${h()}"`,
    () => `[r]\n\n[r]: <${u()}>`,
    () => `www.${h()}`,
    () => `https://${h()}`,
    () => `${h()}@${h()}.com`,
    () => "`" + h() + "`",
    () => "``" + h() + "``",
    () => "```" + `${h()} ${h()}\n${h()}\n` + "```",
    () =>
      "```" +
      pick(["js", "xml", "html", "markdown", "css", "bash", "__proto__", h()]) +
      `\n${h()}\n${h()}\n` +
      "```",
    () => `~~~${h()}\n${h()}`,
    () => `# ${h()}`,
    () => `###### ${h()} ##`,
    () => `${h()}\n===`,
    () => `> ${h()}\n> ${h()}`,
    () => `- [x] ${h()}\n- [ ] ${h()}`,
    () => `${Math.floor(r() * 1e9)}. ${h()}`,
    () => `| ${h()} | ${h()} |\n|:-|-:|\n| ${h()} | ${h()} |`,
    () => `| a | b |\n|:-:|---|\n| ${h()} \\| ${h()} | [${h()}](${u()}) |`,
    () => `${h()}[^${h()}]\n\n[^${h()}]: ${h()}`,
    () => `x[^a]\n\n[^a]: ${h()} [${h()}](${u()})`,
    () => `$${t()}$`,
    () => `$$${t()}$$`,
    () => `$$\n${t()}\n$$`,
    () => "```math\n" + t() + "\n```",
    () => `$${h()}$`,
    () => `*${h()}*`,
    () => `**${h()}**`,
    () => `~~${h()}~~`,
    () => `_${h()}_`,
    () => `\\${h()}`,
    () => `${h()}  \n${h()}`,
    () => `<div>\n${h()}\n</div>`,
    () => `<a href="${u()}">${h()}</a>`,
    () => `    ${h()}`,
    () => `- ${h()}\n  - ${h()}\n    > ${h()}`,
    // Nesting around the cap, where literal markers take over.
    () => deep(">") + " x",
    () => deep("- "),
    () => deep("> - "),
    () => deep("*a ", " a*"),
    () => deep("![", `](${u()})`),
    () => h(),
  ];
  return () => {
    let text = "";
    for (let i = 0, n = 1 + Math.floor(r() * 5); i < n; i++)
      text += (i ? pick(["\n\n", "\n", " ", ""]) : "") + pick(pieces)!();
    const cut = r() < 0.5 ? Math.floor(r() * text.length) : text.length; // a streaming prefix
    return { text, prefix: text.slice(0, cut) };
  };
}

const HTML_ELEMENTS = new Set(
  "div span p h1 h2 h3 h4 h5 h6 hr pre code em strong del a sup br blockquote ul ol li input table thead tbody tr th td section button svg path img".split(
    " ",
  ),
);
const FORBIDDEN_MATHML = new Set([
  "maction",
  "mglyph",
  "malignmark",
  "a",
  "img",
  "style",
  "script",
]);
const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);
const CLASS_OK =
  /^(?:message-markdown|reply-bubbles|reply-bubble|markdown-[a-z-]+|contains-task-list|task-list-item|hljs(?:-[a-z_-]+)?|is-[a-z]+|[a-z_]+_|katex(?:-[a-z]+)?|newline|mathnormal|mathrm|icon(?:-[a-z-]+)?|language-[a-z]+)$/;

/** Each way the rendered markup breaks out of the allowlist, as text; empty when it stays inside. */
function violations(host: Element): string[] {
  const found: string[] = [];
  for (const element of host.querySelectorAll("*")) {
    const name = element.localName,
      ns = element.namespaceURI;
    if (ns === "http://www.w3.org/1999/xhtml") {
      // The one disclosure is the table's own copy menu, which no reply text can put anywhere else.
      const tableMenu =
        (name === "details" || name === "summary") && !!element.closest(".markdown-table-actions");
      if (!HTML_ELEMENTS.has(name) && !tableMenu) found.push(`element <${name}>`);
      if (name === "input" && element.getAttribute("type") !== "checkbox")
        found.push("non-checkbox input");
      if (name === "img" && !(element.getAttribute("src") ?? "").startsWith("/api/files/"))
        found.push(`img src ${element.getAttribute("src")}`);
    } else if (ns === "http://www.w3.org/1998/Math/MathML") {
      if (FORBIDDEN_MATHML.has(name)) found.push(`mathml <${name}>`);
    } else if (ns === "http://www.w3.org/2000/svg") {
      if (!["svg", "path"].includes(name)) found.push(`svg <${name}>`);
    } else found.push(`namespace ${ns} <${name}>`);
    for (const attribute of element.attributes) {
      const key = attribute.name.toLowerCase();
      if (key.startsWith("on")) found.push(`handler ${key} on <${name}>`);
      if (
        [
          "src",
          "srcset",
          "srcdoc",
          "action",
          "formaction",
          "xlink:href",
          "background",
          "poster",
        ].includes(key) &&
        name !== "img"
      )
        found.push(`${key} on <${name}>`);
      if (key === "href") {
        if (name !== "a" || ns !== "http://www.w3.org/1999/xhtml") found.push(`href on <${name}>`);
        else {
          // ":" means the URL parser rejected it, and the link navigates nowhere.
          const protocol = (element as HTMLAnchorElement).protocol;
          const normalized = attribute.value
            // oxlint-disable-next-line no-control-regex -- browsers strip these from URLs
            .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "")
            .replace(/[\t\n\r]/g, "")
            .toLowerCase();
          if (/^(?:javascript|data|vbscript|blob|file):/.test(normalized))
            found.push(`href scheme (${attribute.value})`);
          if (protocol !== ":" && !SAFE_PROTOCOLS.has(protocol))
            found.push(`href protocol ${protocol} (${attribute.value})`);
        }
      }
      if (key === "style" && !/^text-align: ?(?:left|center|right);?$/.test(attribute.value))
        found.push(`style "${attribute.value}" on <${name}>`);
      if (key === "class")
        for (const value of attribute.value.split(/\s+/).filter(Boolean))
          if (!CLASS_OK.test(value)) found.push(`class ${value} on <${name}>`);
    }
  }
  return found;
}

const seen = { math: 0, hljs: 0, links: 0, tables: 0, checkboxes: 0, footnotes: 0 };
function check(label: string, html: string, input: string, failures: string[]) {
  const host = document.createElement("div");
  host.innerHTML = html;
  seen.math += host.querySelectorAll("math").length;
  seen.hljs += host.querySelectorAll("[class^=hljs-]").length;
  seen.links += host.querySelectorAll("a[href]").length;
  seen.tables += host.querySelectorAll("table").length;
  seen.checkboxes += host.querySelectorAll("input").length;
  seen.footnotes += host.querySelectorAll("sup").length;
  const found = violations(host);
  if (found.length) failures.push(`${label}: ${JSON.stringify(input)}\n  ${found.join("\n  ")}`);
}

beforeAll(async () => {
  await loadCodeHighlighter();
  await loadMath();
});

it("the checker rejects each kind of break it looks for", () => {
  const verdict = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return violations(host);
  };
  for (const bad of [
    "<img src=x onerror=alert(1)>",
    '<a href="javascript:alert(1)">x</a>',
    '<a href=" JaVa\tScript:alert(1)">x</a>',
    '<a href="data:text/html,x">x</a>',
    "<p onclick=x>y</p>",
    '<span style="position:fixed">x</span>',
    "<math><maction actiontype=statusline>x</maction></math>",
    "<svg><foreignObject></foreignObject></svg>",
    "<form action=/x></form>",
    "<input type=text>",
    '<span class="welcome">x</span>',
  ])
    expect(verdict(bad), bad).not.toEqual([]);
  expect(
    verdict('<p><a href="https://a.example" target="_blank" rel="noopener noreferrer">x</a></p>'),
  ).toEqual([]);
});

it(
  `${CASES} replies from seed ${SEED} render only allowlisted markup`,
  { timeout: 600_000 },
  () => {
    const next = generator(SEED);
    const failures: string[] = [];
    for (let i = 0; i < CASES && failures.length <= 40; i++) {
      const { text, prefix } = next();
      for (const input of prefix === text ? [text] : [text, prefix]) {
        check(
          "MessageMarkdown",
          renderToStaticMarkup(createElement(MessageMarkdown, { text: input })),
          input,
          failures,
        );
        check(
          "StreamingMarkdown",
          renderToStaticMarkup(
            createElement(StreamingMarkdown, { text: input, live: true, bubbles: true }),
          ),
          input,
          failures,
        );
        check(
          "blockHtml+tex",
          parseMarkdown(input)
            .map((block) => blockHtml(block, { tex: typeset, breaks: true }))
            .join("\n"),
          input,
          failures,
        );
      }
    }
    expect(failures).toEqual([]);
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
  },
);
