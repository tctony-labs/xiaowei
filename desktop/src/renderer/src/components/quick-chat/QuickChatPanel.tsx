import type { AgentUserInput } from "proto-desktop-ts";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { AgentAttachmentPreview } from "../agent-chat/AgentAttachmentPreview";
import { AgentMessage } from "../agent-chat/AgentMessage";
import { type DraftAttachment, imageReferenceRanges } from "../agent-chat/attachments";
import type {
  AgentGenerationState,
  AgentMessageBlock,
  InteractionControls,
  LoadAgentItem,
} from "../agent-chat/message-blocks";
import { hasOpenModal } from "../modal-state";
import { QuickChatAttachmentMenu } from "./QuickChatAttachmentMenu";
import { type ComposerControlsProps, QuickChatComposerControls } from "./QuickChatComposerControls";
import { QuickChatImageInput, type QuickChatImageInputHandle } from "./QuickChatImageInput";
import { QuickChatQueue, type QuickChatQueuedInput } from "./QuickChatQueue";
import QuickChatTitleBar, {
  type QuickChatSessionItem,
  type QuickChatTitleBarHandle,
} from "./QuickChatTitleBar";
import { QuickChatTransition } from "./QuickChatTransition";

export interface QuickChatMessage {
  id: string;
  runId?: string;
  role: "user" | "assistant";
  // User input only; assistant responses retain their ordered blocks.
  text?: string;
  input?: AgentUserInput[];
  blocks?: AgentMessageBlock[];
  generation?: AgentGenerationState;
  finalResponseBlockIds?: string[];
  durationMs?: bigint;
  timestampMs?: bigint;
  status?: "generating" | "complete" | "cancelled" | "failed";
  error?: string;
  moreItems?: "older" | "newer";
}

export interface QuickChatPanelProps extends ComposerControlsProps {
  expanded: boolean;
  focusRequest?: number;
  search: ReactNode;
  searchHeight?: number;
  messages: QuickChatMessage[];
  onCopyMessageText: (text: string) => Promise<void>;
  onOpenMessageUrl: (url: string) => Promise<void>;
  historyHasMore?: boolean;
  historyLoading?: boolean;
  historyError?: string;
  onLoadOlderRuns?: () => Promise<void>;
  itemPages?: ReadonlyMap<string, { loading: boolean; error: string }>;
  onLoadRunItems?: (runId: string) => Promise<void>;
  onLoadItemContent?: (
    runId: string,
    ...input: Parameters<LoadAgentItem>
  ) => ReturnType<LoadAgentItem>;
  sessionId?: string | null;
  onCopySessionId?: (id: string) => Promise<void>;
  title?: string;
  onRename?: (title: string) => void;
  sessions?: QuickChatSessionItem[];
  sessionsLoading?: boolean;
  sessionsHasMore?: boolean;
  onListSessions?: () => void;
  onMoreSessions?: () => void;
  onArchiveConversation?: () => void;
  onSwitchSession?: (id: string) => void;
  onDeleteConversation?: () => void;
  isRegeneratingTitle?: boolean;
  onRegenerateTitle?: () => Promise<void>;
  onOpenTitleModelSettings?: () => void;
  draft: string;
  draftAttachments?: DraftAttachment[];
  attaching?: boolean;
  attachmentProblem?: string;
  configured: boolean;
  generating: boolean;
  loading?: boolean;
  error?: string;
  modelHint?: string;
  emptyState?: ReactNode;
  onDraftChange: (value: string, imageOffsets?: ReadonlyMap<string, number>) => void;
  onAddAttachments?: (
    files: File[],
    source?: "image" | "file",
    readCursor?: () => number | undefined,
  ) => Promise<{ previousText: string; text: string; cursor: number } | undefined>;
  onRemoveAttachment?: (id: string) => void;
  onReadAttachment?: (attachmentId: string) => Promise<Uint8Array>;
  onSend: () => void;
  onStop: () => void;
  continueRunId?: string;
  onContinue?: () => void;
  onNewConversation: () => void;
  onCollapse: () => void;
  interactions?: InteractionControls;
  questionReply?: { submitting: boolean; canSubmit: boolean };
  queueBlocked?: boolean;
  queuePending?: boolean;
  queueRetryPending?: boolean;
  queuedInputs?: QuickChatQueuedInput[];
  onSteerQueuedInput?: (id: string) => void;
  onInterruptQueuedInput?: (id: string) => void;
  onEditQueuedInput?: (id: string, text: string) => Promise<boolean>;
  onRemoveQueuedInput?: (id: string) => void;
}

