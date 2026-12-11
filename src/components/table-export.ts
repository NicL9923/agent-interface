/** A rendered table's cells, header row first, as the reader sees them. */
export function tableRows(table: HTMLTableElement): string[][] {
  return [...table.rows].map((row) =>
    [...row.cells].map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim()),
  );
}
/** Rows as a GitHub-flavored Markdown table. The first row is the header. */
export function tableToMarkdown(rows: string[][]) {
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, index) => (row[index] ?? "").replace(/\\/g, "\\\\").replace(/\|/g, "\\|")).join(" | ")} |`;
  return [
    line(rows[0]),
    `| ${Array(width).fill("---").join(" | ")} |`,
    ...rows.slice(1).map(line),
  ].join("\n");
}
/**
 * Rows as RFC 4180 CSV with CRLF line ends, quoting only cells that need it. A reply can repeat web
 * content, so a cell a spreadsheet would run as a formula gets a leading apostrophe; numbers stay numbers.
 */
export function tableToCsv(rows: string[][]) {
  const inert = (value: string) =>
    /^[=+@\t\r]/.test(value) || /^-(?![\d.,\s]*$)/.test(value) ? `'${value}` : value;
  const cell = (raw: string) => {
    const value = inert(raw);
    return /[",\r\n]/.test(value) || /^\s|\s$/.test(value)
      ? `"${value.replace(/"/g, '""')}"`
      : value;
  };
  return rows.map((row) => row.map(cell).join(",")).join("\r\n");
}

