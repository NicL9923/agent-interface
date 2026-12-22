import { useCallback, useEffect, useState } from "react";
import { request } from "../client-api";
import { useAction, type ActionContext } from "../app/use-action";
import type { SignedInDevice } from "../shared/sessions";
import { formatWhen } from "../time";
import { useConfirmedAction } from "./ConfirmIdentity";
import { SettingsConfirmation } from "./SettingsConfirmation";
import { Button } from "./ui/button";

const kinds = { web: "Browser", ios: "iPhone or iPad app" } as const;

function lastUsed(device: SignedInDevice) {
  if (device.current) return "This device";
  return device.lastUsedAt
    ? `Last used ${formatWhen(device.lastUsedAt, { inline: true })}`
    : "Not used recently";
}

/** Mount per account so one member's devices never survive a switch. */
export default function SignedInDevicesPanel() {
  const [devices, setDevices] = useState<SignedInDevice[]>();
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    (signal?: AbortSignal) =>
      request("GET /sessions", { signal })
        .then((listed) => {
          if (signal?.aborted) return;
          setDevices(listed.sessions);
          setFailed(false);
        })
        .catch(() => {
          if (!signal?.aborted) setFailed(true);
        }),
    [],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  const [attempt, setAttempt] = useState<SignedInDevice | "others" | null>(null);
  const { busy, error, notice, run, setNotice } = useAction();
  const identity = useConfirmedAction<ActionContext>(
    run,
    "Signing out another device needs a fresh sign-in. This lasts 2 hours.",
  );
  const others = devices?.filter((device) => !device.current) ?? [];

  const signOut = (target: SignedInDevice | "others") => {
    setAttempt(null);
    void identity.perform(async ({ current }) => {
      if (target === "others") await request("POST /sessions/sign-out-others");
      else await request("DELETE /sessions/:id", { params: { id: target.id } });
      if (!current()) return;
      setNotice(target === "others" ? "Signed out everywhere else." : `Signed out ${target.name}.`);
      await load();
    });
  };

  return (
    <>
      {failed && (
        <div className="settings-footnote">
          <p role="alert">Couldn't load your devices. Check your connection and try again.</p>
          <Button className="min-h-[44px]" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      )}
      {!devices && !failed && (
        <p className="settings-footnote" role="status">
          Loading your devices…
        </p>
      )}
      {devices && (
        <div className="settings-group" role="group" aria-label="Signed-in devices">
          {devices.map((device) => (
            <div className="settings-row flex-wrap" key={device.id}>
              <span className="row-text">
                <span className="row-label">{device.name}</span>
                <small>{kinds[device.kind]}</small>
                <small>{lastUsed(device)}</small>
              </span>
              {!device.current && (
                <Button
                  type="button"
                  className="danger min-h-[44px]"
                  disabled={busy}
                  aria-label={`Sign out ${device.name}, ${lastUsed(device).toLowerCase()}`}
                  onClick={() => setAttempt(device)}
                >
                  Sign out
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="settings-group">
          <Button
            type="button"
            className="settings-row danger"
            disabled={busy}
            onClick={() => setAttempt("others")}
          >
            <span className="row-label">Sign out everywhere else</span>
          </Button>
        </div>
      )}
      {error && (
        <p className="settings-footnote" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="settings-footnote" role="status">
          {notice}
        </p>
      )}
      <p className="settings-footnote">
        If a phone or computer is lost, also sign it out of your Google account, so nobody can use
        it to sign in here again.
      </p>
      {attempt && (
        <SettingsConfirmation
          title={attempt === "others" ? "Sign out everywhere else?" : `Sign out ${attempt.name}?`}
          detail={
            attempt === "others"
              ? "Every other browser and app signed in as you is signed out and stops getting notifications. This device stays signed in."
              : "It is signed out at once and stops getting notifications."
          }
          confirmLabel="Sign out"
          cancelLabel="Keep signed in"
          danger
          busy={busy}
          fallbackFocus="#settings-title"
          onCancel={() => setAttempt(null)}
          onConfirm={() => signOut(attempt)}
        />
      )}
      {identity.prompt}
    </>
  );
}
