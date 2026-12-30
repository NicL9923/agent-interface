// @vitest-environment node
import { expect, it } from "vitest";
import { buildFillLoginExpression } from "../../src/server/harness/browser-eval.js";
import { chromeStarts, reportFromChrome } from "../helpers/real-chrome.js";

it.skipIf(!chromeStarts)(
  "keeps a filled password drawn as dots when the page shows the field as text",
  { timeout: 40_000 },
  async () => {
    const seen = JSON.parse(
      await reportFromChrome(
        (origin) => `<style>input { -webkit-text-security: none !important }</style>
        <form><input name="user"><input id="p" type="password"></form>
        <script>
          ${buildFillLoginExpression({ expectedOrigins: [origin], identifier: "alice", password: "made-up", submit: false })};
          const field = document.getElementById("p");
          field.type = "text";
          report(JSON.stringify({
            drawnAs: getComputedStyle(field).webkitTextSecurity,
            user: getComputedStyle(document.querySelector("[name=user]")).webkitTextSecurity,
            submits: new FormData(document.forms[0]).get("user") + field.value,
          }));
        </script>`,
      ),
    );
    expect(seen).toEqual({ drawnAs: "disc", user: "none", submits: "alicemade-up" });
  },
);
