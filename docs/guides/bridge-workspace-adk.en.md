[한국어](bridge-workspace-adk.md) | [English](bridge-workspace-adk.en.md)

# Bridge Workspace `naia-adk` Harness Kit Specification

- **Contract Schema**: `packages/artifacts-spec/schemas/bridge-reverse-tools.schema.json` (`bridge-reverse-tools/v1`)
- **Executable Module / CLI**: `scripts/bridge/bridge-adk-kit.mjs` (`bridge-workspace/v1`)

## 1. Dual-Space Architecture

Local CLI agents author code on the local filesystem and operate the browser shell's OPFS storage and web deployment surface through `naia-bridge` (via `naia-mcp` or the `naia-bridge` CLI) over Reverse WebSocket RPC (`bridge.reverse_rpc.request` / `bridge.reverse_rpc.response`).

```text
Local CLI Agent (Claude Code / Codex / OpenCode, etc.)
        │  MCP (mcp__naia__*) or CLI (naia-bridge opfs|web ...)
        ▼
naia-bridge (naia-mcp / CLI + approval.ts)
        │  Reverse WS RPC (bridge.reverse_rpc.request / response)
        ▼
Browser Shell (OPFS Storage / Live Preview / Web Deploy)
```

- **Request Envelope (`bridge.reverse_rpc.request`)**: `type`, `schema` (`bridge-reverse-tools/v1`), `requestId`, `tool`, `params`, optional `approval` (`riskTier`, `scope`, `digest`, `approvedAt`), optional `timeoutMs`.
- **Response Envelope (`bridge.reverse_rpc.response`)**: `type`, `schema`, `requestId`, `ok`, `result` on success, or `error` (`code`, `message`, optional `details`) on failure.

## 2. Bidirectional Tool Contract (10 Tools)

| Tool | MCP Name | CLI Equivalent | Key Input Fields | Key Output Fields | Default Risk Tier |
|---|---|---|---|---|---|
| `opfs_list` | `mcp__naia__opfs_list` | `naia-bridge opfs list` | `path?`, `recursive?`, `maxEntries?` | `path`, `entries[]`, `truncated?` | `none` |
| `opfs_read` | `mcp__naia__opfs_read` | `naia-bridge opfs read` | `path`, `encoding?`, `maxBytes?` | `path`, `encoding`, `content`, `bytes`, `sha256?` | `none` |
| `opfs_stat` | `mcp__naia__opfs_stat` | `naia-bridge opfs stat` | `path` | `path`, `exists`, `kind?`, `size?`, `modifiedAt?`, `sha256?` | `none` |
| `opfs_preview_status` | `mcp__naia__opfs_preview_status` | `naia-bridge opfs preview status` | `previewId?` | `active`, `url?`, `previewId?`, `rootPath?`, `updatedAt?` | `none` |
| `opfs_write` | `mcp__naia__opfs_write` | `naia-bridge opfs write` | `path`, `content`, `encoding?`, `createParents?`, `maxBytes?` | `path`, `bytes`, `sha256?` | `standard` |
| `opfs_push` | `mcp__naia__opfs_push` | `naia-bridge opfs push` | `sourcePath?`, `targetPath?`, `dryRun?`, `deleteExtraneous?`, `exclude?`, `maxBytes?` | `dryRun`, `uploaded[]`, `deleted[]`, `skipped[]`, `totalBytes` | `standard` |
| `opfs_pull` | `mcp__naia__opfs_pull` | `naia-bridge opfs pull` | `sourcePath?`, `targetPath?`, `dryRun?`, `exclude?`, `maxBytes?` | `dryRun`, `downloaded[]`, `skipped[]`, `totalBytes` | `standard` |
| `opfs_preview` | `mcp__naia__opfs_preview` | `naia-bridge opfs preview` | `rootPath?`, `entry?` | `active`, `url`, `previewId?`, `rootPath` | `standard` |
| `opfs_delete` | `mcp__naia__opfs_delete` | `naia-bridge opfs delete` | `path`, `recursive?` | `path`, `deleted` | `destructive` |
| `web_deploy` | `mcp__naia__web_deploy` | `naia-bridge web deploy` | `sourcePath?`, `target?`, `dryRun?`, `project?`, `note?` | `dryRun`, `target`, `url?`, `deploymentId?`, `filesCount?` | `destructive` |

### Path, Size, and Type Security Invariants

