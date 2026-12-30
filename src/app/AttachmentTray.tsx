import { Dialog } from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { useState } from "react";
import type { FileRef } from "../shared/types";
import { formatBytes, MAX_UPLOAD_BYTES } from "../shared/uploads";
import { Icon } from "../components/Icon";
import type { LocalUpload } from "./storage";
import { cn } from "../lib/utils";

const isUploadRetryableFailure = (item: LocalUpload) =>
  item.status === "failed" || (item.status === "uploaded" && item.attachState === "attach_failed");

type Preview = { name: string; url: string; size?: number | undefined };
const kindLabel = (name: string, mime: string) =>
  mime === "application/pdf"
    ? "PDF"
    : mime.startsWith("image/")
      ? "Image"
      : name.includes(".")
        ? name.split(".").pop()!.toUpperCase().slice(0, 4)
        : "Text";

// Uploaded attachments first, then files still on their way, in the order they were added.
export function AttachmentTray({
  attachments,
  uploads,
  previews,
  canOpen,
  onRemove,
  onCancel,
  onRetry,
}: {
  attachments: FileRef[];
  uploads: LocalUpload[];
  previews: Record<string, { url: string }>;
  canOpen: boolean;
  onRemove: (id: string) => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  const [opened, setPreview] = useState<Preview | null>(null);
  const urlOf = (file: FileRef) =>
    previews[file.id]?.url ??
    (canOpen ? file.url || `/api/files/${encodeURIComponent(file.id)}` : undefined);
  // A preview closes once its file leaves the tray, by removal or by sending. Its local image survives the upload finishing.
  const preview =
    opened &&
    [...attachments.map(urlOf), ...uploads.map((item) => item.preview)].includes(opened.url)
      ? opened
      : null;
  if (!attachments.length && !uploads.length) return null;
  const failed = uploads.filter(isUploadRetryableFailure);
  const busy = uploads.length - failed.length;
  return (
    <div className="attachment-tray mt-[-2px] mb-2.5">
      <ul
        className="attachment-list m-0 flex list-none flex-wrap gap-2.5 pt-1.5"
        aria-label="Attachments"
      >
        {attachments.map((file) => {
          const url = urlOf(file);
          return (
            <AttachmentChip
              key={file.id}
              name={file.name}
              mime={file.mime}
              url={url}
              meta={[
                kindLabel(file.name, file.mime),
                file.size !== undefined && formatBytes(file.size),
              ]
                .filter(Boolean)
                .join(" · ")}
              onOpen={
                url
                  ? () =>
                      file.mime.startsWith("image/")
                        ? setPreview({ name: file.name, url, size: file.size })
                        : window.open(url, "_blank", "noopener")
                  : undefined
              }
              onRemove={() => onRemove(file.id)}
              removeLabel={`Remove ${file.name}`}
            />
          );
        })}
        {uploads.map((item) => {
          const itemFailed = isUploadRetryableFailure(item);
          return (
            <AttachmentChip
              key={item.id}
              name={item.file.name}
              mime={item.file.type}
              url={item.preview}
              meta={
                item.status === "failed"
                  ? "Didn't upload"
                  : item.status === "uploaded" && item.attachState === "attach_failed"
                    ? "Didn't attach"
                    : item.status === "queued"
                      ? "Waiting…"
                      : item.status === "preparing"
                        ? "Preparing…"
                        : item.status === "processing" || item.status === "uploaded"
                          ? "Finishing…"
                          : `Uploading ${Math.round(item.progress * 100)}%`
              }
              upload={item}
              onOpen={
                item.preview
                  ? () =>
                      setPreview({ name: item.file.name, url: item.preview!, size: item.file.size })
                  : undefined
              }
              onRetry={itemFailed ? () => onRetry(item.id) : undefined}
              onRemove={() => onCancel(item.id)}
              removeLabel={
                itemFailed ? `Remove ${item.file.name}` : `Cancel uploading ${item.file.name}`
              }
            />
          );
        })}
      </ul>
      {failed.map((item) => (
        <p
          className="attachment-error mt-4 mb-0 flex items-start gap-1.5 text-xs leading-[1.45] text-danger [overflow-wrap:anywhere] [&_.icon]:mt-0.5 [&_.icon]:shrink-0 [&_strong]:font-semibold"
          role="alert"
          key={item.id}
        >
          <Icon name="alert" size={14} />
          <span>
            <strong>{item.file.name}</strong>{" "}
            {item.status === "uploaded" ? "couldn't attach to the draft." : "didn't upload."}{" "}
            {item.error} Retry or remove it to send.
          </span>
        </p>
      ))}
      <span className="sr-only" role="status">
        {busy ? `Uploading ${busy} ${busy === 1 ? "file" : "files"}` : ""}
      </span>
      {preview && <AttachmentPreview preview={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

function AttachmentChip({
  name,
  mime,
  url,
  meta,
  upload,
  onOpen,
  onRetry,
  onRemove,
  removeLabel,
}: {
  name: string;
  mime: string;
  url?: string | undefined;
  meta: string;
  upload?: LocalUpload | undefined;
  onOpen?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  onRemove: () => void;
  removeLabel: string;
}) {
  const image = mime.startsWith("image/") && !!url;
  const uploadFailed = upload ? isUploadRetryableFailure(upload) : false;
  const state = uploadFailed ? "failed" : (upload?.status ?? "ready");
  const inProgress =
    state === "queued" ||
    state === "preparing" ||
    state === "uploading" ||
    state === "processing" ||
    state === "uploaded";
  const thumbClass = cn(
    "attachment-thumb relative grid h-[58px] w-[58px] shrink-0 place-items-center overflow-hidden rounded-[11px] border-0 bg-rail p-0 text-muted-text focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2 phone:h-[52px] phone:w-[52px]",
    onOpen &&
      (image
        ? "cursor-zoom-in hover:enabled:bg-accent-soft"
        : "cursor-pointer hover:enabled:bg-accent-soft"),
  );
  const thumb = (
    <>
      {image ? (
        <img
          src={url}
          alt=""
          draggable={false}
          decoding="async"
          className={cn("block h-full w-full object-cover", inProgress && "saturate-60")}
        />
      ) : (
        <span className="attachment-badge grid justify-items-center gap-0.5">
          <Icon name="file" size={20} />
          <small className="text-[0.5625rem] font-semibold tracking-[0.04em]">
            {kindLabel(name, mime)}
          </small>
        </span>
      )}
      {upload && !uploadFailed && (
        <span
          className={cn(
            "attachment-progress absolute inset-0 grid place-items-center text-brand",
            image ? "bg-[color-mix(in_srgb,var(--surface)_62%,transparent)]" : "bg-rail",
          )}
          aria-hidden="true"
        >
          {upload.status === "processing" ||
          upload.status === "preparing" ||
          upload.status === "uploaded" ? (
            <Icon name="spinner" className="spin" size={22} />
          ) : (
            <svg viewBox="0 0 36 36" width={30} height={30}>
              <circle
                cx="18"
                cy="18"
                r="15"
                pathLength={100}
                className="track fill-none stroke-[color-mix(in_srgb,var(--accent)_22%,transparent)] [stroke-width:3.5]"
              />
              <circle
                cx="18"
                cy="18"
                r="15"
                pathLength={100}
                className="bar origin-center -rotate-90 fill-none stroke-current [stroke-linecap:round] [stroke-width:3.5] transition-[stroke-dasharray] duration-160 ease-linear motion-reduce:transition-none"
                strokeDasharray={`${Math.max(upload.progress * 100, 2)} 100`}
              />
            </svg>
          )}
        </span>
      )}
      {state === "failed" && (
        <span
          className={cn(
            "attachment-progress failed absolute inset-0 grid place-items-center text-danger",
            image ? "bg-[color-mix(in_srgb,var(--surface)_62%,transparent)]" : "bg-rail",
          )}
          aria-hidden="true"
        >
          <Icon name="alert" size={22} />
        </span>
      )}
    </>
  );
  return (
    <li
      className={cn(
        `attachment attachment-${state} relative flex min-w-0 max-w-full items-center gap-2.5 rounded-xl border border-line bg-surface motion-safe:animate-[attachment-in_180ms_ease-out]`,
        image ? "attachment-image" : "max-w-[min(250px,100%)] pr-3.5",
        state === "failed" && "border-[color-mix(in_srgb,var(--danger)_55%,var(--line))]",
        state === "failed" && !image && "max-w-[min(320px,100%)]",
      )}
      title={`${name}\n${meta}`}
    >
      {onOpen ? (
        <Button
          type="button"
          className={thumbClass}
          aria-label={`Preview ${name}`}
          onClick={onOpen}
        >
          {thumb}
        </Button>
      ) : (
        <span className={thumbClass}>{thumb}</span>
      )}
      {!image && (
        <span className="attachment-label grid min-w-0 gap-[3px] text-xs">
          <span className="truncate">{name}</span>
          <small
            className={cn(
              "whitespace-nowrap text-[0.6875rem] tabular-nums text-muted-text",
              state === "failed" && "text-danger",
            )}
          >
            {meta}
          </small>
        </span>
      )}
      {image && upload && (
        <span className="sr-only">
          {name}, {meta}
        </span>
      )}
      {onRetry && (
        <Button
          type="button"
          className={cn(
            "attachment-retry inline-flex shrink-0 items-center gap-1 rounded-lg px-[9px] py-[5px] text-[0.6875rem] phone:min-h-8",
            image &&
              "absolute bottom-[-12px] left-1/2 -translate-x-1/2 bg-raised px-2 py-[3px] hover:enabled:bg-accent-soft active:enabled:translate-y-px active:enabled:-translate-x-1/2",
          )}
          aria-label={`Retry uploading ${name}`}
          onClick={onRetry}
        >
          <Icon name="refresh" size={14} />
          Retry
        </Button>
      )}
      <Button
        type="button"
        className="attachment-remove absolute top-[-7px] right-[-7px] grid h-[22px] w-[22px] place-items-center rounded-full border-2 border-raised bg-ink p-0 text-surface shadow-[0_1px_4px_#0002] after:absolute after:inset-[-9px] after:content-[''] hover:enabled:bg-danger phone:h-6 phone:w-6"
        aria-label={removeLabel}
        onClick={onRemove}
      >
        <Icon name="close" size={12} />
      </Button>
    </li>
  );
}

function AttachmentPreview({ preview, onClose }: { preview: Preview; onClose: () => void }) {
  return (
    <Dialog
      className="attachment-preview max-h-[92dvh] max-w-[min(92vw,1100px)] overflow-hidden rounded-2xl border-0 bg-raised p-0 text-ink backdrop:bg-[#0b100dcc] open:flex open:flex-col"
      aria-label={`Preview of ${preview.name}`}
      onCancel={onClose}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <img
        src={preview.url}
        alt={preview.name}
        className="block max-h-[calc(92dvh-52px)] min-h-0 max-w-full bg-rail object-contain"
      />
      <footer className="flex items-center justify-between gap-3 py-2 pr-2 pl-4 text-[0.8125rem]">
        <span className="truncate">
          {preview.name}
          {preview.size !== undefined && (
            <small className="text-muted-text"> · {formatBytes(preview.size)}</small>
          )}
        </span>
        <Button
          type="button"
          className="icon-button border-0 p-2"
          aria-label="Close preview"
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </Button>
      </footer>
    </Dialog>
  );
}

// Covers the conversation while files are dragged over it, so it is obvious where to drop them.
export function DropOverlay({ botName, unavailable }: { botName: string; unavailable?: string }) {
  return (
    <div
      className={cn(
        "drop-overlay pointer-events-none absolute inset-2.5 z-30 grid place-items-center rounded-[22px] border-2 border-dashed border-brand bg-[color-mix(in_srgb,var(--surface)_84%,transparent)] backdrop-blur-[3px] motion-safe:animate-[attachment-fade_140ms_ease-out]",
        unavailable && "drop-unavailable border-muted-text",
      )}
      aria-hidden="true"
    >
      <div className="grid justify-items-center gap-2 rounded-[18px] bg-raised px-[34px] py-[26px] text-center shadow-[0_10px_34px_#1b251a1f]">
        <Icon
          name={unavailable ? "alert" : "attach"}
          size={28}
          className={unavailable ? "text-attention" : "text-brand"}
        />
        <strong className="text-base font-semibold">
          {unavailable ? "Attachments are unavailable" : `Drop to attach for ${botName}`}
        </strong>
        <span className="text-xs text-muted-text">
          {unavailable || `Images, PDFs, or text · up to ${formatBytes(MAX_UPLOAD_BYTES)} each`}
        </span>
      </div>
    </div>
  );
}
