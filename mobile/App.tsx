import { keyboardFrame, mount, platform, Scroll, setColorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AccountPage } from "./src/account/AccountPage";
import { SignInPage } from "./src/account/SignInPage";
import { createAccountStore } from "./src/account/store";
import { ChatPage } from "./src/chat/ChatPage";

function App() {
  const account = createAccountStore();
  return (
    <View class="flex-1 bg-white pt-[env(safe-area-inset-top)] pb-[env(keyboard-inset-height)]">
      <If when={account.phase() === "starting"}>
        <View class="flex-1 items-center justify-center">
          <Text class="text-muted-foreground">正在恢复登录…</Text>
        </View>
      </If>
      <If when={account.phase() === "signedOut"}>
        <SignInPage account={account} />
      </If>
      <If when={account.phase() === "signedIn"}>
        <If when={platform.os === "ios"}>
          <ChatPage account={account} />
        </If>
        <If when={platform.os !== "ios"}>
          <Scroll class="flex-1 bg-background" contentClass="px-6 py-10">
            <AccountPage account={account} />
          </Scroll>
        </If>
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

if (platform.os === "ios") setColorScheme("light");
mount(App);
