[English](development-method.en.md) | [한국어](development-method.md)

이 문서가 답하는 질문: Naia ADK에서 서비스·기능을 어떤 순서로 개발하고, 문서화·시험·회귀 검증을 어떻게 묶어 유지하는가?
상태: 현행 기준
기준판: 공개 저장소 `ed104d328ff7870908d326df840e4b98a1718a03`
범위: 공통

# Naia ADK 개발 방법 — 설계 2-클린 동결, 공통·인터페이스 선행 병렬 개발, 통합·회귀, 사후 적대감사 2-클린 루프

이 문서는 Naia ADK에서 서비스와 기능을 설계·구현·검증·통합·사후 감사할 때 따르는 **단일 정본 개발 순서(목표 이탈 없음, zero-drift)**와 **문서·시험 동시 갱신 규율**을 정의한다.

## 배경

2026-11-18 저장소 소유자 지시 원문:

- `05:25Z`: "공통개발 및 인터페이스를 우선 개발하고 모두 병렬로 개발할수 있도록해"
- `05:29~05:30Z`: "모든 서비스와 기능은 문서화, 테스트, 회귀테스트가 가능해야하고", "상위기획부터 통합테스트까지 다 있어야", "기능수정시 반드시 해당 부분도 수정되야하고"
- `05:32Z`: "서브에이전트들 적극활용해서 병렬로 빠르게 개발해"
- `05:33Z`: "병렬 개발시에는 아까 말했듯이 공통과 인터페이스부터 개발하고 병렬 동시개발 통합 순으로", "이것도 개발 방법에 대한 명시에 넣어줘"

기존 작업 흐름(`.agents/workflows/issue-driven-development.yaml`, `.agents/context/agents-rules.json`)과 하네스북(`hb-20261112` `bd8b50a`)에는 계약 우선(7장), 명세 사슬 추적(9·10장), 상향식 통합·선택적 회귀(12장), 역할 분리(15장), 병렬 작업 트리·직렬 통합 검수(20.2장)가 각각 나뉘어 있었고, 16장은 "서로 기대지 않는 일은 병렬로 돌린다"가 강제 장치 없이 원칙으로만 남은 틈을 기록했다. 이 문서는 그 절차를 하나의 실행 순서로 묶고, 커밋 단위 검사 대본과 연결한다.

---

## 전체 개발 흐름

```mermaid
flowchart TD
    S0["0~1단계(설계): 원문 대비 갭 분석 & 설계 적대 리뷰<br/>(existing_first · architecture_fit · design-review-depth.md · Anti-Bloat)"] --> G0{"설계 2연속 클린?<br/>(0 CRITICAL / 0 arch-contract HIGH,<br/>라운드 상한 2~3 / 최대 5)"}
    G0 -->|"아니오"| S0
    G0 -->|"예: FREEZE"| S1["1단계(선행 구현): 공통·인터페이스 확정·구현·시험<br/>(PC → SP/UC → RQ → FE 경계, API·자료 모양·계약)"]
    S1 --> G1{"공통·인터페이스<br/>시험·검수 통과?"}
    G1 -->|"아니오"| S1
    G1 -->|"예"| P1["2단계 갈래 A (worktree A + 장부 줄 A)<br/>2층 일꾼: RED→GREEN + 변이 검증 + 교차 모델 코드 리뷰"]
    G1 -->|"예"| P2["2단계 갈래 B (worktree B + 장부 줄 B)<br/>2층 일꾼: RED→GREEN + 변이 검증 + 교차 모델 코드 리뷰"]
    G1 -->|"예"| P3["2단계 갈래 N (worktree N + 장부 줄 N)<br/>2층 일꾼: RED→GREEN + 변이 검증 + 교차 모델 코드 리뷰"]
    P1 --> S3
    P2 --> S3
    P3 --> S3
    S3["3단계: 직렬 통합·계약 대조<br/>(한 갈래씩 통합 + review-preflight + conform)"] --> IT["통합 시험(IT) · 여정 시험(E2E)"]
    IT --> REG["회귀 시험 (기존 기능 새 실패 0건)"]
    REG -->|"실패"| FIX["원인 분석 → 근본 수리 → 영향 범위 시험 → 후보 고정 후 전체 회귀 1회"]
    FIX --> REG
    REG -->|"통과"| S4["4단계: 사후 독립 적대감사 루프 (Post-Implementation Adversarial Audit Loop)<br/>원문/동결 설계서 ↔ 실코드·실CI·영구 회귀 시험·런타임 실호출처(>0)·review-preflight<br/>전 항목 CLOSED / PARTIAL / OPEN 분류"]
    S4 --> G4{"OPEN 0건 + 전 CI 그린 +<br/>2연속 클린? (상한 5라운드)"}
    G4 -->|"아니오 (OPEN > 0 또는 CI 실패)"| FIXN["보강 카드(FIX-N) 발행·병합 → 사후 적대감사 재실행"]
    FIXN --> S4
    G4 -->|"예"| DONE["문서·시험 동시 커밋 (--sync-check 통과) & 100% 완료 선언"]
```

