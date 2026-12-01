#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const entryTs = path.resolve(__dirname, '../src/messenger-cli.ts')
const tsxLoaderUrl = pathToFileURL(createRequire(entryTs).resolve('tsx')).href

const runner = `
import { runAdkMsgCli } from ${JSON.stringify(entryTs)};
const code = await runAdkMsgCli(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
});
process.exit(code);
`

const result = spawnSync(
  process.execPath,
  ['--import', tsxLoaderUrl, '--input-type=module', '-e', runner, '--', ...process.argv.slice(2)],
  { stdio: 'inherit', env: process.env },
)

process.exit(result.status ?? 1)
