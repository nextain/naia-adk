#!/usr/bin/env node
/**
 * deploy-retention.mjs — Shared CLI for deploy preflight disk guard & artifact retention.
 *
 * Usage:
 *   node scripts/deploy-retention.mjs --preflight --path <dir> [--min-gib 15]
 *   node scripts/deploy-retention.mjs --prune [--tmp-root <dir>] [--backup-root <dir>]
 *     [--keep-backups 3] [--current-run <dir>] [--keep-failed 0] [--dry-run]
 */

import { fileURLToPath } from 'node:url';
import { assertMinDiskFree } from './lib/disk-free.mjs';
import { pruneDeployArtifacts } from './lib/deploy-retention.mjs';

function usage() {
  console.log(
    [
      'Usage:',
      '  deploy-retention.mjs --preflight --path <dir> [--min-gib <n>]',
      '  deploy-retention.mjs --prune [--tmp-root <dir>] [--backup-root <dir>] [--keep-backups <n>] [--current-run <dir>] [--keep-failed <n>] [--dry-run]',
    ].join('\n'),
  );
}

export function parseArgs(argv) {
  const opts = {
    mode: null,
    path: '/',
    minGib: 15,
    tmpRoot: null,
    backupRoot: null,
    keepBackups: 3,
    currentRun: null,
    keepFailed: 0,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--preflight':
        opts.mode = 'preflight';
        break;
      case '--prune':
        opts.mode = 'prune';
        break;
      case '--path':
        opts.path = argv[++i];
        break;
      case '--min-gib':
        opts.minGib = Number(argv[++i]);
        break;
      case '--tmp-root':
        opts.tmpRoot = argv[++i];
        break;
      case '--backup-root':
        opts.backupRoot = argv[++i];
        break;
      case '--keep-backups':
        opts.keepBackups = Number(argv[++i]);
        break;
      case '--current-run':
        opts.currentRun = argv[++i];
        break;
      case '--keep-failed':
        opts.keepFailed = Number(argv[++i]);
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    usage();
    return 1;
  }

  if (opts.help) {
    usage();
    return 0;
  }

  if (opts.mode === 'preflight') {
    if (!opts.path) {
      console.error('--path is required for --preflight');
      return 1;
    }
    try {
      const res = assertMinDiskFree(opts.path, opts.minGib);
      console.log(JSON.stringify(res));
      return 0;
    } catch (err) {
      if (err?.code === 'ENOSPC_GUARD') {
        console.error(err.message);
        console.log(
          JSON.stringify({
            ok: false,
            code: err.code,
            targetPath: err.targetPath,
            resolvedPath: err.resolvedPath,
            freeBytes: err.freeBytes,
            freeGib: err.freeGib,
            minGib: err.minGib,
          }),
        );
        return 2;
      }
      console.error(err?.message || String(err));
      return 1;
    }
  }

  if (opts.mode === 'prune') {
    if (!opts.tmpRoot && !opts.backupRoot) {
      console.error('At least one of --tmp-root or --backup-root is required for --prune');
      return 1;
    }
    try {
      const res = pruneDeployArtifacts({
        tmpRoot: opts.tmpRoot,
        backupRoot: opts.backupRoot,
        keepBackups: opts.keepBackups,
        currentRun: opts.currentRun,
        keepFailed: opts.keepFailed,
        dryRun: opts.dryRun,
      });
      console.log(JSON.stringify(res));
      return 0;
    } catch (err) {
      console.error(err?.message || String(err));
      return 1;
    }
  }

  console.error('Specify either --preflight or --prune');
  usage();
  return 1;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  process.exit(runCli());
}
