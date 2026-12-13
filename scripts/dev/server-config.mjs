import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../../", import.meta.url));
const templates = [
  ["server/config/server.example.yaml", "server/config/server.yaml"],
  ["server/config/.env.example", "server/config/.env"],
];

export function ensureServerConfiguration({ root = workspace, print = console.log } = {}) {
  for (const [template, path] of templates) {
    if (existsSync(join(root, path))) continue;
    try {
      const contents = readFileSync(join(root, template));
      writeFileSync(join(root, path), contents, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw new Error(`无法从 ${template} 创建 ${path}（${error.code}）。`);
    }
    print(`${path} 缺失，已从 ${template} 复制。`);
  }
}
