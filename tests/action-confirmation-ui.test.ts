// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionConfirmationCard } from "../src/components/ActionConfirmationCard";
import { AttentionList } from "../src/app/AttentionList";
import { Conversation } from "../src/app/Conversation";
import { reviewFirstDecision } from "../src/app/StatusDock";
import { RECEIPT_MS } from "../src/app/waiting-input";
import { openManagedStream, request, write } from "../src/client-api";
import type { SavedConversation } from "../src/app/storage";
import type { ActionConfirmation } from "../src/shared/confirmations";
import type { Bot, Conversation as ConversationData } from "../src/shared/types";
import { button, mountRoot, stubMatchMedia, typeInto } from "./ui-harness";
import { conversationProps } from "./helpers/chat-props";

const clientApi = vi.hoisted(() => ({
  defaultRequest: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock("../src/client-api", async (original) => {
  const wired = (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  });
  clientApi.defaultRequest = wired.request as (...args: unknown[]) => unknown;
  return {
    ...wired,
    request: vi.fn((...args: unknown[]) =>
      wired.request(...(args as Parameters<typeof wired.request>)),
    ),
    openManagedStream: vi.fn(() => ({ close: vi.fn(), rebind: vi.fn() })),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(write).mockReset();
  vi.mocked(request).mockReset();
  vi.mocked(request).mockImplementation(
    (...args: unknown[]) => clientApi.defaultRequest!(...args) as never,
  );
  vi.mocked(openManagedStream).mockImplementation(
    () =>
      ({
        close: vi.fn(),
        rebind: vi.fn(),
      }) as never,
  );
  stubMatchMedia(false);
});

afterEach(() => {
  vi.advanceTimersByTime(RECEIPT_MS + 100);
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
        createElement(
          Conversation,
          conversationProps({
            selected: bot,
            conversation: conv,
            connectionLost,
            connectionShown: connectionLost,
            offline: connectionLost,
          }),
        ),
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

  it("accepts a decision on the next confirmation while the last one is still being sent", async () => {
    vi.mocked(request).mockResolvedValue({} as never);
    let resolveFail!: (err: Error) => void;
    vi.mocked(request).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          resolveFail = reject;
        }) as never,
    );
    const ui = mountRoot();
    await ui.render(createElement(ActionConfirmationCard, { item: confirmation }));
    await act(async () => button("Approve email", ui.container).click());
    // Switch item.id while request 1 is still in flight
    await ui.render(
      createElement(ActionConfirmationCard, { item: { ...confirmation, id: "conf-2" } }),
    );
    await act(async () => resolveFail(new Error("late failure")));
    await act(async () => button("Approve email", ui.container).click());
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

const sampleConfirmation: ActionConfirmation = {
  id: "conf-1",
  botId: "ranch",
  botName: "Ranch hand",
  kind: "send_email",
  title: "Send gate repair quote",
  summary: "Email contractor about replacing the north hinge.",
  target: "contractor@example.test",
  fields: [{ label: "Subject", value: "North gate hinge" }],
  status: "pending",
  decidedBy: null,
  decisionNote: null,
  createdAt: "2026-11-10T15:00:00Z",
  decidedAt: null,
};

describe("ActionConfirmationCard, StatusDock jump-to-card, and lingering settled receipt", () => {
  it("exposes data-attention-id for reviewFirstDecision, requires explicit approval, and leaves a settled receipt after refresh", async () => {
    vi.useFakeTimers();
    vi.mocked(write).mockResolvedValueOnce({ ok: true });
    const mount = mountRoot();
    const conversationWithConfirmation: ConversationData = {
      botId: "ranch",
      messages: [],
      files: [],
      activity: { state: "idle" },
      confirmations: [sampleConfirmation],
    };
    const onDone = vi.fn();
    await mount.render(
      createElement(
        "div",
        null,
        createElement(AttentionList, {
          conversation: conversationWithConfirmation,
          botId: "ranch",
          userId: "one",
          disconnected: false,
          report: vi.fn(),
        }),
        createElement(ActionConfirmationCard, {
          item: sampleConfirmation,
          onDone,
        }),
      ),
    );

    const card = mount.container.querySelector<HTMLElement>(".action-confirmation-card")!;
    expect(card.dataset.attentionId).toBe("conf-1");
    expect(card.dataset.attentionKind).toBe("confirmation");

    const scrollIntoView = vi.fn();
    card.scrollIntoView = scrollIntoView;
    expect(reviewFirstDecision(mount.container)).toBe(true);
    expect(scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(card);

    const noteInput = card.querySelector<HTMLTextAreaElement>("textarea, input")!;
    await typeInto(noteInput, "Looks good");
    for (const isComposing of [true, false]) {
      await act(async () => {
        noteInput.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            isComposing,
          }),
        );
        noteInput.blur();
      });
      expect(write).not.toHaveBeenCalled();
    }
    expect(noteInput).toBeInstanceOf(HTMLTextAreaElement);
    expect(noteInput.labels?.[0].textContent).toContain("Note");
    const approve = [...card.querySelectorAll("button")].find(
      (button) => button.textContent === "Approve email",
    )!;
    await act(async () => approve.click());
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith("/bots/ranch/confirmations/conf-1", {
      decision: "approved",
      note: "Looks good",
    });
    expect(onDone).toHaveBeenCalledOnce();
    // While still listed, no duplicate receipt appears in AttentionList.
    expect(mount.container.querySelector(".secure-receipt")).toBeNull();

    // After refresh clears confirmations, the compact lingering SettledReceipt stays visible briefly.
    const refreshed: ConversationData = { ...conversationWithConfirmation, confirmations: [] };
    await mount.render(
      createElement(AttentionList, {
        conversation: refreshed,
        botId: "ranch",
        userId: "one",
        disconnected: false,
        report: vi.fn(),
      }),
    );
    const receipt = mount.container.querySelector<HTMLElement>(".secure-receipt");
    expect(receipt).not.toBeNull();
    expect(receipt?.textContent).toContain("Approved: Send gate repair quote");

    await act(async () => vi.advanceTimersByTimeAsync(2600));
    expect(mount.container.querySelector(".secure-receipt")).toBeNull();
  });
});
