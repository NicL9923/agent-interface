import { Component, lazy, Suspense, useState } from "react";
import type { ReactNode } from "react";
import { useDelayedStatus } from "./use-delayed-status";

// Lazy screen chunk loaders.
export const loadBotSettings = () => import("../BotSettings");
export const loadRoutineResults = () => import("../components/RoutineResults");
export const loadUsagePanel = () => import("../components/UsagePanel");
export const loadIntegrationsDialog = () => import("../components/IntegrationsPanel");
export const loadComputerPanel = () => import("../components/ComputerPanel");
export const loadBotDetails = () => import("./BotDetails");
export const loadPreferencesDialog = () => import("./PreferencesDialog");
export const loadChatModelPicker = () => import("../components/ChatModelPicker");
export const loadDiscoveryPanel = () => import("../components/DiscoveryPanel");
export const loadGroupRoomView = () => import("../components/GroupChats");
export const loadGroupCreate = () => import("../components/GroupCreate");
export const loadTodayPanel = () => import("../components/TodayPanel");
export const loadOutputsPanel = () => import("../components/OutputsPanel");
export const loadListsPanel = () => import("../components/ListsPanel");
export const loadCommandPalette = () => import("./CommandPalette");
export const loadMainAssistantPicker = () => import("./MainAssistantPicker");
export const loadShortcutsDialog = () => import("./ShortcutsDialog");

// Screens most visits never open load on first use, so they stay out of the code every launch parses.
export const BotSettings = lazy(() =>
  loadBotSettings().then((module) => ({ default: module.BotSettings })),
);
export const RoutineResults = lazy(() =>
  loadRoutineResults().then((module) => ({ default: module.RoutineResults })),
);
export const UsagePanel = lazy(() =>
  loadUsagePanel().then((module) => ({ default: module.UsagePanel })),
);
export const IntegrationsDialog = lazy(() =>
  loadIntegrationsDialog().then((module) => ({ default: module.IntegrationsDialog })),
);
export const ComputerPanel = lazy(() =>
  loadComputerPanel().then((module) => ({ default: module.ComputerPanel })),
);
export const BotDetails = lazy(() =>
  loadBotDetails().then((module) => ({ default: module.BotDetails })),
);
export const PreferencesDialog = lazy(() =>
  loadPreferencesDialog().then((module) => ({ default: module.PreferencesDialog })),
);
export const ChatModelPicker = lazy(() =>
  loadChatModelPicker().then((module) => ({ default: module.ChatModelPicker })),
);
export const DiscoveryPanel = lazy(() =>
  loadDiscoveryPanel().then((module) => ({ default: module.DiscoveryPanel })),
);
export const GroupRoomView = lazy(() =>
  loadGroupRoomView().then((module) => ({ default: module.GroupRoomView })),
);
export const GroupCreate = lazy(() =>
  loadGroupCreate().then((module) => ({ default: module.GroupCreate })),
);
export const TodayPanel = lazy(() =>
  loadTodayPanel().then((module) => ({ default: module.TodayPanel })),
);
export const CommandPalette = lazy(() =>
  loadCommandPalette().then((module) => ({ default: module.CommandPalette })),
);
export const MainAssistantPicker = lazy(() =>
  loadMainAssistantPicker().then((module) => ({ default: module.MainAssistantPicker })),
);
export const ShortcutsDialog = lazy(() =>
  loadShortcutsDialog().then((module) => ({ default: module.ShortcutsDialog })),
);
export const OutputsPanel = lazy(() =>
  loadOutputsPanel().then((module) => ({ default: module.OutputsPanel })),
);
export const ListsPanel = lazy(() =>
  loadListsPanel().then((module) => ({ default: module.ListsPanel })),
);
export const BrainDumpDialog = lazy(() =>
  import("../components/BrainDumpDialog").then((module) => ({ default: module.BrainDumpDialog })),
);
export const ChannelCreateDialog = lazy(() =>
  import("../components/ChannelCreateDialog").then((module) => ({
    default: module.ChannelCreateDialog,
  })),
);
export const ProviderConnectDialog = lazy(() =>
  import("../components/ProviderConnectDialog").then((module) => ({
    default: module.ProviderConnectDialog,
  })),
);
export const ProviderAccountsPanel = lazy(() =>
  import("../components/ProviderAccountsPanel").then((module) => ({
    default: module.ProviderAccountsPanel,
  })),
);

export const SignedInDevicesPanel = lazy(() => import("../components/SignedInDevicesPanel"));

/** True once `active` has been, for panels that keep their state while closed but need not load until first use. */
export function useOnceActive(active: boolean) {
  const [seen, setSeen] = useState(active);
  if (active && !seen) setSeen(true);
  return seen || active;
}

// A screen that cannot load, offline or because a release replaced its file, must not take the whole app down.
class LoadFailure extends Component<
  { children: ReactNode; fallback?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed
      ? (this.props.fallback ?? (
          <div
            className="notice error panel-failure fixed bottom-[max(24px,env(safe-area-inset-bottom))] left-1/2 z-30 m-0 box-border max-w-[min(420px,calc(100vw-32px))] -translate-x-1/2 rounded-xl border border-line shadow-[0_6px_24px_#0002]"
            role="alert"
          >
            <span>
              This screen could not load. The app may have been updated, or the connection dropped.
              Reload to try again.
            </span>
            <button type="button" onClick={() => location.reload()}>
              Reload
            </button>
          </div>
        ))
      : this.props.children;
  }
}

function DelayedOpening({ fill = false }: { fill?: boolean }) {
  const shown = useDelayedStatus(true);
  const status = shown ? (
    <p
      className="panel-loading fixed bottom-[max(24px,env(safe-area-inset-bottom))] left-1/2 z-30 m-0 box-border max-w-[min(420px,calc(100vw-32px))] -translate-x-1/2 rounded-xl border border-line bg-raised px-3.5 py-2 text-xs text-muted-text shadow-[0_6px_24px_#0002] [animation:panel-loading-in_200ms_ease_250ms_backwards] motion-reduce:[animation-duration:1ms]"
      role="status"
    >
      Opening…
    </p>
  ) : null;
  // Main-pane lazy views sit inside `.conversation-panel` (`justify-content: flex-end`), so a
  // flex spacer holds the header at the top of the viewport while the chunk resolves.
  if (!fill) return status;
  return <div style={{ flex: 1, minHeight: 0 }}>{status}</div>;
}

/** Shows a quiet status while a lazy screen loads slowly, and a reload notice if it cannot. */
export function Loading({
  children,
  fill = false,
  loadingFallback,
  errorFallback,
}: {
  children: ReactNode;
  /** Reserves the main-pane flex body while suspended so `.chat-header` stays pinned at the top. */
  fill?: boolean;
  loadingFallback?: ReactNode;
  errorFallback?: ReactNode;
}) {
  return (
    <LoadFailure fallback={errorFallback}>
      <Suspense fallback={loadingFallback ?? <DelayedOpening fill={fill} />}>{children}</Suspense>
    </LoadFailure>
  );
}
