// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionConfirmationCard } from "../src/components/ActionConfirmationCard";
import { Conversation } from "../src/app/Conversation";
import { AttentionCard } from "../src/app/AttentionCard";
import { GroupRoomView } from "../src/components/GroupChats";
import { GROUPS_EVENT } from "../src/app/use-session";
import { openManagedStream, request } from "../src/client-api";
import type { SavedConversation } from "../src/app/storage";
import type { ActionConfirmation } from "../src/shared/confirmations";
import {
  defaultPreferences,
  type AttentionRequest,
  type Bootstrap,
  type Bot,
} from "../src/shared/types";
import { button, mountRoot, stubMatchMedia, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) => ({
  ...(await original<typeof import("../src/client-api")>()),
  request: vi.fn(),
  openManagedStream: vi.fn(() => ({ close: vi.fn(), rebind: vi.fn() })),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(openManagedStream).mockImplementation(
    () =>
      ({
        close: vi.fn(),
        rebind: vi.fn(),
      }) as never,
  );
});

describe("ActionConfirmationCard concurrency and unmount guards", () => {
  const confirmation: ActionConfirmation = {
    id: "conf-1",
    botId: "ranch",
    botName: "Ranch",
    kind: "send_email",
    title: "Send email",
    summary: "Send update to team",
    target: "team@example.test",
    fields: [],
    status: "pending",
    createdAt: "2026-01-01T00:00:00Z",
    decidedBy: null,
    decisionNote: null,
    decidedAt: null,
  };

  it("words the approving button as the server asked", async () => {
    const ui = mountRoot();
    await ui.render(
      createElement(ActionConfirmationCard, {
        item: { ...confirmation, kind: "external_write", approveLabel: "Send it" },
      }),
    );
    const labels = [...ui.container.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(labels).toContain("Send it");
    expect(labels).not.toContain("Approve external action");
  });

  it("shows where the action goes and every field before asking, and sends nothing while disabled", async () => {
    const ui = mountRoot();
    const item = {
      ...confirmation,
      target: "vendor@example.test",
      fields: [
        { label: "Subject", value: "Invoice 14" },
        { label: "Cc", value: "books@example.test" },
      ],
    };
    await ui.render(createElement(ActionConfirmationCard, { item, disabled: true }));
    const facts = [...ui.container.querySelectorAll("dl > div")].map((row) => [
      row.querySelector("dt")?.textContent,
      row.querySelector("dd")?.textContent,
    ]);
    expect(facts).toEqual([
      ["Target", "vendor@example.test"],
      ["Subject", "Invoice 14"],
      ["Cc", "books@example.test"],
    ]);
    for (const name of ["Decline", "Approve email"])
      expect(button(name, ui.container).disabled, name).toBe(true);
    expect(ui.container.querySelector<HTMLTextAreaElement>("textarea")!.disabled).toBe(true);
    await act(async () => button("Approve email", ui.container).click());
    expect(request).not.toHaveBeenCalled();

    await ui.render(createElement(ActionConfirmationCard, { item }));
    for (const name of ["Decline", "Approve email"])
      expect(button(name, ui.container).disabled, name).toBe(false);
    expect(ui.container.querySelector<HTMLTextAreaElement>("textarea")!.disabled).toBe(false);
  });

  it("disables confirmation decisions in Conversation while the connection is lost", async () => {
    stubMatchMedia(false);
    const bot: Bot = {
      id: "ranch",
      name: "Ranch",
      shared: true,
      model: "m",
      activity: "idle",
    };
    const boot: Bootstrap = {
      user: { id: "one", name: "One", email: "one@example.test" },
      household: [],
      preferences: { ...defaultPreferences },
      bots: [bot],
      capabilities: {
        chat: { supported: true },
        steering: { supported: true },
        queueManagement: { supported: true },
        uploads: { supported: true },
        generatedFiles: { supported: true },
        botConfiguration: { supported: true },
        skills: { supported: true },
        routines: { supported: true },
        durableEvents: { supported: true },
        idempotency: { supported: true },
        imageGeneration: { supported: true },
        stop: { supported: true },
        avatarMetadata: { supported: true },
        liveVoice: { supported: true },
      },
      connection: { connected: true },
      csrfToken: "csrf",
    };
    const conv: SavedConversation = {
      botId: bot.id,
      sessionId: "s-1",
      messages: [],
      files: [],
      activity: { state: "idle" },
      draft: null,
      readPosition: null,
      confirmations: [confirmation],
    };
    const ui = mountRoot();
    const renderConversation = (connectionLost: boolean) =>
      ui.render(
        createElement(Conversation, {
          boot,
          selected: bot,
          botId: bot.id,
          conversation: conv,
          canonical: conv,
          ownRows: new Set<string>(),
          echo: null,
          state: "idle",
          showActivity: false,
          avatarState: "idle",
          connectionLost,
          connectionShown: connectionLost,
          offline: connectionLost,
          appUnavailable: false,
          checkingConnection: false,
          reconnect: vi.fn(async () => {}),
          error: "",
          setError: vi.fn(),
          notifications: {
            supported: false,
            permission: "default",
            subscribed: false,
            busy: false,
            error: "",
            notice: "",
            dismissed: true,
            enable: vi.fn(async () => {}),
            disable: vi.fn(async () => {}),
            dismiss: vi.fn(),
            test: vi.fn(async () => {}),
          } as never,
          scroll: { current: null },
          endSpace: { current: null },
          content: () => {},
          history: {
            complete: true,
            earlier: false,
            loading: false,
            failed: false,
            atLatest: true,
            atAttention: false,
            unseen: 0,
            loadEarlier: vi.fn(),
            jumpToLatest: vi.fn(),
            refresh: vi.fn(),
            openMessage: vi.fn(async () => true),
          } as never,
          reply: null,
          onScroll: vi.fn(),
          onCreate: vi.fn(),
          onDraft: vi.fn(() => 0),
          onRoutineResults: vi.fn(),
          onHideRoutineRuns: vi.fn(),
          startFormSend: vi.fn(),
          settleFormSend: vi.fn(),
        }),
      );

    await renderConversation(true);
    expect(button("Approve email", ui.container).disabled).toBe(true);
    await renderConversation(false);
    expect(button("Approve email", ui.container).disabled).toBe(false);
  });

  it("issues only one POST when both decision buttons fire in the same tick, and skips post-unmount callbacks", async () => {
    let resolvePost!: () => void;
    vi.mocked(request).mockImplementation((route) => {
      if (route === "POST /bots/:id/confirmations/:confirmationId") {
        return new Promise((resolve) => {
          resolvePost = () => resolve({} as never);
        }) as never;
      }
      throw new Error(`Unexpected request: ${String(route)}`);
    });

    const onDone = vi.fn();
    const ui = mountRoot();
    await ui.render(createElement(ActionConfirmationCard, { item: confirmation, onDone }));

    const decline = [...ui.container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Decline",
    )!;
    const approve = [...ui.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Approve email",
    )!;

    await act(async () => {
      approve.click();
      decline.click();
    });

    const posts = vi
      .mocked(request)
      .mock.calls.filter(([route]) => route === "POST /bots/:id/confirmations/:confirmationId");
    expect(posts).toHaveLength(1);
    expect(posts[0][1]?.body).toEqual({ decision: "approved" });

    // Unmount before resolution: no post-unmount state updates or onDone
    await act(async () => {
      ui.root.unmount();
    });
    await act(async () => {
      resolvePost();
    });
    expect(onDone).not.toHaveBeenCalled();
  });

  it("retains a refusal and reports failure on the card until a successful retry", async () => {
    vi.mocked(request)
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({} as never);
    const ui = mountRoot();
    await ui.render(createElement(ActionConfirmationCard, { item: confirmation }));
    const note = ui.container.querySelector("textarea")!;
    await typeInto(note, "Don't send this yet.\nWait for the quote.");
    const decline = [...ui.container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Decline",
    )!;
    await act(async () => decline.click());
    expect(ui.container.querySelector("article [role=alert]")?.textContent).toContain(
      "Connection lost",
    );
    expect(note.value).toBe("Don't send this yet.\nWait for the quote.");
    await act(async () => decline.click());
    expect(request).toHaveBeenCalledTimes(2);
    for (const [, options] of vi.mocked(request).mock.calls) {
      expect(options?.body).toEqual({ decision: "declined", note: note.value });
    }
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    expect(ui.container.querySelector("[role=status]")?.textContent).toContain("Declined");
  });

  it("resets inFlightRef when item.id changes so a new confirmation can be submitted", async () => {
    vi.mocked(request).mockResolvedValue({} as never);
    const ui = mountRoot();
    await ui.render(createElement(ActionConfirmationCard, { item: confirmation }));

    const approve1 = [...ui.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Approve email",
    )!;
    await act(async () => approve1.click());
    expect(vi.mocked(request)).toHaveBeenCalledTimes(1);

    // Mount a fresh confirmation with a new id on the same instance (resetting settled via fresh key or error)
    let resolveFail!: (err: Error) => void;
    vi.mocked(request).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          resolveFail = reject;
        }) as never,
    );
    const ui2 = mountRoot();
    await ui2.render(createElement(ActionConfirmationCard, { item: confirmation }));
    const approve2 = [...ui2.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Approve email",
    )!;
    await act(async () => approve2.click());
    // Switch item.id while request 1 is still in flight
    await ui2.render(
      createElement(ActionConfirmationCard, { item: { ...confirmation, id: "conf-2" } }),
    );
    await act(async () => resolveFail(new Error("late failure")));
    const approve3 = [...ui2.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Approve email",
    )!;
    await act(async () => approve3.click());
    expect(
      vi.mocked(request).mock.calls.filter(([route, opts]) => {
        const params = opts?.params as { confirmationId?: string } | undefined;
        return (
          route === "POST /bots/:id/confirmations/:confirmationId" &&
          params?.confirmationId === "conf-2"
        );
      }),
    ).toHaveLength(1);
  });
});

