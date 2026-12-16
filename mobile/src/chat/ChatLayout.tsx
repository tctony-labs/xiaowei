import {
  computed,
  createAnimatedValue,
  Image,
  type ImageAsset,
  type JSX,
  Keyboard,
  type PanEvent,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import { type ConnectionStatus, connectionLabels } from "../ui/account";

export const chatBarHeight = 56;

function panOffset(event: PanEvent) {
  // On iOS the native pan translation excludes the first 10 points before recognition.
  return event.origin.x + (platform.os === "ios" ? 10 : 0);
}

type ChatLayoutProps = {
  children: JSX.Element;
  logo: ImageAsset;
  email: string;
  server?: string;
  connection?: ConnectionStatus;
  error?: string;
  busy?: boolean;
  retry?: () => void;
  logout: () => void;
};

export function ChatLayout(props: ChatLayoutProps) {
  const visible = signal(false);
  const distance = createAnimatedValue(0);
  const width = computed(() => Math.min(340, windowSize().width * 0.82));
  const translateX = computed(() =>
    distance.interpolate({ inputRange: [0, width()], outputRange: [-width(), 0] }),
  );
  const opacity = computed(() =>
    distance.interpolate({ inputRange: [0, width()], outputRange: [0, 1] }),
  );

  const disconnected = () =>
    props.connection === "disconnected" || props.connection === "reconnecting";
  const connected = () => props.connection === "connected";

  async function settle(open: boolean, position = open ? 0 : width()) {
    if (open) {
      Keyboard.dismiss();
      visible.set(true);
    }

    const target = open ? width() : 0;
    if (reduceMotion()) {
      distance.set(target);
    } else {
      const remaining = Math.min(1, Math.abs(target - position) / width());
      const duration = 80 + 140 * remaining;
      const result = await distance.timing(target, { duration, easing: "easeOut" });
      if (!result.finished) return;
    }
    if (!open) visible.set(false);
  }

  function release(event: PanEvent) {
    if (!visible()) {
      distance.set(0);
      return;
    }

    distance.flattenOffset();
    const position = event.translation.x + panOffset(event);

    // Project the next 120 ms so a quick flick can open the drawer before halfway.
    const projected = position + event.velocity.x * 0.12;
    void settle(!event.cancelled && projected >= width() / 2, position);
  }

  return (
    <View
      class="flex-1"
      pan={{ x: distance }}
      panActivation={{
        edge: platform.os === "ios" ? undefined : "left",
        direction: "right",
        failOffsetY: 10,
      }}
      onPanStart={(event) => {
        // NSH 0.10 on iOS can miss swipes starting a few points from the left edge.
        if (event.origin.x > 20) return;

        distance.setOffset(panOffset(event));
        visible.set(true);
      }}
      onPanEnd={release}
    >
      {props.children}
      <View class="absolute inset-x-0 top-0 pt-[env(safe-area-inset-top)]">
        <View
          class="pointer-events-none absolute inset-x-0 top-0 -bottom-3 bg-[#ffffff80]"
          style={{
            backdropFilter: "blur(18px)",
            maskImage: "linear-gradient(to bottom, black 84%, transparent)",
          }}
        />
        <View class="flex-row items-center justify-between px-3" style={{ height: chatBarHeight }}>
          <Button
            testID="chat.account"
            accessibilityLabel="打开账号菜单"
            onPress={() => settle(true)}
            class="size-11 items-center justify-center gap-[5px] rounded-full active:bg-[#eef3fa]"
          >
            <View class="h-[2px] w-[21px] rounded-full bg-[#14243b]" />
            <View class="h-[2px] w-[21px] rounded-full bg-[#14243b]" />
            <View class="h-[2px] w-[21px] rounded-full bg-[#14243b]" />
          </Button>
          <Image testID="chat.logo" accessibilityLabel="小微" src={props.logo} class="size-9" />
          <View class="size-11" />
          <If when={props.error || disconnected()}>
            <Button
              testID="chat.connection"
              accessibilityLabel={props.error || "未连接，打开账号菜单重试"}
              onPress={() => settle(true)}
              class="absolute right-3 min-h-11 justify-center px-2"
            >
              <Text class="text-sm font-medium text-[#93520d]">
                {disconnected() ? "未连接" : "账号异常"}
              </Text>
            </Button>
          </If>
        </View>
      </View>
      <Dialog
        open={visible()}
        animation="none"
        accessibilityLabel="账号菜单"
        closeOnBackdropPress={false}
        closeOnEscape={false}
        onCancel={() => settle(false)}
        backdropStyle={{ backgroundColor: "#0b1b3659", opacity: opacity() }}
        class="absolute inset-y-0 left-0 bg-[#f6f8fc] pt-[env(safe-area-inset-top)]
          pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
        style={{ width: width(), transform: [{ translateX: translateX() }] }}
      >
        <Scroll class="flex-1" contentClass="gap-4 px-5 py-5">
          <View class="flex-row items-center gap-3">
            <View class="size-12 items-center justify-center rounded-full bg-[#dfebff]">
              <Text class="text-xl font-semibold text-[#0864ed]">
                {props.email.slice(0, 1).toUpperCase()}
              </Text>
            </View>
            <View class="flex-1 gap-1">
              <Text testID="account.email" class="text-base font-medium text-[#14243b]">
                {props.email}
              </Text>
              <View class="flex-row items-center gap-2">
                <View
                  accessible={connected()}
                  accessibilityLabel={connected() ? connectionLabels.connected : undefined}
                  class="size-2 rounded-full"
                  style={{
                    backgroundColor: connected()
                      ? "#21a373"
                      : disconnected()
                        ? "#c3771b"
                        : "#8094b1",
                  }}
                />
                <Text testID="account.connection" class="flex-1 text-sm text-[#5b6c82]">
                  {props.server ? new URL(props.server).host : "本地演示"}
                </Text>
              </View>
            </View>
          </View>
          <If when={props.error || (props.connection && !connected())}>
            <Text class="text-sm" style={{ color: props.error ? "#bb3939" : "#5b6c82" }}>
              {props.error || (props.connection && connectionLabels[props.connection])}
            </Text>
          </If>
          <If when={props.retry && (!connected() || props.error)}>
            <Button
              testID="account.retry"
              disabled={props.busy}
              onPress={props.retry}
              class="min-h-11 items-center justify-center rounded-xl bg-[#eaf2ff]
                active:opacity-70 disabled:opacity-50"
            >
              <Text class="text-[15px] font-medium text-[#0864ed]">重试连接</Text>
            </Button>
          </If>
        </Scroll>
        <Button
          testID="account.logout"
          disabled={props.busy}
          onPress={props.logout}
          class="mx-5 my-3 min-h-12 items-center justify-center rounded-2xl bg-white
            active:opacity-70 disabled:opacity-50"
        >
          <Text class="text-base font-medium text-[#bb3939]">退出登录</Text>
        </Button>
      </Dialog>
    </View>
  );
}
