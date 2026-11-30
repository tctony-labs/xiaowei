import { create, toBinary } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  AgentAttachmentKind,
  AgentEventSchema,
  AgentModelConfigSchema,
  AgentRunStatus,
  CreateSessionRequestSchema,
  ModelDefaultsSchema,
  ModelInfoWarningCode,
  ModelInput,
  ModelSettings,
  ModelSettingsChangedSchema,
  type ModelSettingsSnapshot,
  ModelSettingsSnapshotSchema,
  System,
} from "proto-desktop-ts";
import { afterEach, expect, test, vi } from "vitest";
import { bindEvent, bindHandlers } from "xiaowei-gateway";
import { createServices } from "../../services";
import { AgentMarkdown } from "../agent-chat/AgentMarkdown";
import { AgentChatClient } from "../agent-chat/client";
import { agentIdentity } from "../agent-chat/identity";
import { agentFixture } from "../agent-chat/test-fixture";
import { QuickChatPanel } from "./QuickChatPanel";
import { useQuickChat } from "./use-quick-chat";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const pngHeader = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const visionProviders = create(ModelSettingsSnapshotSchema, {
  providers: [
    { id: "provider", models: [{ id: "vision", input: [ModelInput.TEXT, ModelInput.IMAGE] }] },
  ],
}).providers;

