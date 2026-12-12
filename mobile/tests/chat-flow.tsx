import { expect, open, test } from "nsh/test";

test("dots follow only the active reply and stop preserves the partial answer", async () => {
  const app = await open("./tests/ChatFixture.tsx", { clock: {} });
  expect(app.enabled("id:chat.send")).toBe(false);
  await app.type("id:chat.input", "帮我写一张海边的明信片");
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