---

## 1. 4단계 개발 순서 (설계 2-클린 → 구현 → 사후 적대감사 2-클린, zero-drift)

### 0~1단계(설계): 갭 분석 → 설계 적대 리뷰 → 2연속 클린 동결(`FREEZE`)

구현과 병렬 개발에 들어가기 전에 초기 목표 원문과 현재 코드베이스 사이의 갭을 분석하고, **설계·작업계획을 2연속 클린으로 동결(`FREEZE`)**한 뒤 **공통 부분**과 **경계 인터페이스**를 먼저 고정·검증한다.

1. **초기 목표 원문 대비 갭 분석 및 설계 적대 리뷰**:
   - 기존 기능이 있는 작업이면 고치기 전에 기존 구현을 먼저 읽고(`existing_first`), [고치기 전 상위 구조·최초 요구 적합성](architecture-fit-before-fix.md)(`original_request`, `parent_structure`, `acceptance_rationale`)과 보존 대상(`preserves`)을 고정한다.
   - 초기 목표 원문 대비 갭을 항목화한 뒤 `design-review-depth.md` 기준으로 설계 적대 리뷰(아키텍처·계약·보안·상태기계·스키마, **Anti-Bloat**, 라운드 상한 2~3 / 최대 5)를 수행한다.
   - **동결(`FREEZE`) 게이트**: **2연속 클린(`0 CRITICAL / 0 arch-contract HIGH`)**을 달성해야 설계서와 작업계획을 동결(`FREEZE`)하고 구현 단계로 넘어간다.
2. **화면 명세 목업 게이트**: UI 화면·페이지·모달/드로어 흐름 또는 SC 화면 명세를 만들거나 실질적으로 바꾸는 작업은 [SC 화면 명세 마크업 목업 게이트](sc-screen-mockup-gate.md)에 따라 `SC 텍스트 개요 → 클릭 가능한 마크업 목업 → 요청자 시각 확인 → Planning FREEZE → Tier-2 구현` 순서를 지킨다. 구현은 요청자 확인 전 시작하지 않는다. 명시적 예외는 계획에 `UI/SC impact: none`이라고 적는다.
   - 통합·출시 전 UI 변경은 코드 리뷰 및 시험과 함께 FINDING-UI-LEVEL-REVIEW 브라우저/시각 리뷰를 통과해야 한다.
3. **상위 기획부터 설계까지 경계 확정**:
   - `상위 기획(PC) → 화면·시나리오(SP/UC) → 요구사항(RQ) → 기능 설계(FE)` 순서에서 공통 모듈과 갈래 간 경계 인터페이스를 먼저 떼어 정의한다.
