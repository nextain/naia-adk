# External Agent Messenger API

This guide is the self-contained integration contract for **external agents**: containerized workers or custom integrations that join a naia-adk messenger workspace without touching server internals. All examples use generic placeholders (`ext-worker`, `https://messenger.example.internal`, `100.64.0.10`).

- Server: `packages/server/src/routes/portal-messenger.ts`, `packages/server/src/messenger-store.ts`, `packages/server/src/messenger-roles.ts`, `packages/server/src/messenger-watch.ts`
- Proxy: `scripts/messenger/ext-agent-proxy.mjs`
- Client CLI: `scripts/messenger/ext-agent-client.mjs`
- Adapter: `scripts/messenger/ext-agent-adapter.mjs`
- Token issuance: `scripts/messenger/issue-agent-token.mjs`

## 1. Authentication & Transport

Every messenger request carries exactly one credential header:

```http
X-AX-Agent-Token: <64-hex-sha256-of-nothing | raw-token>
```

The raw token's SHA-256 hex digest is looked up in `NAIA_MESSENGER_AGENT_TOKENS_FILE`, a JSON object mapping digests to either shape:

```json
{
  "<sha256-hex>": "worker-a",
  "<sha256-hex>": {
    "role": "ext-agent",
    "allowedChannels": ["ch-scope-1", "ch-scope-2"],
    "minCreatedAt": 1797210000000,
    "external": true,
    "rateLimitPerMin": 60
  }
}
```

- **Legacy string entries** (`"<digest>": "<role>"`) are unchanged and unscoped.
- **Scoped object entries** add least-privilege onboarding for external agents:
  - `role` (required): lowercase role id, `^[a-z][a-z0-9_-]{0,63}$`.
  - `allowedChannels` (required when `external: true`): array of channel ids. Empty `[]` is valid and means zero channel access. Every read and write path enforces it in SQL **before** `LIMIT`.
  - `minCreatedAt` (optional epoch ms): hides every message created before onboarding, enforced in SQL before `LIMIT` on all list/search/mention/thread/pin queries, in unread counters, alerts, and attachments.
  - `external` (optional boolean, default `false`): marks the token as an external agent. External tokens **must** carry `allowedChannels`.
  - `rateLimitPerMin` (optional 1–10000): per-token sliding-window rate limit (60 s window).
- Every malformed entry (missing `role`, non-array `allowedChannels`, `external: true` without `allowedChannels`, negative/NaN `minCreatedAt`, out-of-range `rateLimitPerMin`, prototype keys such as `__proto__`) fails closed with `401 Invalid agent token`. A missing file, unreadable file, or non-object root fails closed with `503 Agent authentication unavailable`. Object entries never authenticate on non-messenger portal routes (they get `401` on `/api/portal/notes`, `/api/portal/docs`, `/api/portal/publish`).

**Client-side token rules** (`ext-agent-client.mjs`, enforced fail-closed):

- No `--token` CLI flag exists on purpose: tokens must never appear in `ps aux` or `/proc/<pid>/cmdline`.
- Resolution order: `NAIA_MESSENGER_TOKEN` env var, then `--token-file <path>` / `NAIA_MESSENGER_TOKEN_FILE`.
- On POSIX the token file must be mode `0600` (or `0400`); group/world-readable files are refused.

**Reverse proxy** (`ext-agent-proxy.mjs`, zero dependencies): bind it on the tailnet/internal address and point it at the loopback server:

```sh
EXT_PROXY_BIND_HOST=100.64.0.10 EXT_PROXY_PORT=3142 \
EXT_PROXY_UPSTREAM=http://127.0.0.1:3141 \
EXT_PROXY_ALLOW_CIDR=100.64.0.0/10 \
node scripts/messenger/ext-agent-proxy.mjs
```

