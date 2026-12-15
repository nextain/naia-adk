[한국어](bridge-workspace-adk.md) | [English](bridge-workspace-adk.en.md)

# Bridge Workspace `naia-adk` 하네스 키트 명세

- **계약 스키마**: `packages/artifacts-spec/schemas/bridge-reverse-tools.schema.json` (`bridge-reverse-tools/v1`)
- **실행 모듈 / CLI**: `scripts/bridge/bridge-adk-kit.mjs` (`bridge-workspace/v1`)

## 1. 이중 공간 아키텍처 (Dual-Space Architecture)

로컬 CLI 에이전트는 로컬 파일시스템에서 코드를 작성하고, `naia-bridge`가 노출하는 MCP(`naia-mcp`) 또는 CLI 인터페이스를 통해 역방향 WebSocket RPC(`bridge.reverse_rpc.request` / `bridge.reverse_rpc.response`)로 브라우저 셸의 OPFS 및 웹 배포 표면을 제어합니다.

```text
Local CLI Agent (Claude Code / Codex / OpenCode 등)
        │  MCP (mcp__naia__*) 또는 CLI (naia-bridge opfs|web|chat ...)
        ▼
naia-bridge (naia-mcp / CLI + approval.ts)
        │  Reverse WS RPC (bridge.reverse_rpc.request / response)
        ▼
Browser Shell (OPFS Storage / Live Preview / Web Deploy / Chat Context)
```

- **요청 봉투 (`bridge.reverse_rpc.request`)**: `type`, `schema` (`bridge-reverse-tools/v1`), `requestId`, `tool`, `params`, 선택 `approval` (`riskTier`, `scope`, `digest`, `approvedAt`), 선택 `timeoutMs`.
- **응답 봉투 (`bridge.reverse_rpc.response`)**: `type`, `schema`, `requestId`, `ok`, 성공 시 `result`, 실패 시 `error` (`code`, `message`, 선택 `details`).

## 2. 양방향 도구 11종 계약

| 도구 | MCP 이름 | CLI 등가 명령 | 주요 입력 필드 | 주요 출력 필드 | 기본 위험 등급 |
|---|---|---|---|---|---|
| `opfs_list` | `mcp__naia__opfs_list` | `naia-bridge opfs list` | `path?`, `recursive?`, `maxEntries?` | `path`, `entries[]`, `truncated?` | `none` |
| `opfs_read` | `mcp__naia__opfs_read` | `naia-bridge opfs read` | `path`, `encoding?`, `maxBytes?` | `path`, `encoding`, `content`, `bytes`, `sha256?` | `none` |
| `opfs_stat` | `mcp__naia__opfs_stat` | `naia-bridge opfs stat` | `path` | `path`, `exists`, `kind?`, `size?`, `modifiedAt?`, `sha256?` | `none` |
| `opfs_preview_status` | `mcp__naia__opfs_preview_status` | `naia-bridge opfs preview status` | `previewId?` | `active`, `url?`, `previewId?`, `rootPath?`, `updatedAt?` | `none` |
| `chat_history_read` | `mcp__naia__chat_history_read` | `naia-bridge chat history [--limit N] [--runtime all\|opfs\|bridge]` | `sessionId?`, `limit?`, `includeRuntime?`, `maxChars?` | `sessionId?`, `messages[]`, `truncated`, `totalChars?` | `none` |
| `opfs_write` | `mcp__naia__opfs_write` | `naia-bridge opfs write` | `path`, `content`, `encoding?`, `createParents?`, `maxBytes?` | `path`, `bytes`, `sha256?` | `standard` |
| `opfs_push` | `mcp__naia__opfs_push` | `naia-bridge opfs push` | `sourcePath?`, `targetPath?`, `dryRun?`, `deleteExtraneous?`, `exclude?`, `maxBytes?` | `dryRun`, `uploaded[]`, `deleted[]`, `skipped[]`, `totalBytes` | `standard` |
| `opfs_pull` | `mcp__naia__opfs_pull` | `naia-bridge opfs pull` | `sourcePath?`, `targetPath?`, `dryRun?`, `exclude?`, `maxBytes?` | `dryRun`, `downloaded[]`, `skipped[]`, `totalBytes` | `standard` |
| `opfs_preview` | `mcp__naia__opfs_preview` | `naia-bridge opfs preview` | `rootPath?`, `entry?` | `active`, `url`, `previewId?`, `rootPath` | `standard` |
| `opfs_delete` | `mcp__naia__opfs_delete` | `naia-bridge opfs delete` | `path`, `recursive?` | `path`, `deleted` | `destructive` |
| `web_deploy` | `mcp__naia__web_deploy` | `naia-bridge web deploy` | `sourcePath?`, `target?`, `dryRun?`, `project?`, `note?` | `dryRun`, `target`, `url?`, `deploymentId?`, `filesCount?` | `destructive` |

