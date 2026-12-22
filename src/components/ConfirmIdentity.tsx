import { useId, useInsertionEffect, useRef, useState } from "react";
import { ApiError, write } from "../client-api";
import type { AuthConfig } from "./SignIn";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { useGoogleButton } from "./google-identity";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

/** The server wants proof of who is using this session before it goes on. */
export const needsConfirmation = (cause: unknown) =>
  cause instanceof ApiError && cause.code === "reauthentication_required";

const failure = (cause: unknown, fallback: string) =>
  cause instanceof ApiError ? cause.message : fallback;

/** Signs the same person in again, which unlocks what needs it for two hours. */
export function ConfirmIdentity({
  detail,
  icon,
  titleId,
  onConfirmed,
}: {
  detail: string;
  icon: "terminal" | "check";
  titleId?: string;
  onConfirmed: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const auth = useResource<AuthConfig>("/auth/config", {
    deps: [attempt],
    errorMessage: (cause) => failure(cause, "Can't check sign-in options. Try again."),
  });
  const config = auth.data;
  // Local test accounts confirm as the signed-in member; the server checks it is the same one.
  const local = useResource<{ user: { id: string } }>(config?.localDevAuth ? "/bootstrap" : null);
  const member = local.data ? (/^local-(one|two)$/.exec(local.data.user.id)?.[1] ?? null) : null;
  const button = useRef<HTMLDivElement>(null);
  const confirmed = useRef(onConfirmed);
  useInsertionEffect(() => {
    confirmed.current = onConfirmed;
  });
  const confirming = useAction();
  const { busy } = confirming;
  const confirm = (body: { credential: string } | { member: string }) =>
    confirming.run(
      async ({ current }) => {
        await write("/auth/confirm", body);
        if (current()) confirmed.current();
      },
      {
        onError: (cause) =>
          failure(cause, "Couldn't confirm it's you. Check your connection and try again."),
      },
    );
  const google = useGoogleButton(
    button,
    config?.googleClientId,
    attempt,
    (credential) => void confirm({ credential }),
  );
  const googleLoading = google.loading;
  const error = auth.error || confirming.error || google.error;

  return (
    <div className="computer-unavailable computer-confirm m-auto flex max-w-[480px] flex-col items-center gap-3 px-6 py-9 text-center [overflow-wrap:anywhere] [&_h3]:m-0 [&_h3]:text-xl [&_h3]:font-semibold [&_p]:m-0 [&_p]:text-[0.8125rem] [&_p]:leading-[1.7] [&_p]:text-muted-text">
      <span className="computer-empty-icon mb-0 inline-grid h-[70px] w-[70px] place-items-center rounded-[20px] bg-accent-soft text-brand">
        <Icon name={icon} size={34} />
      </span>
      <h3 id={titleId}>Confirm it's you</h3>
      <p>{detail}</p>
      <div
        ref={button}
        className="computer-google min-h-0 max-w-full"
        aria-busy={googleLoading || busy}
      />
      {!config && !error && <p role="status">Checking sign-in…</p>}
      {googleLoading && <p role="status">Loading Google sign-in…</p>}
      {busy && <p role="status">Confirming…</p>}
      {member && (
        <Button className="primary" disabled={busy} onClick={() => void confirm({ member })}>
          Confirm local member {member}
        </Button>
      )}
      {error && (
        <div className="computer-confirm-error flex flex-col items-center gap-2.5 [&_p]:!text-attention">
          <p role="alert">{error}</p>
          <Button
            onClick={() => {
              confirming.setError("");
              setAttempt((value) => value + 1);
            }}
          >
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Runs work through a component's own action runner. If the server asks for a confirmation, a
 * dialog collects it and the same work runs again; cancelling leaves everything as it was.
 */
export function useConfirmedAction<Context>(
  run: (work: (context: Context) => Promise<unknown>) => unknown,
  detail: string,
) {
  const [pending, setPending] = useState<((context: Context) => Promise<unknown>) | null>(null);
  const titleId = useId();
  const perform = (work: (context: Context) => Promise<unknown>) =>
    run(async (context) => {
      try {
        await work(context);
      } catch (cause) {
        if (!needsConfirmation(cause)) throw cause;
        setPending(() => work);
      }
    });
  const prompt = pending && (
    <Dialog
      className="confirm-dialog max-h-[calc(100dvh-32px)] overflow-auto"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setPending(null);
      }}
      onClose={(event) => {
        event.stopPropagation();
        setPending(null);
      }}
    >
      <ConfirmIdentity
        detail={detail}
        icon="check"
        titleId={titleId}
        onConfirmed={() => {
          setPending(null);
          void perform(pending);
        }}
      />
      <div className="actions justify-center">
        <Button className="min-h-[44px]" onClick={() => setPending(null)}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
  return { perform, prompt };
}