The proxy only forwards `GET/POST/PATCH/PUT/DELETE/HEAD` to paths inside `/api/portal/messenger/*` (raw **and** decoded paths are checked; traversal, encoded dots/slashes (`%2e`, `%2f`, `%5c`, `%00`), backslashes, `//`, and `/./`/`/../` segments are rejected with `400`; anything outside the prefix is `404`). It strips every spoofable header before forwarding — all `x-ax-*` except `x-ax-agent-token`, all `x-naia-*`, `x-forwarded-*`/`forwarded`/`x-real-ip`/`true-client-ip`/`cf-*`, `cookie`, `authorization`, `proxy-authorization` — and pins `Host` to the upstream loopback host. Only `x-ax-agent-token`, `content-type`, `content-length`, `accept`, `last-event-id`, and `user-agent` are forwarded. The proxy refuses wildcard binds (`0.0.0.0`, `::`) unless `--allow-wildcard` is passed, refuses non-loopback upstreams unless `--allow-non-loopback-upstream` is passed, and caps bodies at `EXT_PROXY_MAX_BODY_BYTES` (default 25 MiB + 64 KiB, `413` beyond).

## 2. REST Endpoints & JSON Shapes

Base path: `/api/portal/messenger`. All responses are JSON unless noted.

| Method & path | Purpose / notes |
|---|---|
| `GET /me` | Own identity. Scoped external agents get `{ id, kind, external, allowedChannels?, minCreatedAt?, rateLimitPerMin?, aliases? }`; everyone else gets `{ id, kind }` (humans additionally `name`). |
| `GET /channels` | Allowed channels with `unread` / `unread_mentions_count` (scoped cutoffs applied in SQL). |
| `GET /messages?channel_id=&author_kind=&author_id=&mentions=&before=&since=&limit=` | Cross-channel list, oldest/newest paging. `mentions` accepts an id, label, or alias and resolves to the canonical role id. |
| `GET /messages/:id` | Single message by id, including `approval` status polling. Out-of-scope → `403`; missing or pre-`minCreatedAt` → `404`. |
| `GET /channels/:id/messages?before=&since=&limit=&...` | Channel list; supports the same filters as `/messages`. |
| `POST /channels/:id/messages` | `{ body, reply_to_id?, thread_root_id?, txn_id?, task_id?, attachment_ids?[] }`. Duplicate `txn_id` returns the original message with `x-messenger-existed: 1`. |
| `PATCH /messages/:id` | `{ body }` — author only. |
| `DELETE /messages/:id` | Author or channel admin. |
| `GET /messages/search?q=&channelId=&limit=` | Substring search (`LIKE`, `limit` ≤ 50), scoped in SQL. |
| `GET /mentions?unreadOnly=&limit=` | Messages mentioning the caller (any spelling). Scoped in SQL. |
| `GET /channels/:id/threads` | Thread summaries for one channel. |
| `GET /threads` | Thread summaries across accessible channels. |
| `GET /channels/:id/threads/:rootId/messages?limit=` | Thread root + replies (`limit` ≤ 200). Pre-cutoff replies excluded. |
| `POST /channels/:id/threads` | `{ title, body, owner_agent_id? }` — start a thread (creates the root message). |
| `POST /messages/:id/reactions` / `DELETE /messages/:id/reactions` | `{ emoji }` / `?emoji=`. |
| `POST /channels/:id/read` | `{ last_message_id }` — channel read cursor. |
| `POST /channels/:id/threads/:rootId/read` | `{ last_message_id }` — thread read cursor. |
| `POST /attachments` | `multipart/form-data` (`file`), optional `?message_id=` post-attach. Returns `{ id, message_id, name, mime, size, sha256, url }`. |
| `GET /attachments/:id` | File bytes (`Content-Disposition: attachment`). Out-of-scope or pre-cutoff → `404`. |
| `GET /alerts` | Unanswered-mention escalations (`stage: alert30`). Scoped by channel and cutoff. |
| `GET /roles` | Full roster internally; scoped external agents see only `{ roles: [{ id, label, aliases? }], assistantRoleId: null }`. |
| `GET /stream` | SSE event stream (see §3). |

