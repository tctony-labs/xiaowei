import { keyboardFrame, mount, setColorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { SignInPage } from "./src/account/SignInPage";
import { createAccountStore } from "./src/account/store";
import { ChatPage } from "./src/chat/ChatPage";

function App() {
  const account = createAccountStore();
  return (
    <View class="flex-1 bg-white pb-[env(keyboard-inset-height)]">
      <If when={account.phase() !== "signedIn"}>
        <View class="pt-[env(safe-area-inset-top)]" />
      </If>
      <If when={account.phase() === "starting"}>
        <View class="flex-1 items-center justify-center">
          <Text class="text-muted-foreground">正在恢复登录…</Text>
        </View>
      </If>
      <If when={account.phase() === "signedOut"}>
        <SignInPage account={account} />
      </If>
      <If when={account.phase() === "signedIn"}>
        <ChatPage account={account} />
      </If>
      <If when={account.phase() === "unavailable"}>
        <View class="flex-1 items-center justify-center gap-4 bg-background">
          <Text class="text-destructive">{account.error()}</Text>
          <Button
            onPress={account.retry}
            class="min-h-12 justify-center rounded-lg border border-border px-5 active:bg-muted"
          >
            <Text class="text-foreground">重试</Text>
          </Button>
        </View>
      </If>
      <If when={!keyboardFrame().height}>
        <View class="pb-[env(safe-area-inset-bottom)]" />
      </If>
    </View>
  );
}

setColorScheme("light");
mount(App);
