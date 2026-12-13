const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdir, mkdtemp, readdir, rename, rm, stat } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Worker } = require("node:worker_threads");
const { bundledWorkerUrl } = require("../../../scripts/tests/bundled-worker.cjs");

test("attachments reach the first provider request, follow-up queue and reopened history", {
  timeout: 30000,
}, async () => {
  const { Agent } = require("xiaowei-agent");
  const { Storage } = require("xiaowei-rust");
  const { create } = await import("@bufbuild/protobuf");
  const pb = await import("proto-desktop-ts");
  const { bindClient, bindStreamClient } = await import("xiaowei-gateway");
  const { GatewayHost } = await import("xiaowei-gateway/host");
  const { attachRustNapi } = await import("xiaowei-gateway/rust-napi");
  const { attachWorker } = await import("xiaowei-gateway/worker-host");
  const { agentIdentity: id } = await import(
    "../../src/renderer/src/components/agent-chat/identity"
  );
  const root = await mkdtemp(join(tmpdir(), "xiaowei-attachments-"));
  const requests = [];
  let releaseFirst;
  const holdFirst = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const model = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    if (requests.length === 1) await holdFirst;
    outgoing.writeHead(200, { "content-type": "text/event-stream" });
    const reply = {
      id: `fixture-${requests.length}`,
      model: "vision",
      choices: [
        { index: 0, delta: { role: "assistant", content: "received" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 1000, completion_tokens: 2, total_tokens: 1002 },
    };
    outgoing.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
  });
  const host = new GatewayHost();
  let agent;
  let endpoint;
  let worker;
  let settings;
  let observer;
  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const vision = {
      id: "vision",
      modelId: "vision",
      name: "vision",
      api: "openai-completions",
      provider: "openai",
      providerName: "fixture",
      reasoning: false,
      input: ["text", "image"],
      maxTokens: 4096,
      contextWindow: 32000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      apiKey: "fixture-model-key",
      baseUrl: `http://127.0.0.1:${model.address().port}`,
    };
    worker = await attachWorker(
      host,
      "llm",
      new Worker(bundledWorkerUrl, {
        workerData: { models: [vision, { ...vision, id: "text", input: ["text"] }] },
      }),
    );
    const database = await Storage.open(join(root, "settings.sqlite"));
    settings = await attachRustNapi(
      host,
      "settings",
      database.createSettingsGatewayEndpoint("darwin"),
    );
    const open = async () => {
      agent = await Agent.open(join(root, "agent"));
      endpoint = await attachRustNapi(host, "agent", agent.createGatewayEndpoint());
    };
    await open();
    const client = host.client({ caller: "attachment-fixture", trusted: true });
    const api = bindClient(pb.Agent, client);
    const stream = bindStreamClient(pb.Agent, client);
    const { session } = await api.createSession(
      create(pb.CreateSessionRequestSchema, {
        clientRequestId: id(),
        config: { modelRef: "vision" },
      }),
    );
    const sessionId = session.sessionId;
    const persisted = join(root, "agent", "attachments", sessionId);
    const legacy = join(session.cwd, "attachments");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEfk" +
        "AAAAASUVORK5CYII=",
      "base64",
    );
    const fileText = "attachment-only value: 蘋果 42";
    const document = Buffer.from(fileText);
    const store = (name, kind, mimeType, data) =>
      create(pb.StoreAttachmentRequestSchema, {
        sessionId,
        attachment: { attachmentId: id(), name, kind, mimeType, sizeBytes: data.length },
        data,
      });
    const image = store("shot.png", pb.AgentAttachmentKind.IMAGE, "image/png", png);
    const file = store("notes.txt", pb.AgentAttachmentKind.FILE, "text/plain", document);
    const invalid = store(
      "broken.txt",
      pb.AgentAttachmentKind.FILE,
      "text/plain",
      Uint8Array.of(0),
    );
    await assert.rejects(
      api.storeAttachment(invalid),
      (error) => error.detail.code === "INVALID_ARGUMENT",
    );
    assert.equal((await api.storeAttachment(image)).$typeName, "google.protobuf.Empty");
    await api.storeAttachment(image);
    await api.storeAttachment(file);
    const attach = ({ attachment }) => ({ content: { case: "attachment", value: attachment } });
    const text = (value) => ({ content: { case: "text", value } });
    const start = create(pb.StartRunRequestSchema, {
      sessionId,
      inputId: id(),
      input: [text("before [图 #1]"), attach(image), text("after"), attach(file)],
    });
    await assert.rejects(
      api.startRun(
        create(pb.StartRunRequestSchema, {
          sessionId,
          inputId: start.inputId,
          input: start.input,
          config: { modelRef: "text" },
        }),
      ),
      (error) =>
        error.detail.code === "INVALID_ARGUMENT" && error.detail.message.includes("不支持图片"),
    );
    observer = await stream.subscribeSession(
      create(pb.SubscribeSessionRequestSchema, { sessionId }),
    );
    const nextCompleted = async () => {
      for (;;) {
        const { value, done } = await observer.next();
        assert.equal(done, false);
        if (value.payload.case === "runCompleted") return value.payload.value.run;
      }
    };
    const { run } = await api.startRun(start);
    const queuedInput = create(pb.QueueInputRequestSchema, {
      sessionId,
      inputId: id(),
      input: [attach(file)],
    });
    const queued = await api.queueInput(queuedInput);
    assert.deepEqual(queued.input.input, queuedInput.input);
    await api.editQueuedInput(
      create(pb.EditQueuedInputRequestSchema, {
        sessionId,
        inputId: queuedInput.inputId,
        input: [text("second input"), attach(file)],
      }),
    );
    releaseFirst();
    assert.equal((await nextCompleted()).status, pb.AgentRunStatus.COMPLETED);
    assert.equal((await nextCompleted()).status, pb.AgentRunStatus.COMPLETED);
    assert.equal(requests.length, 2);
    const users = (request) => request.messages.filter((message) => message.role === "user");
    const firstInput = users(requests[0])[0].content;
    assert.deepEqual(
      firstInput.map((part) => part.type),
      ["text", "image_url", "text", "text", "text"],
    );
    assert.equal(firstInput[0].text, "before [图 #1]");
    assert.equal(firstInput[1].image_url.url, `data:image/png;base64,${png.toString("base64")}`);
    assert.equal(firstInput[2].text, "after");
    assert.ok(firstInput[3].text.includes(fileText));
    assert.match(firstInput[4].text, /<system-reminder>.*user local/);
    assert.deepEqual(users(requests[1])[0].content, firstInput);
    assert.ok(JSON.stringify(users(requests[1]).at(-1)).includes("second input"));
    assert.ok(JSON.stringify(users(requests[1]).at(-1)).includes(fileText));

    for (let index = 0; index < 34; index++) {
      await api.storeAttachment(
        store(`unused-${index}.txt`, pb.AgentAttachmentKind.FILE, "text/plain", document),
      );
    }
    const files = await readdir(persisted);
    assert.equal(files.length, 32 + 2);
    assert.ok(files.includes(image.attachment.attachmentId));
    assert.ok(files.includes(file.attachment.attachmentId));

    await observer.cancel();
    observer = undefined;
    await agent.close();
    await endpoint.close();
    await mkdir(legacy);
    const imageFolder = image.attachment.attachmentId;
    await rename(join(persisted, imageFolder), join(legacy, imageFolder));
    await open();
    const history = await api.readSession(
      create(pb.ReadSessionRequestSchema, {
        sessionId,
        includeRuns: true,
      }),
    );
    const userItem = history.session.runs[0].items[0].content;
    assert.equal(userItem.case, "userMessage");
    assert.deepEqual(userItem.value.content, start.input);
    assert.equal((await api.startRun(start)).run.runId, run.runId);
    assert.equal(requests.length, 2);
    assert.ok((await stat(join(persisted, imageFolder))).isDirectory());
    await rm(legacy, { recursive: true });
    const read = await api.readAttachment(
      create(pb.ReadAttachmentRequestSchema, {
        sessionId,
        attachmentId: image.attachment.attachmentId,
      }),
    );
    assert.deepEqual(Buffer.from(read.data), png);
    assert.deepEqual(read.attachment, image.attachment);

    observer = await stream.subscribeSession(
      create(pb.SubscribeSessionRequestSchema, { sessionId }),
    );
    await api.startRun(
      create(pb.StartRunRequestSchema, {
        sessionId,
        inputId: id(),
        input: [text("after workspace cleanup")],
      }),
    );
    assert.equal((await nextCompleted()).status, pb.AgentRunStatus.COMPLETED);
    assert.ok(JSON.stringify(users(requests[2])).includes(png.toString("base64")));

    const latest = await api.readSession(create(pb.ReadSessionRequestSchema, { sessionId }));
    const deletion = await api.deleteSession(
      create(pb.DeleteSessionRequestSchema, {
        targets: [{ sessionId, expectedMetadataRevision: latest.session.metadataRevision }],
      }),
    );
    assert.equal(deletion.results[0].status, pb.DeleteSessionStatus.DELETED);
    await assert.rejects(stat(persisted), { code: "ENOENT" });
  } finally {
    releaseFirst();
    await observer?.cancel().catch(() => {});
    await agent?.close();
    await endpoint?.close();
    await worker?.close();
    await settings?.close();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