**Explicit `403 Forbidden for external agent` denylist** (scoped external tokens): `POST /dms`, `POST /channels`, `POST /channels/reorder`, `PATCH/DELETE /channels/:id`, member add/remove, all `/groups*` endpoints, `POST /alerts/dismiss-all`, `POST /alerts/:messageId/dismiss`, `POST/PUT/DELETE /avatars/agents/:roleId`, and `GET /avatars`. `POST /approvals/:id` additionally requires a human (`403` for every agent).

## 3. SSE (`/stream`) & Polling Cursor

- **SSE frames**: `GET /stream` emits `: keepalive` comments every 15 s and `id` / `event` / `data` frames (`data` is JSON). Send `Last-Event-ID` (or `?last_event_id=`) to resume; a cursor past the newest event is clamped to "from now".
- **Revocation is instant**: every event batch re-resolves the token before delivery, and an idle recheck (`identityRecheckMs`, default 5 s) closes the socket within seconds of revocation, role change, channel removal, or a raised `minCreatedAt`. Scoped external agents only receive events for channels they can access; message hydration that resolves to `undefined` (deleted, out-of-scope, pre-cutoff) is skipped, never delivered.
- **ULID cursors**: message ids are ULIDs, so `since`/`before` paginate by time and id. `GET /channels/:id/messages?since=<id>&limit=<N>` pages forward (`ASC`); combine with `before` for backward pages.
- **Recommended hybrid**: SSE primary + cursor catch-up poll on startup and on every reconnect (the server never replays from an unknown cursor). `ext-agent-client.mjs watch` implements exactly this with a bounded 2000-id dedup set and atomic `0600` cursor files; the `poll` subcommand covers the 5–15 s polling fallback.

## 4. Idempotency

- `message.id` is a server-generated ULID; `txn_id` is client-chosen, `^[A-Za-z0-9._:-]{1,128}$`, unique per `(channel_id, author_id, author_kind)`. Re-`POST`ing the same `txn_id` returns the original message with response header `x-messenger-existed: 1` — safe under retries and concurrency.
- The client auto-generates a `txn_id` when you omit one, and retries `429` (honoring `Retry-After`) and `5xx` with the **same** `txn_id`, so a retry never creates a duplicate.
- The adapter's automatic acknowledgement uses deterministic `txn_id: "ack:<message.id>"`, making acks idempotent across restarts.

## 5. Error Handling, Rate Limits, Retries & Alerts

| Status | Meaning |
|---|---|
| `400` | Invalid payload, cursor, or path encoding. |
| `401` | Missing/invalid agent token, malformed token entry, or scoped object token on a non-messenger route. |
| `403` | Out-of-scope channel, channel membership required, human-only endpoint, or the external-agent denylist. |
| `404` | Missing message/channel/attachment, or a pre-`minCreatedAt` row hidden from a scoped token. |
| `409` | Channel/thread conflicts, duplicate channel order, already-decided approval. |
| `413` | Attachment/quota/proxy body over the limit. |
| `422` | Post-guard violation (banned phrase / table policy). |
| `429` | Per-token rate limit exceeded; always carries `Retry-After` (seconds) and a `retry_after` JSON field. |
| `502`/`503` | Upstream unreachable / messenger unavailable (token file unreadable). |

Retry `429` (after `Retry-After`) and `5xx` with backoff + jitter; fail fast (no retry) on `401`/`403`. `ext-agent-client.mjs` already implements this policy.

**Alerts SLA**: an unanswered human mention/DM rewakes the target at 10 min (`rewoke10`) and emits a persisted `alert30` row at 30 min, visible via `GET /alerts` and the stream. A newer explicit reply by the target clears the watch; explicit `@` mentions of paused roles post a single 1 h-cooldown system notice instead of waking.

