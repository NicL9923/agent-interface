import { expect } from "vitest";
import type { ContractDomain } from "../harness.js";
import { seedBotsAndMessages } from "../scenarios.js";

export const devicesAndComputerDomain: ContractDomain = {
  name: "push, direct routes, computer, and mac devices",
  options: { directRoutes: true },
  fixtures: [
    "push-config",
    "push-test",
    "native-routes",
    "computer",
    "computer-desktop",
    "computer-control",
    "computer-handoff",
    "mac-devices",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);

    await ctx.record("push-config", "GET", "/api/native/push/config");
    const regPush = await ctx.app.inject({
      method: "PUT",
      url: "/api/native/push/device",
      headers: { authorization: ctx.authorization },
      payload: {
        deviceId: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
        token: "cd".repeat(32),
      },
    });
    expect(regPush.statusCode, regPush.body).toBe(200);
    await ctx.record("push-test", "POST", "/api/native/push/test", { botId: "household" });

    // Listeners take any free port and make a new key each run, so both are normalized.
    await ctx.record("native-routes", "GET", "/api/native/routes");
    for (const route of (
      ctx.fixtures.get("native-routes")!.response as {
        routes: { url: string; certificateSha256: string }[];
      }
    ).routes) {
      route.url = route.url.replace(/:\d+$/, route.url.includes("127.0.0.1") ? ":3443" : ":3444");
      route.certificateSha256 = "q1Ue7mHzv1bS0n9yKXGJmWjv2sQxRZbL0dYc3Hc8V2E";
    }

    await ctx.record("computer", "GET", "/api/computer");
    // The terminal names this host's account and machine, which differ wherever the test runs.
    const computerResponse = ctx.fixtures.get("computer")!.response as {
      terminal: { target: string };
    };
    if (computerResponse.terminal.target) computerResponse.terminal.target = "normalized-target";
    await ctx.record("computer-desktop", "POST", "/api/computer/desktop", {
      viewerId: "viewer_contractFixture01",
    });
    await ctx.record("computer-control", "POST", "/api/computer/control", {
      action: "take",
      viewerId: "viewer_contractFixture01",
    });
    const computerControl = ctx.fixtures.get("computer-control")!.response as {
      terminal: { target: string };
    };
    if (computerControl.terminal.target) computerControl.terminal.target = "normalized-target";
    await ctx.record(
      "computer-handoff",
      "POST",
      "/api/bots/household/computer-handoffs/handoff-1",
      {
        decision: "decline",
        epoch: "epoch-1",
        sessionId: "household",
      },
    );

    const enrolledMac = ctx.store.macs.enroll("local-one", {
      name: "Household MacBook",
      model: "Mac16,7",
      osVersion: "27.0.1",
      appVersion: "0.9",
    });
    expect(enrolledMac).toBeDefined();
    ctx.store.macs.seen(enrolledMac!.device.id);
    await ctx.record("mac-devices", "GET", "/api/mac/devices");
    for (const device of (
      ctx.fixtures.get("mac-devices")!.response as {
        devices: { id: string; availableVersion?: string }[];
      }
    ).devices) {
      device.id = "mac_contractFixtureDevice";
      // The current version moves with every Mac release; the fixture pins the field, not it.
      expect(device.availableVersion).toBeDefined();
      device.availableVersion = "1.0";
    }
  },
};

