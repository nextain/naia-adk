---
name: verify-hardcoded-strings
description: "Detects hardcoded strings (non-English text, error messages) in UI components. Must be run after modifying the naia-os shell."
disable-model-invocation: true
---

# Hardcoded String Verification

## Purpose

Detects user-visible hardcoded strings in `naia-os` shell UI components.

## Workflow

### Step 1: Detect Non-English Hardcoded Strings

```bash
# Detect hardcoded Korean text in .tsx/.ts files (without i18n functions)
grep -rn '[ㄱ-ㅎㅏ-ㅣ가-힣]' shell/src --include="*.tsx" --include="*.ts" | grep -v 'i18n\|t(\|useTranslation\|\.json\|\/\/\|\/\*\|\.test\.'
```

### Step 2: Detect Hardcoded Error Messages

```bash
# Check for hardcoded messages in throw new Error / console.error
grep -rn 'throw new Error("' shell/src --include="*.ts" --include="*.tsx"
```

User-visible error messages must go through i18n keys.

### Step 3: Report Results

- **PASS**: Zero hardcoded strings
- **FAIL**: Report any hardcoded strings found with `file:line`

## Exceptions

- Test files (`.test.ts`, `.test.tsx`, `.spec.ts`)
- Storybook files (`.stories.tsx`)
- Type definition files (`.d.ts`)
- `content` properties in CSS/style files
- Developer tool logs (debug level)

## PASS/FAIL Criteria

| Condition | Result |
|-----------|--------|
| 0 hardcoded strings detected | PASS |
| 1 or more found | FAIL |
