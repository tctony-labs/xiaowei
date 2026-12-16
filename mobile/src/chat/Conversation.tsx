import {
  createMotion,
  effect,
  Image,
  Keyboard,
  platform,
  reduceMotion,
  Scroll,
  type ScrollRef,
  Text,
  View,
} from "nsh";
import { Button, Input, TextView, Toast } from "nsh/base";
import { ChatStatus } from "proto-mobile-ts";
import send from "../../assets/send.svg";
import type { ChatClient } from "../gateway";
import { createConversation } from "./store";

type Chat = ReturnType<typeof createConversation>;

function Composer(props: { chat: Chat; submit: () => void }) {
  const { draft, running, stop, notice, pending } = props.chat;
  // 多行输入框按顶部对齐。按平台调整首行位置，保持总内边距和输入框高度不变。
  const offset = platform.os === "android" ? 4 : 3;

  return (
    <View class="px-4 pb-2 pt-3">
      <If when={notice()}>
        <View class="pointer-events-none absolute bottom-full left-4 right-4 items-center">
          <Toast
            testID="chat.notice"
            accessibilityLabel={notice()}
            transitionStatus="present"
            swipeDirection={null}
            class="rounded-2xl bg-[#14243b] px-4 py-3"
          >
            <Text class="text-center text-sm text-white">{notice()}</Text>
          </Toast>
        </View>
      </If>
      <View
        class="flex-row items-end rounded-[28px] border border-[#dbe3ee] bg-white p-[6px]"
        style={{ boxShadow: "0 4px 18px #193d7510" }}
      >
        <Input
          testID="chat.input"
          accessibilityLabel="消息"
          value={draft()}
          onChange={({ value }) => {
            // iOS 收起键盘时可能再次上报相同的草稿，保留未发送提示。
            if (value === draft()) return;
            draft.set(value);
            notice.set("");
          }}
          placeholder="发消息给小微"
          onSubmit={props.submit}
          returnKeyType="send"
          submitBehavior="submit"
          multiline
          class="min-h-[42px] max-h-[120px] flex-1 px-3 text-[17px] text-[#14243b]"
          style={{ paddingTop: 8 + offset, paddingBottom: 8 - offset }}
        />
        <If when={running()}>
          <Button
            testID="chat.stop"
            accessibilityLabel="停止回答"
            disabled={pending()}
            onPress={stop}
            class="size-[42px] items-center justify-center rounded-full bg-[#14243b]"
          >
            <View class="size-4 rounded bg-white" />
          </Button>
        </If>
        <If when={!running()}>
          <Button
            testID="chat.send"
            accessibilityLabel="发送"
            disabled={pending() || !draft().trim()}
            onPress={props.submit}
            class="size-[42px] items-center justify-center rounded-full bg-[#0864ed]
              active:opacity-70 disabled:opacity-40"
          >
            <Image src={send} class="size-6" />
          </Button>
        </If>
      </View>
    </View>
  );
}

function ActivityDot(props: { delay: number }) {
  const motion = createMotion();
  effect(() => {
    if (reduceMotion()) {
      motion.opacity.set(0.65);
      return;
    }
    motion.opacity.set(0.28);
    void motion.play({
      duration: 1200,
      delay: props.delay,
      iterations: "infinite",
      easing: "easeInOut",
      keyframes: [
        { offset: 0, opacity: 0.28, translateY: 0 },
        { offset: 0.24, opacity: 0.9, translateY: -2 },
        { offset: 0.54, opacity: 0.28, translateY: 0 },
        { offset: 1, opacity: 0.28, translateY: 0 },
      ],
    });
    return () => motion.reset();
  });

  return <View class="size-1 rounded-full bg-[#14243b]" style={motion.style} />;
}

function ActivityDots(props: { testID: string; label: string }) {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.label}
      class="h-3 w-7 flex-row items-center justify-end gap-1"
      style={{ verticalAlign: "middle" }}
    >
      <ActivityDot delay={0} />
      <ActivityDot delay={160} />
      <ActivityDot delay={320} />
    </View>
  );
}

function AssistantReply(props: { text: string; status: ChatStatus }) {
  const running = () => props.status === ChatStatus.RUNNING;
  const caret = () => (running() ? <ActivityDots testID="chat.dots" label="正在回答" /> : null);

  return (
    <View class="gap-3">
      {/* TextView 需要有正文才能在末尾显示动画。 */}
      <If when={props.text} else={caret()}>
        <TextView
          markdown={props.text}
          options={{ streaming: running(), preserveLineBreaks: true, images: false }}
          streamingCaret={caret()}
          selectable
          links="open"
          class="text-[17px] text-[#14243b]"
          styles={{ paragraph: { lineHeight: 27 } }}
        />
      </If>
      <If when={props.status === ChatStatus.STOPPED}>
        <Text class="text-sm text-[#69768a]">已停止</Text>
      </If>
      <If when={props.status === ChatStatus.FAILED}>
        <Text class="text-sm text-[#bb3939]">回答未完成，请重新发送。</Text>
      </If>
    </View>
  );
}

export function Conversation(props: { client: () => ChatClient | undefined; topInset?: number }) {
  const chat = createConversation(props.client);
  let scroll!: ScrollRef;

  function showLatest() {
    scroll?.scrollToEnd({ animated: false });
  }

  function submit() {
    if (chat.pending() || chat.running() || !chat.draft().trim()) return;
    void chat.send();
    Keyboard.dismiss();
  }

  return (
    <View class="flex-1">
      <Scroll
        ref={scroll}
        onLayout={showLatest}
        class="flex-1"
        contentClass={chat.messages().length ? "" : "grow justify-center"}
        contentStyle={{ paddingTop: props.topInset }}
        scrollbarInset={{ top: props.topInset }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View onLayout={showLatest} class="gap-8 px-5 py-6">
          <If when={chat.loading()}>
            <View class="items-center">
              <ActivityDots testID="chat.loading" label="正在加载对话" />
            </View>
          </If>
          <If when={!chat.loading() && !chat.messages().length}>
            <Text class="relative -top-[5px] text-center text-[23px] font-semibold text-[#14243b]">
              我能帮你做什么
            </Text>
          </If>
          <Each of={chat.messages()} key={(turn) => turn.runId}>
            {(message) => (
              <View class="gap-5">
                <View
                  class="max-w-[85%] self-end rounded-[22px] rounded-br-md
                  bg-[#0864ed] px-4 py-3"
                >
                  <Text class="text-[17px] text-white" style={{ lineHeight: 25 }}>
                    {message().user}
                  </Text>
                </View>
                <AssistantReply text={message().reply} status={message().status} />
              </View>
            )}
          </Each>
        </View>
      </Scroll>

      {/* iOS 收键盘时可能回填上一条内容。发送后重新挂载输入框。 */}
      <Each of={[chat.sent()]}>{() => <Composer chat={chat} submit={submit} />}</Each>
    </View>
  );
}
