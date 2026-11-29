<!-- Copyright 2026 Nextain Inc. All rights reserved. -->

# scripts/i18n — context-doc translation pipeline

Small-model KO→EN translation for the **hand-curated** root context docs.

## Why this exists

In `naia-adk`, `.agents/` is the single source of truth for agent rules and
context (the legacy `.users/` dual-context mirror has been removed).

This pipeline translates hand-curated Korean Markdown documents (configurable
via `I18N_SRC_DIR` and `I18N_DST_DIR`, defaulting to `docs/context` →
`docs/context/en`) into English with a small LLM, pinning NAIA terminology and
preserving Markdown structure.

## Usage

```bash
# from repo root
python3 scripts/i18n/translate-ctx.py            # translate changed sources
python3 scripts/i18n/translate-ctx.py --force    # re-translate everything
python3 scripts/i18n/translate-ctx.py --dry-run  # show what would run
python3 scripts/i18n/translate-ctx.py --only philosophy,readme
```

Idempotent: a content-hash sidecar (`<I18N_DST_DIR>/.translate-state.json`)
records source and output hashes per managed file; unchanged sources are skipped.
Re-running after editing a Korean doc re-translates only that doc. Deleting or
renaming a managed source also removes its stale English output and receipt;
English-only files without translation receipts are preserved.

## Backends

| Env | Effect |
|-----|--------|
| `I18N_BACKEND=cli` (default) | `LLM_CLI=gemini` (default) \| `claude` \| `codex` — no API key, matches `naia-sing/scripts/translate.py` convention |
| `I18N_BACKEND=http` | OpenAI-compatible POST to `I18N_ENDPOINT` (e.g. naia-serve `http://localhost:8002/v1/chat/completions`) with `I18N_MODEL` — fully local / private |

`gemini` is a small model (Flash-class); naia-serve gives a fully-local
option. Translating **public** contributor docs with a model is acceptable;
this pipeline never sends private memory or `.agents` reasoning content.

`glossary.md` pins product/term renderings and the public-surface tone rule;
it is injected into every prompt.

## Wiring

Invoke `python3 scripts/i18n/translate-ctx.py` directly (with `I18N_SRC_DIR` /
`I18N_DST_DIR` when translating a hand-curated Markdown directory). Every
adapter is built by the shared shell-free invocation helper and receives the
prompt on stdin rather than in command-line arguments.

Windows runs this flow natively with Python and Node. WSL, Cygwin, MSYS2,
Linux VMs, and Linux containers are not Windows dependencies.

## Scope / not yet covered

- `naia-os` uses a *triple-mirror* where English is the **source** and
  `ko/` is the derived mirror — the inverse direction. Not handled here;
  tracked separately.
