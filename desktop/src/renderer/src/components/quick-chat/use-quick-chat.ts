import { create, fromBinary } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import {
  AgentAttachmentKind,
  AgentModelConfigSchema,
  ModelInput,
  ModelSettingsChangedSchema,
  type ModelSettingsSnapshot,
  OpenFileLinkRequestSchema,
  OpenSettingsRequestSchema,
  OpenUrlRequestSchema,
  QueuedInputMode,
  SettingsAnchor,
  WriteClipboardTextRequestSchema,
} from "proto-desktop-ts";
import { useCallback, useEffect, useState } from "react";
import type { Subscription } from "xiaowei-gateway";
import { thinkingLevels } from "../../../../shared/llm-models";
import { isLocalFileLink } from "../../../../shared/local-file-link";
import type { Services } from "../../services";
import { attachmentLimitError, inputAttachments, inputText } from "../agent-chat/attachments";
import { agentChatClient } from "../agent-chat/client";
import { useSessionViewing } from "../agent-chat/use-session-viewing";

export function useQuickChat(services: Services, viewing = false) {
  const [snapshot, setSnapshot] = useState<ModelSettingsSnapshot>();
  const [configError, setConfigError] = useState("");
  const [draftSelection, setDraftSelection] = useState<{ modelRef: string; reasoning?: string }>();
  const client = agentChatClient(services);
  const [, refresh] = useState(0);
  useSessionViewing(services, client.session?.sessionId, viewing);
  useEffect(() => client.observe(() => refresh((value) => value + 1)), [client]);

  useEffect(() => {
    void client.restoreLatestSession().catch(() => {});
  }, [client]);

  useEffect(() => {
    let disposed = false;
    let subscription: Subscription | undefined;
    let latest: ModelSettingsSnapshot | undefined;
    let events = 0;
    setSnapshot(undefined);
    setConfigError("");
    function accept(next: ModelSettingsSnapshot) {
      if (disposed || (latest && latest.revision > next.revision)) return;
      latest = next;
      setSnapshot(next);
      setConfigError("");
    }
    void (async () => {
      const handle = await services
        .getGateway()
        .subscribe(ModelSettingsChangedSchema.typeName, undefined, (bytes) => {
          events++;
          const next = fromBinary(ModelSettingsChangedSchema, bytes).snapshot;
          if (next) accept(next);
        });
      if (disposed) {
        handle.close();
        return;
      }
      subscription = handle;
      const before = events;
      const next = await services.getModelSettings().get(create(EmptySchema));
      if (before === events) accept(next);
    })().catch(() => {
      if (!disposed && !latest) setConfigError("加载默认模型失败，请重启应用后重试。");
    });
    return () => {
      disposed = true;
      subscription?.close();
    };
  }, [services]);

  const defaultModelRef = snapshot?.defaults?.modelRef;
  const defaultProvider = snapshot?.providers.find((item) =>
    item.models.some((model) => model.id === defaultModelRef),
  );
  const provider =
    defaultProvider ??
    snapshot?.providers.find((item) => !item.unavailableReason && item.models.length > 0);
  const modelRef = defaultProvider ? defaultModelRef : provider?.models[0]?.id;
  const initialReasoning = defaultProvider ? snapshot?.defaults?.thinkingLevel : undefined;
  const selection = client.session?.config ??
    draftSelection ?? { modelRef: modelRef ?? "", reasoning: initialReasoning };
  const selectedProvider = snapshot?.providers.find((provider) =>
    provider.models.some((m) => m.id === selection.modelRef),
  );
  const selectedModel = selectedProvider?.models.find((model) => model.id === selection.modelRef);
  const modelOptions =
    snapshot?.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        value: model.id,
        label: `${provider.name}/${model.name || model.modelId}`,
      })),
    ) ?? [];
  const supportedReasoning = selectedModel?.reasoning
    ? thinkingLevels.filter((level) => {
        const map = selectedModel.thinkingLevelMapJson
          ? JSON.parse(selectedModel.thinkingLevelMapJson)
          : undefined;
        return map ? typeof map[level] === "string" : level !== "off";
      })
    : selectedModel
      ? []
      : undefined;
  const initialError =
    configError ||
    (snapshot
      ? snapshot.applicationError
        ? "模型配置尚未应用，请在设置中处理。"
        : !selection.modelRef
          ? "暂无可用模型，请先在设置 - 模型中配置。"
          : selectedProvider?.unavailableReason
            ? "模型的凭据不可用，请检查提供商配置。"
            : ""
      : "");
  // Existing sessions keep their own reference even when settings / model lookup fails.
  const configured =
    !client.initializing &&
    !!selection.modelRef &&
    (!!client.session || (!!snapshot && !initialError));
  const error = client.session
    ? client.error || client.session.queueError || ""
    : initialError || client.error;
  const modelLabel = client.session?.modelName
    ? [client.session.providerName, client.session.modelName].filter(Boolean).join("/")
    : selection.modelRef;
  const modelHint = client.session?.modelInfoWarning
    ? `${modelLabel} 模型配置获取失败，部分功能可能出现异常`
    : undefined;
  const draftAttachments = client.draftAttachments;
  const draftMetadata = draftAttachments.map((item) => item.attachment);
  const attachmentProblem =
    attachmentLimitError(client.draft, draftMetadata) ??
    (selectedModel &&
    !selectedModel.input.includes(ModelInput.IMAGE) &&
    draftMetadata.some((item) => item.kind === AgentAttachmentKind.IMAGE)
      ? "当前模型不支持图片，请切换支持图片的模型。"
      : undefined);
  const sessionId = client.session?.sessionId;
  const readAttachment = useCallback(
    (attachmentId: string) => {
      if (!sessionId) return Promise.reject(new Error("Missing session"));
      return client.loadAttachment(sessionId, attachmentId);
    },
    [client, sessionId],
  );

  function select(next: { modelRef: string; reasoning?: string }) {
    if (client.session) void client.setConfig(create(AgentModelConfigSchema, next)).catch(() => {});
    else setDraftSelection(next);
  }

  function changeModel(modelRef: string) {
    const model = snapshot?.providers
      .flatMap((provider) => provider.models)
      .find((model) => model.id === modelRef);
    if (!model) return;
    const map = model.thinkingLevelMapJson ? JSON.parse(model.thinkingLevelMapJson) : undefined;
    const reasoning =
      selection.reasoning &&
      model.reasoning &&
      (map ? typeof map[selection.reasoning] === "string" : selection.reasoning !== "off")
        ? selection.reasoning
        : undefined;
    select({ modelRef, reasoning });
  }

  async function send() {
    if (client.pendingQuestion) {
      await client.respondInteraction(client.pendingQuestion.interactionId);
      return;
    }
    const retrying = client.hasUncertainQueueInput;
    if (client.attaching || client.configuring || client.queueChanging || client.pendingPermission)
      return;
    if (
      !retrying &&
      (!configured || (!client.draft.trim() && !draftAttachments.length) || attachmentProblem)
    )
      return;
    const submitted = client.draftSnapshot;
    try {
      if (client.busy || retrying) {
        if (!client.activeRunId && !retrying) return;
        await client.queueInput(submitted.text, submitted.attachments);
        return;
      }
      const sessionId = await client.send(
        submitted.text,
        create(AgentModelConfigSchema, {
          modelRef: selection.modelRef,
          reasoning: selection.reasoning || undefined,
        }),
        submitted.attachments,
      );
      client.clearSubmittedDraft(sessionId, submitted);
    } catch {
      /* The client keeps uncertain input visible and never automatically resends it. */
    }
  }

  async function copyText(text: string) {
    await services
      .getSystem()
      .writeClipboardText(create(WriteClipboardTextRequestSchema, { text }));
  }

  return {
    messages: client.messages,
    historyHasMore: !!client.session?.runsContinuation,
    historyLoading: client.historyLoading,
    historyError: client.historyError,
    onLoadOlderRuns: () => client.loadOlderRuns(),
    itemPages: client.itemPages,
    onLoadRunItems: (runId: string) => client.loadRunItems(runId),
    onLoadItemContent: (...input: Parameters<typeof client.loadItemContent>) =>
      client.loadItemContent(...input),
    sessionId: sessionId ?? null,
    onReadAttachment: sessionId ? readAttachment : undefined,
    draftAttachments,
    attaching: client.attaching,
    attachmentProblem,
    onAddAttachments: (...args: Parameters<typeof client.addAttachments>) =>
      client.addAttachments(...args),
    onRemoveAttachment: (id: string) => client.removeAttachment(id),
    title: client.session?.title || undefined,
    onRename: (title: string) => void client.setTitle(title).catch(() => {}),
    isRegeneratingTitle: client.regeneratingTitle,
    onRegenerateTitle: () => client.regenerateTitle(),
    onOpenTitleModelSettings: () => {
      void services
        .getSystem()
        .openSettings(create(OpenSettingsRequestSchema, { anchor: SettingsAnchor.MODEL_PROVIDERS }))
        .catch(() => console.warn("Failed to open title model settings"));
    },
    onCopySessionId: copyText,
    onCopyMessageText: copyText,
    onOpenMessageUrl: async (url: string) => {
      const system = services.getSystem();
      if (isLocalFileLink(url)) {
        await system.openFileLink(create(OpenFileLinkRequestSchema, { href: url }));
      } else {
        await system.openUrl(create(OpenUrlRequestSchema, { url }));
      }
    },
    sessions: client.sessions.map((session) => ({
      id: session.sessionId,
      title: client.sessionTitle(session),
    })),
    sessionsLoading: client.sessionsLoading,
    sessionsHasMore: !!client.sessionsContinuation,
    onMoreSessions: () => void client.listSessions(true).catch(() => {}),
    onListSessions: () => void client.listSessions().catch(() => {}),
    onArchiveConversation: () => {
      if (client.session)
        void client.archiveSession(client.session.sessionId, true).catch(() => {});
    },
    onSwitchSession: (id: string) => void client.switchSession(id).catch(() => {}),
    onDeleteConversation: () => void client.deleteConversation().catch(() => {}),
    draft: client.pendingQuestion
      ? client.interactionForm(client.pendingQuestion.interactionId).text
      : client.draft,
    questionReply: client.pendingQuestion
      ? {
          submitting:
            client.interactionForm(client.pendingQuestion.interactionId).submitting ||
            client.interactionForm(client.pendingQuestion.interactionId).uncertain,
          canSubmit:
            !!client.interactionForm(client.pendingQuestion.interactionId).text.trim() ||
            client.interactionForm(client.pendingQuestion.interactionId).selectedIndices.length > 0,
        }
      : undefined,
    interactions: {
      form: (id: string) => client.interactionForm(id),
      onTextChange: (id: string, text: string) => client.setInteractionText(id, text),
      onSelectionChange: (id: string, indices: number[]) =>
        client.setInteractionSelection(id, indices),
      onRespond: (id: string, allow?: boolean) => void client.respondInteraction(id, allow),
    },
    queueBlocked: client.pendingPermission,
    queuePending: client.queueChanging,
    queueRetryPending: client.hasUncertainQueueInput,
    queuedInputs: (client.session?.queuedInputs ?? []).map((input) => ({
      id: input.inputId,
      attachments: inputAttachments(input.input).map((item) => item.attachment),
      text: inputText(input.input),
      mode:
        input.mode === QueuedInputMode.STEERING
          ? ("steering" as const)
          : input.mode === QueuedInputMode.INTERRUPTING
            ? ("interrupting" as const)
            : ("follow-up" as const),
    })),
    onSteerQueuedInput: (id: string) => void client.steerQueuedInput(id),
    onInterruptQueuedInput: (id: string) => void client.interruptQueuedInput(id),
    onEditQueuedInput: (id: string, text: string) => client.changeQueuedInput("edit", id, text),
    onRemoveQueuedInput: (id: string) => void client.changeQueuedInput("remove", id),
    generating: client.busy,
    configured,
    modelHint,
    modelOptions,
    selectedModelRef: selection.modelRef,
    modelLabel,
    reasoning: selection.reasoning ?? "",
    supportedReasoning,
    configSaving: client.configuring,
    onModelChange: changeModel,
    onReasoningChange: (reasoning: string) =>
      select({ modelRef: selection.modelRef, reasoning: reasoning || undefined }),
    noModels: !!snapshot && !modelRef && !snapshot.applicationError && !configError,
    loading: client.initializing || (!client.session && !snapshot && !configError),
    error,
    onDraftChange: (text: string, offsets?: ReadonlyMap<string, number>) => {
      if (client.pendingQuestion)
        client.setInteractionText(client.pendingQuestion.interactionId, text);
      else client.setDraft(text, undefined, offsets);
    },
    onSend: () => void send(),
    onStop: () => void client.stop().catch(() => {}),
    continueRunId: client.continuableRun,
    onContinue: () => void client.continueRun(),
    onNewConversation: () => {
      setDraftSelection(undefined);
      void client.newConversation().catch(() => {});
    },
  };
}
