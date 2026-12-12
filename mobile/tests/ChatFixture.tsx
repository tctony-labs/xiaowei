import { mount, View } from "nsh";
import { Conversation } from "../src/chat/Conversation";
import type { Respond } from "../src/chat/store";

const respond: Respond = async (text, append, signal) => {
  if (text === "失败") throw new Error("fixture failure");
  append("海风");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  if (signal.aborted) return;
  append("吹过来，我就想起了你。");
};

function ChatFixture() {
  return (
    <View class="flex-1 bg-white pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <Conversation respond={respond} />
    </View>
  );
}

mount(ChatFixture);
