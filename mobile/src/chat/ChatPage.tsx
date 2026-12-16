import { safeArea } from "nsh";
import logo from "../../assets/logo.png";
import type { AccountStore } from "../account/store";
import { ChatLayout, chatBarHeight } from "./ChatLayout";
import { Conversation } from "./Conversation";

export function ChatPage(props: { account: AccountStore }) {
  const account = props.account;
  return (
    <ChatLayout
      logo={logo}
      email={account.email()}
      server={account.server()}
      connection={account.connection()}
      error={account.error()}
      busy={account.busy()}
      retry={account.retry}
      logout={account.logout}
    >
      <Conversation client={account.chat} topInset={safeArea().top + chatBarHeight} />
    </ChatLayout>
  );
}