4. **인터페이스 명세 항목**:
   - **API 모양**: 함수·엔드포인트·CLI 명령 이름, 인자/매개변수, 반환 형식.
   - **자료 모양(스키마)**: 입출력 객체·JSON/YAML 스키마, 필수/선택 필드, 기본값, 허용 상태·전이.
   - **계약 및 실패 규약**: 선행·후행 조건, 오류 코드/예외 처리 방식, 구조화 디버그 로그·보존 정책([디버그 모드와 로그 원칙](debug-logging.md)).
5. **선행 구현 및 시험 고정**:
   - 공통 유틸리티·스키마·타입·포트 어댑터 경계를 먼저 구현하고 단위·계약 시험으로 통과시킨다.
   - 경계가 불안정하면 병렬 갈래를 열지 않는다. 1단계의 시험과 계획/계약 검토가 통과한 뒤에 2단계 갈래를 동시에 시작한다.

### 2단계: 인터페이스에 맞춰 갈래별 병렬 동시 개발

1단계에서 검증된 인터페이스 위에서 서로 의존하지 않는 기능·서비스 갈래들은 **서브에이전트**와 **일꾼(`scripts/worker-runner/spawn-worker.mjs`)**을 적극 활용해 병렬로 동시에 개발한다.

1. **갈래별 작업 트리 격리 (`git worktree`)**:
   - 같은 작업 트리에 여러 에이전트나 일꾼이 동시에 쓰지 않는다. 병렬 갈래마다 독립된 `git worktree`와 가지를 배정한다.
2. **갈래별 장부 줄 등록 (`scripts/work-ledger/ledger.mjs`)**:
   - 각 병렬 갈래는 [업무 장부와 10분 감시](../common/work-ledger.md)에 따라 역할 장부에 자기 줄(항목 ID, 역할, 지시서, 결과 파일, 상태, 기한)을 등록하고 추적한다.
   - 조정 세션(3층)은 직접 대량 구현하지 않고, 갈래별 문제·원인·수용 조건·모듈 분리 권한·검증 방법을 명시한 지시서로 2층 일꾼이나 서브에이전트에게 위임한다(`.agents/context/development-model-routing.yaml`, `docs/guides/lead-write-guard.md`).
3. **의존성 통제**:
   - 선행 갈래 결과에 기대는 작업은 선행 갈래의 시험·검수 통과 뒤에 착수한다.
4. **갈래 내 완결 및 카드별 교차 모델 코드 리뷰**:
   - 각 병렬 갈래는 인터페이스 계약 준수 확인과 함께 해당 갈래의 **기능 코드 + 문서 갱신 + 단위/계약 시험(`RED→GREEN` 선행 실패 커밋 및 변이 검증)**을 빠짐없이 작성·통과시킨다.
   - 모든 작업 카드는 구현자와 다른 모델의 교차 코드 리뷰([근거 우선 리뷰](evidence-first-review.md), `evidence-first-review`: `interrogate` + `blast-radius`)를 통과한 뒤 통합으로 넘긴다.

### 3단계: 통합 → 통합 시험 → 회귀 시험

1. **직렬 통합 및 사전 검사**:
   - 병렬 개발을 마친 갈래는 한 번에 섞지 않고 **갈래마다 하나씩 직렬로 통합·검수**한다.
   - 통합 시 복잡도 게이트(`.agents/skills/review-pass/scripts/review-preflight.mjs`)와 계약-코드 이탈 검사(`scripts/conform/oracle.py`)로 인터페이스 이탈(`signature-drift`, `contract-only`, `code-only`)이 없는지 확인한다.
   - UI/화면 변경은 코드 리뷰 및 시험 외에도 SC 화면 명세 마크업 목업 게이트의 FINDING-UI-LEVEL-REVIEW를 통과해야 통합·출시할 수 있다.
2. **통합 시험(`IT`) 및 사용자 여정 시험(`E2E`)**:
   - 껍데기 호출이 아니라 실제로 연결된 경로(서버/CLI/API/저장소/상태 저장)로 통합 시험(`IT`)과 사용자 여정 시험(`E2E`)을 실행한다.
