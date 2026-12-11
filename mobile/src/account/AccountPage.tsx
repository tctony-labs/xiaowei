import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { type ConnectionStatus, isConnecting } from "../ui/account";
import type { AccountStore } from "./store";

const connectionLabels: Record<ConnectionStatus, string> = {
  connected: "已连接",
  connecting: "正在连接",
  reconnecting: "正在重新连接",
  disconnected: "未连接",
};

export function AccountPage(props: { account: AccountStore }) {
  const account = props.account;
  const connected = () => account.connection() === "connected";
  return (
    <View class="w-full max-w-[480px] gap-4 self-center">
      <Text class="mb-2 text-2xl font-semibold text-foreground">小微</Text>
      <View class="gap-4 rounded-xl border border-border bg-card p-4">
        <View class="gap-1">
          <Text class="text-sm text-muted-foreground">账号</Text>
          <Text class="text-base text-card-foreground">{account.email()}</Text>
        </View>
        <View class="h-px bg-border" />
        <View class="gap-1">
          <Text
            testID="account.connection"
            class={
              isConnecting(account.connection())
                ? "text-base font-medium text-muted-foreground"
                : "text-base font-medium text-card-foreground"
            }
          >
            {connectionLabels[account.connection()]}
          </Text>
          <Text class="text-sm text-muted-foreground">{new URL(account.server()).host}</Text>
        </View>
      </View>
      <If when={account.error()}>
        {(message) => <Text class="text-sm text-destructive">{message()}</Text>}
      </If>
      <If when={!connected()}>
        <Button
          onPress={account.retry}
          disabled={account.busy()}
          class="min-h-12 items-center justify-center rounded-lg border border-border
            active:bg-muted disabled:opacity-50"
        >
          <Text class="text-sm font-medium text-foreground">重试连接</Text>
        </Button>
      </If>
      <Button
        testID="account.logout"
        onPress={account.logout}
        disabled={account.busy()}
        class="min-h-12 items-center justify-center rounded-lg active:bg-muted disabled:opacity-50"
      >
        <Text class="text-sm font-medium text-destructive">退出登录</Text>
      </Button>
    </View>
  );
}
