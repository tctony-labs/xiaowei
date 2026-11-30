import { type AgentAttachment, AgentAttachmentKind } from "proto-desktop-ts";
import { useEffect, useRef, useState } from "react";

interface AgentAttachmentPreviewProps {
  attachment: AgentAttachment;
  data?: Uint8Array;
  reference?: string;
  onRead?: (attachmentId: string) => Promise<Uint8Array>;
  onRemove?: () => void;
}

export function AgentAttachmentPreview({
  attachment,
  data,
  reference,
  onRead,
  onRemove,
}: AgentAttachmentPreviewProps) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const { attachmentId, kind, mimeType, name } = attachment;

  useEffect(() => {
    if (kind !== AgentAttachmentKind.IMAGE || (!data && !onRead)) return;
    let disposed = false;
    let objectUrl: string | undefined;
    let observer: IntersectionObserver | undefined;
    async function load() {
      try {
        const bytes = data ?? (await onRead?.(attachmentId));
        if (disposed || !bytes) return;
        objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
        setUrl(objectUrl);
      } catch {
        if (!disposed) setFailed(true);
      }
    }
    if (data || typeof IntersectionObserver === "undefined" || !root.current) {
      void load();
    } else {
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        void load();
      });
      observer.observe(root.current);
    }
    return () => {
      disposed = true;
      observer?.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachmentId, data, kind, mimeType, onRead]);

  return (
    <div
      ref={root}
      className={
        onRemove
          ? "flex h-9 max-w-56 shrink-0 items-center gap-2 rounded-md border border-line px-2"
          : "flex max-w-full flex-col items-end gap-1 rounded-lg bg-hover px-2 py-1"
      }
    >
      {url && !failed && (
        <img
          alt={name}
          src={url}
          onError={() => setFailed(true)}
          className={onRemove ? "size-6 rounded object-cover" : "max-h-52 max-w-full rounded"}
        />
      )}
      <span className="max-w-full min-w-0 truncate text-xs" title={name}>
        {reference ? `${reference} ${name}` : name}
      </span>
      {failed && !onRemove && <span className="text-xs text-muted">图片加载失败</span>}
      {onRemove && (
        <button
          type="button"
          aria-label={`移除附件 ${name}`}
          className="shrink-0 cursor-pointer rounded px-1 py-0.5 text-muted hover:bg-hover
            hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/60"
          onClick={onRemove}
        >
          <span aria-hidden="true">×</span>
        </button>
      )}
    </div>
  );
}
