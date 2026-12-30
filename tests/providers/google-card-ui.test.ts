// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleCard } from "../../src/components/GoogleCard";
import { api, write } from "../../src/client-api";
import type { GoogleServiceConnection, GoogleStatus } from "../../src/shared/google";
import { button, click, mountRoot, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

let root: Root;
let container: HTMLDivElement;
let status: GoogleStatus;
const service = (
  name: "calendar" | "gmail",
  extra: Partial<GoogleServiceConnection> = {},
): GoogleServiceConnection => ({
  service: name,
  name: name === "gmail" ? "Gmail" : "Google Calendar",
  access: "Reads only.",
  status: "not_connected",
  ...extra,
});
const setup = {
  redirectUri: "https://home.example/google/callback",
  steps: [
    {
      title: "Create the client",
      detail: "Add this address.",
      copy: { label: "Copy redirect address", text: "https://home.example/google/callback" },
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  status = {
    configured: true,
    hasPersonalAssistant: true,
    services: [service("calendar"), service("gmail")],
  };
  vi.mocked(api).mockImplementation(async () => status);
  ({ container, root } = mountRoot());
});
const render = () => act(async () => root.render(createElement(GoogleCard)));
const labelled = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

describe("the Connect Google card", () => {
  it("tells a member who can't set it up what to do, with no button to press", async () => {
    status = { ...status, configured: false };
    await render();
    expect(container.textContent).toContain("Ask your household administrator");
    expect(container.querySelector("button")).toBeNull();
  });

  it("gives an administrator the steps, the address to copy and a place for the client", async () => {
    status = { ...status, configured: false, setup };
    const copied = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText: copied } });
    vi.mocked(write).mockResolvedValue({
      ...status,
      configured: true,
      message: "Google is set up.",
    });
    await render();
    await click("Set up Google for the household");
    await click("Copy redirect address");
    expect(copied).toHaveBeenCalledWith("https://home.example/google/callback");
    const [clientId, secret] = container.querySelectorAll("input");
    expect(secret!.type).toBe("password");
    await typeInto(clientId!, "id.apps.googleusercontent.com");
    await typeInto(secret!, "secret-value");
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(write).toHaveBeenCalledWith(
      "/google/client",
      { clientId: "id.apps.googleusercontent.com", clientSecret: "secret-value" },
      "PUT",
    );
    expect(container.textContent).toContain("Google is set up.");
    expect(container.querySelector("input")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("sends this tab to Google for the service chosen", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    vi.mocked(write).mockResolvedValue({ url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" });
    await render();
    await act(async () => labelled("Connect Gmail").click());
    expect(write).toHaveBeenCalledWith("/google/gmail/connect", {});
    expect(assign).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?x=1");
    vi.unstubAllGlobals();
  });

  it("says who is connected, who must reconnect and why, and disconnects one service", async () => {
    status.services = [
      service("calendar", { status: "connected", account: "one@gmail.example" }),
      service("gmail", {
        status: "reconnect",
        account: "one@gmail.example",
        detail: "Google signed it out.",
      }),
    ];
    vi.mocked(write).mockResolvedValue({ ...status, message: "Gmail is disconnected." });
    await render();
    expect(container.textContent).toContain("Connected as one@gmail.example");
    expect(container.textContent).toContain("Needs reconnecting");
    expect(container.textContent).toContain("Google signed it out.");
    expect(labelled("Reconnect Gmail")).not.toBeNull();
    expect(labelled("Connect Google Calendar")).toBeNull();
    await act(async () => labelled("Disconnect Gmail").click());
    expect(write).toHaveBeenCalledWith("/google/gmail/disconnect", {});
    expect(container.textContent).toContain("Gmail is disconnected.");
  });

  it("asks before removing the setup, which disconnects everyone", async () => {
    status = { ...status, setup };
    vi.mocked(write).mockResolvedValue({ ...status, configured: false });
    await render();
    await click("Household Google setup");
    await click("Remove Google setup…");
    expect(write).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Everyone's Google connections are disconnected");
    await act(async () => button("Remove setup").click());
    expect(write).toHaveBeenCalledWith("/google/client", {}, "DELETE");
  });
});