test.each(["card", "composer"])(
  "question replies through %s share one typed decision",
  async (entry) => {
    const app = fixture();
    function Chat() {
      return (
        <QuickChatPanel
          {...useQuickChat(app.services)}
          expanded
          search={<div />}
          onCollapse={() => {}}
        />
      );
    }
    render(<Chat />);
    const composer = screen.getByRole("textbox", { name: "快速对话输入" });
    fireEvent.change(composer, { target: { value: "ask me" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(app.requests).toHaveLength(1));
    fireEvent.change(composer, { target: { value: "原聊天草稿" } });
    let interactionId = "";
    act(() => {
      interactionId = app.openInteraction({
        case: "question",
        value: {
          $typeName: "xiaowei.agent.AgentQuestion",
          question: "请选择并补充",
          options: ["A", "B"],
          multiSelect: true,
        },
      }).interactionId;
    });
    const card = await screen.findByLabelText("待回答问题");
    expect(screen.queryByLabelText("模型正在生成")).toBeNull();
    expect(screen.getByRole("button", { name: "停止生成" })).toBeEnabled();
    await waitFor(() => expect(app.receipts).toHaveLength(1));
    expect(app.interactionRequests).toHaveLength(0);
    fireEvent.click(within(card).getByRole("button", { name: /A/ }));
    fireEvent.change(within(card).getByRole("textbox", { name: "补充回答" }), {
      target: { value: "补充说明" },
    });
    expect(composer).toHaveValue("补充说明");
    fireEvent.compositionStart(composer);
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(app.interactionRequests).toHaveLength(0);
    fireEvent.compositionEnd(composer);
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(app.interactionRequests).toHaveLength(0);
    if (entry === "composer") fireEvent.keyDown(composer, { key: "Enter" });
    else fireEvent.click(within(card).getByRole("button", { name: "提交回答" }));
    await waitFor(() => expect(app.interactionRequests).toHaveLength(1));
    expect(app.interactionRequests[0]).toMatchObject({
      interactionId,
      expectedRevision: 1n,
      answer: {
        answer: {
          case: "question",
          value: {
            selectedIndices: [0],
            text: "补充说明",
          },
        },
      },
    });
    await waitFor(() => expect(composer).toHaveValue("原聊天草稿"));
    expect(app.requests).toHaveLength(1);
    expect(screen.getAllByLabelText("用户消息")).toHaveLength(1);
    act(() => app.finish());
    expect(await screen.findByText("answer")).toBeVisible();
  },
);

test("permission decisions require the card and a lost response follows public state", async () => {
  const app = fixture();
  function Chat() {
    return (
      <QuickChatPanel
        {...useQuickChat(app.services)}
        expanded
        search={<div />}
        onCollapse={() => {}}
      />
    );
  }
  render(<Chat />);
  const composer = screen.getByRole("textbox", { name: "快速对话输入" });
  fireEvent.change(composer, { target: { value: "request permission" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(app.requests).toHaveLength(1));
  act(() =>
    app.openInteraction({
      case: "permission",
      value: {
        $typeName: "xiaowei.agent.AgentPermissionRequest",
        path: "/controlled/file.txt",
        isDirectory: false,
        reason: "写入测试文件",
      },
    }),
  );
  const card = await screen.findByLabelText("待授权请求");
  fireEvent.change(composer, { target: { value: "同意" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  expect(app.interactionRequests).toHaveLength(0);
  app.loseNextInteractionResponse();
  fireEvent.click(within(card).getByRole("button", { name: "拒绝" }));
  await waitFor(() => expect(screen.getByText(/已拒绝/)).toBeVisible());
  expect(app.interactionRequests).toHaveLength(1);
  expect(app.interactionRequests[0].answer?.answer).toMatchObject({
    case: "permission",
    value: { allow: false },
  });
  expect(app.requests).toHaveLength(1);
  expect(composer).toHaveValue("同意");
  act(() => app.finish());
});

function fixture(
  defaultModel = "model",
  providers?: ModelSettingsSnapshot["providers"],
  get?: () => Promise<never>,
  smallTextModelRef = "",
) {
  const agent = agentFixture();
  let snapshot = create(ModelSettingsSnapshotSchema, {
    revision: 1n,
    defaults: { modelRef: defaultModel, thinkingLevel: "high", smallTextModelRef },
    providers: providers ?? [{ id: "provider", models: [{ id: "model" }, { id: "other" }] }],
  });
  const owner = agent.host.registerOwner(
    "settings",
    bindHandlers(
      ModelSettings,
      {
        get: () => get?.() ?? snapshot,
      },
      { partial: true },
    ),
    [bindEvent(ModelSettingsChangedSchema, EmptySchema, "coalesce", () => true)],
  );
  const services = createServices(() =>
    agent.host.client({ caller: "quick-chat-test", trusted: true }),
  );
  return {
    ...agent,
    agent,
    services,
    snapshot: () => snapshot,
    update(
      modelRef: string,
      providers = snapshot.providers,
      smallTextModelRef = snapshot.defaults?.smallTextModelRef,
    ) {
      snapshot = create(ModelSettingsSnapshotSchema, {
        ...snapshot,
        revision: snapshot.revision + 1n,
        defaults: create(ModelDefaultsSchema, {
          modelRef,
          thinkingLevel: "low",
          smallTextModelRef,
        }),
        providers,
      });
      owner.publish(
        ModelSettingsChangedSchema.typeName,
        toBinary(ModelSettingsChangedSchema, create(ModelSettingsChangedSchema, { snapshot })),
      );
    },
  };
}

function prompt(result: { current: ReturnType<typeof useQuickChat> }, text: string) {
  act(() => result.current.onDraftChange(text));
  act(() => result.current.onSend());
}

test("an attachment-only draft sends validated image and file references", async () => {
  const app = fixture(
    "model",
    create(ModelSettingsSnapshotSchema, {
      providers: [
        {
          id: "provider",
          models: [
            { id: "model", input: [ModelInput.TEXT] },
            { id: "vision", input: [ModelInput.TEXT, ModelInput.IMAGE] },
          ],
        },
      ],
    }).providers,
  );
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockResolvedValue({ width: 1, height: 1, close() {} }),
  );
  const file = new File(["你好"], "notes.txt", { type: "text/plain" });
  const image = new File([pngHeader], "screenshot.png", { type: "image/png" });
  await act(async () => {
    await result.current.onAddAttachments([image, file]);
  });
  await waitFor(() => expect(result.current.draftAttachments).toHaveLength(2));
  expect(result.current.attachmentProblem).toContain("当前模型不支持图片");
  act(() => result.current.onSend());
  expect(app.requests).toHaveLength(0);

  act(() => result.current.onModelChange("vision"));
  act(() => result.current.onDraftChange("a".repeat(64 * 1024)));
  expect(result.current.attachmentProblem).toContain("合计最多 64 KiB");
  act(() => result.current.onDraftChange(""));
  expect(result.current.attachmentProblem).toBeUndefined();

  const pdf = new File(["%PDF-1"], "sample.pdf", { type: "application/pdf" });
  await act(async () => {
    await expect(result.current.onAddAttachments([pdf])).rejects.toThrow(
      "仅支持直接发送普通的文本文件",
    );
  });
  expect(result.current.error).toBe("");
  expect(result.current.attaching).toBe(false);
  expect(result.current.draftAttachments).toHaveLength(2);

  act(() => result.current.onSend());
  await waitFor(() => expect(result.current.draftAttachments).toHaveLength(0));
  const request = app.requests[0];
  expect(request.input.map((block) => block.content)).toMatchObject([
    { case: "attachment", value: { name: "screenshot.png", kind: AgentAttachmentKind.IMAGE } },
    { case: "attachment", value: { name: "notes.txt", kind: AgentAttachmentKind.FILE } },
  ]);
  const message = result.current.messages.find((item) => item.role === "user");
  const imageInput = message?.input?.[0]?.content;
  const imageId = imageInput?.case === "attachment" ? imageInput.value.attachmentId : "";
  expect(imageId).toBeTruthy();
  await expect(result.current.onReadAttachment?.(imageId)).resolves.toEqual(pngHeader);
});

function renderAttachmentComposer(app: ReturnType<typeof fixture>) {
  function Chat() {
    return (
      <QuickChatPanel
        {...useQuickChat(app.services)}
        expanded
        search={null}
        onCollapse={() => {}}
      />
    );
  }
  render(<Chat />, { reactStrictMode: true });
  return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "快速对话输入" });
}

test("an upload spanning run completion leaves the draft ready for a new run", async () => {
  const app = fixture();
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "first");
  await waitFor(() => expect(result.current.generating).toBe(true));

  act(() => result.current.onDraftChange("next"));
  await act(async () => {
    await result.current.onAddAttachments([new File(["next"], "next.txt")]);
  });
  const upload = app.holdAttachmentUpload();
  act(() => result.current.onSend());
  await upload.pending;
  act(() => app.finish());
  act(upload.release);

  await waitFor(() => expect(result.current.error).toContain("本轮已结束"));
  expect(result.current.queueRetryPending).toBe(false);
  expect(result.current.draft).toBe("next");
  expect(result.current.draftAttachments).toHaveLength(1);

  act(() => result.current.onSend());
  await waitFor(() => expect(app.requests).toHaveLength(2));
  expect(app.requests[1].input.map(({ content }) => content)).toMatchObject([
    { case: "text", value: "next" },
    { case: "attachment", value: { name: "next.txt" } },
  ]);
  act(() => app.finish());
});

test.each(["running", "idle"])(
  "a queue retry uses the original attachment when %s",
  async (state) => {
    const app = fixture();
    const editor = renderAttachmentComposer(app);
    fireEvent.change(editor, { target: { value: "first" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toBeEnabled());
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(app.requests).toHaveLength(1));
    await waitFor(() => expect(editor).toHaveValue(""));

    const file = new File(["original contents"], "notes.txt");
    fireEvent.paste(editor, { clipboardData: { files: [file] } });
    const remove = await screen.findByRole("button", { name: "移除附件 notes.txt" });
    app.failNextQueueBeforeAcceptance();
    fireEvent.keyDown(editor, { key: "Enter" });
    const retry = await screen.findByRole("button", { name: "重试上一条消息" });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(remove);
    expect(retry).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("排队结果尚未确认");
    fireEvent.paste(editor, { clipboardData: { files: [file] } });
    await screen.findByRole("button", { name: "移除附件 notes.txt" });

    if (state === "idle") act(() => app.finish());
    fireEvent.click(retry);
    if (state === "idle") {
      await waitFor(() => expect(app.requests).toHaveLength(2));
      expect(app.requests[1].inputId).toBe(app.queueRequests[0].inputId);
      expect(app.requests[1].input).toEqual(app.queueRequests[0].input);
    } else {
      await waitFor(() => expect(app.agent.session?.queuedInputs).toHaveLength(1));
    }
    expect(app.queueRequests).toHaveLength(2);
    expect(app.queueRequests[1]).toEqual(app.queueRequests[0]);
    await waitFor(() => expect(retry).toHaveAccessibleName("发送消息"));
    expect(screen.getByRole("button", { name: "移除附件 notes.txt" })).toBeVisible();
    act(() => app.finish());
  },
);

test("adding an image while a submission is pending clears its already sent text", async () => {
  const app = fixture("vision", visionProviders);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockResolvedValue({ width: 1, height: 1, close() {} }),
  );
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  act(() => result.current.onDraftChange("sent words"));
  await act(async () => {
    await result.current.onAddAttachments([new File(["sent"], "sent.txt")]);
  });
  const upload = app.holdAttachmentUpload();
  act(() => result.current.onSend());
  await upload.pending;
  await act(async () => {
    const image = new File([pngHeader], "next.png", { type: "image/png" });
    await result.current.onAddAttachments([image], undefined, () => "sent words".length);
  });
  expect(result.current.draft).toBe("sent words[图 #1]");
  act(upload.release);

  await waitFor(() => expect(result.current.draft).toBe("[图 #1]"));
  expect(result.current.draftAttachments.map(({ attachment }) => attachment.name)).toEqual([
    "next.png",
  ]);
  expect(app.requests[0].input[0].content).toEqual({ case: "text", value: "sent words" });
  act(() => app.finish());
});

test("pasting a literal image label keeps the actual chip and its outgoing position", async () => {
  const app = fixture("vision", visionProviders);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockResolvedValue({ width: 1, height: 1, close() {} }),
  );
  const composer = renderAttachmentComposer(app);
  fireEvent.change(composer, { target: { value: "前文后文" } });
  composer.setSelectionRange(2, 2);
  const file = new File([pngHeader], "shot.png", { type: "image/png" });
  fireEvent.paste(composer, { clipboardData: { files: [file] } });
  await screen.findByRole("button", { name: "移除附件 shot.png" });

  const editor = screen.getByRole("textbox", { name: "快速对话输入" });
  const chip = within(editor).getByText("[图 #1]");
  const selection = document.getSelection();
  selection?.collapse(chip.previousSibling, 0);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.paste(editor, { clipboardData: { files: [], getData: () => "[图 #1] " } });
  expect(chip.previousSibling?.textContent).toBe("[图 #1] 前文");

  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(app.requests).toHaveLength(1));
  expect(app.requests[0].input.map(({ content }) => content)).toMatchObject([
    { case: "text", value: "[图 #1] 前文[图 #1]" },
    { case: "attachment", value: { name: "shot.png" } },
    { case: "text", value: "后文" },
  ]);
  act(() => app.finish());
});

test("an invalid pasted attachment shows a page toast outside the conversation", async () => {
  const composer = renderAttachmentComposer(fixture());
  fireEvent.change(composer, { target: { value: "未发送的草稿" } });
  const pdf = new File(["%PDF-1"], "sample.pdf", { type: "application/pdf" });
  fireEvent.paste(composer, { clipboardData: { files: [pdf] } });

  const toast = await screen.findByRole("alert");
  expect(toast).toHaveTextContent(/^仅支持直接发送普通的文本文件$/u);
  expect(toast.parentElement).toBe(document.body);
  expect(screen.getByRole("region", { name: "对话消息" })).not.toContainElement(toast);
  expect(composer).toHaveValue("未发送的草稿");
});

test.each([
  { entry: "paste", typedDuringDecoding: "" },
  { entry: "picker", typedDuringDecoding: "" },
  { entry: "paste", typedDuringDecoding: "处理中" },
  { entry: "picker", typedDuringDecoding: "处理中" },
])(
  "adding an image through $entry keeps the caret (typed during decoding: '$typedDuringDecoding')",
  async ({ entry, typedDuringDecoding }) => {
    let finishDecoding!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishDecoding = resolve;
    });
    const decodeImage = vi.fn(async () => {
      await pending;
      return { width: 1, height: 1, close() {} };
    });
    vi.stubGlobal("createImageBitmap", decodeImage);

    const composer = renderAttachmentComposer(fixture("vision", visionProviders));
    fireEvent.change(composer, { target: { value: "前文后文" } });
    composer.setSelectionRange(2, 2);
    const image = new File([pngHeader], "capture.png", { type: "image/png" });
    if (entry === "paste") {
      fireEvent.paste(composer, { clipboardData: { files: [image] } });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "添加附件" }));
      fireEvent.click(screen.getByRole("button", { name: "图片" }));
      fireEvent.change(screen.getByLabelText("选择图片"), { target: { files: [image] } });
    }

    await waitFor(() => expect(decodeImage).toHaveBeenCalledOnce());
    if (typedDuringDecoding) {
      fireEvent.change(composer, { target: { value: `前文${typedDuringDecoding}后文` } });
      const cursor = 2 + typedDuringDecoding.length;
      composer.setSelectionRange(cursor, cursor);
    }
    finishDecoding();
    await waitFor(() => expect(screen.getByText("[图 #1]")).toBeInTheDocument());

    const editor = screen.getByRole("textbox", { name: "快速对话输入" });
    expect(editor).toHaveFocus();
    fireEvent.paste(editor, { clipboardData: { files: [], getData: () => "继续" } });
    expect(editor).toHaveTextContent(`前文[图 #1]${typedDuringDecoding}继续后文`);
  },
);

