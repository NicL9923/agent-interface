import { useState } from "react";
import { request } from "../client-api";
import { FallbackModels } from "../app/bot-settings/FallbackModels";
import { harnessLabel } from "../app/harness";
import { useAction } from "../app/use-action";
import type { Resource } from "../app/use-resource";
import {
  IMAGE_ROUTES,
  type HouseholdRouting,
  type ProviderAccountsOverview,
  type ProviderMethodInfo,
  type RoutingSettings,
} from "../shared/provider-accounts";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import { NativeSelect } from "./ui/native-select";

const imageLabels = {
  prefer_native: "Prefer native tools",
  native_only: "Native only",
  openai: "Prefer OpenAI API",
} satisfies Record<HouseholdRouting["images"], string>;

function ImageHelp({
  images,
  configured,
}: {
  images: HouseholdRouting["images"];
  configured: boolean;
}) {
  if (images === "native_only")
    return (
      <p className="muted">
        Only the harness can generate images. WildBots keeps its OpenAI image tool off.
      </p>
    );
  return (
    <div className="grid gap-1">
      <p className="muted">
        {images === "prefer_native"
          ? "Use native tools when supported. Otherwise, WildBots can use the separately billed OpenAI API."
          : "WildBots offers its separately billed OpenAI image tool even on harnesses with native tools."}
      </p>
      {!configured && (
        <p className="m-0 text-sm text-attention" role="status">
          No OpenAI API key is configured. Only native tools are available.
        </p>
      )}
    </div>
  );
}

interface Props {
  overview: Resource<ProviderAccountsOverview>;
  userId: string | undefined;
  onConnected: () => void;
  onChanged: (() => void) | undefined;
  disabled: boolean;
}

