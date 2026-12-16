import { create } from "@bufbuild/protobuf";
import { cleanup, host, mount, Scroll, View } from "nsh";
import { ChatStatus, type ChatTurn, ChatTurnSchema, ChatUpdateSchema } from "proto-mobile-ts";
import logo from "../assets/logo.png";
import { ChatLayout } from "../src/chat/ChatLayout";
import { Conversation } from "../src/chat/Conversation";
import type { ChatClient } from "../src/gateway";

function ChatFixture() {
  if (host.params.drawer) {
    // NSH starts a drag at the center of the selected view.
    return (
      <ChatLayout logo={logo} email="test@example.test" logout={() => {}}>
        <Scroll class="flex-1">
          <View class="h-60" />
          <View testID="center" class="h-20">
            <View testID="edge" class="h-20 w-4" />
          </View>
          <View class="h-[1200px]" />
        </Scroll>
      </ChatLayout>
    );
  }

  const sessionId = "test-session";
  const turns: ChatTurn[] = [];
  let publish: (turn: ChatTurn) => void;
  let disconnect: () => void;
  let finish: ReturnType<typeof setTimeout> | undefined;

  const client: ChatClient = {
    observe(signal, receive) {
      if (host.params.retryWithHistory && !turns.length) {
        turns.push(
          create(ChatTurnSchema, {
            runId: "1",
            user: "上一条消息",
            reply: "**之前的回答**",
            status: ChatStatus.DONE,
          }),
        );
        return Promise.reject(new Error("initial observation failed"));
      }

      receive(create(ChatUpdateSchema, { sessionId, snapshot: true, turns: [...turns] }));
      publish = (turn) => receive(create(ChatUpdateSchema, { sessionId, turns: [turn] }));
      return new Promise<void>((resolve) => {
        disconnect = resolve;
        signal.addEventListener("abort", disconnect, { once: true });
      });
    },

    async send(id, user) {
      if (id !== sessionId || user === "发送失败") throw new Error("send rejected");
      const runId = String(turns.length + 1);
      const turn = create(ChatTurnSchema, { runId, user, status: ChatStatus.RUNNING });
      turns.push(turn);

      if (user === "失败") {
        turn.status = ChatStatus.FAILED;
        publish(turn);
        return runId;
      }
      if (user === "重连") {
        disconnect();
        finish = setTimeout(() => {
          turns[turns.length - 1] = { ...turn, reply: "离线期间完成", status: ChatStatus.DONE };
        }, 400);
        return runId;
      }
      if (user === "空快照") {
        turns.length = 0;
        disconnect();
        return runId;
      }

      // Exercise both orderings between the send receipt and the first stream update.
      const markdown = user === "**明信片**";
      if (user !== "先确认") {
        publish({ ...turn, reply: markdown ? "## 海边\n\n**海风" : "海风" });
      }

      finish = setTimeout(() => {
        const reply = markdown
          ? "## 海边\n\n**海风**\n\n- 沙滩\n- 海浪\n\n```ts\nconst sea = 1;\n```"
          : "海风吹过来，我就想起了你。";
        const done = { ...turn, reply, status: ChatStatus.DONE };
        turns[turns.length - 1] = done;
        publish(done);
      }, 1200);
      return runId;
    },

    async stop(id, runId) {
      const turn = turns.at(-1);
      if (id !== sessionId || turn?.runId !== runId || turn.user === "停止失败") {
        throw new Error("stop rejected");
      }
      clearTimeout(finish);
      const stopped = { ...turn, reply: "海风", status: ChatStatus.STOPPED };
      turns[turns.length - 1] = stopped;
      publish(stopped);
    },
  };
  cleanup(() => clearTimeout(finish));

  return (
    <View class="flex-1 bg-white pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <Conversation client={() => client} />
    </View>
  );
}

mount(ChatFixture);