test("pasting a large image compresses it and sends it at the reference position", async () => {
  const app = fixture("vision", visionProviders);
  const source = new Blob([pngHeader, new Uint8Array(4 * 1024 * 1024)], { type: "image/png" });
  const webp = new TextEncoder().encode("RIFFxxxxWEBP");
  const close = vi.fn();
  const drawImage = vi.fn();
  const encode = vi
    .fn()
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce(new Blob([webp], { type: "image/webp" }));
  const canvas = vi.fn(
    class {
      convertToBlob = encode;
      getContext() {
        return { drawImage };
      }
    },
  );
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockResolvedValue({ width: 4000, height: 4000, close }),
  );
  vi.stubGlobal("OffscreenCanvas", canvas);

  const composer = renderAttachmentComposer(app);
  fireEvent.change(composer, { target: { value: "前文后文" } });
  composer.setSelectionRange(2, 2);
  const image = new File([source], "capture.png", { type: "image/png" });
  fireEvent.paste(composer, { clipboardData: { files: [image] } });

  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "快速对话输入" })).toHaveTextContent(
      "前文[图 #1]后文",
    ),
  );
  const editor = screen.getByRole("textbox", { name: "快速对话输入" });
  const chip = within(editor).getByText("[图 #1]");
  expect(chip).toHaveAttribute("contenteditable", "false");
  expect(chip).toHaveClass("quick-chat-image-reference");
  expect(screen.getByText("[图 #1] capture.png")).toBeInTheDocument();
  expect(canvas).toHaveBeenCalledWith(1600, 1600);
  expect(encode).toHaveBeenNthCalledWith(1, { type: "image/png", quality: 0.85 });
  expect(encode).toHaveBeenNthCalledWith(2, { type: "image/webp", quality: 0.85 });
  expect(close).toHaveBeenCalledOnce();

  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(app.requests).toHaveLength(1));
  const input = app.requests[0].input.map((item) => item.content);
  expect(input).toMatchObject([
    { case: "text", value: "前文[图 #1]" },
    { case: "attachment", value: { mimeType: "image/webp", sizeBytes: webp.byteLength } },
    { case: "text", value: "后文" },
  ]);

  const history = await screen.findByRole("article", { name: "用户消息" });
  const blocks = Array.from(history.firstElementChild?.children ?? []);
  expect(blocks[0]).toHaveTextContent("前文[图 #1]");
  expect(within(blocks[0] as HTMLElement).getByText("[图 #1]")).toHaveClass(
    "quick-chat-image-reference",
  );
  expect(blocks[1]).toHaveTextContent("capture.png");
  expect(blocks[2]).toHaveTextContent("后文");
});