export type CellAlign = "left" | "center" | "right";
/** Each column's alignment, as the header cells of a rendered table set it. */
export function tableAlignments(table: HTMLTableElement): CellAlign[] {
  const header = table.rows[0];
  if (!header) return [];
  return [...header.cells].map((cell) => {
    const align = cell.style.textAlign;
    return align === "center" || align === "right" ? align : "left";
  });
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};
const escapeCell = (value: string) => value.replace(/[&<>"]/g, (c) => HTML_ESCAPES[c]);
/**
 * Rows as a self-styled HTML table, which documents, mail and spreadsheets paste as a real table.
 * Inline styles, because a paste target keeps no style sheet. The first row is the header.
 */
export function tableToHtml(rows: string[][], align: CellAlign[] = []) {
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const border = "border:1px solid #d0d7de;padding:6px 10px;vertical-align:top";
  const cells = (row: string[], tag: "th" | "td") =>
    Array.from({ length: width }, (_, index) => {
      const style = `${border};text-align:${align[index] ?? "left"}${tag === "th" ? ";background:#f3f4f6;font-weight:600" : ""}`;
      return `<${tag} style="${style}">${escapeCell(row[index] ?? "")}</${tag}>`;
    }).join("");
  const body = rows.slice(1).map((row) => `<tr>${cells(row, "td")}</tr>`);
  return `<table style="border-collapse:collapse"><thead><tr>${cells(rows[0], "th")}</tr></thead>${
    body.length ? `<tbody>${body.join("")}</tbody>` : ""
  }</table>`;
}

export interface TableImageLayout {
  width: number;
  height: number;
  columns: number[];
  rowHeights: number[];
  /** Each cell's wrapped lines, by row then column. */
  lines: string[][][];
}
export const TABLE_IMAGE = {
  paddingX: 12,
  paddingY: 8,
  lineHeight: 20,
  maxColumn: 320,
  minColumn: 36,
  font: '14px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  headerFont: '600 14px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
} as const;

/** Wraps `text` at spaces into lines no wider than `max`, breaking a word only when it alone is wider. */
export function wrapText(text: string, max: number, measure: (text: string) => number): string[] {
  if (!text) return [""];
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const candidate = line ? `${line} ${word}` : word;
    if (measure(candidate) <= max) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    let rest = word;
    while (measure(rest) > max && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && measure(rest.slice(0, cut)) > max) cut--;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  lines.push(line);
  return lines;
}

/**
 * Where each cell of a table image goes: columns fit their widest cell up to `maxColumn`, longer
 * cells wrap, and each row is as tall as its tallest cell. `measure` gives a string's drawn width.
 */
export function layoutTableImage(
  rows: string[][],
  measure: (text: string, header: boolean) => number,
): TableImageLayout {
  const { paddingX, paddingY, lineHeight, maxColumn, minColumn } = TABLE_IMAGE;
  const width = Math.max(0, ...rows.map((row) => row.length));
  const columns = Array.from({ length: width }, (_, column) =>
    Math.ceil(
      Math.min(
        maxColumn,
        Math.max(minColumn, ...rows.map((row, index) => measure(row[column] ?? "", index === 0))),
      ) +
        paddingX * 2,
    ),
  );
  const lines = rows.map((row, index) =>
    columns.map((columnWidth, column) =>
      wrapText(row[column] ?? "", columnWidth - paddingX * 2, (text) => measure(text, index === 0)),
    ),
  );
  const rowHeights = lines.map(
    (cells) => Math.max(1, ...cells.map((cell) => cell.length)) * lineHeight + paddingY * 2,
  );
  return {
    width: columns.reduce((sum, value) => sum + value, 0) + 1,
    height: rowHeights.reduce((sum, value) => sum + value, 0) + 1,
    columns,
    rowHeights,
    lines,
  };
}

/** The most pixels a canvas holds on every browser the app supports (iOS Safari's limit). */
const MAX_CANVAS_PIXELS = 16_777_216;
/**
 * Rows drawn as a PNG in a fixed light theme, since the image is pasted where the app's theme does
 * not follow it. Drawn at twice the CSS size for crisp text, less when that would pass the canvas limit.
 */
export async function tableToPng(rows: string[][], align: CellAlign[] = []): Promise<Blob> {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context || !rows.length) throw new Error("This browser can't draw the table as an image.");
  const measure = (text: string, header: boolean) => {
    context.font = header ? TABLE_IMAGE.headerFont : TABLE_IMAGE.font;
    return context.measureText(text).width;
  };
  const layout = layoutTableImage(rows, measure);
  const scale = Math.min(2, Math.sqrt(MAX_CANVAS_PIXELS / (layout.width * layout.height)));
  if (scale < 0.75) throw new Error("This table is too large to copy as an image.");
  canvas.width = Math.ceil(layout.width * scale);
  canvas.height = Math.ceil(layout.height * scale);
  context.scale(scale, scale);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, layout.width, layout.height);
  context.textBaseline = "middle";
  let y = 0.5;
  layout.lines.forEach((cells, rowIndex) => {
    const height = layout.rowHeights[rowIndex];
    let x = 0.5;
    if (rowIndex === 0) {
      context.fillStyle = "#f3f4f6";
      context.fillRect(x, y, layout.width - 1, height);
    }
    context.font = rowIndex === 0 ? TABLE_IMAGE.headerFont : TABLE_IMAGE.font;
    context.fillStyle = "#1f2328";
    cells.forEach((lines, column) => {
      const width = layout.columns[column];
      const side = align[column] ?? "left";
      context.textAlign = side;
      const textX =
        side === "center"
          ? x + width / 2
          : side === "right"
            ? x + width - TABLE_IMAGE.paddingX
            : x + TABLE_IMAGE.paddingX;
      lines.forEach((line, index) =>
        context.fillText(
          line,
          textX,
          y + TABLE_IMAGE.paddingY + TABLE_IMAGE.lineHeight * (index + 0.5),
        ),
      );
      x += width;
    });
    y += height;
  });
  context.strokeStyle = "#d0d7de";
  context.lineWidth = 1;
  context.beginPath();
  let lineY = 0.5;
  for (const height of [0, ...layout.rowHeights]) {
    lineY += height;
    context.moveTo(0.5, lineY);
    context.lineTo(layout.width - 0.5, lineY);
  }
  let lineX = 0.5;
  for (const width of [0, ...layout.columns]) {
    lineX += width;
    context.moveTo(lineX, 0.5);
    context.lineTo(lineX, layout.height - 0.5);
  }
  context.stroke();
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("The table image could not be made."))),
      "image/png",
    ),
  );
}
