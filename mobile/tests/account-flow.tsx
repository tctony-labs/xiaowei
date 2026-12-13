import { type App, expect, open, test } from "nsh/test";

async function dismissDrawer(app: App) {
  const button = app.layout("id:account.logout");
  if (!button) throw new Error("找不到退出登录按钮");
  // The button ends 20 points before the edge of the drawer. Tap the scrim beyond it.
  await app.press("id:account.logout", {
    position: { x: button.width + 44, y: button.height / 2 },
  });
  await app.waitUntil(() => !app.shows("id:account.logout"));
}

test("sign in, authenticate the socket, resume the session and sign out", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("id:login.email");
  const logo = app.layout("id:login.logo");
  const submit = app.layout("id:login.submit");
  if (!logo || !submit) throw new Error("登录页缺少标志或登录按钮");
  const center = submit.x + submit.width / 2;
  expect(logo.width).toBeGreaterThanOrEqual(96);
  expect(Math.abs(logo.x + logo.width / 2 - center)).toBeLessThan(1);
  expect(app.shows("id:chat.input")).toBe(false);

  // The keyboard can shift the whole form. Measure from the password field.
  const submitOffset = () => {
    const password = app.layout("id:login.password");
    const button = app.layout("id:login.submit");
    if (!password || !button) throw new Error("找不到登录控件");
    return button.y - password.y;
  };
  const baseline = submitOffset();
  const localServer = "id:login.localServer";
  expect(app.accessibility(localServer)?.checked).toBe("false");
  await app.type("id:login.email", "other@example.test");
  await app.type("id:login.password", "other password");
  await app.press(localServer);
  await app.waitUntil(() => app.enabled("id:login.submit"));
  expect(app.accessibility(localServer)?.checked).toBe("true");
  expect(app.value("id:login.email")).toBe("");
  expect(app.value("id:login.password")).toBe("");
  expect(submitOffset()).toBe(baseline);

  await app.press("id:login.submit");
  await app.waitFor("text:请输入有效的邮箱地址");
  expect(submitOffset()).toBe(baseline);
  await app.type("id:login.email", "before@example.test");
  expect(app.shows("text:请输入有效的邮箱地址")).toBe(false);
  expect(submitOffset()).toBe(baseline);

  // The password field's placeholder uses the same text as the validation message.
  const hints = app.count("text:请输入密码");
  await app.press("id:login.submit");
  await app.waitUntil(() => app.count("text:请输入密码") > hints);
  expect(submitOffset()).toBe(baseline);
  expect(app.shows("id:chat.input")).toBe(false);

  await app.type("id:login.password", "wrong password\n");
  await app.waitFor("text:邮箱或密码错误");
  expect(submitOffset()).toBe(baseline);
  expect(app.shows("id:chat.input")).toBe(false);
  await app.type("id:login.password", " synthetic fixture password \n");

  await app.waitUntil(() => app.shows("id:chat.input") || app.shows("id:account.logout"));
  const ios = app.shows("id:chat.input");
  if (ios) {
    expect(app.shows("text:退出登录")).toBe(false);
    const title = app.layout("id:chat.logo");
    const menu = app.layout("id:chat.account");
    if (!title || !menu) throw new Error("对话页缺少标志或菜单");
    expect(Math.abs(title.x + title.width / 2 - center)).toBeLessThan(1);
    expect(Math.abs(title.y + title.height / 2 - menu.y - menu.height / 2)).toBeLessThan(1);
    expect(app.shows("text:小微")).toBe(false);
    expect(app.shows("text:我能帮你做什么")).toBe(false);
    expect(app.shows("id:chat.example")).toBe(false);
    expect(app.enabled("id:chat.send")).toBe(false);
    const loading = app.layout("id:chat.loading");
    const composer = app.layout("id:chat.input");
    if (!loading || !composer) throw new Error("找不到加载动画或输入框");
    await app.type("id:chat.input", "帮我写一张海边的明信片");
    await app.waitUntil(() => app.enabled("id:chat.send"));
    await app.press("id:chat.send");
    await app.waitFor("text:对话暂时不可用，消息未发送。");
    expect(app.value("id:chat.input")).toBe("帮我写一张海边的明信片");
    expect(app.shows("id:chat.dots")).toBe(false);
    const toast = app.layout("id:chat.notice");
    if (!toast) throw new Error("找不到未发送提示");
    expect(toast.y).toBeGreaterThanOrEqual(loading.y + loading.height);
    expect(toast.y + toast.height).toBeLessThan(composer.y);
    expect(app.layout("id:chat.loading")?.y).toBe(loading.y);
    expect(app.layout("id:chat.input")?.y).toBe(composer.y);
    await app.waitUntil(() => !app.shows("id:chat.notice"), { timeout: 5000 });
    expect(app.layout("id:chat.loading")?.y).toBe(loading.y);
    expect(app.layout("id:chat.input")?.y).toBe(composer.y);
    await app.press("id:chat.account");
  }
  const connected = ios ? "label:已连接" : "text:已连接";
  await app.waitFor(connected, { timeout: 15_000 });
  await app.waitFor("id:account.logout");
  if (ios) {
    expect(app.shows("text:已连接")).toBe(false);
    expect(app.shows("text:账号")).toBe(false);
    expect(app.shows("id:account.close")).toBe(false);
    await app.waitFor("id:account.connection");
    const email = app.layout("id:account.email");
    const connection = app.layout("id:account.connection");
    if (!email || !connection) throw new Error("账号菜单缺少邮箱或连接状态");
    const gap = connection.y - email.y - email.height;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(8);
    await dismissDrawer(app);
    expect(app.shows("text:退出登录")).toBe(false);
    expect(app.value("id:chat.input")).toBe("帮我写一张海边的明信片");
    await app.press("id:chat.send");
    await app.waitFor("id:chat.notice");
    await app.type("id:chat.input", "。");
    await app.waitUntil(() => !app.shows("text:对话暂时不可用，消息未发送。"));
  }
  const storage = app.storage();
  app.dispose();

  // With no saved preference the default server must not restore the local session.
  const other = await open("./App.tsx");
  await other.waitFor(localServer);
  expect(other.accessibility(localServer)?.checked).toBe("false");
  expect(other.shows("id:account.logout")).toBe(false);
  await other.press(localServer);
  if (ios) {
    await other.waitFor("id:chat.input");
    await other.press("id:chat.account");
  }
  await other.waitFor(connected, { timeout: 15_000 });
  other.dispose();

  const restored = await open("./App.tsx", { storage });
  if (ios) {
    await restored.waitFor("id:chat.input");
    expect(restored.shows("id:chat.connection")).toBe(false);
    expect(restored.value("id:chat.input")).toBe("");
    await restored.press("id:chat.account");
  }
  await restored.waitFor(connected, { timeout: 15_000 });
  if (ios) {
    await dismissDrawer(restored);
    await restored.type("id:chat.input", "未发送的草稿");
    await restored.press("id:chat.account");
  }
  await restored.press("id:account.logout");
  await restored.waitFor("id:login.email");
  expect(restored.shows("id:chat.input")).toBe(false);
  expect(restored.value("id:login.password")).toBe("");
  restored.dispose();
}, 60_000);