export const tasksAndConfirmationsDomain: ContractDomain = {
  name: "tasks and confirmations",
  fixtures: [
    "task-follow-up",
    "tasks",
    "task-update",
    "task-resume",
    "task-create",
    "confirmations",
    "confirmation-decide",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);

    const seededTask = ctx.store.tasks.create({
      botId: "household",
      title: "Compare grocery prices",
      notes: "Check Market and Co-op weekly ads.",
      status: "ready_for_review",
      createdBy: "bot:household",
    });
    const reviewedTask = ctx.store.tasks.update(
      seededTask.id,
      { revision: seededTask.revision, summary: "Co-op is $14 cheaper this week." },
      { id: "bot:household", allowComplete: false },
    );
    const scheduled = await ctx.record<{ task: { revision: number } }>(
      "task-follow-up",
      "PATCH",
      `/api/tasks/${seededTask.id}`,
      {
        revision: reviewedTask.revision,
        followUpAt: "2026-10-02T14:30:00.000Z",
      },
    );
    await ctx.record("tasks", "GET", "/api/tasks");
    const completedTask = await ctx.record<{ task: { revision: number } }>(
      "task-update",
      "PATCH",
      `/api/tasks/${seededTask.id}`,
      {
        revision: scheduled.task.revision,
        status: "done",
      },
    );
    await ctx.record("task-resume", "PATCH", `/api/tasks/${seededTask.id}`, {
      revision: completedTask.task.revision,
      resume: true,
    });
    await ctx.record("task-create", "POST", "/api/tasks", {
      requestId: "00000000-0000-4000-8000-000000000099",
      botId: "household",
      title: "Inventory pantry",
    });

    const seededConfirmation = ctx.store.confirmations.createPending({
      botId: "household",
      kind: "send_email",
      title: "Send grocery order email",
      summary: "Send the weekly grocery list to Co-op pickup.",
      target: "orders@coop.example.test",
      fields: [
        { label: "To", value: "orders@coop.example.test" },
        { label: "Subject", value: "Weekly pickup order" },
      ],
    });
    await ctx.record(
      "confirmations",
      "GET",
      `/api/confirmations?confirmationId=${seededConfirmation.id}`,
    );
    await ctx.record(
      "confirmation-decide",
      "POST",
      `/api/bots/household/confirmations/${seededConfirmation.id}`,
      { decision: "approved", note: "Go ahead" },
    );
  },
};

export const listsAndRemindersDomain: ContractDomain = {
  name: "lists and reminders",
  fixtures: [
    "list-create",
    "list-add",
    "list-check",
    "lists",
    "list-remove",
    "list-items-restore",
    "list-clear",
    "list-delete",
    "list-restore",
    "reminder-create",
    "reminders",
    "reminder-snooze",
    "reminder-cancel",
    "reminder-restore",
    "reminder-done",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    const costco = await ctx.record<{ list: { id: string } }>("list-create", "POST", "/api/lists", {
      name: "Costco",
    });
    const listPath = `/api/lists/${costco.list.id}`;
    const added = await ctx.record<{ list: { items: { id: string }[] } }>(
      "list-add",
      "POST",
      `${listPath}/items`,
      {
        items: [
          { id: "0198d5a4-0000-4000-8000-000000000001", text: "Paper towels" },
          { id: "0198d5a4-0000-4000-8000-000000000002", text: "Coffee" },
          { id: "0198d5a4-0000-4000-8000-000000000003", text: "Batteries" },
        ],
      },
    );
    const [towels, coffee] = added.list.items;
    ctx.store.lists.setChecked(costco.list.id, coffee!.id, true, {
      userId: "local-two",
      botId: "household",
    });
    await ctx.record("list-check", "PATCH", `${listPath}/items/${towels!.id}`, { checked: true });
    await ctx.record("lists", "GET", "/api/lists");
    await ctx.record("list-remove", "DELETE", `${listPath}/items/${towels!.id}`);
    await ctx.record("list-items-restore", "POST", `${listPath}/items/restore`, {
      ids: [towels!.id],
    });
    await ctx.record("list-clear", "POST", `${listPath}/clear`);
    await ctx.record("list-delete", "DELETE", listPath);
    await ctx.record("list-restore", "POST", `${listPath}/restore`);

    const reminded = await ctx.record<{ reminder: { id: string } }>(
      "reminder-create",
      "POST",
      "/api/reminders",
      {
        text: "Move the sprinkler",
        at: "2026-10-02T17:00:00-05:00",
        recipientId: "local-one",
      },
    );
    const reminderPath = `/api/reminders/${reminded.reminder.id}`;
    ctx.store.reminders.create({
      recipientId: "local-two",
      creatorId: "local-one",
      text: "Bring in the mail",
      at: "2026-10-03T09:00:00-05:00",
    });
    await ctx.record("reminders", "GET", "/api/reminders");
    await ctx.record("reminder-snooze", "POST", `${reminderPath}/snooze`, {
      at: "2026-10-02T18:00:00-05:00",
    });
    await ctx.record("reminder-cancel", "POST", `${reminderPath}/cancel`);
    await ctx.record("reminder-restore", "POST", `${reminderPath}/restore`);
    await ctx.record("reminder-done", "POST", `${reminderPath}/done`);
  },
};
