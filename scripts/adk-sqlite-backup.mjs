#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { backupSqliteEncrypted, restoreAndVerifyBackup } from './lib/sqlite-backup.mjs'

function usage() {
  return [
    'Usage:',
    '  node scripts/adk-sqlite-backup.mjs --backup --db <sqlite-path> --out-dir <dir> [--keep <N>] [--key-file <path>]',
    '  node scripts/adk-sqlite-backup.mjs --restore-verify <backup.enc> [--out <sqlite-path>] [--key-file <path>]',
    '',
    'Key source (required, 32-byte hex/base64/raw):',
    '  --key-file <path> | NAIA_BACKUP_KEY_FILE | NAIA_BACKUP_KEY',
  ].join('\n')
}

export function parseArgs(argv) {
  const args = {
    mode: null,
    dbPath: null,
    outDir: null,
    backupPath: null,
    outPath: null,
    keep: undefined,
    keyFile: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (tok === '--help' || tok === '-h') {
      args.help = true
    } else if (tok === '--backup') {
      args.mode = 'backup'
    } else if (tok === '--restore-verify') {
      args.mode = 'restore-verify'
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        args.backupPath = argv[++i]
      }
    } else if (tok === '--db') {
      args.dbPath = argv[++i] ?? null
    } else if (tok === '--out-dir') {
      args.outDir = argv[++i] ?? null
    } else if (tok === '--out') {
      args.outPath = argv[++i] ?? null
    } else if (tok === '--keep') {
      const raw = argv[++i]
      const n = Number(raw)
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --keep value: ${raw}`)
      }
      args.keep = n
    } else if (tok === '--key-file') {
      args.keyFile = argv[++i] ?? null
    } else {
      throw new Error(`Unknown argument: ${tok}`)
    }
  }
  return args
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help || !args.mode) {
    console.log(usage())
    return args.help ? 0 : 1
  }
  if (args.mode === 'backup') {
    if (!args.dbPath || !args.outDir) {
      throw new Error('--backup requires --db <path> and --out-dir <dir>')
    }
    const result = backupSqliteEncrypted({
      dbPath: args.dbPath,
      outDir: args.outDir,
      keep: args.keep,
      keyFile: args.keyFile || undefined,
    })
    console.log(JSON.stringify(result))
    return 0
  }
  if (args.mode === 'restore-verify') {
    if (!args.backupPath) {
      throw new Error('--restore-verify requires <backup.enc>')
    }
    const result = restoreAndVerifyBackup({
      backupPath: args.backupPath,
      outPath: args.outPath || undefined,
      keyFile: args.keyFile || undefined,
    })
    console.log(JSON.stringify(result))
    return 0
  }
  throw new Error(`Unsupported mode: ${args.mode}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const code = runCli(process.argv.slice(2))
    process.exit(code)
  } catch (err) {
    console.error(`adk-sqlite-backup error: ${err?.message ?? err}`)
    process.exit(1)
  }
}