function Editor({
  overview,
  routing,
  userId,
  onConnected,
  onClose,
  onSaved,
}: Pick<Props, "overview" | "userId" | "onConnected"> & {
  routing: HouseholdRouting;
  onClose: () => void;
  onSaved: (next: HouseholdRouting) => void;
}) {
  const action = useAction();
  const [baseline] = useState(routing);
  const [fallbacks, setFallbacks] = useState(baseline.fallbacks);
  const [images, setImages] = useState(baseline.images);
  const body: Partial<RoutingSettings> = {};
  if (images !== baseline.images) body.images = images;
  if (JSON.stringify(fallbacks) !== JSON.stringify(baseline.fallbacks)) body.fallbacks = fallbacks;
  return (
    <Dialog
      className="settings-sheet"
      aria-labelledby="household-defaults-title"
      initialFocus="#fallback-models > summary"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!action.busy) onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <header className="sheet-header">
        <CloseButton
          label="Cancel household defaults"
          disabled={action.busy}
          className="sheet-close"
          onClick={onClose}
        />
        <h2 id="household-defaults-title">Household defaults</h2>
      </header>
      <div className="sheet-body">
        <p className="muted">
          Changes apply on the next turn. Assistants with their own fallback settings keep them.
        </p>
        <FallbackModels
          context={{ kind: "household", fallbacks, userId }}
          fallbackDefault={routing.serverDefault}
          overview={overview}
          disabled={action.busy}
          onChange={setFallbacks}
          onConnected={onConnected}
        />
        <label htmlFor="image-generation" className="grid min-w-0 gap-1 font-semibold">
          Image generation
          <NativeSelect
            id="image-generation"
            value={images}
            disabled={action.busy}
            onChange={(event) => setImages(event.target.value as HouseholdRouting["images"])}
          >
            {IMAGE_ROUTES.map((route) => (
              <option key={route} value={route}>
                {imageLabels[route]}
              </option>
            ))}
          </NativeSelect>
        </label>
        <ImageHelp images={images} configured={routing.openaiConfigured} />
        {action.error && <FormMessage tone="error">{action.error}</FormMessage>}
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button disabled={action.busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            className="primary"
            disabled={action.busy || overview.loading || !Object.keys(body).length}
            onClick={() =>
              void action.run(() => request("PATCH /provider-accounts/routing", { body }), {
                onSuccess: onSaved,
              })
            }
          >
            {action.busy ? "Saving…" : "Save defaults"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function HouseholdRoutingSettings({
  overview,
  userId,
  onConnected,
  onChanged,
  disabled,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const routing = overview.data?.canManageHousehold ? overview.data.routing : undefined;
  const first = routing?.fallbacks === null ? routing.serverDefault : routing?.fallbacks?.[0];
  const more = (routing?.fallbacks?.length ?? 0) - 1;
  return (
    <section className="grid min-w-0 gap-1.5" aria-label="Routing and billing">
      {routing && (
        <>
          <Button
            className="flex w-full min-w-0 items-center justify-between gap-3 rounded-xl border border-line bg-surface px-3.5 py-3 text-left"
            aria-label="Edit household defaults"
            aria-describedby="current-routing"
            disabled={disabled}
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
          >
            <span id="current-routing" className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
              <strong>Household defaults</strong>
              <span className="text-sm font-normal text-muted-text">
                Fallback · {first ? `${harnessLabel(first.harness)} · ${first.model}` : "Off"}
                {more > 0 && ` + ${more} more`}
              </span>
              <span className="text-sm font-normal text-muted-text">
                Images · {imageLabels[routing.images]}
              </span>
            </span>
            <Icon name="pencil" size={18} className="shrink-0 text-brand" />
          </Button>
          {saved && (
            <FormMessage tone="notice">Defaults saved. Changes apply on the next turn.</FormMessage>
          )}
          {editing && (
            <Editor
              routing={routing}
              overview={overview}
              userId={userId}
              onConnected={onConnected}
              onClose={() => setEditing(false)}
              onSaved={(next) => {
                overview.setData((current) => (current ? { ...current, routing: next } : current));
                setEditing(false);
                setSaved(true);
                onChanged?.();
              }}
            />
          )}
        </>
      )}
      <details className="group text-sm">
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 font-semibold [&::-webkit-details-marker]:hidden">
          <Icon
            name="chevron"
            size={16}
            className="shrink-0 text-muted-text group-open:rotate-90"
          />
          How usage is billed
        </summary>
        <div className="grid gap-2 text-muted-text [overflow-wrap:anywhere]">
          <span>
            Model turns, fallbacks and native media tools use the selected provider account. Its
            plan and usage limits apply.
          </span>
          <span>
            The WildBots image_generate tool uses the OpenAI API. Speech synthesis and transcription
            also use the OpenAI API. Live Talk uses OpenAI or xAI. These API calls are billed
            separately.
          </span>
          {routing && (
            <span>
              OpenAI API · {routing.openaiConfigured ? "Configured" : "No key"}
              <br />
              xAI API · {routing.xaiConfigured ? "Configured" : "No key"}
            </span>
          )}
        </div>
      </details>
    </section>
  );
}

export function HarnessCapabilities({
  capabilities: features,
}: {
  capabilities: ProviderMethodInfo["capabilities"];
}) {
  if (!features) return null;
  const controls = [
    features.mcp && "MCP tools",
    features.imageInput && "Image input",
    features.reasoning && "Reasoning",
    features.speed && "Speed",
    features.resume && "Resume",
    features.steering && "Steering",
  ].filter(Boolean);
  return (
    <div className="grid min-w-0 basis-full gap-1 text-sm [overflow-wrap:anywhere]">
      {controls.length > 0 && <span>{controls.join(" · ")}</span>}
      {features.nativeImages && (
        <span>
          Native images · <code>{features.nativeImages}</code>
        </span>
      )}
      {features.nativeVideo && (
        <span>
          Native video · <code>{features.nativeVideo}</code>
        </span>
      )}
      {!features.nativeImages && !features.nativeVideo && (
        <span className="text-muted-text">No native media tools listed</span>
      )}
    </div>
  );
}
