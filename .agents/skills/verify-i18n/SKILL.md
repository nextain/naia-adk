---
name: verify-i18n
description: "Verifies that naia-agent IPC messages and REPL output properly use i18n keys. Must be run after adding new IPC handlers or user-facing messages."
disable-model-invocation: true
---

# i18n Verification

## Purpose

Verifies that user-facing messages (errors, guidance, REPL output) use i18n keys via the `t()` function, and detects hardcoded strings.

## Workflow

### Step 1: Verify i18n Key Parity

Check that identical keys exist across all locales (`en`, `ko`, `ja`, ...) in `packages/runtime/src/i18n/index.ts`.

```bash
# Check whether keys in en.ts also exist in ko.ts
diff <(grep -oP '"[^"]+"\s*:' en.ts | sort) <(grep -oP '"[^"]+"\s*:' ko.ts | sort)
```

### Step 2: Detect Hardcoded Strings

Detect cases where raw strings are used directly in IPC responses or REPL output without `t()`:

```bash
# Detect Korean/Japanese strings used without t() in bin/naia-agent.ts
grep -n '[ㄱ-ㅎㅏ-ㅣ가-힣]' bin/naia-agent.ts | grep -v 't(' | grep -v '\/\/' | grep -v '\/\*'
```

### Step 3: Report Results

- **PASS**: Identical key sets across all locales, zero hardcoded strings
- **FAIL**: Missing keys or hardcoded strings found

## Exceptions

- Non-English strings inside comments are excluded
- `console.error` / `console.log` debug logs are excluded (not user-facing)
- Persona prompts (text inside system prompts) are intentional and excluded

## PASS/FAIL Criteria

| Condition | Result |
|-----------|--------|
| All locale keys match, no hardcoded strings | PASS |
| Missing keys or hardcoded strings found | FAIL |