test.each(["Backspace", "Delete"])(
  "%s removes a whole image chip and its attachment",
  async (key) => {
    const app = fixture("vision", visionProviders);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ width: 1, height: 1, close() {} }),
    );
    const composer = renderAttachmentComposer(app);
    fireEvent.change(composer, { target: { value: "前文后文" } });
    composer.setSelectionRange(2, 2);
    const image = new File([pngHeader], "capture.png", { type: "image/png" });
    fireEvent.paste(composer, { clipboardData: { files: [image] } });

    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "快速对话输入" })).toHaveTextContent(
        "前文[图 #1]后文",
      );
    });
    const editor = screen.getByRole("textbox", { name: "快速对话输入" });
    const chip = within(editor).getByText("[图 #1]");
    const caret = document.createRange();
    if (key === "Backspace") caret.setStartAfter(chip);
    else caret.setStartBefore(chip);
    caret.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
    fireEvent(document, new Event("selectionchange"));

    fireEvent.keyDown(editor, { key });
    const restored = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "快速对话输入",
    });
    expect(restored).toHaveValue("前文后文");
    expect(restored).toHaveFocus();
    expect(screen.queryByRole("group", { name: "待发送附件" })).toBeNull();
    await waitFor(() => expect(restored.selectionStart).toBe(2));
  },
);

