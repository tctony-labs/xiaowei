import { type InputRef, Keyboard, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { canSubmitLogin, normalizeLoginEmail } from "../ui/account";
import type { AccountStore } from "./store";

export function SignInPage(props: { account: AccountStore }) {
  const account = props.account;
  const email = signal("");
  const password = signal("");
  const masked = signal(true);
  const validationError = signal("");
  const displayedError = () => (account.busy() ? "" : validationError() || account.error());
  let passwordInput!: InputRef;

  async function submit() {
    if (account.busy()) {
      return;
    }
    const address = normalizeLoginEmail(email());
    if (!address.includes("@")) {
      validationError.set("请输入邮箱地址");
      return;
    }
    if (!canSubmitLogin(address, password(), false)) {
      validationError.set("请输入密码");
      return;
    }
    validationError.set("");
    const login = account.login(address, password());
    Keyboard.dismiss();
    try {
      await login;
    } finally {
      password.set("");
    }
  }

  return (
    <View class="w-full max-w-[400px] gap-4 self-center">
      <Text class="mb-3 shrink-0 text-3xl font-semibold text-foreground" style={{ lineHeight: 44 }}>
        登录小微
      </Text>

      <View class="gap-2">
        <Text class="text-sm font-medium text-foreground">邮箱</Text>
        <Input
          testID="login.email"
          accessibilityLabel="邮箱"
          value={email()}
          onChange={({ value }) => email.set(value)}
          readonly={account.busy()}
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="username"
          returnKeyType="next"
          onSubmit={() => passwordInput?.focus()}
          submitBehavior="submit"
          class="h-12 rounded-lg border border-input px-3 text-base text-foreground"
        />
      </View>

      <View class="gap-2">
        <Text class="text-sm font-medium text-foreground">密码</Text>
        <View class="flex-row items-center gap-2">
          <Input
            ref={passwordInput}
            testID="login.password"
            accessibilityLabel="密码"
            value={password()}
            onChange={({ value }) => password.set(value)}
            readonly={account.busy()}
            autoComplete="current-password"
            masked={masked()}
            returnKeyType="done"
            onSubmit={submit}
            class="h-12 flex-1 rounded-lg border border-input px-3 text-base text-foreground"
          />
          <Button
            onPress={() => masked.set(!masked())}
            disabled={account.busy()}
            class="min-h-12 justify-center px-2"
          >
            <Text class="text-sm text-primary">{masked() ? "显示密码" : "隐藏密码"}</Text>
          </Button>
        </View>
      </View>

      <If when={displayedError()}>
        {(message) => <Text class="text-sm text-destructive">{message()}</Text>}
      </If>

      <Button
        testID="login.submit"
        disabled={account.busy()}
        onPress={submit}
        class="mt-2 min-h-12 items-center justify-center rounded-lg bg-primary active:opacity-80
          disabled:opacity-50"
      >
        <Text class="text-base font-semibold text-primary-foreground">
          {account.busy() ? "正在登录…" : "登录"}
        </Text>
      </Button>
    </View>
  );
}
