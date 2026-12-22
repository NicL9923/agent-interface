import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "../components/ui/button";
import { reportClientError } from "./error-reports";

/**
 * The last error boundary: a render failure anywhere else shows this instead of a blank page, and
 * is reported. Chat and group drafts are written to this device on every edit, so a reload keeps them.
 */
export class RootBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    reportClientError("render", error, info.componentStack ?? undefined);
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main
        className="welcome m-0 flex min-h-dvh w-full flex-col justify-center [padding:max(35px,env(safe-area-inset-top))_max(35px,env(safe-area-inset-right))_max(35px,env(safe-area-inset-bottom))_max(35px,env(safe-area-inset-left))] phone:[padding:max(28px,env(safe-area-inset-top))_max(28px,env(safe-area-inset-right))_max(28px,env(safe-area-inset-bottom))_max(28px,env(safe-area-inset-left))] [&>*]:mx-auto [&>*]:w-full [&>*]:max-w-[500px] [&_h1]:mt-8 [&_h1]:text-[2.625rem] [&_h1]:leading-[1.12] [&_h1]:tracking-[-1px] phone:[&_h1]:text-4xl [&_p]:text-[0.9375rem] [&_p]:text-muted-text"
        role="alert"
      >
        <p className="eyebrow">WildBots</p>
        <h1>Something went wrong</h1>
        <p>Reload to try again. Your message drafts are kept.</p>
        <Button className="primary" onClick={() => location.reload()}>
          Reload
        </Button>
      </main>
    );
  }
}
