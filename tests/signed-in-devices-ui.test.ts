// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../src/client-api";
import SignedInDevicesPanel from "../src/components/SignedInDevicesPanel";
import type { SignedInDevice } from "../src/shared/sessions";
import { button, click, mountRoot, stubNativeDialogs } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const laptop: SignedInDevice = {
  id: "a".repeat(32),
  name: "Chrome on Windows",
  kind: "web",
  current: true,
};
const phone: SignedInDevice = {
  id: "b".repeat(32),
  name: "WildBots on iPhone",
  kind: "ios",
  current: false,
};
let devices: SignedInDevice[];
let refuse: ApiError | undefined;
const sent: string[] = [];

beforeEach(() => {
  stubNativeDialogs();
  devices = [laptop, phone];
  refuse = undefined;
  sent.length = 0;
  vi.mocked(write).mockReset();
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation((async (path: string) => {
    if (path === "/auth/config") return { googleClientId: "", localDevAuth: false };
    if (path === "/sessions") return { sessions: devices };
    throw new Error(`Unexpected read ${path}`);
  }) as typeof api);
  vi.mocked(write).mockImplementation((async (path: string, _body: unknown, method?: string) => {
    sent.push(`${method ?? "POST"} ${path}`);
    if (refuse) throw refuse;
    devices = [laptop];
    return path.endsWith("sign-out-others") ? { signedOut: 1 } : { ok: true };
  }) as typeof write);
});

async function render() {
  const mount = mountRoot();
  await mount.render(createElement(SignedInDevicesPanel));
  return mount.container;
}
const dialog = (container: HTMLElement) => container.querySelector("dialog")!;

describe("signed-in devices", () => {
  it("names each device and offers no sign-out for this one", async () => {
    const container = await render();
    expect(container.textContent).toContain("Chrome on WindowsBrowserThis device");
    expect(container.textContent).toContain(
      "WildBots on iPhoneiPhone or iPad appNot used recently",
    );
    expect(container.querySelectorAll('[aria-label^="Sign out "]')).toHaveLength(1);
  });

  it("signs a device out only after the person agrees", async () => {
    const container = await render();
    await click("Sign out");
    expect(sent).toEqual([]);
    await click("Keep signed in", dialog(container));
    expect(dialog(container)).toBeNull();
    await click("Sign out");
    await click("Sign out", dialog(container));
    expect(sent).toEqual([`DELETE /sessions/${phone.id}`]);
    expect(container.textContent).toContain("Signed out WildBots on iPhone.");
    expect(container.textContent).not.toContain("iPhone or iPad app");
  });

  it("asks the person to confirm it's them when the server does, and changes nothing on cancel", async () => {
    refuse = new ApiError("Confirm it's you.", 401, "reauthentication_required");
    const container = await render();
    await click("Sign out everywhere else");
    await click("Sign out", dialog(container));
    expect(container.textContent).toContain("Confirm it's you");
    await click("Cancel", dialog(container));
    expect(dialog(container)).toBeNull();
    expect(sent).toEqual(["POST /sessions/sign-out-others"]);
    expect(button("Sign out")).toBeDefined();
  });

  it("says why signing out failed", async () => {
    refuse = new ApiError("That device is already signed out.", 404);
    const container = await render();
    await click("Sign out");
    await click("Sign out", dialog(container));
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "That device is already signed out.",
    );
  });
});