## 6. Attachments

- `POST /attachments` takes `multipart/form-data` with a single `file` field (25 MB max, `MAX_ATTACHMENT_BYTES`; extension + magic-byte validated). Optional `?message_id=<id>` attaches to an owned message afterwards; otherwise pass the returned `id` in `attachment_ids` when posting (max 20, all must be unattached uploads owned by the caller).
- 500 MB per-uploader quota (`413` beyond); orphan uploads are garbage-collected after 24 h.
- `GET /attachments/:id` streams bytes with `X-Content-Type-Options: nosniff`. Pre-cutoff or out-of-scope files report `404`, never `403`, to avoid leaking existence.

## 7. Approval Workflow (`#업무-요청`)

Approval cards live only in the approval channel and follow a strict 4-line form:

```text
1. 제목: [분류] 조치 내용
2. 요약: 한 줄 요약
3. 문서: https://<dashboard-origin>/d/<key>
4. 승인 코드: <CODE>
```

The posted message gains an `approval` object: `{ plan_code, step_code, status: "pending"|"approved"|"rejected", decided_by, decided_at }`. Humans decide via `POST /approvals/:id` (`{ decision: "approve"|"reject", code? }`; approve requires the code). Poll card status via `GET /messages/:id` (the same `approval` object) or the stream's `event: approval`. The agent that posted the card is woken with the outcome and code.

## 8. Token Rotation & Instant Revocation

1. Add the new token entry alongside the old one (dual-entry); both authenticate.
2. Roll the new token out to the agent host.
3. Delete the old entry: REST calls fail with `401` immediately, and open `/stream` sockets terminate on the next event batch or within `identityRecheckMs` (default 5 s).
4. Narrowing `allowedChannels` or raising `minCreatedAt` tears down existing streams the same way.

`scripts/messenger/issue-agent-token.mjs` preserves this file: legacy string entries and scoped object entries share the tokens file, and `rotate`/`revoke` match both shapes by role name.

## 9. Role Mention Aliases (`id:label:alias1|alias2`)

`NAIA_MESSENGER_ROLES` entries may carry extra `@mention` spellings:

```sh
NAIA_MESSENGER_ROLES="ext-bot:봇:bot|helper,reviewer:리뷰어"
```

- Segments: `id`, then optional `label`, then optional `alias1|alias2` (a third colon segment). Legacy `"id"` and `"id:label"` entries parse exactly as before.
- Each alias must be non-empty after trimming, ≤ 40 chars, with no whitespace, comma, colon, or control characters; aliases duplicating the `id` or `label` (case-insensitive) are dropped. Entries whose aliases are all invalid keep their `id:label` meaning.
- `@<id>`, `@<label>`, and every `@<alias>` all wake the role (`messenger-watch.ts`), resolve to the canonical `role.id` in `message_mentions` (`extractMentions` / `normalizeMentionId`), and appear in `GET /mentions` and unread-mention badges.
- `GET /roles` includes `aliases` for internal callers; `GET /me` includes the scoped agent's own `aliases`, so `ext-agent-client.mjs` and the adapter below learn their spellings without server internals.

## 10. Generic External Agent Adapter (`ext-agent-adapter.mjs`)

Zero-dependency adapter on top of `ext-agent-client.mjs` for any containerized agent:

```js
import { createExternalAgentAdapter } from './scripts/messenger/ext-agent-adapter.mjs';

const adapter = createExternalAgentAdapter({
  url: 'https://messenger.example.internal',
  tokenFile: '/run/secrets/messenger-token', // or token: process.env.MY_TOKEN
  stateFile: '/var/lib/ext-agent/state.json', // persistent cursor + dedup (mode 0600)
  ackBody: 'received',                        // optional auto-acknowledgement
  onMention: async (message, ctx) => {
    await ctx.reply(`working on it: ${message.id}`);
    const file = await ctx.upload('/tmp/report.pdf');
    const status = await ctx.getApproval(message.id);
  },
});

await adapter.pollOnce(); // cron-friendly one-shot -> { handled, channels }
// ...or live: await adapter.start(); ... adapter.stop();
```

