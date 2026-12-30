/** Each person's own Google connection, and the one-time household setup for administrators. */
import { useEffect, useId, useRef, useState } from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { routeUrl } from "../shared/api";
import type { GoogleServiceConnection, GoogleSetup, GoogleStatus } from "../shared/google";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";

const serviceStatus = (item: GoogleServiceConnection) =>
  item.status === "connected"
    ? `Connected as ${item.account}`
    : item.status === "reconnect"
      ? `Needs reconnecting: ${item.account}`
      : "Not connected";

function SetupSteps({ setup }: { setup: GoogleSetup }) {
  const copy = useAction();
  return (
    <>
      {setup.redirectProblem && <FormMessage tone="error">{setup.redirectProblem}</FormMessage>}
      <ol className="list-decimal pl-5 [&>li]:mb-4">
        {setup.steps.map((step) => (
          <li key={step.title}>
            <strong>{step.title}</strong>
            <p className="muted">{step.detail}</p>
            {step.links && (
              <ul className="m-0 flex list-none flex-wrap gap-x-4 p-0">
                {step.links.map((link) => (
                  <li key={link.url}>
                    <a
                      className="inline-flex min-h-[44px] items-center gap-1 text-brand"
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {link.label} <Icon name="external" size={15} />
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {step.copy && (
              <>
                <code className="my-2 block whitespace-pre-wrap rounded-[10px] border border-line p-3 text-xs [overflow-wrap:anywhere]">
                  {step.copy.text}
                </code>
                <Button
                  type="button"
                  disabled={copy.busy}
                  onClick={() => {
                    const { text, label } = step.copy!;
                    void copy.run(() => navigator.clipboard.writeText(text), {
                      success: `${label}: copied.`,
                      onError: () => "Could not copy. Select the text and copy it instead.",
                    });
                  }}
                >
                  <Icon name="copy" size={16} /> {step.copy.label}
                </Button>
              </>
            )}
          </li>
        ))}
      </ol>
      {copy.notice && <FormMessage tone="notice">{copy.notice}</FormMessage>}
      {copy.error && <FormMessage tone="error">{copy.error}</FormMessage>}
    </>
  );
}

export function GoogleCard() {
  const clientIdFieldId = useId();
  const clientSecretFieldId = useId();
  const keepSetupButton = useRef<HTMLButtonElement>(null);
  const status = useResource<GoogleStatus>(routeUrl("GET /google", {}), {
    load: (_, signal) => request("GET /google", { signal }),
    wake: true,
  });
  const action = useAction();
  const [setupOpen, setSetupOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  useEffect(() => {
    if (removing) keepSetupButton.current?.focus();
  }, [removing]);
  const [client, setClient] = useState({ clientId: "", clientSecret: "" });
  const google = status.data;
  const { busy } = action;

  const change = (work: () => Promise<GoogleStatus>, done?: () => void) =>
    void action.run(async ({ current }) => {
      const next = await work();
      if (!current()) return;
      status.setData(next);
      action.setNotice(next.message ?? "");
      done?.();
    });
  const connect = (service: GoogleServiceConnection["service"]) =>
    void action.run(async ({ current }) => {
      const { url } = await request("POST /google/:service/connect", { params: { service } });
      // This tab goes to Google, so no pop-up blocker can swallow the sign-in.
      if (current()) window.location.assign(url);
    });

  return (
    <section
      className="google-card mb-6 rounded-[14px] bg-rail p-[18px] text-[0.8125rem] [overflow-wrap:anywhere] [&_button]:min-h-[44px] [&_input]:min-h-[44px]"
      aria-labelledby="google-card-title"
    >
      <h3 id="google-card-title">Connect Google</h3>
      <p className="muted">
        Let your personal assistants read your calendar and email. They can't send, change or delete
        anything there. Each person connects their own account, and shared assistants and group
        chats never see it.
      </p>
      {status.error && (
        <>
          <FormMessage tone="error">{status.error}</FormMessage>
          <Button onClick={() => void status.reload()}>Try again</Button>
        </>
      )}
      {!google && !status.error && (
        <p className="muted" role="status">
          Checking Google…
        </p>
      )}
      {google && !google.configured && !google.setup && (
        <p>
          Google isn't set up yet. Ask your household administrator to set it up here, in
          Integrations.
        </p>
      )}
      {google?.configured && (
        <>
          {!google.hasPersonalAssistant && (
            <p>Create a personal assistant to use what you connect here.</p>
          )}
          <ul className="m-0 list-none p-0">
            {google.services.map((item) => (
              <li
                key={item.service}
                className="flex flex-wrap items-center justify-between gap-3 border-t border-line py-3"
              >
                <div className="min-w-[min(12rem,100%)] flex-1">
                  <h4>{item.name}</h4>
                  <p className={item.status === "reconnect" ? "attention" : undefined}>
                    {serviceStatus(item)}
                  </p>
                  <p className="muted">{item.detail ?? item.access}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {item.status !== "connected" && (
                    <Button
                      className="primary"
                      disabled={busy}
                      aria-label={`${item.status === "reconnect" ? "Reconnect" : "Connect"} ${item.name}`}
                      onClick={() => connect(item.service)}
                    >
                      {item.status === "reconnect" ? "Reconnect" : "Connect"}
                    </Button>
                  )}
                  {item.status !== "not_connected" && (
                    <Button
                      disabled={busy}
                      aria-label={`Disconnect ${item.name}`}
                      onClick={() =>
                        change(() =>
                          request("POST /google/:service/disconnect", {
                            params: { service: item.service },
                          }),
                        )
                      }
                    >
                      Disconnect
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {action.notice && <FormMessage tone="notice">{action.notice}</FormMessage>}
      {action.error && <FormMessage tone="error">{action.error}</FormMessage>}
      {google?.setup && (
        <div className="border-t border-line pt-3">
          <Button aria-expanded={setupOpen} onClick={() => setSetupOpen(!setupOpen)}>
            {google.configured ? "Household Google setup" : "Set up Google for the household"}
          </Button>
          {setupOpen && (
            <div className="pt-3">
              {google.setup.clientId && (
                <p>
                  Current client ID: <code>{google.setup.clientId}</code>. Saving a different one
                  disconnects everyone.
                </p>
              )}
              <SetupSteps setup={google.setup} />
              <form
                className="grid max-w-[440px] gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  change(
                    () => request("PUT /google/client", { body: client }),
                    () => {
                      setClient({ clientId: "", clientSecret: "" });
                      setSetupOpen(false);
                    },
                  );
                }}
              >
                <label htmlFor={clientIdFieldId}>
                  Client ID
                  <Input
                    id={clientIdFieldId}
                    required
                    autoComplete="off"
                    spellCheck={false}
                    value={client.clientId}
                    onChange={(e) => setClient({ ...client, clientId: e.target.value })}
                  />
                </label>
                <label htmlFor={clientSecretFieldId}>
                  Client secret
                  <Input
                    id={clientSecretFieldId}
                    required
                    type="password"
                    autoComplete="off"
                    value={client.clientSecret}
                    onChange={(e) => setClient({ ...client, clientSecret: e.target.value })}
                  />
                </label>
                <Button type="submit" className="primary" disabled={busy}>
                  Save Google setup
                </Button>
              </form>
              {google.configured &&
                (removing ? (
                  <div className="pt-4">
                    <p id="google-remove-prompt">
                      Remove the Google setup? Everyone's Google connections are disconnected.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        className="danger"
                        aria-describedby="google-remove-prompt"
                        disabled={busy}
                        onClick={() =>
                          change(
                            () => request("DELETE /google/client"),
                            () => setRemoving(false),
                          )
                        }
                      >
                        Remove setup
                      </Button>
                      <Button
                        ref={keepSetupButton}
                        disabled={busy}
                        onClick={() => setRemoving(false)}
                      >
                        Keep it
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button className="mt-4" onClick={() => setRemoving(true)}>
                    Remove Google setup…
                  </Button>
                ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
