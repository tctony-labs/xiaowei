import { batch, cleanup, signal } from "nsh";

type Message = { user: string; reply: string; status: "running" | "done" | "stopped" | "failed" };

export type Respond = (
  text: string,
  append: (delta: string) => void,
  signal: AbortSignal,
) => Promise<void>;

export function createConversation(respond?: Respond) {
  const draft = signal("");
  const messages = signal<Message[]>([]);
  const notice = signal("");
  const running = () => messages().at(-1)?.status === "running";
  let current: AbortController | undefined;
  let noticeTimeout: ReturnType<typeof setTimeout> | undefined;

  function finish(status: "done" | "stopped" | "failed") {
    const last = messages().at(-1);
    if (last?.status !== "running") return;
    current = undefined;
    messages.set([...messages().slice(0, -1), { ...last, status }]);
  }

  async function send() {
    const user = draft().trim();
    if (!user || running()) return;
    if (!respond) {
      clearTimeout(noticeTimeout);
      notice.set("对话服务暂未开放，消息未发送。");
      noticeTimeout = setTimeout(() => notice.set(""), 3000);
      return;
    }

    const controller = new AbortController();
    current = controller;
    const previous = messages();
    let reply = "";

    function append(delta: string) {
      if (controller.signal.aborted) return;
      reply += delta;
      messages.set([...previous, { user, reply, status: "running" }]);
    }

    batch(() => {
      draft.set("");
      append("");
    });
    try {
      await respond(user, append, controller.signal);
      if (!controller.signal.aborted) finish(reply ? "done" : "failed");
    } catch {
      if (!controller.signal.aborted) finish("failed");
    }
  }

  function stop() {
    current?.abort();
    finish("stopped");
  }

  cleanup(() => {
    clearTimeout(noticeTimeout);
    current?.abort();
  });
  return { draft, messages, notice, running, send, stop };
}
