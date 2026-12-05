import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildCapacitorConfig } from "../src/config.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const wwwDir = path.join(pkgRoot, "www");
const outputPath = path.join(wwwDir, "app-config.json");

const config = buildCapacitorConfig(process.env);

mkdirSync(wwwDir, { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

console.log(
  `[team-mobile] generated ${path.relative(pkgRoot, outputPath)} (${config.appId} -> ${config.server.url})`,
);