test("typing during image preparation and editing queued text preserve the image reference", async () => {
  const app = fixture("vision", visionProviders);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockResolvedValue({ width: 1, height: 1, close() {} }),
  );
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "first");
  await waitFor(() => expect(app.requests).toHaveLength(1));

  act(() => result.current.onDraftChange("前文"));
  const image = new File([pngHeader], "capture.png", { type: "image/png" });
  await act(async () => {
    const adding = result.current.onAddAttachments([image], undefined, () => 2);
    result.current.onDraftChange("前文后文");
    await adding;
  });
  expect(result.current.draft).toBe("前文[图 #1]后文");

  const second = new File([pngHeader], "second.png", { type: "image/png" });
  await act(async () => {
    await result.current.onAddAttachments([second], "image", () => 0);
  });
  act(() => result.current.onSend());
  await waitFor(() => {
    expect(result.current.queuedInputs[0]?.text).toBe("[图 #2]前文[图 #1]后文");
  });
  await act(async () => {
    const id = result.current.queuedInputs[0].id;
    expect(await result.current.onEditQueuedInput(id, "更新[图 #1]\n[图 #2]后文")).toBe(true);
  });
  expect(app.agent.session?.queuedInputs[0].input.map((item) => item.content)).toMatchObject([
    { case: "text", value: "更新[图 #1]" },
    { case: "attachment", value: { name: "capture.png" } },
    { case: "text", value: "\n[图 #2]" },
    { case: "attachment", value: { name: "second.png" } },
    { case: "text", value: "后文" },
  ]);
  expect(result.current.queuedInputs[0].text).toBe("更新[图 #1]\n[图 #2]后文");
});

test("message copy and links use typed System calls and propagate host failures", async () => {
  const app = fixture();
  const copied: string[] = [];
  const opened: string[] = [];
  let fail = false;
  app.host.registerOwner(
    "chat-system",
    bindHandlers(
      System,
      {
        writeClipboardText(request) {
          if (fail) throw new Error("clipboard unavailable");
          copied.push(request.text);
          return create(EmptySchema);
        },
        openUrl(request) {
          if (fail) throw new Error("open failed");
          opened.push(request.url);
          return create(EmptySchema);
        },
      },
      { partial: true },
    ),
  );
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.loading).toBe(false));
  const source = "## 标题\n\n中文🙂与 **原始 Markdown**。\n".repeat(5000);
  await result.current.onCopyMessageText(source);
  await result.current.onOpenMessageUrl("https://example.com/docs");
  expect(copied).toEqual([source]);
  expect(opened).toEqual(["https://example.com/docs"]);
  expect(app.requests).toHaveLength(0);

  fail = true;
  await expect(result.current.onCopyMessageText("retry")).rejects.toThrow();
  await expect(result.current.onOpenMessageUrl("https://example.com")).rejects.toThrow();
  expect(copied).toEqual([source]);
  expect(opened).toEqual(["https://example.com/docs"]);
});

test("Markdown source links reach the typed file opener with their location intact", async () => {
  const app = fixture();
  const links: string[] = [];
  app.host.registerOwner(
    "chat-system",
    bindHandlers(
      System,
      {
        openFileLink(request) {
          links.push(request.href);
          return create(EmptySchema);
        },
      },
      { partial: true },
    ),
  );

  function Reply() {
    const chat = useQuickChat(app.services);
    return (
      <AgentMarkdown
        text={"[WAV](/tmp/wav_pcm_header.h#L19) [File](file:///tmp/source%20file.m:21)"}
        onCopy={chat.onCopyMessageText}
        onOpenUrl={chat.onOpenMessageUrl}
      />
    );
  }

  render(<Reply />);
  fireEvent.click(screen.getByRole("link", { name: "WAV" }));
  fireEvent.click(screen.getByRole("link", { name: "File" }));
  await waitFor(() =>
    expect(links).toEqual(["/tmp/wav_pcm_header.h#L19", "file:///tmp/source%20file.m:21"]),
  );
});

test("the product Panel renders and copies final Markdown via System", async () => {
  const app = fixture();
  const copied: string[] = [];
  app.host.registerOwner(
    "panel-system",
    bindHandlers(
      System,
      {
        writeClipboardText(request) {
          copied.push(request.text);
          return create(EmptySchema);
        },
      },
      { partial: true },
    ),
  );

  function Chat() {
    const chat = useQuickChat(app.services);
    return <QuickChatPanel {...chat} expanded search={<div />} onCollapse={() => {}} />;
  }
  render(<Chat />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "快速对话输入" })).toBeEnabled());
  fireEvent.change(screen.getByRole("textbox", { name: "快速对话输入" }), {
    target: { value: "show Markdown" },
  });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(app.requests).toHaveLength(1));
  expect(screen.getByRole("status", { name: "模型正在生成" })).toBeVisible();
  act(() => app.finish(AgentRunStatus.COMPLETED, "**final answer**", "process reasoning"));
  expect(await screen.findByText("final answer")).toHaveProperty("tagName", "STRONG");
  for (const element of screen.getAllByText("process reasoning")) {
    expect(element).not.toBeVisible();
  }
  fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
  await waitFor(() => expect(copied).toEqual(["**final answer**"]));
  fireEvent.click(screen.getByRole("button", { name: "展开执行过程" }));
  expect(screen.getByText("思考过程")).toBeVisible();
  expect(screen.queryByLabelText("模型正在生成")).toBeNull();
});

