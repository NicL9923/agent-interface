/** Triggers a browser download of an `.ics` calendar file. */
export function downloadIcs(title: string, content: string, filename?: string) {
  const blob = new Blob([content], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download =
    filename ??
    `${
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 40) || "event"
    }.ics`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
