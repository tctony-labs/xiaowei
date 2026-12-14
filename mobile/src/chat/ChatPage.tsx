import { safeArea, View } from "nsh";
import logo from "../../assets/logo.png";
import type { AccountStore } from "../account/store";
import { ChatHeader, chatBarHeight } from "./ChatHeader";
import { Conversation } from "./Conversation";

export function ChatPage(props: { account: AccountStore }) {
  const account = props.account;
  return (
    <View class="flex-1">
      <Conversation client={account.chat} topInset={safeArea().top + chatBarHeight} />
      <ChatHeader
        logo={logo}
        email={account.email()}
        server={account.server()}
        connection={account.connection()}
        error={account.error()}
        busy={account.busy()}
        retry={account.retry}
        logout={account.logout}
      />
    </View>
  );
}