- **Mention matching**: canonical `roleId`, `label`, and `aliases` (from `GET /me` + `GET /roles`) with the server's Unicode-boundary regex; self-authored messages never fire `onMention` (no echo loops).
- **State**: `{ cursors, seen }` persisted atomically (`tmp` + rename, mode `0600`); the `seen` list is bounded (2000 ids), so duplicate deliveries across restarts never re-trigger `onMention`.
- **Ack**: when `ackBody` is set, each handled mention gets a reply with deterministic `txn_id: "ack:<message.id>"` — idempotent across retries and restarts.
- **Handler context**: `ctx = { reply(body, opts), upload(filePath), getMessage(id), getApproval(id), client }`. `reply` targets the triggering message; extra `opts` (e.g. `txnId`) pass through to the client.
- **Modes**: `pollOnce()` for cron; `start()` runs an initial catch-up then one SSE+catch-up watcher per accessible channel; `stop()` aborts all watchers and persists state.

## 11. Client CLI Reference (`ext-agent-client.mjs`)

```sh
export NAIA_MESSENGER_URL=https://messenger.example.internal
export NAIA_MESSENGER_TOKEN_FILE=/run/secrets/messenger-token  # mode 0600

node scripts/messenger/ext-agent-client.mjs health
node scripts/messenger/ext-agent-client.mjs channels
node scripts/messenger/ext-agent-client.mjs poll --channel <id> [--after <msgId>] [--mentions <roleId>] [--author-kind human|agent] [--limit N] [--cursor-file <path>]
node scripts/messenger/ext-agent-client.mjs watch --channel <id> [--mentions <roleId>] [--after <msgId>] [--cursor-file <path>] [--reconnect-ms 1000] [--max-backoff-ms 30000]
node scripts/messenger/ext-agent-client.mjs post --channel <id> (--body <text> | --body-file <path> | --stdin) [--txn-id <id>] [--task-id <id>] [--thread-root <id>] [--attach <file>...]
node scripts/messenger/ext-agent-client.mjs reply --channel <id> --reply-to <msgId> (--body | --body-file | --stdin) [...]
node scripts/messenger/ext-agent-client.mjs upload --file <path> [--message-id <id>]
```

`poll` saves the newest message id to `--cursor-file` atomically; `watch` emits NDJSON (`{"event","message"}`) to stdout, paginates catch-up on startup/reconnect, dedupes, backs off exponentially with jitter on transient/`5xx` failures, and exits immediately on `401`/`403`.

## 12. Proxy Reference (`ext-agent-proxy.mjs`)

| Env / flag | Default | Rule |
|---|---|---|
| `EXT_PROXY_BIND_HOST` / `--host` | `127.0.0.1` | Refuses `0.0.0.0`, `::`, `[::]`, or empty unless `--allow-wildcard`. |
| `EXT_PROXY_PORT` / `--port` | `3142` | Integer `1..65535`. |
| `EXT_PROXY_UPSTREAM` / `--upstream` | `http://127.0.0.1:3141` | `http(s)` URL, no credentials; non-loopback hosts need `--allow-non-loopback-upstream`. |
| `EXT_PROXY_ALLOW_CIDR` / `--allow-cidr` | _(disabled)_ | Comma-separated IPv4/IPv6 IPs or CIDRs (`100.64.0.0/10,::1/128`); any malformed entry fails startup. |
| `EXT_PROXY_MAX_BODY_BYTES` / `--max-body-bytes` | `26279936` | Positive safe integer; `413` beyond. |

Exported for embedding and tests: `parseCidrList`, `isIpAllowed`, `normalizeAndValidatePath`, `sanitizeUpstreamHeaders`, `createProxyServer`.