test("startup restores the last updated unarchived session and remount preserves an explicit new chat", async () => {
  const app = fixture();
  const previous = new AgentChatClient(app.services);
  const detach = previous.observe(() => {});
  const config = create(AgentModelConfigSchema, { modelRef: "other", reasoning: "low" });
  await previous.send("older conversation", config);
  app.finish();
  await waitFor(() => expect(previous.busy).toBe(false));
  const first = app.sessions.get(previous.session?.sessionId ?? "");
  await previous.newConversation();
  await previous.send("newer conversation", config);
  app.finish();
  await waitFor(() => expect(previous.busy).toBe(false));
  const second = app.sessions.get(previous.session?.sessionId ?? "");
  const archived = (
    await app.services.getAgent().createSession(
      create(CreateSessionRequestSchema, {
        clientRequestId: agentIdentity(),
        config,
      }),
    )
  ).session;
  const archivedState = app.sessions.get(archived?.sessionId ?? "");
  if (!first || !second || !archivedState) throw new Error("Missing fixture sessions");
  first.createdAtMs = 1n;
  first.updatedAtMs = 300n;
  second.createdAtMs = 2n;
  second.updatedAtMs = 200n;
  archivedState.updatedAtMs = 400n;
  archivedState.archived = true;
  detach();

  // New Services creates a fresh renderer client, as after an application restart.
  const services = createServices(() => app.host.client({ caller: "restarted", trusted: true }));
  const restored = renderHook(() => useQuickChat(services));
  await waitFor(() => expect(restored.result.current.sessionId).toBe(first.sessionId));
  await waitFor(() => expect(restored.result.current.loading).toBe(false));
  expect(restored.result.current.messages[0].text).toBe("older conversation");
  expect(restored.result.current.messages[1].blocks).toMatchObject([
    { kind: "reasoning", text: "reason" },
    { kind: "text", text: "answer" },
  ]);
  expect(restored.result.current.selectedModelRef).toBe("other");
  expect(restored.result.current.reasoning).toBe("low");
  expect(app.requests).toHaveLength(2);
  expect(app.agent.counts.created).toBe(3);
  act(() => restored.result.current.onNewConversation());
  await waitFor(() => expect(restored.result.current.sessionId).toBeNull());
  restored.unmount();
  const remounted = renderHook(() => useQuickChat(services));
  await waitFor(() => expect(remounted.result.current.loading).toBe(false));
  expect(remounted.result.current.sessionId).toBeNull();
  expect(remounted.result.current.messages).toEqual([]);
});

test("startup with no unarchived sessions keeps a blank chat without creating a session", async () => {
  const app = fixture();
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  expect(result.current.sessionId).toBeNull();
  expect(result.current.messages).toEqual([]);
  expect(app.agent.counts.created).toBe(0);
});

test("default model drives Agent input; history comes from the session projection", async () => {
  const app = fixture();
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "remember apple");
  await waitFor(() => expect(app.requests).toHaveLength(1));
  expect(app.agent.session?.config).toMatchObject({ modelRef: "model", reasoning: "high" });
  expect(app.requests[0].config).toBeUndefined();
  expect(app.requests[0].input).toHaveLength(1);
  act(() => app.finish());
  await waitFor(() => expect(result.current.generating).toBe(false));
  expect(result.current.messages[1]).toMatchObject({
    blocks: [
      { kind: "reasoning", text: "reason" },
      { kind: "text", text: "answer" },
    ],
    status: "complete",
  });
  act(() => app.update("other"));
  await waitFor(() => expect(app.snapshot().defaults?.modelRef).toBe("other"));
  prompt(result, "what did I say?");
  await waitFor(() => expect(app.requests).toHaveLength(2));
  expect(app.requests[1].config).toBeUndefined();
  expect(app.agent.session?.config).toMatchObject({ modelRef: "model", reasoning: "high" });
  expect(app.requests[1].sessionId).toBe(app.requests[0].sessionId);
  expect(app.requests[1].input[0].content.value).toBe("what did I say?");
  act(() => app.finish());
  await waitFor(() => expect(result.current.messages).toHaveLength(4));
});

