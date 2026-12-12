import { Image, type InputRef, Keyboard, keyboardFrame, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import eye from "../../assets/eye.svg";
import hide from "../../assets/hide.svg";
import logo from "../../assets/logo.png";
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
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
      validationError.set("请输入有效的邮箱地址");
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
    <Scroll class="flex-1" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
      <View class="w-full max-w-[460px] self-center px-7 pb-6">
        <View class={keyboardFrame().height ? "pt-6" : "items-center pb-14 pt-24"}>
          <If when={!keyboardFrame().height}>
            <Image testID="login.logo" src={logo} class="size-24" />
          </If>
        </View>
        <View class="gap-2">
          <Text class="text-sm font-medium text-[#39465c]">邮箱</Text>
          <Input
            testID="login.email"
            accessibilityLabel="邮箱"
            readonly={account.busy()}
            autoComplete="username"
            returnKeyType="next"
            onSubmit={() => passwordInput?.focus()}
            submitBehavior="submit"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            placeholder="name@example.com"
            value={email()}
            onChange={({ value }) => {
              email.set(value);
              validationError.set("");
            }}
            class="mb-3 h-14 rounded-2xl bg-[#f3f6fa] px-4 text-[17px] text-[#14243b]"
          />
          <Text class="text-sm font-medium text-[#39465c]">密码</Text>
          <View class="h-14 flex-row items-center rounded-2xl bg-[#f3f6fa] px-4">
            <Input
              ref={passwordInput}
              testID="login.password"
              autoComplete="current-password"
              readonly={account.busy()}
              returnKeyType="done"
              accessibilityLabel="密码"
              masked={masked()}
              autoCorrect={false}
              placeholder="请输入密码"
              value={password()}
              onChange={({ value }) => {
                password.set(value);
                validationError.set("");
              }}
              onSubmit={submit}
              class="h-14 flex-1 text-[17px] text-[#14243b]"
            />
            <Button
              disabled={account.busy()}
              accessibilityLabel={masked() ? "显示密码" : "隐藏密码"}
              onPress={() => masked.set(!masked())}
              class="h-11 w-11 items-end justify-center"
            >
              <Image src={masked() ? eye : hide} class="size-6" />
            </Button>
          </View>
        </View>
        <Button
          testID="login.submit"
          disabled={account.busy()}
          class="mt-7 h-14 items-center justify-center rounded-full bg-[#0864ed]
            active:opacity-75 disabled:opacity-50"
          onPress={submit}
        >
          <Text class="text-[17px] font-semibold text-white">
            {account.busy() ? "正在登录…" : "登录"}
          </Text>
        </Button>
        <If when={displayedError()}>
          <Text accessibilityLiveRegion="polite" class="mt-3 text-center text-sm text-[#bb3939]">
            {displayedError()}
          </Text>
        </If>
      </View>
    </Scroll>
  );
}
