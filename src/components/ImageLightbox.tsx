import { useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "./ui/dialog";
import { Icon } from "./Icon";

export interface ImageLightboxProps {
  src: string;
  alt: string;
  fileName?: string;
  open: boolean;
  onClose: () => void;
}

/**
 * In-app image lightbox dialog with zoom toggle, download, and open-original actions.
 * Portaled to document.body so it can be opened from inside inline Markdown <p> elements without
 * invalid HTML nesting, while keeping keyboard focus management and Escape dismissal via <Dialog>.
 */
export function ImageLightbox({ src, alt, fileName, open, onClose }: ImageLightboxProps) {
  const [zoomed, setZoomed] = useState(false);
  const label = alt || fileName || "Image preview";

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <Dialog
      className="image-lightbox m-auto max-h-[calc(100dvh-32px)] w-[min(96vw,1080px)] max-w-none overflow-hidden rounded-[18px] border border-line bg-surface p-0 text-ink open:flex open:flex-col backdrop:bg-[#0b120e]/80 backdrop:backdrop-blur-[4px] phone:inset-0 phone:m-0 phone:h-dvh phone:max-h-dvh phone:w-full phone:rounded-none phone:border-0"
      aria-label={label}
      onCancel={onClose}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header className="image-lightbox-header flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3">
        <span className="min-w-0 truncate text-sm font-medium text-ink">{label}</span>
        <div className="image-lightbox-actions flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs text-ink hover:bg-accent-soft coarse:min-h-[44px]"
            aria-pressed={zoomed}
            onClick={() => setZoomed((value) => !value)}
          >
            {zoomed ? "Reset zoom" : "Zoom"}
          </button>
          <a
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs text-ink no-underline hover:bg-accent-soft coarse:min-h-[44px]"
            href={src}
            download={fileName || true}
          >
            <Icon name="download" size={15} />
            Download
          </a>
          <a
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs text-ink no-underline hover:bg-accent-soft coarse:min-h-[44px]"
            href={src}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Icon name="external" size={15} />
            Open original
          </a>
          <button
            type="button"
            className="inline-grid h-9 w-9 place-items-center rounded-lg border border-line bg-raised p-0 text-ink hover:bg-accent-soft coarse:h-[44px] coarse:w-[44px]"
            aria-label="Close image preview"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>
      <div
        className={`image-lightbox-stage flex min-h-0 flex-1 overflow-auto bg-rail p-4 ${zoomed ? "items-start justify-start" : "items-center justify-center"}`}
      >
        <button
          type="button"
          className={
            zoomed
              ? "block shrink-0 cursor-zoom-out border-0 bg-transparent p-0"
              : "cursor-zoom-in border-0 bg-transparent p-0"
          }
          style={zoomed ? { width: "175%" } : undefined}
          aria-label={zoomed ? `Zoom out ${alt}` : `Zoom in ${alt}`}
          aria-pressed={zoomed}
          onClick={() => setZoomed((value) => !value)}
        >
          <img
            src={src}
            alt={alt}
            className={
              zoomed
                ? "block h-auto w-full max-w-none rounded-lg"
                : "block max-h-[calc(100dvh-140px)] max-w-full rounded-lg object-contain"
            }
          />
        </button>
      </div>
    </Dialog>,
    document.body,
  );
}
