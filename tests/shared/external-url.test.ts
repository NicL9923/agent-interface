import { describe, expect, it } from "vitest";
import { safeExternalUrl } from "../../src/lib/external-url";

describe("safeExternalUrl", () => {
  it.each([
    ["https://example.com/auth?state=1", "https://example.com/auth?state=1"],
    [
      "https://accounts.google.com/o/oauth2/v2/auth",
      "https://accounts.google.com/o/oauth2/v2/auth",
    ],
    ["http://localhost:3000/callback", "http://localhost:3000/callback"],
    ["http://localhost/callback", "http://localhost/callback"],
    ["http://127.0.0.1:8080/oauth?code=1", "http://127.0.0.1:8080/oauth?code=1"],
  ])("allows %s", (input, expected) => {
    expect(safeExternalUrl(input)).toBe(expected);
  });

  it.each([
    [undefined],
    [""],
    ["not-a-url"],
    ["/relative/path"],
    ["//example.com/auth"],
    ["http://example.com/auth"],
    ["http://127.0.0.2/callback"],
    ["http://localhost.evil.com/callback"],
    ["http://[::1]:3000/callback"],
    ["javascript:alert(1)"],
    ["data:text/html,<script>alert(1)</script>"],
    ["file:///etc/passwd"],
    ["ftp://example.com/file"],
  ])("refuses %s", (input) => {
    expect(safeExternalUrl(input)).toBeUndefined();
  });
});