test("Stop waits for terminal; new conversation retains history after settlement; unmount only disconnects", async () => {
  const app = fixture();
  const { result, unmount } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "first");
  await waitFor(() => expect(app.requests).toHaveLength(1));
  act(() => result.current.onStop());
  await waitFor(() => expect(app.agent.counts.interrupted).toBe(1));
  expect(result.current.generating).toBe(true);
  act(() => app.finish(AgentRunStatus.INTERRUPTED, "partial"));
  await waitFor(() => expect(result.current.generating).toBe(false));
  expect(result.current.messages[1]).toMatchObject({
    blocks: [{ kind: "reasoning" }, { kind: "text", text: "partial" }],
    status: "cancelled",
  });
  prompt(result, "second");
  await waitFor(() => expect(app.requests).toHaveLength(2));
  act(() => result.current.onNewConversation());
  await waitFor(() => expect(app.agent.counts.interrupted).toBe(2));
  expect(app.agent.counts.deleted).toBe(0);
  act(() => app.finish(AgentRunStatus.INTERRUPTED));
  expect(app.agent.counts.deleted).toBe(0);
  await waitFor(() => expect(result.current.messages).toEqual([]));
  prompt(result, "third");
  await waitFor(() => expect(app.requests).toHaveLength(3));
  unmount();
  await waitFor(() => expect(app.agent.counts.observing).toBe(0));
  expect(app.agent.counts.interrupted).toBe(2);
  expect(app.agent.counts.created).toBe(2);
});

test("Continue opens a linked response and keeps the original input once", async () => {
  const app = fixture();
  function Chat() {
    return (
      <QuickChatPanel
        {...useQuickChat(app.services)}
        expanded
        search={<div />}
        onCollapse={() => {}}
      />
    );
  }
  render(<Chat />);
  const composer = screen.getByRole("textbox", { name: "快速对话输入" });
  fireEvent.change(composer, { target: { value: "original question" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => expect(app.requests).toHaveLength(1));
  act(() => app.finish(AgentRunStatus.INTERRUPTED, "partial"));
  const button = await screen.findByRole("button", { name: "继续运行" });
  fireEvent.click(button);
  await waitFor(() => expect(app.agent.session?.runs).toHaveLength(2));
  expect(screen.getAllByLabelText("用户消息")).toHaveLength(1);
  act(() => app.finish(AgentRunStatus.COMPLETED, "answer after continuation"));
  expect(await screen.findByText("answer after continuation")).toBeVisible();
  expect(screen.getAllByLabelText("用户消息")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "继续运行" })).toBeNull();
});

test("no models blocks send; restoring models and missing defaults use first available without updating settings", async () => {
  const app = fixture("", []);
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.loading).toBe(false));
  prompt(result, "blocked");
  expect(app.requests).toHaveLength(0);
  act(() =>
    app.update(
      "",
      create(ModelSettingsSnapshotSchema, {
        providers: [
          { id: "unavailable", unavailableReason: "missing", models: [{ id: "blocked" }] },
          { id: "available", models: [{ id: "first" }] },
        ],
      }).providers,
    ),
  );
  await waitFor(() => expect(result.current.configured).toBe(true));
  act(() => {
    result.current.onSend();
    result.current.onSend();
  });
  await waitFor(() => expect(app.requests).toHaveLength(1));
  expect(app.agent.session?.config?.modelRef).toBe("first");
  expect(app.agent.session?.config?.reasoning).toBeUndefined();
  expect(app.snapshot().defaults?.modelRef).toBe("");
  act(() => app.finish());
});

test("new conversation preserves sessions and drafts; selecting a session restores its messages", async () => {
  const app = fixture();
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "first question");
  await waitFor(() => expect(app.requests).toHaveLength(1));
  const firstId = app.requests[0].sessionId;
  act(() => app.finish());
  await waitFor(() => expect(result.current.generating).toBe(false));
  act(() => result.current.onDraftChange("first draft"));
  act(() => result.current.onNewConversation());
  await waitFor(() => expect(result.current.sessionId).toBeNull());
  expect(result.current.draft).toBe("");
  expect(app.agent.counts.deleted).toBe(0);
  prompt(result, "second question");
  await waitFor(() => expect(app.requests).toHaveLength(2));
  const secondId = app.requests[1].sessionId;
  act(() => app.finish());
  await waitFor(() => expect(result.current.generating).toBe(false));
  act(() => result.current.onDraftChange("second draft"));
  act(() => result.current.onListSessions());
  await waitFor(() => expect(result.current.sessionsLoading).toBe(false));
  expect(result.current.sessions).toEqual(
    expect.arrayContaining([
      { id: firstId, title: "first question" },
      { id: secondId, title: "second question" },
    ]),
  );
  act(() => result.current.onSwitchSession(firstId));
  await waitFor(() => expect(result.current.sessionId).toBe(firstId));
  await waitFor(() => expect(result.current.generating).toBe(false));
  expect(result.current.messages[0].text).toBe("first question");
  expect(result.current.draft).toBe("first draft");
  prompt(result, "continue first");
  await waitFor(() => expect(app.requests).toHaveLength(3));
  expect(app.requests[2].sessionId).toBe(firstId);
  act(() => app.finish(AgentRunStatus.COMPLETED, "answer", "", firstId));
  await waitFor(() => expect(result.current.generating).toBe(false));
  act(() => result.current.onSwitchSession(secondId));
  await waitFor(() => expect(result.current.sessionId).toBe(secondId));
  expect(result.current.messages).toHaveLength(2);
  expect(result.current.draft).toBe("second draft");
});

