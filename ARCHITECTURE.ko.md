[English](ARCHITECTURE.md) | **한국어**

# Naia ADK 아키텍처

이 문서는 `naia-adk`의 정규(canonical) 아키텍처를 정의합니다. 시간 축의 **명세 주도 개발(SDD: Specification-Driven Development)** 과 구조 축의 **도메인 주도 설계(DDD: Domain-Driven Design)** 바운디드 컨텍스트가 어떻게 직교(orthogonal) 결합되는지, 블라인드 적대적 리뷰와 `Spec-back` 루프가 어떻게 안전하게 수렴하는지, `/work` 원장과 교차 채널 가시성이 어떻게 동작하는지, 그리고 공개 OSS 코어와 인스턴스 로컬 상태의 경계를 어떻게 강제하는지 설명합니다.

이러한 설계의 배경이 되는 거버넌스 원칙은 [PRINCIPLES.ko.md](PRINCIPLES.ko.md)를 참고하세요.

---

## 1. SDD(시간 축) × DDD(구조 축) 직교 컨텍스트 맵

`naia-adk`는 산출물이 **언제** 다음 단계로 전이하는지(SDD 라이프사이클)와 **누가** 그 상태와 불변식을 소유하는지(DDD 바운디드 컨텍스트)를 분리합니다.

```mermaid
flowchart LR
  subgraph SDD["SDD 라이프사이클 (시간 축)"]
    direction LR
    O["ORIGIN.md<br/>origin_sha256"] --> D["stage: design<br/>format: v2 브리프 + design_sha256"]
    D --> I["stage: impl / fix<br/>블라인드 리뷰 + 영수증"]
    I --> P["stage: deploy<br/>dev/prod 게이트 + 실시간 승인"]
    I -. "failures/ + Spec-back" .-> D
  end

  subgraph DDD["DDD 바운디드 컨텍스트 (구조 축)"]
    direction TB
    CORE["packages/core<br/>도메인 타입 및 스키마"]
    SRV["packages/server<br/>Fastify API 및 WS 포털"]
    DASH["packages/dashboard<br/>Next.js UI 및 WorkerPanel"]
    MSG["packages/ax-messenger<br/>교차 채널 어댑터"]
    PIPE["scripts/pipeline<br/>SDD 엔진 및 영수증"]
    CTX["scripts/context<br/>최소 토큰 원자 라우팅"]
    INV["scripts/invariants<br/>정적 및 OSS 경계 게이트"]
    TEL["scripts/telemetry<br/>사용량·쿼터·상태 수집"]
    HOOK["`.agents/hooks`<br/>PreToolUse 및 정책 가드"]
  end

  O --> PIPE
  D --> PIPE
  I --> HOOK
  I --> INV
  P --> PIPE
  PIPE --> SRV
  MSG --> SRV
  CORE --> SRV
  SRV --> DASH
  CTX --> HOOK
  TEL --> DASH
```

### 바운디드 컨텍스트별 산출물 소유권 매트릭스

