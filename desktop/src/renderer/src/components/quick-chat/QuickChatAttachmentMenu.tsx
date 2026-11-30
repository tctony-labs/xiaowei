import { useEffect, useRef, useState } from "react";

interface QuickChatAttachmentMenuProps {
  disabled?: boolean;
  onSelect: (files: File[], kind: "image" | "file") => void;
}

export function QuickChatAttachmentMenu({ disabled, onSelect }: QuickChatAttachmentMenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const firstOption = useRef<HTMLButtonElement>(null);
  const image = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const showMenu = open && !disabled;

  useEffect(() => {
    if (!showMenu) return;
    firstOption.current?.focus();
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [showMenu]);

  function choose(kind: "image" | "file") {
    setOpen(false);
    (kind === "image" ? image : file).current?.click();
  }

  function selected(input: HTMLInputElement, kind: "image" | "file") {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) onSelect(files, kind);
  }

  return (
    <div
      ref={root}
      className="relative mr-0.5 shrink-0"
      data-quick-chat-keyboard-layer={showMenu ? "true" : undefined}
    >
      <button
        ref={trigger}
        type="button"
        aria-label="添加附件"
        aria-expanded={showMenu}
        disabled={disabled}
        onClick={() => setOpen(!showMenu)}
        className="flex h-8 w-7 cursor-pointer items-center justify-center rounded-lg
          text-muted hover:bg-hover hover:text-ink focus-visible:ring-2
          focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {/* Adjacent strokes apply the translucent color once at the center. */}
        <span aria-hidden="true" className="flex size-3 items-center">
          <span className="h-0.5 flex-1 rounded-l-full bg-current" />
          <span className="h-full w-0.5 rounded-full bg-current" />
          <span className="h-0.5 flex-1 rounded-r-full bg-current" />
        </span>
      </button>
      {showMenu && (
        <div
          className="absolute bottom-full left-1/2 z-20 mb-2 w-28 rounded-lg border border-line
            bg-surface p-1 text-sm text-ink shadow-lg"
        >
          <button
            ref={firstOption}
            type="button"
            className="w-full cursor-pointer rounded px-3 py-1.5 text-left hover:bg-hover
              focus-visible:bg-hover"
            onClick={() => choose("image")}
          >
            图片
          </button>
          <button
            type="button"
            className="w-full cursor-pointer rounded px-3 py-1.5 text-left hover:bg-hover
              focus-visible:bg-hover"
            onClick={() => choose("file")}
          >
            文件
          </button>
        </div>
      )}
      <input
        ref={image}
        type="file"
        aria-label="选择图片"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => selected(event.currentTarget, "image")}
      />
      <input
        ref={file}
        type="file"
        aria-label="选择文件"
        multiple
        hidden
        onChange={(event) => selected(event.currentTarget, "file")}
      />
    </div>
  );
}
