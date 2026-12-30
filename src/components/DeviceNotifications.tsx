import { useId, useState } from "react";
import { request } from "../client-api";
import { cn } from "../lib/utils";
import type { useDeviceNotifications } from "./use-device-notifications";
import { Icon } from "./Icon";
import { FormMessage } from "./ui/form-message";

type Notifications = ReturnType<typeof useDeviceNotifications>;
export function NotificationSettings({
  notifications,
  title = "Notifications",
  testBotId,
}: {
  notifications: Notifications;
  title?: string;
  testBotId?: string;
}) {
  const descriptionId = useId();
  const titleId = `${descriptionId}-title`;
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  const [testError, setTestError] = useState("");
  const sendTest = async () => {
    if (!testBotId || testing) return;
    setTesting(true);
    setTestResult("");
    setTestError("");
    try {
      const result = await request("POST /push/test", { body: { botId: testBotId } });
      setTestResult(result.detail || "Test notification sent.");
    } catch (cause) {
      setTestError(cause instanceof Error ? cause.message : "Could not send test notification.");
    } finally {
      setTesting(false);
    }
  };
  return (
    <section
      className={cn(
        "notification-settings mt-[18px] min-w-0 border-t border-line pt-[18px] [&_button]:min-h-[44px] [&_p]:my-[7px] [&_p]:text-[0.8125rem] [&_p]:leading-normal [&_p]:[overflow-wrap:anywhere]",
        notifications.blocked && "is-blocked",
      )}
      aria-labelledby={titleId}
    >
      <div className="notification-settings-header flex flex-wrap items-center justify-between gap-3">
        <h3 id={titleId} className="m-0 text-[0.9375rem]">
          {title}
        </h3>
        <label
          className={cn(
            "notification-toggle m-0 flex min-h-[44px] cursor-pointer flex-row items-center gap-[9px]",
            notifications.blocked && "font-semibold text-attention",
          )}
        >
          <input
            type="checkbox"
            role="switch"
            aria-checked={notifications.enabled}
            aria-label="Notifications on this device"
            aria-describedby={descriptionId}
            className={cn(
              "relative m-0 h-[22px] w-9 shrink-0 cursor-pointer appearance-none rounded-full border border-muted-text bg-line p-0 before:absolute before:top-[3px] before:left-[3px] before:h-3.5 before:w-3.5 before:rounded-full before:bg-ink before:content-[''] checked:border-brand checked:bg-brand checked:before:translate-x-3.5 checked:before:bg-surface disabled:cursor-default disabled:opacity-65",
              notifications.blocked && "disabled:border-attention disabled:opacity-100",
            )}
            checked={notifications.enabled}
            disabled={
              notifications.checking ||
              notifications.busy ||
              (!notifications.enabled && !notifications.canEnable)
            }
            onChange={(event) => {
              if (event.target.checked) void notifications.enable();
              else void notifications.disable().catch(() => {});
            }}
          />
          <span>{notifications.blocked ? "Blocked" : notifications.enabled ? "On" : "Off"}</span>
        </label>
      </div>
      <p
        id={descriptionId}
        className={
          notifications.blocked
            ? "notification-attention flex items-start gap-2 text-attention [&_svg]:mt-0.5 [&_svg]:shrink-0"
            : "muted"
        }
      >
        {notifications.blocked && <Icon name="alert" size={16} />}
        {notifications.message}
      </p>
      {notifications.enabled && testBotId && (
        <div className="notification-test-row mt-2 grid justify-items-start gap-1.5">
          <button
            type="button"
            disabled={notifications.busy || testing}
            onClick={() => void sendTest()}
          >
            {testing ? "Sending test…" : "Send test notification"}
          </button>
          {testResult && <FormMessage tone="notice">{testResult}</FormMessage>}
          {testError && <FormMessage tone="error">{testError}</FormMessage>}
        </div>
      )}
      {notifications.busy && <p role="status">Updating notifications…</p>}
      {notifications.error && <FormMessage tone="error">{notifications.error}</FormMessage>}
      {notifications.error && (
        <button
          type="button"
          disabled={notifications.busy}
          onClick={() => void notifications.refresh()}
        >
          Retry checking notifications
        </button>
      )}
    </section>
  );
}
export function NotificationOnboarding({ notifications }: { notifications: Notifications }) {
  if (!notifications.prompt) return null;
  return (
    <section
      className="notification-onboarding flex shrink-0 items-center gap-[18px] border-b border-line bg-accent-soft px-6 py-4 max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2.5 max-[760px]:px-4 max-[760px]:py-3 [@media(max-height:500px)]:max-h-[35dvh] [@media(max-height:500px)]:overflow-y-auto [&_button]:min-h-[44px]"
      aria-labelledby="notification-onboarding-title"
    >
      <div className="min-w-0 flex-1">
        <h3 id="notification-onboarding-title" className="m-0 mb-1.5 text-[0.9375rem]">
          Enable notifications on this device?
        </h3>
        <p className="m-0 text-[0.8125rem] leading-normal [overflow-wrap:anywhere]">
          Get alerts for finished work and requests that need you.
        </p>
        {notifications.error && <FormMessage tone="error">{notifications.error}</FormMessage>}
      </div>
      <div className="actions m-0 shrink-0 max-[760px]:flex-wrap">
        <button
          type="button"
          className="primary"
          disabled={!notifications.canEnable || notifications.busy}
          onClick={() => void notifications.enable()}
        >
          {notifications.busy ? "Enabling…" : "Enable notifications"}
        </button>
        <button type="button" disabled={notifications.busy} onClick={notifications.dismissPrompt}>
          Not now
        </button>
      </div>
    </section>
  );
}