| 바운디드 컨텍스트 | 소유 상태 및 산출물 | 주요 인터페이스 | SDD 라이프사이클 단계 |
|---|---|---|---|
| `packages/core` | 정규 워크스페이스 타입, 공개 등급, 매니페스트·계약 스키마 | 서버·대시보드·스크립트가 공유하는 TypeScript/ESM 익스포트 | `ORIGIN`, `design`, `impl`/`fix` |
| `packages/server` | 포털 API 상태, 스킬 카탈로그 프로젝션, 읽기 전용 워크스페이스·원장 뷰 | Fastify HTTP (`/api/workspace`, `/api/skills`, `/api/portal`, `/api/portal/messenger/timeline`), WebSocket (`/api/ws`) | `design`, `impl`/`fix`, `deploy` |
| `packages/dashboard` | 운영자 UI 상태, `/docs`·`/work` 뷰, 3계층 `WorkerPanel` 조합 | Next.js App Router UI, `/api/portal` 프록시, 로컬 UI 설정 키 | `ORIGIN`, `design`, `impl`/`fix`, `deploy` |
| `packages/ax-messenger` | 교차 채널 메시지 정규화, 채널 ACL 프로젝션, 스레드 동기화 | 메신저 수집/전달 어댑터, 포털 타임라인 피드 | `ORIGIN`, `impl`/`fix`, `deploy` |
| `scripts/pipeline` | `ORIGIN.md` 스냅샷, `format: v2` 브리프, 리뷰 디렉터리(`rv-*`), 정규 영수증(`rcpt-<24 hex>.json`), `failures/` | `pipeline-core.mjs`, `fetch-origin-context.mjs`, `new-task.sh`, `review-spawn.sh`, `fix-round.sh`, `deploy-stage.sh` | `ORIGIN` → `design` → `impl`/`fix` → `deploy` |
| `scripts/context` | 컨텍스트 원자 라우팅 메타데이터, 토큰 예산 뷰 (`scripts/ctx-load.mjs`, `.agents/context/.ctx-index.json`) | 결정론적 CLI (`list`, `get`, `match`) 및 훅 주입 원자 선택 | `ORIGIN`, `design`, `impl`/`fix` |
| `scripts/invariants` | OSS 경계 규칙, 공개 준비 게이트, 스키마/계약 검증기 (`check-oss-boundary.mjs`, `oss-readiness.mjs`) | 리뷰 전·병합 전·CI에서 실행되는 fail-closed CLI 검증기 | `design`, `impl`/`fix`, `deploy` |
| `scripts/telemetry` | 세션 헬스 프로브, 쿼터/비용 시그널, 디스크 GC 및 사용량 요약 | 읽기 전용 수집기 (`session-health.mjs`, `codex-cost-watchdog.mjs`, `codex-quota-signal.py`) | `impl`/`fix`, `deploy` |
| `.agents/hooks` | 도구 독립 PreToolUse 어댑터, 행동 레지스트리, 정책 분류기 (`mail-command-classifier.cjs`) | PreToolUse / 세션 계약 / 외부 메일 발송 결정론적 가드 (fail-closed) | `design`, `impl`/`fix`, `deploy` |

---

## 2. 블라인드 적대적 리뷰 모드 및 `failures/` / `Spec-back` 루프

일반 코드 리뷰는 리뷰어가 실제 산출물과 명세 대신 구현자의 자기 설명에 고정(anchoring)될 때 실패합니다. `naia-adk`는 두 가지 구조적 안전장치를 강제합니다.

### 블라인드 적대적 리뷰 모드 (Blind Adversarial Review Mode)
- **자기 요약 차단:** 블라인드 리뷰 모드에서 리뷰어는 불변 명세(`ORIGIN.md` + `origin_sha256`), 승인된 설계(`design_sha256`), 그리고 원시 워크스페이스 diff·테스트 증거만 전달받으며, **구현자의 자기 요약(`RESULT.md`)은 의도적으로 제외**합니다.
- **확증 편향 차단:** 구현자의 서사를 따라 읽을 수 없으므로, 누락된 요구사항·조용한 폴백·미검증 엣지 케이스가 diff와 실행 증거에서 직접 드러납니다.
- **엄격한 판정:** 리뷰어 출력은 `parseVerdict`로 파싱되고 `adjudicateDesignVerdict`로 판정(`BLOCKER` vs. 비차단 `IMPL_NOTE`)되며, `MAX_DESIGN_ROUNDS = 3` 및 2라운드 범위 잠금(`checkR2Scope`)으로 수렴을 보장합니다.

### `failures/` 및 `Spec-back` 에스컬레이션 루프
모든 실패가 구현 버그는 아닙니다. 구현이나 리뷰 도중 요구사항 자체의 모순이나 미정의 경계가 드러날 수 있습니다.

1. **실패 기록 (`failures/`):** 실행 실패, 타임아웃, 또는 해소 불가능한 명세 모호성이 발생하면 스위퍼/파이프라인이 원시 증거·해시 바인딩·사유 코드를 `sanitizeData()`로 마스킹한 뒤 `failures/` 아래에 구조화해 기록합니다.
2. **`Spec-back` 전이:** 구현 워커가 임의로 요구사항을 추측하거나 발명하지 못하도록, 명세 수준의 결함은 `Spec-back` 경로를 통해 `stage: design`으로 깔끔하게 되돌립니다.
3. **재바인딩:** 설계를 보완하고 설계 리뷰를 다시 통과하면 새 `design_sha256`이 계산되어 하위 `impl`/`fix` 브리프에 바인딩되며, 이전 승인은 자동으로 무효화됩니다.

---

## 3. 통합 `/work` 원장, 교차 채널 타임라인 및 공유 가시성

상태가 채팅 스레드, 터미널 로그, 임시 상태 파일에 흩어지면 멀티 에이전트 운영이 무너집니다. `naia-adk`는 네 가지 불변식으로 운영 가시성을 통합합니다.

