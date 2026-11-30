import { history, redo, undo } from "prosemirror-history";
import { type Node as EditorNode, Fragment, Schema, Slice } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import "prosemirror-view/style/prosemirror.css";
import {
  type ComponentProps,
  type Ref,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import { type DraftAttachment, imageReferenceRanges } from "../agent-chat/attachments";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph" },
    paragraph: {
      content: "inline*",
      whitespace: "pre",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    text: { group: "inline" },
    line_break: {
      group: "inline",
      inline: true,
      selectable: false,
      leafText: () => "\n",
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
    image_reference: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: false,
      attrs: { attachmentId: {}, reference: {} },
      leafText: (node) => node.attrs.reference,
      parseDOM: [
        {
          tag: "span[data-image-reference]",
          getAttrs: (element) => ({
            attachmentId: element.dataset.attachmentId,
            reference: element.dataset.imageReference,
          }),
        },
      ],
      toDOM: (node) => [
        "span",
        {
          class: "quick-chat-image-reference",
          contenteditable: "false",
          "data-attachment-id": node.attrs.attachmentId,
          "data-image-reference": node.attrs.reference,
        },
        node.attrs.reference,
      ],
    },
  },
});

function textNodes(text: string) {
  const nodes: EditorNode[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (index > 0) nodes.push(schema.nodes.line_break.create());
    if (line) nodes.push(schema.text(line));
  }
  return nodes;
}

function draftDocument(draft: string, attachments: DraftAttachment[]) {
  const nodes: EditorNode[] = [];
  let start = 0;
  for (const range of imageReferenceRanges(draft, attachments)) {
    nodes.push(...textNodes(draft.slice(start, range.start)));
    nodes.push(
      schema.nodes.image_reference.create({
        attachmentId: range.item.attachment.attachmentId,
        reference: range.reference,
      }),
    );
    start = range.end;
  }
  nodes.push(...textNodes(draft.slice(start)));
  return schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, nodes));
}

function draftText(doc: EditorNode, end = doc.content.size) {
  return doc.textBetween(0, end, "");
}

function cursorPosition(doc: EditorNode, cursor: number) {
  let position = 1;
  doc.firstChild?.forEach((node) => {
    if (cursor <= 0) return;
    position += Math.min(node.nodeSize, cursor);
    cursor -= node.textContent.length;
  });
  return position;
}

function imageOffsets(doc: EditorNode) {
  const offsets = new Map<string, number>();
  let offset = 0;
  doc.firstChild?.forEach((node) => {
    if (node.type === schema.nodes.image_reference) {
      offsets.set(node.attrs.attachmentId, offset);
    }
    offset += node.textContent.length;
  });
  return offsets;
}

function editKey(view: EditorView, event: KeyboardEvent) {
  if (view.composing || event.isComposing || event.keyCode === 229) return false;
  const { state } = view;
  if (event.key === "Enter" && event.shiftKey) {
    view.dispatch(state.tr.replaceSelectionWith(schema.nodes.line_break.create()).scrollIntoView());
    return true;
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "z") {
    return (event.shiftKey ? redo : undo)(state, view.dispatch);
  }
  if (event.key !== "Backspace" && event.key !== "Delete") return false;
  if (!state.selection.empty) return false;

  const { $from } = state.selection;
  const backwards = event.key === "Backspace";
  const adjacent = backwards ? $from.nodeBefore : $from.nodeAfter;
  if (adjacent?.type !== schema.nodes.image_reference) return false;
  const start = backwards ? $from.pos - 1 : $from.pos;
  view.dispatch(state.tr.delete(start, start + 1));
  return true;
}

export interface QuickChatImageInputHandle {
  element(): HTMLDivElement | null;
  focus(): void;
  cursor(): number;
  setCursor(cursor: number): void;
}

interface QuickChatImageInputProps
  extends Pick<
    ComponentProps<"div">,
    "onKeyDownCapture" | "onPasteCapture" | "onCompositionStart" | "onCompositionEnd"
  > {
  ref: Ref<QuickChatImageInputHandle>;
  className: string;
  draft: string;
  attachments: DraftAttachment[];
  onEdit: (
    text: string,
    cursor: number,
    offsets: ReadonlyMap<string, number>,
    removed: boolean,
  ) => void;
}

export function QuickChatImageInput({
  ref,
  className,
  draft,
  attachments,
  onEdit,
  ...events
}: QuickChatImageInputProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const savedState = useRef<EditorState | null>(null);
  const applyEdit = useEffectEvent(onEdit);

  useImperativeHandle(
    ref,
    () => ({
      element: () => host.current,
      focus: () => view.current?.focus(),
      cursor: () => {
        const editor = view.current;
        return editor ? draftText(editor.state.doc, editor.state.selection.to).length : 0;
      },
      setCursor(cursor) {
        const editor = view.current;
        if (!editor) return;
        const { state } = editor;
        const selection = TextSelection.create(state.doc, cursorPosition(state.doc, cursor));
        editor.dispatch(state.tr.setSelection(selection));
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    if (!host.current) return;

    // Strict Mode recreates the view after the composer sets the insertion caret.
    const previousState = savedState.current;
    const initialState =
      previousState?.schema === schema
        ? previousState
        : EditorState.create({ schema, plugins: [history()] });
    const editor = new EditorView(
      { mount: host.current },
      {
        state: initialState,
        attributes: {
          role: "textbox",
          "aria-label": "快速对话输入",
          "aria-multiline": "true",
        },
        handleKeyDown: editKey,
        handleDOMEvents: {
          paste(view, event) {
            if (event.defaultPrevented || !event.clipboardData) return false;
            event.preventDefault();
            const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
            if (text) {
              const content = Fragment.fromArray(textNodes(text));
              view.dispatch(view.state.tr.replaceSelection(new Slice(content, 0, 0)));
            }
            return true;
          },
        },
        dispatchTransaction(transaction) {
          const editing = transaction.docChanged && !transaction.getMeta("syncDraft");
          const offsets = editing ? imageOffsets(transaction.doc) : undefined;
          const removed =
            !!offsets && [...imageOffsets(editor.state.doc).keys()].some((id) => !offsets.has(id));
          if (removed) transaction.setMeta("addToHistory", false);

          const state = editor.state.apply(transaction);
          editor.updateState(state);
          if (offsets) {
            applyEdit(
              draftText(state.doc),
              draftText(state.doc, state.selection.to).length,
              offsets,
              removed,
            );
          }
        },
      },
    );
    view.current = editor;
    if (editor.hasFocus()) editor.focus();

    return () => {
      savedState.current = editor.state;
      view.current = null;
      editor.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const { state } = editor;
    const next = draftDocument(draft, attachments);
    if (state.doc.eq(next)) return;

    const cursor = draftText(state.doc, state.selection.to).length;
    const change = state.tr.replaceWith(0, state.doc.content.size, next.content);
    change.setSelection(TextSelection.create(change.doc, cursorPosition(change.doc, cursor)));
    change.setMeta("syncDraft", true).setMeta("addToHistory", false);
    editor.dispatch(change);
  }, [draft, attachments]);

  return (
    <div
      {...events}
      ref={host}
      className={`${className} overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]`}
    />
  );
}
