import { keyboardFrame, mount, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AccountPage } from "./src/account/AccountPage";
import { SignInPage } from "./src/account/SignInPage";
import { createAccountStore } from "./src/account/store";

function App() {
  const account = createAccountStore();
  return (
    <View class="flex-1 bg-background pb-[env(keyboard-inset-height)]">
      <Scroll class="flex-1" keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled">
        <View class="px-6 pt-[env(safe-area-inset-top)]">
          <View class={keyboardFrame().height > 0 ? "py-4" : "min-h-[400px] justify-center py-10"}>
            <If when={account.phase() === "starting"}>
              <Text class="self-center text-muted-foreground">正在恢复登录…</Text>
            </If>
            <If when={account.phase() === "signedOut"}>
              <SignInPage account={account} />
            </If>
            <If when={account.phase() === "signedIn"}>
              <AccountPage account={account} />
            </If>
            <If when={account.phase() === "unavailable"}>
              <View class="items-center gap-4">
                <Text class="text-destructive">{account.error()}</Text>
                <Button
                  onPress={account.retry}
                  class="min-h-12 justify-center rounded-lg border border-border px-5
                    active:bg-muted"
                >
                  <Text class="text-foreground">重试</Text>
                </Button>
              </View>
            </If>
          </View>
        </View>
      </Scroll>
    </View>
  );
}

mount(App);
