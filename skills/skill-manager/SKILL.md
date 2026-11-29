---
name: skill-manager
version: "0.1.0"
description: >
  Manage the skill catalog — list available skills, install from trusted
  registry, uninstall, or update. Supply-chain trust model required (P0-2).
tier: T2
triggers:
  - "skill"
  - "install skill"
  - "list skills"
  - "스킬 목록"
input_schema:
  action:
    type: string
    required: true
    enum: ["list", "install", "uninstall", "update", "info"]
    description: "Operation"
  name:
    type: string
    required: false
    pattern: "^[a-z0-9_-]+$"
    description: "Skill name (prevents path traversal: lowercase alphanumeric + hyphen/underscore)"
  source:
    type: string
    required: false
    pattern: "^(registry|fs)://[a-zA-Z0-9_/.-]+(@[0-9.]+)?$"
    description: "Source URI — registry:// or fs:// only. Direct URL/HTTP downloads forbidden (P0-2 supply-chain defense)"
tags: ["meta", "catalog"]
author: "naia-adk"
---

# skill-manager

**Tier T2** — `install` and `uninstall` carry supply-chain risk and require explicit user confirmation.

## Security Policy (P0-2 fix)

- ❌ **No direct HTTP/HTTPS URL downloads** — prevents attackers from distributing arbitrary code
- ✓ **Only `registry://` or `fs://` allowed** — `source: registry://skill-name@1.0.0` or `source: fs:///local/path`
- ⚠ **GPG/Ed25519 signature verification** — responsibility of `naia-agent` or the registry (formalized in Phase 4.2 spec; this spec defines only the source URI format)
- `name` regex blocks path traversal

Spec only — execution and verification are handled by `naia-agent`. Phase 4.0 spec; Phase 4.2 formalizes the trust model.