// No sessions, persistence or Gateway connection here: the page adapter owns the conversation.
export function QuickChatPanel(props: QuickChatPanelProps) {
  const titleBar = useRef<QuickChatTitleBarHandle>(null);
  const { onLoadOlderRuns, onLoadRunItems, onLoadItemContent } = props;
  const composer = useRef<HTMLTextAreaElement>(null);
  const imageComposer = useRef<QuickChatImageInputHandle>(null);
  const composing = useRef(false);
  const scroll = useRef<HTMLElement>(null);
  const messageList = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const scrollPosition = useRef(0);
  const sessionScroll = useRef(new Map<string, { position: number; follow: boolean }>());
  const scrollSession = useRef(props.sessionId ?? "");
  const [historyAnchor, setHistoryAnchor] = useState<{
    sessionId: string;
    id: string;
    offset: number;
  }>();
  const [textareaHeight, setTextareaHeight] = useState(21);
  const [cursorRequest, setCursorRequest] = useState<{
    previousText: string;
    text: string;
    cursor: number;
    sessionId: QuickChatPanelProps["sessionId"];
  }>();
  const draftAttachments = props.questionReply ? [] : (props.draftAttachments ?? []);
  const hasDraftAttachments = draftAttachments.length > 0;
  const hasImageReferences = imageReferenceRanges(props.draft, draftAttachments).length > 0;
  const emptyHistory = !props.messages.length && !!props.emptyState;
  const hasDraft = !!props.draft.trim() || hasDraftAttachments || !!props.queueRetryPending;
  const canAdd = !!props.onAddAttachments && !props.questionReply && props.expanded;
  // With attachments, reserve 48px for the tray and start the textarea 6px below it.
  const composerHeight = hasDraftAttachments
    ? 48 + Math.max(32, textareaHeight + 6) + 12 + 1
    : Math.max(65, textareaHeight + 25);
  const showStop =
    props.generating &&
    !props.queueRetryPending &&
    (!props.onSteerQueuedInput ||
      !hasDraft ||
      props.queueBlocked ||
      !!props.attachmentProblem ||
      props.attaching);
  const canSend = props.questionReply
    ? !props.loading && !props.questionReply.submitting && props.questionReply.canSubmit
    : (props.configured || props.queueRetryPending) &&
      hasDraft &&
      (!props.generating || (!!props.onSteerQueuedInput && !props.queueBlocked)) &&
      !props.loading &&
      !props.configSaving &&
      !props.queuePending &&
      !props.attaching &&
      (props.queueRetryPending || !props.attachmentProblem);
  const sendLabel = props.queueRetryPending ? "重试上一条消息" : "发送消息";
  const title =
    props.title || props.messages.find((message) => message.role === "user")?.text || "新的对话";

  const composerElement = useCallback(
    () => imageComposer.current?.element() ?? composer.current,
    [],
  );
  const focusComposer = useCallback(() => {
    const editor = imageComposer.current;
    if (editor) editor.focus();
    else composer.current?.focus();
  }, []);

  const focusRequest = props.expanded ? (props.focusRequest ?? 0) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Focus the replacement editor.
  useLayoutEffect(() => {
    if (focusRequest === null) return;
    let frame: number | undefined;
    const focus = () => {
      focusComposer();
      if (frame !== undefined) cancelAnimationFrame(frame);

      // Chromium can restore another element's focus after the window focus event.
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (document.visibilityState === "visible" && document.hasFocus()) {
          focusComposer();
        }
      });
    };

    focus();
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("focus", focus);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [focusRequest, focusComposer, hasImageReferences]);

  useLayoutEffect(() => {
    if (!cursorRequest) return;
    const { previousText, text, cursor, sessionId } = cursorRequest;
    if (
      !props.expanded ||
      sessionId !== props.sessionId ||
      (props.draft !== previousText && props.draft !== text)
    ) {
      setCursorRequest(undefined);
      return;
    }
    if (props.draft !== text) return;

    setCursorRequest(undefined);
    if (composing.current) return;

    const editor = imageComposer.current;
    if (editor) editor.setCursor(cursor);
    else composer.current?.setSelectionRange(cursor, cursor);
  }, [cursorRequest, props.draft, props.expanded, props.sessionId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Measure the controlled draft after each edit.
  useLayoutEffect(() => {
    const input = composerElement();
    if (!input || !props.expanded) return;
    input.style.height = "21px";
    const height = Math.min(105, Math.max(21, input.scrollHeight));
    input.style.height = `${height}px`;
    setTextareaHeight(height);
  }, [props.draft, props.expanded, hasImageReferences, composerElement]);

  useLayoutEffect(() => {
    const sessionId = props.sessionId ?? "";
    if (scrollSession.current !== sessionId) {
      sessionScroll.current.set(scrollSession.current, {
        position: scrollPosition.current,
        follow: followOutput.current,
      });
      const saved = sessionScroll.current.get(sessionId);
      scrollPosition.current = saved?.position ?? 0;
      followOutput.current = saved?.follow ?? true;
      scrollSession.current = sessionId;
    }
    if (!props.messages.length) followOutput.current = true;
    const element = scroll.current;
    if (element && props.expanded) {
      let position = followOutput.current ? element.scrollHeight : scrollPosition.current;
      if (historyAnchor?.sessionId === sessionId) {
        const anchor = Array.from(element.querySelectorAll<HTMLElement>("[data-chat-anchor]")).find(
          (candidate) => candidate.dataset.chatAnchor === historyAnchor.id,
        );
        if (anchor?.getClientRects().length) {
          position = element.scrollTop + anchor.getBoundingClientRect().top - historyAnchor.offset;
          scrollPosition.current = position;
        }
      }
      element.scrollTop = position;
    }
    if (historyAnchor) setHistoryAnchor(undefined);
  }, [props.messages, props.expanded, props.sessionId, historyAnchor]);

  useLayoutEffect(() => {
    const section = scroll.current;
    const list = messageList.current;
    if (emptyHistory || !props.expanded || !section || !list) return;
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (followOutput.current) section.scrollTop = section.scrollHeight;
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [props.expanded, emptyHistory]);

  async function loadPage(load: () => Promise<void>) {
    const element = scroll.current;
    const top = element?.getBoundingClientRect().top ?? 0;
    const anchors = Array.from(element?.querySelectorAll<HTMLElement>("[data-chat-anchor]") ?? []);
    const anchor = anchors.find(
      (candidate) =>
        candidate.getClientRects().length && candidate.getBoundingClientRect().top >= top,
    );
    const id = anchor?.dataset.chatAnchor;
    const offset = anchor?.getBoundingClientRect().top;
    const sessionId = props.sessionId ?? "";
    followOutput.current = false;
    await load();
    if (id && offset !== undefined) setHistoryAnchor({ id, offset, sessionId });
  }

  function send() {
    if (!canSend) return;
    followOutput.current = true;
    props.onSend();
    focusComposer();
  }

  function newConversation() {
    props.onNewConversation();
    focusComposer();
  }

  function setComposerCursor(text: string, cursor: number, previousText = props.draft) {
    setCursorRequest({
      previousText,
      text,
      cursor,
      sessionId: props.sessionId,
    });
  }

  async function addAttachments(files: File[], source?: "image" | "file") {
    const session = scrollSession.current;
    try {
      const insertion = await props.onAddAttachments?.(
        files,
        source,
        () => imageComposer.current?.cursor() ?? composer.current?.selectionEnd,
      );
      if (insertion) setComposerCursor(insertion.text, insertion.cursor, insertion.previousText);
    } catch (error) {
      if (scrollSession.current === session) {
        const message = error instanceof Error ? error.message : "读取附件失败，请重试。";
        titleBar.current?.showErrorToast(message);
      }
    }
  }

  function editImageDraft(
    text: string,
    cursor: number,
    offsets: ReadonlyMap<string, number>,
    removed: boolean,
  ) {
    props.onDraftChange(text, offsets);
    if (removed) setComposerCursor(text, cursor);
  }

  async function openMessageLink(url: string) {
    const session = scrollSession.current;
    try {
      await props.onOpenMessageUrl(url);
    } catch {
      console.warn("Agent chat link open failed");
      if (scrollSession.current === session) {
        titleBar.current?.showErrorToast("链接打开失败，请重试。");
      }
    }
  }

  const composerClass = `min-w-0 flex-1 bg-transparent text-sm leading-[21px] text-ink
    ${hasDraftAttachments ? "mt-1.5 self-start" : ""}`;
  const composerEvents = {
    onPasteCapture(event: ClipboardEvent<HTMLElement>) {
      if (!canAdd || !event.clipboardData.files.length) return;
      event.preventDefault();
      if (!props.attaching) void addAttachments(Array.from(event.clipboardData.files));
    },
    onCompositionStart() {
      composing.current = true;
    },
    onCompositionEnd() {
      composing.current = false;
    },
    onKeyDownCapture(event: KeyboardEvent<HTMLElement>) {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key !== "Enter" || event.shiftKey) return;
      event.preventDefault();
      const first = props.queuedInputs?.[0];
      if (props.generating && !props.questionReply && !props.queueBlocked && !hasDraft && first) {
        if (first.mode === "steering") props.onInterruptQueuedInput?.(first.id);
        else if (first.mode === "follow-up") props.onSteerQueuedInput?.(first.id);
      } else {
        send();
      }
    },
  };

  const input = (
    <div className="relative shrink-0 border-t border-subtle" style={{ height: composerHeight }}>
      {hasDraftAttachments && (
        <fieldset
          aria-label="待发送附件"
          className="flex h-12 min-w-0 items-center gap-2 overflow-x-auto px-6"
        >
          {draftAttachments.map(({ attachment, data, reference }) => (
            <AgentAttachmentPreview
              key={attachment.attachmentId}
              attachment={attachment}
              data={data}
              reference={reference}
              onRemove={() => props.onRemoveAttachment?.(attachment.attachmentId)}
            />
          ))}
        </fieldset>
      )}
      {/* The icon's 12px inset includes the card's 1px border. */}
      <div
        className={`flex items-center ${hasDraftAttachments ? "pb-3" : "min-h-16 py-3"} ${
          canAdd ? "pl-[3px] pr-6" : "px-6"
        }`}
      >
        {canAdd && (
          <QuickChatAttachmentMenu
            disabled={props.attaching}
            onSelect={(files, source) => {
              void addAttachments(files, source);
              focusComposer();
            }}
          />
        )}
        {hasImageReferences ? (
          <QuickChatImageInput
            {...composerEvents}
            ref={imageComposer}
            draft={props.draft}
            attachments={draftAttachments}
            className={composerClass}
            onEdit={editImageDraft}
          />
        ) : (
          <textarea
            {...composerEvents}
            ref={composer}
            aria-label="快速对话输入"
            placeholder={
              props.questionReply ? "回复上面的问题，Enter 提交" : "输入消息，Enter 发送"
            }
            disabled={props.questionReply?.submitting}
            rows={1}
            value={props.draft}
            className={`${composerClass} resize-none placeholder:text-muted`}
            onChange={(event) => props.onDraftChange(event.target.value)}
          />
        )}
        <button
          type="button"
          aria-label={props.questionReply ? "提交回答" : showStop ? "停止生成" : sendLabel}
          title={props.queueRetryPending && !props.questionReply ? sendLabel : undefined}
          disabled={props.questionReply ? !canSend : !showStop && !canSend}
          onClick={showStop && !props.questionReply ? props.onStop : send}
          className="ml-2 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg
            bg-primary text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          {showStop && !props.questionReply ? (
            <span className="size-3 rounded-sm bg-current" />
          ) : (
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path
                d="m5 12 7-7 7 7M12 5v14"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </button>
        {props.generating && props.questionReply && (
          <button
            type="button"
            aria-label="停止生成"
            onClick={props.onStop}
            className="ml-2 flex size-8 shrink-0 items-center justify-center rounded-lg
              text-muted hover:bg-hover"
          >
            <span className="size-3 rounded-sm bg-current" />
          </button>
        )}
      </div>
    </div>
  );

  return (
    <section
      aria-label="快速对话"
      className="w-full"
      onKeyDown={(event) => {
        if (!props.expanded || event.defaultPrevented || hasOpenModal()) return;
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.currentTarget.querySelector('[data-quick-chat-keyboard-layer="true"]')) return;
        const inComposer =
          event.target instanceof Node && composerElement()?.contains(event.target);
        if (event.key === "Escape" || (event.key === "ArrowUp" && inComposer && !hasDraft)) {
          event.preventDefault();
          props.onCollapse();
        } else if (
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey &&
          event.key === "n"
        ) {
          event.preventDefault();
          newConversation();
        }
      }}
    >
      <QuickChatTransition
        expanded={props.expanded}
        searchHeight={props.searchHeight}
        composerHeight={composerHeight}
        search={props.search}
        composer={input}
      >
        {(animating) => (
          <div className="relative flex h-full min-h-0 flex-col">
            <QuickChatTitleBar
              ref={titleBar}
              convId={props.sessionId ?? null}
              title={title}
              autoTitle={false}
              workspaceDir={null}
              grantedPaths={[]}
              showSessionDetails={false}
              isGenerating={props.generating}
              isRegeneratingTitle={props.isRegeneratingTitle ?? false}
              hasMessages={props.messages.length > 0}
              hasAssistantReply={props.messages.some((message) => message.role === "assistant")}
              sessions={props.sessions ?? []}
              sessionsLoading={props.sessionsLoading ?? false}
              unimplementedActions={[
                ...(props.onSwitchSession ? [] : (["sessions"] as const)),
                ...(props.onRename ? [] : (["rename"] as const)),
                ...(props.onRegenerateTitle ? [] : (["regenerateTitle"] as const)),
                ...(props.onArchiveConversation ? [] : (["archive"] as const)),
                ...(props.onCopySessionId ? [] : (["copyId"] as const)),
              ]}
              onListSessions={props.onListSessions ?? (() => {})}
              onCreateSession={newConversation}
              onSwitchSession={props.onSwitchSession ?? (() => {})}
              onRename={props.onRename ?? (() => {})}
              onRegenerateTitle={props.onRegenerateTitle ?? (async () => {})}
              sessionsHasMore={props.sessionsHasMore}
              onMoreSessions={props.onMoreSessions}
              onArchive={props.onArchiveConversation ?? (() => {})}
              onDelete={props.onDeleteConversation ?? (() => {})}
              onCopyId={async (id) => props.onCopySessionId?.(id)}
              onOpenTitleModelSettings={props.onOpenTitleModelSettings ?? (() => {})}
            />
            <section
              ref={scroll}
              aria-label="对话消息"
              onScroll={() => {
                const element = scroll.current;
                if (element && props.expanded) {
                  scrollPosition.current = element.scrollTop;
                  followOutput.current =
                    element.scrollHeight - element.clientHeight - element.scrollTop < 40;
                }
              }}
              className={`min-h-0 flex-1 px-4 [overflow-anchor:none] ${animating ? "overflow-hidden" : "overflow-y-auto"}`}
            >
              {emptyHistory ? (
                <div className="flex min-h-full items-center justify-center py-8">
                  {props.emptyState}
                </div>
              ) : (
                <div ref={messageList} className="flex flex-col gap-3 py-3">
                  {props.historyHasMore && onLoadOlderRuns && (
                    <div className="text-center text-xs text-muted">
                      <button
                        type="button"
                        className="agent-history-load"
                        disabled={props.historyLoading}
                        onClick={() => void loadPage(onLoadOlderRuns)}
                      >
                        {props.historyLoading ? "正在加载…" : "加载更早对话"}
                      </button>
                      {props.historyError && <p role="alert">{props.historyError}</p>}
                    </div>
                  )}
                  {!props.messages.length && !props.error && (
                    <p className="py-6 text-center text-sm text-muted">
                      {props.loading ? "正在加载模型" : "输入问题开始对话"}
                    </p>
                  )}
                  {props.messages.map((message) => (
                    <article
                      key={message.id}
                      data-chat-anchor={message.id}
                      aria-label={message.role === "user" ? "用户消息" : "助手消息"}
                      className={
                        message.role === "user"
                          ? "ml-auto max-w-[85%] text-sm text-ink"
                          : "text-sm leading-6 text-ink"
                      }
                    >
                      <AgentMessage
                        message={message}
                        generation={message.generation}
                        finalResponseBlockIds={message.finalResponseBlockIds}
                        onCopy={props.onCopyMessageText}
                        onOpenUrl={openMessageLink}
                        onReadAttachment={props.onReadAttachment}
                        interactions={props.interactions}
                        itemPage={props.itemPages?.get(message.id)}
                        loadMoreItems={
                          onLoadRunItems
                            ? () => void loadPage(() => onLoadRunItems(message.id))
                            : undefined
                        }
                        onLoadItem={
                          onLoadItemContent
                            ? (id, fields) =>
                                onLoadItemContent(message.runId ?? message.id, id, fields)
                            : undefined
                        }
                      />
                      {props.onContinue &&
                        !props.generating &&
                        message.id === props.continueRunId && (
                          <button
                            type="button"
                            className="agent-interaction-option"
                            onClick={props.onContinue}
                          >
                            继续运行
                          </button>
                        )}
                    </article>
                  ))}
                  {props.emptyState && (
                    <div className="flex items-center justify-center py-8">{props.emptyState}</div>
                  )}
                  {props.error && !props.emptyState && (
                    <p role="alert" className="text-xs text-danger">
                      {props.error}
                    </p>
                  )}
                </div>
              )}
            </section>
            {props.modelHint && (
              <div
                role="status"
                className="flex shrink-0 items-center gap-3 px-4 py-2 text-xs text-muted"
              >
                <span className="h-px flex-1 bg-line" />
                <span className="max-w-[80%] text-center break-words">{props.modelHint}</span>
                <span className="h-px flex-1 bg-line" />
              </div>
            )}
            {props.attachmentProblem && !props.questionReply && (
              <p role="status" className="px-6 py-1 text-xs text-danger">
                {props.attachmentProblem}
              </p>
            )}
            {props.onModelChange && <QuickChatComposerControls {...props} />}
            {props.onSteerQueuedInput &&
              props.onInterruptQueuedInput &&
              props.onEditQueuedInput &&
              props.onRemoveQueuedInput && (
                <QuickChatQueue
                  items={props.queuedInputs ?? []}
                  draft={props.draft}
                  hasDraftAttachments={hasDraftAttachments}
                  replying={!!props.questionReply}
                  queueRetryPending={props.queueRetryPending}
                  onSteer={props.onSteerQueuedInput}
                  onInterrupt={props.onInterruptQueuedInput}
                  onEdit={props.onEditQueuedInput}
                  onRemove={props.onRemoveQueuedInput}
                  onRecoverEdit={props.onDraftChange}
                />
              )}
          </div>
        )}
      </QuickChatTransition>
    </section>
  );
}