3. **회귀 시험 및 실패 우선 수리**:
   - 통합 후 기존 전체 시험 묶음을 실행해 기준선 대비 **새 실패 `0건`**을 확인한다.
   - 실패가 나면 전체 시험을 진단 도구로 반복 실행하지 않고 `실패 원문 확인·타당성 판단 → 근본 원인 수리 → 실패 항목·직접 영향 범위 선택 시험 → 최종 후보 고정 후 전체 회귀 1회` 순서로 닫는다(`rules/qa-and-debug-logging.md`).

### 4단계: 사후 독립 적대감사 루프 (Post-Implementation Adversarial Audit Loop, 최종 완료 게이트)

모든 작업 카드 병합과 3단계 통합·회귀 시험을 마친 뒤에도 바로 완료를 선언하지 않고, **구현자와 독립된 감사관**이 초기 목표 대비 이탈 없음(`zero-drift`)을 전수 검증하는 사후 적대감사 루프를 최종 완료 게이트로 실행한다.

1. **전수 대조 대상**:
   - **초기 목표 원문 및 동결(`FREEZE`) 설계서**를 기준으로 다음 다섯 가지를 1:1 대조한다:
     1. **실제 병합 코드**: 요구 기능·계약·보안·상태 전이가 우회·생략 없이 구현됐는지.
     2. **실제 CI 워크플로**: 필수 빌드·시험·보안 게이트가 실제 CI 정의에 연결돼 그린으로 통과하는지.
     3. **실제 영구 회귀 테스트**: 핵심 요구와 결함 시나리오가 영구 회귀 시험으로 고정됐는지.
     4. **런타임 실호출처**: 새로 만든 핵심 모듈·핸들러가 테스트 외 실제 런타임 호출처(`> 0`)에 연결돼 죽은 코드가 아닌지.
     5. **구조 복잡도(`review-preflight`)**: `.agents/skills/review-pass/scripts/review-preflight.mjs` 기준 미해소 리팩터링 요구나 허위 예외(waiver)가 없는지.
2. **정직한 3분류 판정**:
   - 감사 대상 모든 항목을 다음 셋 중 하나로 빠짐없이 분류한다:
     - `CLOSED`: 초기 목표·동결 설계서대로 실제 코드·실 CI·영구 회귀 시험·런타임 실호출처가 모두 검증 완료됨.
     - `PARTIAL`: 코어 코드·CI·시험은 완료됐으나 외부 환경·호스트 컷오버 등 저장소 밖 운영 절차만 남음(사유·잔여 조건 명시).
     - `OPEN`: 코어 구현, 실제 CI 연결, 영구 회귀 시험, 런타임 실호출처, 복잡도 게이트 중 하나라도 갭이 남아 있음.
3. **보강 루프(`FIX-N`) 및 최종 완료 선언 기준**:
   - `OPEN > 0` 또는 CI 실패가 남으면 보강 카드(`FIX-N`)를 발행·구현·병합한 뒤 **사후 적대감사 2차(재감사)**를 수행한다.
   - **`OPEN 0건` + 전 CI 그린 + 2연속 클린(또는 상한 5라운드 내 수렴)**을 달성하기 전에는 절대로 **"100% 완료"**를 선언하지 않는다. 상한 5라운드 내 미수렴 시 잔여 `OPEN` 항목과 근거를 그대로 공개하고 미완료 상태로 보고한다.

---

## 2. 모든 서비스·기능의 문서화·시험·회귀 및 사슬 기준

모든 서비스와 기능은 개발이 끝난 뒤 따로 붙이는 것이 아니라 설계 시점부터 다음을 갖춰야 한다.

