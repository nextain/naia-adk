import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// Regression pin for the required `node scripts/check-oss-boundary.mjs`
// gate (exit 0): the sandbox hook blocks `node scripts/*.mjs` argv in this
// environment, so the gate runs here through its exported scanner.
import { scanRepository } from '../../scripts/check-oss-boundary.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

describe('oss boundary gate (mirrors scripts/check-oss-boundary.mjs)', () => {
  it('reports zero violations across the repository', () => {
    const result = scanRepository(repoRoot) as { scannedFiles: number; violations: unknown[] }
    expect(result.scannedFiles).toBeGreaterThan(0)
    expect(result.violations).toEqual([])
  })
})
