import { expect, open, test } from "nsh/test";

test("only a right swipe from the left edge opens the account drawer", async () => {
  const app = await open("./tests/ChatFixture.tsx", { host: { params: { drawer: true } } });
  const drawer = "id:account.logout";
  const edge = "id:edge";

  await app.drag("id:center", { x: 160 });
  expect(app.shows(drawer)).toBe(false);
  await app.drag(edge, { x: 30 });
  await app.waitUntil(() => !app.shows(drawer));

  await app.drag(edge, { x: 230 });
  await app.waitFor(drawer);
  const button = app.layout(drawer);
  if (!button) throw new Error("找不到退出登录按钮");
  await app.press(drawer, { position: { x: button.width + 44, y: button.height / 2 } });
  await app.waitUntil(() => !app.shows(drawer));

  const before = app.layout(edge);
  if (!before) throw new Error("找不到左缘滑动起点");
  await app.drag(edge, { y: -110 });
  expect(app.shows(drawer)).toBe(false);
  expect(app.layout(edge)?.y).toBeLessThan(before.y);
  app.dispose();
}, 25_000);

test("loading stays visible until the first snapshot arrives after a retry", async () => {
  const app = await open("./tests/ChatFixture.tsx", {
    clock: {},
    host: { params: { retryWithHistory: true } },
  });
  expect(app.shows("text:我能帮你做什么")).toBe(false);
  expect(app.shows("id:chat.loading")).toBe(true);
  const composer = app.layout("id:chat.input");
  if (!composer) throw new Error("找不到输入框");

  await app.waitFor("text:之前的回答");
  expect(app.shows("id:chat.loading")).toBe(false);
  expect(app.shows("text:我能帮你做什么")).toBe(false);
  expect(app.layout("id:chat.input")?.y).toBe(composer.y);
  app.dispose();
}, 25_000);

test("the composer fits multiple lines, caps its height and shrinks when cleared", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  const input = "id:chat.input";
  const height = () => app.layout(input)?.height ?? 0;
  const single = height();

  await app.paste(input, { text: "First\nSecond\nThird" });
  // At 17 pt each line needs at least 20 pt, plus 8 pt of padding on either side.
  expect(height()).toBeGreaterThanOrEqual(3 * 20 + 16);
  await app.paste(input, { text: "\nFourth\nFifth" });
  expect(height()).toBeGreaterThanOrEqual(5 * 20 + 16);
  await app.paste(input, { text: "\nSixth\nSeventh" });
  expect(height()).toBeLessThanOrEqual(120);
  await app.clear(input);
  expect(height()).toBe(single);
  app.dispose();
}, 25_000);

test("dots follow only the active reply and stop preserves the partial answer", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  expect(app.enabled("id:chat.send")).toBe(false);
  await app.type("id:chat.input", "帮我写一张海边的明信片");
  expect(app.shows("id:chat.loading")).toBe(false);
  expect(app.shows("text:我能帮你做什么")).toBe(true);
  await app.press("id:chat.send");
  expect(app.shows("text:我能帮你做什么")).toBe(false);
  await app.clock?.runFor(500);
  expect(app.count("id:chat.dots")).toBe(1);
  await app.press("id:chat.stop");
  await app.waitFor("text:已停止");
  expect(app.shows("id:chat.dots")).toBe(false);
  expect(app.texts()).toContain("海风");

  await app.type("id:chat.input", "再短一点");
  await app.press("id:chat.send");
  expect(app.count("id:chat.dots")).toBe(1);
  await app.clock?.runFor(1400);
  expect(app.texts()).toContain("海风吹过来，我就想起了你。");
  expect(app.texts()).toContain("海风");
  expect(app.shows("id:chat.dots")).toBe(false);
  expect(app.value("id:chat.input")).toBe("");
  app.dispose();
}, 25_000);

test("only replies render Markdown as they stream and finish", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  await app.type("id:chat.input", "**明信片**");
  await app.press("id:chat.send");
  await app.clock?.runFor(500);
  expect(app.texts()).toContain("**明信片**");
  expect(app.texts()).toContain("海边");
  // The inline caret adds an object replacement character after the last word.
  expect(app.texts().some((text) => text.startsWith("海风"))).toBe(true);
  expect(app.count("id:chat.dots")).toBe(1);

  await app.clock?.runFor(1000);
  expect(app.count("text:海边")).toBe(1);
  expect(app.texts()).toContain("海风");
  expect(app.texts()).toContain("沙滩");
  expect(app.texts()).toContain("const sea = 1;");
  expect(app.shows("id:chat.dots")).toBe(false);
  app.dispose();
}, 25_000);

test("a failed answer ends generation and leaves the composer usable", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  await app.type("id:chat.input", "失败");
  await app.press("id:chat.send");
  await app.waitFor("text:回答未完成，请重新发送。");
  expect(app.shows("id:chat.dots")).toBe(false);
  await app.type("id:chat.input", "重新问");
  await app.press("id:chat.send");
  await app.clock?.runFor(1400);
  expect(app.texts()).toContain("海风吹过来，我就想起了你。");
  app.dispose();
}, 25_000);

test("a receipt before the first update renders one turn only", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  await app.type("id:chat.input", "先确认");
  await app.press("id:chat.send");
  await app.waitFor("id:chat.stop");
  expect(app.count("id:chat.dots")).toBe(1);
  expect(app.value("id:chat.input")).toBe("");
  expect(app.count("text:先确认")).toBe(1);
  await app.clock?.runFor(1400);
  expect(app.count("text:先确认")).toBe(1);
  expect(app.count("text:海风吹过来，我就想起了你。")).toBe(1);
  expect(app.shows("id:chat.stop")).toBe(false);
  app.dispose();
}, 25_000);

test("a rejected send keeps the draft and a rejected stop leaves the run live", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  await app.type("id:chat.input", "发送失败");
  await app.press("id:chat.send");
  await app.waitFor("id:chat.notice");
  expect(app.value("id:chat.input")).toBe("发送失败");
  expect(app.shows("text:我能帮你做什么")).toBe(true);
  await app.clear("id:chat.input");
  await app.type("id:chat.input", "停止失败");
  expect(app.shows("id:chat.notice")).toBe(false);
  await app.press("id:chat.send");
  await app.press("id:chat.stop");
  await app.waitFor("text:未能停止回答，请重试。");
  expect(app.shows("id:chat.dots")).toBe(true);
  expect(app.shows("text:已停止")).toBe(false);
  await app.clock?.runFor(1400);
  expect(app.texts()).toContain("海风吹过来，我就想起了你。");
  app.dispose();
}, 25_000);

test("reopening replaces history, including an empty snapshot, without resending", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  await app.type("id:chat.input", "重连");
  await app.press("id:chat.send");
  await app.clock?.runFor(1500);
  expect(app.count("text:重连")).toBe(1);
  expect(app.texts()).toContain("离线期间完成");
  expect(app.shows("id:chat.notice")).toBe(false);
  expect(app.shows("id:chat.dots")).toBe(false);

  await app.type("id:chat.input", "空快照");
  await app.press("id:chat.send");
  expect(app.shows("id:chat.loading")).toBe(false);
  expect(app.shows("text:离线期间完成")).toBe(true);
  await app.clock?.runFor(1500);
  expect(app.shows("text:我能帮你做什么")).toBe(true);
  expect(app.shows("text:离线期间完成")).toBe(false);
  expect(app.shows("id:chat.notice")).toBe(false);
  app.dispose();
}, 25_000);