1. **원자적 락 기반 단일 진실 공급원 역할 원장:**
   - 작업 카드, 리스(lease), 핸드오프, 검증 영수증(`rcpt-<24 hex>.json`)은 통합 `/work` 원장(`scripts/work-ledger/` + `NAIA_WORK_LEDGER_DIR`)에 저장됩니다.
   - 모든 변경은 파일 락(`withLock`)과 원자적 쓰기-이름바꾸기(`atomicWriteJson`, 임시 파일명 `<= 80`바이트)로 수행되므로 동시 워커와 감시자가 깨진 JSON을 읽지 않습니다.
2. **`runtime-status.json` 분리:**
   - 휘발성 프로세스 하트비트, PID/슬롯 생존 여부, 호스트 프로브 지표는 영속 작업 카드 상태와 분리된 `runtime-status.json`에 기록합니다.
   - 실시간 텔레메트리와 영속 원장을 분리함으로써 하트비트 갱신이 카드 이력을 오염시키거나 불필요한 diff·정합성 충돌을 일으키는 문제를 원천 차단합니다.
3. **교차 채널 ACL 안전 타임라인 (`GET /api/portal/messenger/timeline`):**
   - Discord, AX Messenger, 원장 상태 전이 이벤트를 단일 시간순 타임라인으로 통합해 `GET /api/portal/messenger/timeline`으로 제공합니다.
   - 채널·역할 ACL과 민감정보 마스킹은 이벤트가 대시보드나 에이전트 프롬프트에 도달하기 전에 서버 경계에서 강제됩니다.
4. **3계층 `WorkerPanel` 조인:**
   - `packages/dashboard/app/messages/WorkerPanel.tsx`는 세 가지 독립 신호를 하나의 운영자 화면으로 결합합니다.
     1. **원장 계층:** `/work` 원장의 할당 카드, 현재 단계, 검증 영수증.
     2. **런타임 계층:** `runtime-status.json`의 실시간 프로세스/systemd 프로브 및 슬롯 점유 상태.
     3. **호스트·쿼터 계층:** 호스트 자원 지표, 구독/티어 임계치, 동시성 상한(`maxSubagents`, `thresholds`).
   - 계층 간 불일치(예: 원장에는 활성 카드가 있으나 실제 워커 프로세스가 없는 상태)를 숨기지 않고 화면에 즉시 드러냅니다.

---

## 4. 공개 OSS vs. 인스턴스 경계

업스트림 `naia-adk`는 공개 Apache-2.0 저장소입니다. 비공개 운영 토폴로지, 조직 명단, 호스트 절대 경로, 채널 ID, 자격 증명은 추적되는 업스트림 파일에 **절대** 포함될 수 없습니다.

### 경계 강제 메커니즘
- **정적·내용 게이트:** 모든 변경은 `node scripts/check-oss-boundary.mjs`(내부 호스트 경로, 조직 명단 하드코딩, 내부 슬러그, 실제 Discord 스노우플레이크 ID 차단)와 `node scripts/oss-readiness.mjs .`(시크릿, 개인 경로, PII, 내부 URL/IP, 무시 규칙 위반 추적 파일 차단)로 검증합니다.
- **환경 변수 기반 인스턴스 주입:**

| 환경 변수 | 용도 | OSS 기본 동작 |
|---|---|---|
| `NAIA_PIPELINE_ALIASES_FILE` | 현지화된 브리프 헤더 및 판정 토큰을 매핑하는 선택적 JSON 파일 | 미설정 시 정규 영문 토큰(`format: v2`, `PASS`/`FAIL`, `BLOCKER`/`IMPL_NOTE`)만 허용 |
| `TIER_PROFILE_FILE` | 인스턴스 로컬 모델/CLI 티어 라우팅 프로파일(`tier-profile.json`) 경로 | 미설정 시 벤더/모델 기본값 없음; 필수 시 fail-closed |
| `NAIA_WORK_LEDGER_DIR` | 실시간 `/work` 원장 카드, 락, 검증 영수증 저장 디렉터리 | 업스트림 git 트리 밖의 인스턴스 로컬 런타임 경로 |

### 빠른 로컬 검증
전역 설정이나 네트워크를 전혀 건드리지 않고 무의존성 샌드박스 퀵스타트로 하네스 동작을 바로 검증할 수 있습니다.

```bash
node scripts/quickstart.mjs --demo
```