### 경로·크기·타입 보안 불변식

- **OPFS 상대 경로 정규화 (`normalizeOpfsPath`)**:
  - 선행 `/`(절대 경로), Windows 드라이브 문자(`C:`), 역슬래시(`\`), `..` 상위 탈출 세그먼트, 퍼센트 인코딩 탈출/구분자(`%2e`, `%2f`, `%5c` 대소문자 무관), NUL(`\0`) 및 ASCII 제어 문자(`0x00–0x1F`, `0x7F`), Unicode BiDi/포맷 제어 문자(`U+200B–U+200F`, `U+202A–U+202E`, `U+2060–U+206F`, `U+FEFF`), 512자 초과 경로를 즉시 거부합니다.
  - 빈 문자열(`""`)과 `"."`는 루트 지정이 허용된 경로(`opfs_list.path`, `sourcePath`, `targetPath`, `rootPath`)에서만 `""`로 정규화하며, 필수 파일 경로(`opfs_read`, `opfs_stat`, `opfs_write`, `opfs_delete`, `opfs_preview.entry`)에서는 거부합니다.
- **크기 상한**: `maxBytes`는 `1` 이상 `10,485,760` 이하(10 MiB) 정수만 허용합니다. `opfs_write`의 `content` 실제 바이트 길이도 10 MiB를 초과할 수 없습니다.
- **채팅 이력 조회 경계 (`chat_history_read`)**: `sessionId`는 `1..128`자 `/^[A-Za-z0-9._:-]+$/`, `limit`은 `1..50` 정수(기본 `20`), `includeRuntime`은 `"all" | "opfs" | "bridge"`(기본 `"all"`), `maxChars`는 `256..32000` 정수(기본 `12000`)만 허용합니다.
- **인코딩 / 배포 대상**: `encoding`은 `"utf8" | "base64"`만, `web_deploy.target`은 `"preview" | "production"`만 허용합니다.
- **Fail-Closed 검증 (`validateBridgeReverseToolCall`)**: 알 수 없는 도구, 비객체 파라미터, 알 수 없는 필드, 타입 불일치, 보안 불변식 위반은 모두 `{ ok: false, code, message }`로 차단합니다.

## 3. 위험 등급 및 승인 게이트 (`approval.ts` 정렬)

`classifyBridgeToolRisk(tool, params)`는 `naia-bridge`의 `approval.ts`와 동일한 3단계 위험 분류와 승인 범위를 반환합니다.

| 위험 등급 (`riskTier`) | 승인 필요 (`requiresApproval`) | 허용 범위 (`allowedScopes`) | 해당 도구 및 조건 |
|---|---|---|---|
| `none` | `false` | `[]` | `opfs_list`, `opfs_read`, `opfs_stat`, `opfs_preview_status`, `chat_history_read`, `opfs_push` (`dryRun: true`), `web_deploy` (`dryRun: true`) |
| `standard` | `true` | `["once", "session_exact"]` | `opfs_write`, `opfs_push` (기본), `opfs_pull`, `opfs_preview`, `web_deploy` (`target: "preview"` 또는 기본값, `dryRun !== true`) |
| `destructive` | `true` | `["once"]` | `opfs_delete`, `opfs_push` (`deleteExtraneous: true`, `dryRun !== true`), `web_deploy` (`target: "production"`, `dryRun !== true`), 알 수 없는 도구 (fail-closed) |

### 승인 다이제스트 바인딩 (`computeBridgeApprovalDigest`)

- 승인 카드와 실행 요청은 `computeBridgeApprovalDigest(tool, params)`가 생성하는 **정규 JSON(canonical JSON) SHA-256 16진 다이제스트**로 결합됩니다.
- 모든 중첩 객체의 키를 재귀적으로 사전순 정렬한 뒤 `{ "params": ..., "tool": ... }`을 직렬화해 해시하므로, 키 순서가 달라도 동일한 입력이면 같은 `digest`가 산출되고, 파라미터 값이나 도구 이름이 1바이트라도 바뀌면 즉시 다른 `digest`가 산출됩니다. 순환 참조 입력은 스택 오버플로 대신 `TypeError`로 차단하며, 배열의 `undefined` 원소와 `null` 원소는 서로 다른 다이제스트를 생성합니다.
- `destructive` 등급은 `scope: "once"`만 허용하며 세션 재사용(`session_exact`)을 금지합니다.

## 4. Bridge Workspace 부트스트랩 파일 및 `default-workspace.ts` 연동

`initBridgeWorkspace(workspaceDir, opts)`는 로컬 Bridge Workspace 디렉터리에 다음 3개 파일을 시드합니다.

| 파일 | 스키마 / 제약 | 역할 |
|---|---|---|
| `.agents/bridge-workspace.json` | `schema: "bridge-workspace/v1"`, `contractVersion: "bridge-reverse-tools/v1"` | 도구 요약(`tools`), 계약 버전, 생성 시각(`generatedAt`) 메타데이터 |
| `.agents/skills/bridge-opfs-deploy/SKILL.md` | MCP + CLI 병기 | OPFS 조회 → `dryRun` 푸시 → `opfs_push` → `opfs_preview` → `web_deploy` 표준 작업 절차 |
| `AGENTS.md` | 2,048 바이트 이하 | 로컬 CLI 에이전트용 간결한 부트 지침. 기존 사용자 `AGENTS.md`가 있으면 `opts.force !== true`일 때 덮어쓰지 않고 `skipped`로 반환 |

### 안전 경계 및 `naia-bridge` 연동

- **심볼릭 링크 차단 및 원자적 쓰기**: `initBridgeWorkspace()`는 `lstatSync`로 `workspaceDir`의 모든 기존 상위 디렉터리, `workspaceDir` 자체, 중간 디렉터리(`.agents`, `.agents/skills`, `.agents/skills/bridge-opfs-deploy`), 그리고 대상 파일 3종 중 어느 하나라도 심볼릭 링크이면 즉시 예외를 발생시키고 쓰기를 거부합니다. 생성된 하위 디렉터리의 `realpathSync`가 `realpathSync(workspaceDir)` 내부에 머무는지 검증한 뒤, `O_CREAT | O_EXCL | O_NOFOLLOW` 임시 파일 + `renameSync`로 대상 파일을 원자적으로 기록합니다.
- **`default-workspace.ts` 호출 패턴**: `naia-bridge`의 `default-workspace.ts`는 기본 작업 공간을 초기화할 때 `initBridgeWorkspace(workspaceDir, { force: false })`를 호출하거나 동일 계약을 실행하는 CLI를 기동합니다.

```bash
# 작업 공간 부트스트랩 (기존 AGENTS.md 보존)
node scripts/bridge/bridge-adk-kit.mjs init --workspace /path/to/workspace

# 역방향 도구 호출 사전 검증
node scripts/bridge/bridge-adk-kit.mjs validate --tool web_deploy --params '{"target":"preview","dryRun":true}'

# 도구 계약 명세 출력
node scripts/bridge/bridge-adk-kit.mjs spec
```
