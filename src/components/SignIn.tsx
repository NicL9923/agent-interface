import { useId, useRef, useState } from "react";
import { ApiError } from "../client-api";
import { signInWith } from "../app/account-change";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { Avatar } from "./Avatar";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/native-select";
import { SetupCommand } from "./ConnectionPanel";
import { useGoogleButton } from "./google-identity";
import { cn } from "../lib/utils";

export type AuthConfig = { localDevAuth: boolean; googleClientId?: string };

const trio = [
  { mode: "geometric", shape: "blob", color: "#1084FE", eyes: "oval", accessory: "none" },
  { mode: "geometric", shape: "sprout", color: "#1FBF68", eyes: "oval", accessory: "none" },
  { mode: "geometric", shape: "triangle", color: "#FF309B", eyes: "oval", accessory: "none" },
] as const;
/** A small household of assistants, so the first screen shows who is waiting. */
export function AvatarTrio() {
  return (
    <div
      className="avatar-trio mt-[26px] mb-1.5 flex items-end gap-1.5 [&>.avatar-wrap:nth-child(1)]:-rotate-6 [&>.avatar-wrap:nth-child(3)]:rotate-[5deg]"
      aria-hidden="true"
    >
      {/* Distinct names give each its own idle gesture timing. */}
      {trio.map((avatar, i) => (
        <Avatar
          key={avatar.shape}
          avatar={avatar}
          size={i === 1 ? 84 : 64}
          name={`Welcome ${i + 1}`}
        />
      ))}
    </div>
  );
}