- **OPFS Relative Path Normalization (`normalizeOpfsPath`)**:
  - Rejects leading `/` (absolute paths), Windows drive letters (`C:`), backslashes (`\`), `..` traversal segments, NUL (`\0`) and control characters (`0x00–0x1F`, `0x7F`), and paths exceeding 512 characters.
  - Empty string (`""`) and `"."` normalize to `""` only for root-capable path fields (`opfs_list.path`, `sourcePath`, `targetPath`, `rootPath`); required file paths (`opfs_read`, `opfs_stat`, `opfs_write`, `opfs_delete`, `opfs_preview.entry`) reject empty/root values.
- **Size Caps**: `maxBytes` must be an integer in `[1, 10485760]` (10 MiB). For `opfs_write`, the encoded/decoded byte length of `content` is also capped at 10 MiB.
- **Encoding & Deploy Target**: `encoding` accepts only `"utf8" | "base64"`; `web_deploy.target` accepts only `"preview" | "production"`.
- **Fail-Closed Validation (`validateBridgeReverseToolCall`)**: Unknown tools, non-object params, unknown properties, type mismatches, and security invariant violations fail closed with `{ ok: false, code, message }`.

## 3. Risk Tiers & Confirmation Gates (Aligned with `approval.ts`)

`classifyBridgeToolRisk(tool, params)` returns the exact 3-tier classification and allowed approval scopes enforced by `naia-bridge`'s `approval.ts`.

| Risk Tier (`riskTier`) | Requires Approval (`requiresApproval`) | Allowed Scopes (`allowedScopes`) | Tools & Escalation Rules |
|---|---|---|---|
| `none` | `false` | `[]` | `opfs_list`, `opfs_read`, `opfs_stat`, `opfs_preview_status`, `opfs_push` (`dryRun: true`), `web_deploy` (`dryRun: true`) |
| `standard` | `true` | `["once", "session_exact"]` | `opfs_write`, `opfs_push` (default), `opfs_pull`, `opfs_preview`, `web_deploy` (`target: "preview"` or default, `dryRun !== true`) |
| `destructive` | `true` | `["once"]` | `opfs_delete`, `opfs_push` (`deleteExtraneous: true`, `dryRun !== true`), `web_deploy` (`target: "production"`, `dryRun !== true`), unknown tools (fail-closed) |

### Approval Digest Binding (`computeBridgeApprovalDigest`)

- Approval cards and RPC executions are bound by a **canonical JSON SHA-256 hex digest** returned by `computeBridgeApprovalDigest(tool, params)`.
- All nested object keys are recursively sorted lexicographically before serializing `{ "params": ..., "tool": ... }`, guaranteeing key-order-independent determinism while ensuring any parameter or tool mutation invalidates the digest.
- `destructive` actions allow `scope: "once"` only and never permit `session_exact` reuse.

## 4. Bridge Workspace Bootstrap Files & `default-workspace.ts` Integration

`initBridgeWorkspace(workspaceDir, opts)` seeds three bootstrap files into a local Bridge Workspace:

| File | Schema / Constraint | Purpose |
|---|---|---|
| `.agents/bridge-workspace.json` | `schema: "bridge-workspace/v1"`, `contractVersion: "bridge-reverse-tools/v1"` | Tool summary (`tools`), contract version, and generation timestamp (`generatedAt`) |
| `.agents/skills/bridge-opfs-deploy/SKILL.md` | MCP + CLI parity | Standard workflow for OPFS inspection, dry-run push, `opfs_push`, `opfs_preview`, and `web_deploy` |
| `AGENTS.md` | `<= 2,048` bytes | Concise boot instructions for local CLI agents. Never overwrites an existing user `AGENTS.md` unless `opts.force === true` (reported in `skipped`) |

### Safety Boundaries & `naia-bridge` Invocation

- **Symlink Refusal**: `initBridgeWorkspace()` inspects `workspaceDir`, intermediate directories (`.agents`, `.agents/skills`, `.agents/skills/bridge-opfs-deploy`), and all three target files via `lstatSync`, throwing and refusing writes if any path is a symbolic link.
- **`default-workspace.ts` Integration**: When `naia-bridge`'s `default-workspace.ts` provisions the default Bridge Workspace, it invokes `initBridgeWorkspace(workspaceDir, { force: false })` (or shells out to the CLI below) so user-authored `AGENTS.md` files are preserved while skill and contract metadata stay current.

```bash
# Bootstrap a Bridge Workspace (preserving any existing AGENTS.md)
node scripts/bridge/bridge-adk-kit.mjs init --workspace /path/to/workspace

# Validate a reverse tool call before dispatch
node scripts/bridge/bridge-adk-kit.mjs validate --tool web_deploy --params '{"target":"preview","dryRun":true}'

# Print the machine-readable tool contract spec
node scripts/bridge/bridge-adk-kit.mjs spec
```