| 필수 요건 | 갖추어야 할 내용 | 확인 수단 / 기준 |
|---|---|---|
| **상위 기획~통합 시험 사슬** | `PC(상위 기획) → AC(동작 구조) → SP/UC(화면·시나리오) → RQ(요구사항) → FE(기능 명세) → UT/IT/E2E(시험 계획·실증) → QC(독립 적대 검증)` 연결 | 프로젝트 뼈대 `templates/project-skeleton/scripts/validate-spec-chain.mjs`, `rules/evidence-driven-process.md` |
| **문서화** | 아키텍처·계약(필드·상태·전이)·절차·검증 근거(저장소 상대 경로·심볼·기준판 SHA) | [개발 문서 작성 기준](dev-docs-writing.md) |
| **단위·통합 시험** | 기능 계약·경계값·실패 경로를 검증하는 단위 시험과 모듈 간 연결 통합 시험 | `*.test.*`, `tests/`, `scripts/it/`, `scripts/e2e/` |
| **회귀 시험 가능성** | 기준선 입출력·불변식·음성 사례가 자동 재실행 가능하며 디버그 로그·오류 근거가 남음 | [디버그 모드와 로그 원칙](debug-logging.md), `pnpm test` |

---

## 3. 기능 수정 시 문서·시험 동시 갱신 규율

1. **같은 커밋 원칙**:
   - 서비스·기능·공통 도구의 코드를 바꾸면, 그 변경에 대응하는 **문서**(`docs/`, `README*`, `rules/`, `.agents/context/`, `.agents/requirements/`)와 **시험**(`*.test.*`, `tests/`, `scripts/it/`, `scripts/e2e/`, `selftest_*.py`)을 **같은 커밋**에서 함께 고친다.
   - 코드만 바뀌고 문서나 시험이 빠진 커밋은 뒤처짐(drift) 원인이 되므로 완료로 보지 않는다(`.agents/context/agents-rules-detail.json` `ai_workflow.documentation_impact_policy`).
2. **결정론적 검사 (`scripts/check-guide-freshness.mjs`)**:
   - 기존 가이드 참조·뒤처짐 검사(`node scripts/check-guide-freshness.mjs`)와 함께, 커밋·스테이징·변경 파일 묶음의 문서·시험 동시 변경을 검사하는 `--sync-check` 모드를 제공한다.
   - 검사 항목:
     - 기능/서비스 코드가 바뀌었을 때 같은 변경 묶음 안에 **대응 문서**와 **대응 시험**이 함께 바뀌었는지(모듈/패키지/파일 식별자 일치 또는 문서·시험 내 경로·import 참조).
     - 함께 바뀐 `docs/` 문서 안의 상대 마크다운 링크(`[...](...)`)가 실제 저장소 파일로 풀리는지.
   - CI 연결(`.github/workflows/ci.yml`): `pull_request`에서 PR base 대비 변경 파일 범위(`--sync-check --range`)만 검사한다. 기존 열린 PR(29건 중 7건 미통과)과 설정·재내보내기·2-hop 시험 오탐으로 기존 PR을 깨지 않도록 초기에는 경고(`continue-on-error: true`)로 연결한다.

```bash
# 커밋/변경 집합의 코드↔문서↔시험 동시 갱신 및 문서 링크 검사
node scripts/check-guide-freshness.mjs --sync-check --commit HEAD
node scripts/check-guide-freshness.mjs --sync-check --staged
node scripts/check-guide-freshness.mjs --sync-check --range main..HEAD

# 검사기 자체 단위·회귀 시험
node --test scripts/check-guide-freshness.test.mjs

# 기타 공통 정합성 검사
node .claude/hooks/sync-entry-points.js --check
node scripts/check-context-budget.mjs
node .agents/hooks/core/agents-rules-load.test.js
node scripts/oss-readiness.mjs .
```

---

## 4. 기존 정의·하네스북과의 연결