for (const eventFirst of [true, false]) {
  test(`valid settings recover from initial read failure (event first: ${eventFirst})`, async () => {
    let rejectRead: ((error: Error) => void) | undefined;
    const app = fixture(
      "model",
      undefined,
      () =>
        new Promise<never>((_, reject) => {
          rejectRead = reject;
        }),
    );
    const { result } = renderHook(() => useQuickChat(app.services));
    await waitFor(() => expect(rejectRead).toBeDefined());
    if (eventFirst) {
      act(() => app.update("model"));
      await waitFor(() => expect(result.current.configured).toBe(true));
    }
    await act(async () => rejectRead?.(new Error("read failed")));
    if (!eventFirst) {
      await waitFor(() => expect(result.current.error).toContain("加载默认模型失败"));
      act(() => app.update("model"));
    }
    await waitFor(() => expect(result.current.configured).toBe(true));
    expect(result.current.error).toBe("");
  });
}

test("composer saves selection during a Run and preserves reasoning only when supported", async () => {
  const app = fixture(
    "model",
    create(ModelSettingsSnapshotSchema, {
      providers: [
        {
          id: "provider",
          name: "tctony",
          models: [
            {
              id: "model",
              name: "sol",
              reasoning: true,
              thinkingLevelMapJson: '{"high":"high","low":"low"}',
            },
            { id: "other", name: "luna", reasoning: true, thinkingLevelMapJson: '{"high":"high"}' },
            { id: "plain", name: "text", reasoning: false },
          ],
        },
      ],
    }).providers,
  );
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  expect(result.current.modelOptions[0].label).toBe("tctony/sol");
  prompt(result, "first");
  await waitFor(() => expect(app.requests).toHaveLength(1));
  const runConfig = app.agent.session?.runs[0].config;
  act(() => result.current.onModelChange("other"));
  await waitFor(() => expect(result.current.selectedModelRef).toBe("other"));
  expect(result.current.reasoning).toBe("high");
  expect(app.agent.session?.runs[0].config).toEqual(runConfig);
  act(() => result.current.onModelChange("plain"));
  await waitFor(() => expect(result.current.selectedModelRef).toBe("plain"));
  expect(result.current.reasoning).toBe("");
  act(() => app.finish());
  await waitFor(() => expect(result.current.generating).toBe(false));
  prompt(result, "next");
  await waitFor(() => expect(app.requests).toHaveLength(2));
  expect(app.requests[1].config).toBeUndefined();
  expect(app.agent.session?.runs[1].config?.modelRef).toBe("plain");
});

test("model warning persists through sending and clears only after a lookup success event", async () => {
  const app = fixture();
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "first");
  await waitFor(() => expect(app.requests).toHaveLength(1));
  const sessionId = result.current.sessionId ?? "";
  act(() =>
    app.emit(
      create(AgentEventSchema, {
        payload: {
          case: "sessionModelInfoWarningUpdated",
          value: {
            sessionId,
            providerName: "tctony",
            modelName: "sol",
            warning: { modelRef: "model", code: ModelInfoWarningCode.UNAVAILABLE },
          },
        },
      }),
    ),
  );
  await waitFor(() =>
    expect(result.current.modelHint).toBe("tctony/sol 模型配置获取失败，部分功能可能出现异常"),
  );
  expect(result.current.error).toBe("");
  act(() => app.finish());
  await waitFor(() => expect(result.current.generating).toBe(false));
  prompt(result, "send despite missing info");
  await waitFor(() => expect(app.requests).toHaveLength(2));
  expect(result.current.modelHint).toContain("模型配置获取失败");
  act(() =>
    app.emit(
      create(AgentEventSchema, {
        payload: {
          case: "sessionModelInfoWarningUpdated",
          value: { sessionId, providerName: "tctony", modelName: "sol" },
        },
      }),
    ),
  );
  await waitFor(() => expect(result.current.modelHint).toBeUndefined());
});

test("failed selection save keeps the committed model and sending remains possible", async () => {
  const app = fixture();
  const { result } = renderHook(() => useQuickChat(app.services));
  await waitFor(() => expect(result.current.configured).toBe(true));
  prompt(result, "first");
  await waitFor(() => expect(app.requests).toHaveLength(1));
  act(() => app.finish());
  await waitFor(() => expect(result.current.generating).toBe(false));
  app.failNextConfig();
  act(() => result.current.onModelChange("other"));
  await waitFor(() => expect(result.current.configSaving).toBe(false));
  await waitFor(() => expect(result.current.error).toContain("保存会话模型设置失败"));
  expect(result.current.selectedModelRef).toBe("model");
  expect(result.current.configured).toBe(true);
  prompt(result, "continue original");
  await waitFor(() => expect(app.requests).toHaveLength(2));
  expect(app.agent.session?.runs[1].config?.modelRef).toBe("model");
});

test("running conversation sends queued messages and promotes the first with Enter", async () => {
  const app = fixture();
  function Chat() {
    return (
      <QuickChatPanel
        {...useQuickChat(app.services)}
        expanded
        search={<div />}
        onCollapse={() => {}}
      />
    );
  }
  render(<Chat />);
  const composer = screen.getByRole("textbox", { name: "快速对话输入" });
  fireEvent.change(composer, { target: { value: "first" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toBeEnabled());
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() => expect(app.requests).toHaveLength(1));
  fireEvent.change(composer, { target: { value: "follow up" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  const queue = await screen.findByLabelText("待发送消息");
  await waitFor(() => expect(within(queue).getByText("follow up")).toBeInTheDocument());
  expect(composer).toHaveValue("");
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() => expect(within(queue).getByText("插入引导")).toBeInTheDocument());
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() => expect(within(queue).getByText("正在打断")).toBeInTheDocument());
});
