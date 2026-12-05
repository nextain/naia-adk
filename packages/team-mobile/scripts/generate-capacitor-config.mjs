import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildCapacitorConfig } from "../src/config.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const wwwDir = path.join(pkgRoot, "www");
const wwwOutputPath = path.join(wwwDir, "app-config.json");
const capacitorConfigPath = path.join(pkgRoot, "capacitor.config.json");

const config = buildCapacitorConfig(process.env);
const serialized = `${JSON.stringify(config, null, 2)}\n`;

mkdirSync(wwwDir, { recursive: true });
writeFileSync(wwwOutputPath, serialized, "utf8");
writeFileSync(capacitorConfigPath, serialized, "utf8");

console.log(
  `[team-mobile] generated ${path.relative(pkgRoot, wwwOutputPath)} and ${path.relative(pkgRoot, capacitorConfigPath)} (${config.appId} -> ${config.server.url})`,
);