/** A sign-in that succeeds starts the app again for the account, in this tab and every other (see account-change.ts). */
export function SignIn() {
  const [member, setMember] = useState("one");
  const memberSelectId = useId();
  const [attempt, setAttempt] = useState(0);
  const google = useRef<HTMLDivElement>(null);
  // Checked again while the page is shown, so finishing setup elsewhere shows up here.
  const auth = useResource<AuthConfig>("/auth/config", {
    deps: [attempt],
    pollMs: 8000,
    wake: true,
  });
  const { data: config, error: configError } = auth;
  const signing = useAction();
  const { busy } = signing;
  const signIn = (path: string, body: unknown) =>
    signing.run(() => signInWith(path, body), {
      // The general message reassures about a draft, and there is none here.
      onError: (cause) =>
        cause instanceof ApiError && cause.code === "CONNECTION_UNAVAILABLE"
          ? "Can't reach the app. Check your connection, then try again."
          : undefined,
    });
  const button = useGoogleButton(
    google,
    config?.googleClientId,
    attempt,
    (credential) => void signIn("/auth/google", { credential }),
  );
  const googleLoading = button.loading;
  const needsSetup = config && !config.googleClientId && !config.localDevAuth;
  const error = signing.error || button.error;
  return (
    <main
      className={cn(
        "welcome sign-in relative isolate m-0 flex min-h-dvh w-full max-w-none flex-col overflow-hidden [padding:max(24px,env(safe-area-inset-top))_max(24px,env(safe-area-inset-right))_max(32px,env(safe-area-inset-bottom))_max(24px,env(safe-area-inset-left))] before:pointer-events-none before:absolute before:top-[34%] before:left-1/2 before:-z-1 before:aspect-square before:w-[min(900px,160vw)] before:-translate-x-1/2 before:-translate-y-1/2 before:rounded-full before:bg-[radial-gradient(closest-side,color-mix(in_srgb,var(--accent-soft)_90%,transparent),transparent)] before:content-['']",
        needsSetup && "needs-setup",
      )}
    >
      <header className="sign-in-brand mx-auto flex w-full max-w-[1180px] items-center gap-2.5 text-[0.9375rem] font-[650] tracking-[-0.2px] text-ink">
        <span className="brand-mark h-7 w-7 rounded-[9px] text-[24px] leading-6" aria-hidden="true">
          w.
        </span>
        WildBots
      </header>
      {/* One centered column on every screen: who is waiting, then one way in. */}
      <div
        className={cn(
          "sign-in-content m-auto grid w-full max-w-[420px] gap-8 pt-10 pb-6 text-center phone:gap-7 phone:pt-6 [@media(max-height:640px)]:gap-[22px] [@media(max-height:640px)]:pt-5 [@media(max-height:640px)]:pb-3",
          needsSetup && "max-w-[560px]",
        )}
      >
        <div className="sign-in-intro min-w-0 [&_.avatar-trio]:m-0 [&_.avatar-trio]:mb-7 [&_.avatar-trio]:justify-center [&_.avatar-trio]:gap-3.5 phone:[&_.avatar-trio]:mb-[22px] [@media(max-height:640px)]:[&_.avatar-trio]:mb-4">
          <AvatarTrio />
          <h1 className="m-0 mb-3.5 [font-size:clamp(min(2.125rem,17vw),4vw,2.875rem)] leading-[1.08] [overflow-wrap:anywhere] tracking-[-1.2px] text-balance">
            {needsSetup ? "Let's get your household ready." : "Your assistants are waiting."}
          </h1>
          <p className="mx-auto my-0 max-w-[360px] text-base leading-[1.55] text-pretty">
            {needsSetup
              ? "Set up this installation once. Then everyone can sign in and return to the same conversations."
              : "Sign in to pick up your household conversations right where you left them."}
          </p>
        </div>
        <div
          className="sign-in-access grid min-w-0 gap-4 rounded-[22px] border border-line bg-raised p-6 text-left shadow-[0_1px_2px_#0000000d,0_18px_50px_-24px_#0003] phone:rounded-[20px] phone:p-5 [&_p]:m-0 [&_p]:leading-[1.55] [&_p]:[overflow-wrap:anywhere]"
          aria-busy={!config && !configError}
        >
          {!config && !configError && (
            <p className="sign-in-status text-center" role="status">
              Checking sign-in…
            </p>
          )}
          {needsSetup && (
            <div className="sign-in-setup m-0 grid gap-3 border-0 p-0 [&_.setup-command]:my-1 [&_.setup-command_code]:min-w-0 [&_.setup-command_code]:whitespace-normal [&_.setup-command_code]:[overflow-wrap:anywhere]">
              <h2 className="m-0 text-lg text-balance">Start on the computer running this app</h2>
              <p>Open the WildBots project folder and run the guided setup:</p>
              <SetupCommand />
              <p>
                It configures your WildBots server privately. Choose Google sign-in for the
                household, or local test accounts for development.
              </p>
              <p className="muted">
                After saving, restart the app server. This page checks again automatically.
              </p>
              <Button onClick={() => setAttempt((value) => value + 1)}>Check now</Button>
            </div>
          )}
          <div
            ref={google}
            className="google-sign-in flex min-h-[44px] max-w-full justify-center empty:hidden"
            aria-busy={googleLoading || busy}
          />
          {googleLoading && (
            <p className="sign-in-status text-center" role="status">
              Loading Google sign-in…
            </p>
          )}
          {busy && (
            <p className="sign-in-status text-center" role="status">
              Signing you in…
            </p>
          )}
          {config?.localDevAuth && (
            <form
              className="m-0 grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void signIn("/auth/local", { member });
              }}
            >
              <label
                htmlFor={memberSelectId}
                className="m-0 text-[0.8125rem] font-semibold text-muted-text"
              >
                Sign in as
                <NativeSelect
                  id={memberSelectId}
                  className="min-h-12 appearance-none rounded-xl border border-line bg-surface bg-[length:14px] bg-[position:right_14px_center] bg-no-repeat pr-10 pl-3.5 [font-size:max(16px,1rem)] font-medium text-ink"
                  style={{
                    backgroundImage:
                      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23697268' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E\")",
                  }}
                  value={member}
                  onChange={(event) => setMember(event.target.value)}
                >
                  <option value="one">Household member one</option>
                  <option value="two">Household member two</option>
                </NativeSelect>
              </label>
              <Button
                type="submit"
                className="primary min-h-12 w-full rounded-[14px] text-base font-semibold"
                disabled={busy}
              >
                Enter local workspace
              </Button>
              <p className="sign-in-note text-center text-xs text-muted-text">
                Local test accounts are turned on for this computer.
              </p>
            </form>
          )}
          {(error || configError) && (
            <div className="sign-in-error grid justify-items-center gap-2.5 text-center">
              <p className="!text-danger" role="alert">
                {error || configError}
              </p>
              <Button
                onClick={() => {
                  signing.setError("");
                  setAttempt((value) => value + 1);
                }}
              >
                Try again
              </Button>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