describe("AttentionCard concurrency and unmount guards", () => {
  const clarify: AttentionRequest = {
    id: "att-1",
    kind: "clarify",
    title: "Pick a time",
    detail: "Choose when to run.",
    questions: [{ id: "q1", prompt: "When?" }],
  };

  it("says each question once, keeping detail that adds something", async () => {
    const ui = mountRoot();
    const show = (detail: string) =>
      ui.render(
        createElement(AttentionCard, {
          request: {
            ...clarify,
            detail,
            questions: [
              { id: "q1", prompt: "Which beds?" },
              { id: "q2", prompt: "Order now or later?" },
            ],
          },
          botId: "ranch",
          report: vi.fn(),
        }),
      );
    const times = (text: string) => ui.container.textContent!.split(text).length - 1;
    // What the harness drivers send: the questions joined.
    await show("Which beds?\nOrder now or later?");
    expect([times("Which beds?"), times("Order now or later?")]).toEqual([1, 1]);
    await show("The seed catalog closes Friday.\nWhich beds?");
    expect(ui.container.textContent).toContain("The seed catalog closes Friday.");
  });

  it("issues only one POST on double submit in one tick and ignores late resolution after unmount", async () => {
    let resolvePost!: () => void;
    vi.mocked(request).mockImplementation((route) => {
      if (route === "POST /bots/:id/requests/:approvalId") {
        return new Promise((resolve) => {
          resolvePost = () => resolve({} as never);
        }) as never;
      }
      throw new Error(`Unexpected request: ${String(route)}`);
    });

    const onDone = vi.fn();
    const report = vi.fn();
    const ui = mountRoot();
    await ui.render(
      createElement(AttentionCard, {
        request: clarify,
        botId: "ranch",
        report,
        onDone,
      }),
    );

    const textarea = ui.container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "Tomorrow morning",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const form = ui.container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const posts = vi
      .mocked(request)
      .mock.calls.filter(([route]) => route === "POST /bots/:id/requests/:approvalId");
    expect(posts).toHaveLength(1);

    await act(async () => {
      ui.root.unmount();
    });
    await act(async () => {
      resolvePost();
    });
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("GroupRoomView stream effect live guard", () => {
  it("does not trigger a queued retry reload after unmount", async () => {
    let resolveReload!: (value: unknown) => void;
    let roomReads = 0;
    const roomState = {
      state: {
        room: {
          room_id: "room-1",
          title: "Barn Crew",
          members: [{ id: "ranch", handle: "ranch", name: "Ranch", kind: "bot" }],
          created_by: "one",
        },
        driver: { state: "idle" },
      },
      events: [],
      cursor: 1,
      has_more: false,
    };

    vi.mocked(request).mockImplementation((route) => {
      if (route === "GET /groups/:roomId/log") {
        roomReads++;
        if (roomReads === 1) return Promise.resolve(roomState) as never;
        return new Promise((resolve) => {
          resolveReload = resolve;
        }) as never;
      }
      return Promise.resolve({}) as never;
    });

    const boot = {
      user: { id: "one", name: "One", email: "one@example.test" },
      household: [],
      preferences: { theme: "system", presentation: "simple", startPage: "assistant" },
      bots: [{ id: "ranch", name: "Ranch", shared: true, model: "m", activity: "idle" }],
      capabilities: {
        uploads: { supported: false },
        generatedFiles: { supported: false },
      },
      connection: { connected: true },
      csrfToken: "csrf",
    } as unknown as Bootstrap;

    const ui = mountRoot();
    await ui.render(
      createElement(GroupRoomView, {
        roomId: "room-1",
        bootstrap: boot,
        canSend: true,
        onChanged: vi.fn(),
      }),
    );
    expect(roomReads).toBe(1);

    // First GROUPS_EVENT starts reload #2 (in flight); second GROUPS_EVENT sets `again = true`.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GROUPS_EVENT));
      window.dispatchEvent(new CustomEvent(GROUPS_EVENT));
    });
    expect(roomReads).toBe(2);

    // Unmount before reload #2 settles; finally MUST NOT fire reload #3.
    await act(async () => {
      ui.root.unmount();
    });
    await act(async () => {
      resolveReload(roomState);
    });
    expect(roomReads).toBe(2);
  });
});
