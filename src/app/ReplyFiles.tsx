import {
  fileKind,
  fileTypeNames,
  REPLY_CHIP_LIMIT,
  type Artifact,
  type FileKind,
} from "../shared/artifacts";
import { Icon, type IconName } from "../components/Icon";

const icons: Record<FileKind, IconName> = {
  image: "image",
  text: "file-text",
  document: "file",
  audio: "audio",
  video: "video",
  other: "file",
};

/**
 * The files a reply's turn produced, as chips under it. Each opens the Artifacts panel on that file;
 * past four, the last chip opens the whole list.
 */
export function ReplyFiles({
  artifacts,
  onOpen,
}: {
  artifacts: Artifact[];
  onOpen: (fileId?: string) => void;
}) {
  const shown = artifacts.slice(0, REPLY_CHIP_LIMIT),
    more = artifacts.length - shown.length;
  const replyFileClass =
    "reply-file inline-flex min-h-8 max-w-[min(100%,15rem)] cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface py-1 pr-[11px] pl-[9px] text-sm leading-[1.3] text-ink hover:border-brand hover:bg-[color-mix(in_srgb,var(--accent-soft)_50%,var(--surface))] hover:enabled:bg-accent-soft focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2 coarse:min-h-10 [&_.icon]:shrink-0 [&_.icon]:text-brand";
  return (
    <div
      className="reply-files mt-2.5 mb-0.5 flex flex-wrap gap-1.5"
      role="group"
      aria-label="Files from this reply"
    >
      {shown.map(({ file }) => {
        const kind = fileKind(file);
        return (
          <button
            key={file.id}
            type="button"
            className={replyFileClass}
            title={file.name}
            aria-label={`${file.name}, ${fileTypeNames[kind]}. Open in Artifacts`}
            onClick={() => onOpen(file.id)}
          >
            <Icon name={icons[kind]} size={16} />
            <span className="reply-file-name min-w-0 truncate">{file.name}</span>
          </button>
        );
      })}
      {more > 0 && (
        <button
          type="button"
          className={`${replyFileClass} reply-file-more px-[11px] text-muted-text`}
          aria-label={`${more} more ${more === 1 ? "file" : "files"}. Open Artifacts`}
          onClick={() => onOpen()}
        >
          +{more} more
        </button>
      )}
    </div>
  );
}