| 구분 | 기존 위치 | 이 문서가 보완한 내용 |
|---|---|---|
| 전역 규칙 | `.agents/context/agents-rules.json` (`conventions.development_approach`, `conventions.zero_drift_audit_loop`, `detail.sections["ai_workflow.documentation_impact_policy"]`) | 4단계 개발 순서(설계 2-클린 동결 → 공통·인터페이스 선행 병렬 → 직렬 통합/IT/회귀 → 사후 독립 적대감사 2-클린 루프), 사슬 완결, 같은 커밋 동시 수정 한 줄 규율 + 이 문서 링크 |
| 통합 리뷰 스킬 | `.agents/skills/review-pass/references/stage-profiles.md`, `consensus-and-convergence.md` | `integration` 단계 `post_implementation_audit_loop` 렌즈(`CLOSED`/`PARTIAL`/`OPEN` 분류, `OPEN > 0` 시 `FIX` 루프 후 2연속 클린 재감사, 상한 5라운드) 반영 |
| 기여·역할 배정 | `.agents/context/contributing.yaml`, `.agents/context/development-model-routing.yaml` | 병렬 갈래별 worktree + 장부 줄, 의존성 통제, 직렬 통합·회귀 반영 |
| 워크플로 | `.agents/workflows/issue-driven-development.yaml`, `.agents/workflows/development-cycle.yaml` | 단일 이슈 13단계의 Build/Review/Test/Sync 흐름에 공통·인터페이스 선행 및 갈래별 병렬 작업 절차 연결 |
| 규칙 카탈로그 | `rules/evidence-driven-process.md`, `rules/qa-and-debug-logging.md` | `PC → SP/UC → RQ → FE → UT/IT/E2E → QC` 사슬 및 실패 우선 검증·회귀 절차와 결합 |
| 하네스북 (`bd8b50a`) | 7장(계약), 8장(구조), 9·10장(추적성·명세 체인), 12장(상향식 통합·선택 회귀), 15·16장(역할 분리·원칙만 있고 장치 없음 틈), 20.2장(병렬 작업트리·의존성 통제·직렬 통합 검수) | 책에서 흩어져 있거나 원칙으로만 남아 있던 "인터페이스 선행 + 병렬 격리 + 동시 갱신"을 정본 순서와 `scripts/check-guide-freshness.mjs --sync-check`로 고정 |
| 긴급 대응 | 신설 `docs/guides/emergency-lane.md` | 피해가 지금 커지는 사고는 평상 사슬을 타지 않고 [긴급 대응 경로](emergency-lane.md)로 지혈·고침·사후를 닫음 |

---

## 5. 착수·통합·완료 전 점검표

- [ ] 0~1단계(설계): 초기 목표 원문 대비 갭 분석과 설계 적대 리뷰(`design-review-depth.md`, Anti-Bloat)를 거쳐 **2연속 클린(`0 CRITICAL / 0 arch-contract HIGH`)**으로 설계를 동결(`FREEZE`)하고, `PC → SP/UC → RQ → FE` 공통 모듈·인터페이스를 선행 구현·시험했는가?
- [ ] 2단계: 병렬 갈래마다 독립 `git worktree`와 `work-ledger` 줄을 두고 2층 일꾼으로 `RED→GREEN`·변이 검증·교차 모델 코드 리뷰(`evidence-first-review`)를 통과했는가?
- [ ] 3단계: 갈래를 직렬로 통합하며 계약 이탈(`conform`), 통합 시험(`IT`/`E2E`), 회귀 시험(새 실패 0건)을 통과했는가?
- [ ] 4단계(사후 적대감사 루프): 구현자와 독립된 감사관이 원문/동결 설계서 ↔ 실코드·실CI·영구 회귀 시험·런타임 실호출처(`> 0`)·`review-preflight`를 전수 대조해 `CLOSED`/`PARTIAL`/`OPEN`으로 분류하고, `OPEN 0건` + 전 CI 그린 + 2연속 클린(상한 5라운드 내)을 달성했는가?
- [ ] 동시 갱신: `node scripts/check-guide-freshness.mjs --sync-check --commit HEAD`로 기능 코드 변경에 대응하는 문서·시험·링크가 같은 커밋에 포함됐는지 확인했는가?
