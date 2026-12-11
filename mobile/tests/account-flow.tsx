import { open, test } from "nsh/test";

test("sign in, authenticate the socket, resume the session and sign out", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("text:登录小微");
  await app.type("id:login.email", "before@example.test");
  await app.type("id:login.password", "wrong password\n");
  await app.waitFor("text:邮箱或密码错误");
  await app.type("id:login.password", " synthetic fixture password \n");
  await app.waitFor("text:已连接", { timeout: 15_000 });
  await app.waitFor("id:account.logout");
  app.dispose();

  const restored = await open("./App.tsx");
  await restored.waitFor("text:已连接", { timeout: 15_000 });
  await restored.press("id:account.logout");
  await restored.waitFor("text:登录小微");
}, 60_000);
