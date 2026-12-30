import type { FileRef, traceRoute } from "./trace.ts";

const fmt = (r: FileRef) =>
  r.detail ? `${r.file}:${r.line} (${r.detail})` : `${r.file}:${r.line}`;

export function formatTrace(r: ReturnType<typeof traceRoute>): string {
  const fmtC = (c: (typeof r.runtimeCandidates)[number]) =>
    `${c.symbol}${c.via === "handler" ? "" : ` [via ${c.via}]`} at ${c.callFile}:${c.callLine}${c.defs.length ? ` -> ${c.defs.map((d) => `${d.file}:${d.line}`).join(", ")}` : ""}`;
  const sections: [string, string[]][] = [
    [
      "Declaration",
      r.declaration
        ? [fmt(r.declaration)]
        : ["not declared in src/shared/api.ts (direct Fastify route)"],
    ],
    [
      "Fastify handler",
      r.handlers.flatMap((h) => [
        fmt(h.entry),
        ...(h.before ? [`  before: ${fmt(h.before)}`] : []),
        ...h.helpers.map((x) => `  helper: ${fmt(x)}`),
      ]),
    ],
    [
      "Access checks",
      [
        ...r.accessChecks.auth.map((x) => `auth: ${fmt(x)}`),
        ...r.accessChecks.botAccess.map((x) => `bot-access: ${fmt(x)}`),
        ...r.accessChecks.handlerChecks.map((x) => `handler: ${fmt(x)}`),
      ],
    ],
    [
      "Web",
      [
        ...r.web.calls.map((x) => `call: ${fmt(x)}`),
        ...r.web.pathRefs.map((x) => `path ref: ${fmt(x)}`),
        ...r.web.typeRefs.map((x) => `type ref: ${fmt(x)}`),
      ],
    ],
    [
      "Swift",
      [
        ...r.swift.calls.map((x) => `call: ${fmt(x)}`),
        ...r.swift.pathRefs.map((x) => `path ref: ${fmt(x)}`),
        ...r.swift.debugFixtures.map((x) => `debug fixture: ${fmt(x)}`),
      ],
    ],
    ["Runtime candidates (static handler scan)", r.runtimeCandidates.map(fmtC)],
    ["Persistence candidates (static handler scan)", r.persistenceCandidates.map(fmtC)],
    [
      "Fixtures",
      [
        ...(r.fixtures.manifestLine ? [`manifest: ${fmt(r.fixtures.manifestLine)}`] : []),
        ...(r.fixtures.primaryJson ? [`json: ${fmt(r.fixtures.primaryJson)}`] : []),
        ...(r.fixtures.swiftCheck ? [`swift check: ${fmt(r.fixtures.swiftCheck)}`] : []),
        ...r.fixtures.domainRefs.map((x) => `domain: ${fmt(x)}`),
        ...r.fixtures.extraFixtures.map((x) => `variant json: ${fmt(x)}`),
      ],
    ],
    [
      "Regression tests",
      [
        ...r.tests.exact.map(fmt),
        ...r.tests.pathOnly.map(fmt),
        ...r.tests.swiftTests.map((x) => `swift: ${fmt(x)}`),
      ],
    ],
  ];
  return [
    `Trace: ${r.route.key}`,
    ...(r.query !== r.route.key ? [`Query: ${r.query}`] : []),
    ...sections.flatMap(([t, ls]) => [
      "",
      t,
      ...(ls.length ? ls.map((l) => `  ${l}`) : ["  (none found)"]),
    ]),
  ].join("\n");
}
