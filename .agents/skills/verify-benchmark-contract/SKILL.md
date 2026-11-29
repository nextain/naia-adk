---
name: verify-benchmark-contract
description: Deterministically verifies benchmark contract schema and semantic validation, provider receipts, cost aggregation, HMAC journals, Windows DPAPI adapter, and dual context. Use after modifying packages/benchmark-contract or development model routing, and before Review/Post-test Review and commits.
---

# Benchmark Contract Verification

Do not invoke a model to self-grade; run the package-pinned validators and external grading boundary.

## Workflow

1. Check the scope of changes.

```powershell
git status --short
git diff --check
```

2. Validate schemas, semantic rules, prior baselines, provider adapters, development sets, journals, and analyzers.

```powershell
pnpm --dir packages/benchmark-contract test
```

3. Verify entry points and dual context.

```powershell
pnpm run test:entry-points
pnpm run test:context-translation
```

4. Only when using an actual development journal as evidence, run the analyzer via the DPAPI helper. Never print plaintext keys or write them directly to files. The analyzer must pass plan binding, HMAC chain, and complete denominator checks.

```powershell
powershell.exe -NoProfile -NonInteractive -File packages/benchmark-contract/scripts/windows-journal-key.ps1 `
  -Action exec -KeyFile .agents/work/benchmark-development/journal-key.dpapi `
  -NodeScript packages/benchmark-contract/src/development-analysis.mjs `
  -NodeArgumentsBase64 <UTF8-JSON-ARRAY-BASE64>
```

5. For provider keys, check only the existence of environment variable names, never their values. Do not include `UPSTAGE_KEY`, `OPENROUTER_API_KEY`, or `AZURE_DEEPSEEK_*` values in logs, receipts, or digests.

## Verdict

PASS criteria:

- Package tests, entry points, and translation batches all exit with code 0.
- Windows evidence uses only Node and native PowerShell, without requiring WSL, Bash, symlinks, Linux VMs, or containers.
- Reports based on real journals re-verified the HMAC chain with a recoverable external key.
- Cross-provider results are labeled as `model_provider_adapter` composite comparisons and do not claim single-model causality.
- Development sets do not claim production promotion or completed cost optimization.
- Implementer self-checks are not counted as independent adversarial reviews.

FAIL criteria:

- Unknown usage, provider identity, cache, failure cost, or journal integrity is treated as success or zero cost.
- A keyless calibration journal is used as adoption evidence.
- HY3 benchmark results are used for production routing without a separate policy decision.
- Remote model success is substituted for passing the Windows native harness.

## Related Files

| File | Purpose |
|---|---|
| `packages/benchmark-contract/**` | Schemas, runner, adapters, grader, tests |
| `.agents/context/development-model-routing.yaml` | AI canonical routing and promotion contract |
| `.users/context/development-model-routing.md` | Korean user mirror |
| `.users/context/en/development-model-routing.md` | English user mirror |

## Exceptions

- Absence of external provider keys is not a package verification failure; only live calls and promotion decisions on those paths are deferred.
- Translation batches passing via the declared Luna/Sonnet fallback after hitting the Haiku session limit are not a failure; preserve the fallback receipt.
- Encrypted keys and journals under `.agents/work/` are generated evidence and are not commit targets.
