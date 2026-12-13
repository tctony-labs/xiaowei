import { create } from "@bufbuild/protobuf";
import { batch, cleanup, effect, signal } from "nsh";
import { ChatStatus, type ChatTurn, ChatTurnSchema } from "proto-mobile-ts";
import type { ChatClient } from "../gateway";

type Session = { id: string; api: ChatClient };

export function createConversation(client: () => ChatClient | undefined) {
  const draft = signal("");
  const history = signal<ChatTurn[] | undefined>(undefined);
  const loading = () => history() === undefined;
  const messages = () => history() ?? [];
  const notice = signal("");
  const request = signal<Session | undefined>(undefined);
  const pending = () => Boolean(request());
  const sent = signal("");
  const running = () => messages().at(-1)?.status === ChatStatus.RUNNING;

  let session: Session | undefined;
  let noticeTimeout: ReturnType<typeof setTimeout> | undefined;

  function notify(message: string) {
    clearTimeout(noticeTimeout);
    notice.set(message);
    noticeTimeout = setTimeout(() => notice.set(""), 3000);
  }

  effect(() => {
    const api = client();
    if (!api) return;

    let observer: AbortController;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let failures = 0;

    const observe = async () => {
      observer = new AbortController();
      const { signal } = observer;
      try {
        await api.observe(signal, (update) => {
          if (signal.aborted) return;
          if (update.snapshot) {
            session = { id: update.sessionId, api };
            history.set(update.turns);
            delay = 1000;
            failures = 0;
          } else if (session?.id === update.sessionId) {
            // The native client sends whole turns, including all text received so far.
            const turns = new Map(messages().map((turn) => [turn.runId, turn]));
            for (const turn of update.turns) turns.set(turn.runId, turn);
            history.set([...turns.values()]);
          }
        });
      } catch {
        if (signal.aborted) return;
        failures += 1;
        if (failures === 1) {
          console.debug("Chat observation interrupted, retrying");
        } else if (failures === 2) {
          console.warn("Chat observation still unavailable, retrying");
        }
      }
      if (signal.aborted) return;
      observer.abort();
      session = undefined;
      // Chat can restart without the account connection changing.
      retry = setTimeout(observe, delay);
      delay = Math.min(delay * 2, 30_000);
    };

    void observe();
    return () => {
      clearTimeout(retry);
      observer.abort();
      session = undefined;
      request.set(undefined);
    };
  });

  async function send() {
    const original = draft();
    const text = original.trim();
    if (!text || pending() || running()) return;
    if (new TextEncoder().encode(text).length > 64 * 1024) {
      notify("消息太长，请分段发送。");
      return;
    }
    const target = session;
    if (!target) {
      notify("对话暂时不可用，消息未发送。");
      return;
    }

    request.set(target);
    notice.set("");
    try {
      const runId = await target.api.send(target.id, text);
      if (request() !== target) return;
      batch(() => {
        // After resubscription only the new snapshot can update history.
        if (session === target && !messages().some((turn) => turn.runId === runId)) {
          const turn = create(ChatTurnSchema, { runId, user: text, status: ChatStatus.RUNNING });
          history.set([...messages(), turn]);
        }
        if (draft() === original) {
          draft.set("");
          sent.set(runId);
        }
      });
    } catch {
      if (request() === target) notify("发送未确认，请查看对话后重试。");
    } finally {
      if (request() === target) request.set(undefined);
    }
  }

  async function stop() {
    const turn = messages().at(-1);
    if (!turn || turn.status !== ChatStatus.RUNNING || pending()) return;
    const target = session;
    if (!target) {
      notify("正在恢复连接，请稍后再试。");
      return;
    }

    request.set(target);
    try {
      await target.api.stop(target.id, turn.runId);
      // Only Observe can tell whether interruption or completion won.
    } catch {
      if (request() === target) notify("未能停止回答，请重试。");
    } finally {
      if (request() === target) request.set(undefined);
    }
  }

  cleanup(() => clearTimeout(noticeTimeout));
  return { draft, loading, messages, notice, pending, sent, running, send, stop };
}
