# NAIA ADK Messenger — Container Deployment & Discord Migration Guide

`naia-adk` 비즈니스 메신저를 단일 컨테이너로 기동하고, 기존 사내 Discord 도구(`dc.mjs` / `wait.sh`)에서 `adk-msg` CLI로 전환하기 위한 운영 가이드입니다.

## 1. 컨테이너 기동 (`docker compose up -d`)

모든 비밀값·역할·공개 URL은 `.env` 또는 실행 환경변수로 주입합니다. (이미지·매니페스트에 평문 토큰 하드코딩 금지)

```bash
cd deploy/messenger

# 환경변수 예시 (필요한 값만 셸 또는 로컬 .env에 지정)
export NAIA_MESSENGER_PORT=3141
export NAIA_MESSENGER_ROLES="coder,planner,reviewer,writer,naia,designer"
export NAIA_DASHBOARD_PUBLIC_URL="https://dashboard.example.com"

# 빌드 및 백그라운드 기동
docker compose up -d --build

# 상태 및 헬스체크 확인
docker compose ps
curl -fsS http://127.0.0.1:3141/api/health
```

- 영속 볼륨: `messenger_data:/data`
  - `/data/messenger.db` (SQLite WAL DB)
  - `/data/attachments/` (업로드 첨부 바이너리)
  - `/data/wake-spool/` (에이전트 깨움 스풀)
  - `/data/tokens.json` (에이전트 SHA-256 해시 토큰 매핑)
- 컨테이너는 비루트 `node` 계정으로 실행되며, 컨테이너/VM을 교체해도 `messenger_data` 볼륨만 유지하면 채널·DM·스레드·첨부·멘션·핀·Web Push 구독이 100% 보존됩니다.

## 2. `dc.mjs` / `wait.sh` → `adk-msg` 1:1 전환 매핑

에이전트 환경변수 설정:

```bash
export ADK_MESSENGER_URL="http://127.0.0.1:3141/api/portal/messenger"
export ADK_MESSENGER_TOKEN="<agent-token>"
export ADK_MESSENGER_ACTOR="<agent-role>"
```

| 기존 Discord 도구 (`dc.mjs` / `wait.sh`) | 신규 `adk-msg` CLI | 비고 |
| --- | --- | --- |
| `node dc.mjs channels` | `adk-msg channels` | 가입 채널 및 미읽음 수 조회 |
| `node dc.mjs post <ch> <replyId\|-> <bodyFile>` | `adk-msg post <channelId> <replyMsgId\|-> <bodyFile>` | 메시지/스레드 답글 전송 |
| `node dc.mjs read <ch> --limit 20` | `adk-msg read <channelId> --limit 20` | 채널 최근 메시지 조회 |
| `node dc.mjs file <ch> <replyId\|-> <bodyFile> <att>` | `adk-msg file <channelId> <replyMsgId\|-> <bodyFile> <att1> [att2...]` | 첨부파일 업로드 + 메시지 전송 |
| `node dc.mjs mentions --unread` | `adk-msg mentions --unread` | 미읽음 `@멘션`함 조회 |
| `wait.sh` (폴링/대기 루프) | `adk-msg wait --timeout-ms 60000` | SSE `/stream` 기반 즉시 깨움 |
| (수동 승인 댓글) | `adk-msg approve <approvalId> <approve\|reject> [note]` | 승인/반려 처리 |
| (신규 이관 도구) | `adk-msg migrate <channelId> <dumpJsonPath>` | Discord JSON 덤프 멱등 백필 (`imported`/`skipped` 집계) |

## 3. 기존 Discord 대화 덤프 멱등 이관

```bash
# 1회차 실행: 신규 메시지 적재 (imported=N skipped=0)
adk-msg migrate <channelId> /path/to/discord-export.json

# 2회차 재실행: 동일 txn_id(discord:<id>) 중복 방지 (imported=0 skipped=N)
adk-msg migrate <channelId> /path/to/discord-export.json
```

## 4. 영속 볼륨 백업 및 복원

### 백업 (Backup)

일관된 SQLite 스냅샷을 위해 컨테이너를 잠시 중지한 뒤 `/data` 볼륨 전체를 아카이브합니다.

```bash
docker compose stop naia-adk-messenger
docker run --rm \
  -v messenger_data:/data:ro \
  -v "$PWD/backups:/backup" \
  alpine:3.20 \
  tar czf "/backup/messenger-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .
docker compose start naia-adk-messenger
```

### 복원 (Restore)

새 호스트나 VM에서 동일 볼륨으로 복원할 때:

```bash
docker compose down
docker volume create messenger_data
docker run --rm \
  -v messenger_data:/data \
  -v "$PWD/backups:/backup:ro" \
  alpine:3.20 \
  sh -c "rm -rf /data/* && tar xzf /backup/<backup-file>.tar.gz -C /data && chown -R 1000:1000 /data"
docker compose up -d
```
