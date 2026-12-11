# 긴급 대응 경로 (emergency lane)

이 문서가 답하는 질문: 피해가 지금 커지는 사고가 났을 때, 평상 개발 사슬을 타지 않고 어떻게 지혈·고침·사후를 끝내는가?
상태: 현행 기준
기준판: 공개 저장소 `e35b633b`
범위: 공통

## 배경

30분 무응답 알람이 같은 사람의 연속 글마다 하나씩 쏟아지는 버그를, 조정 세션이 직접 보면 몇 분이면 될 일에 일꾼 지시서·일꾼 실행·적대 리뷰·고침 회차 사슬을 그대로 태워 1시간 넘게 끌었다. 평상 사슬은 품질용이라 맞지만, 피해가 지금 커지는 사고에는 너무 느리다. 이 문서는 그때 타는 별도 경로다.

## 1. 긴급의 정의 (판정 기준)

긴급은 "급하다"가 아니라 **피해가 시간에 비례해 지금 커지는 것**이다. 예는 다음과 같다.

- 크레딧·비용 폭주 (요금·호출량이 계속 쌓임)
- 알람·글 폭주 (같은 원인으로 알림이 계속 늘어남)
- 운영 서비스 다운 (사용자가 지금 못 씀)
- 비밀 노출 (키·토큰이 바깥에 나감)
- 데이터 손상 진행 (깨진 쓰기가 계속 쌓임)

판정은 두 가지 중 하나로 한다. **사람 지시**("긴급으로 처리해") 또는 **감시 신호**(비용 속도·알람 수·헬스 실패가 기준을 넘음). 기준값은 코드에 하드코딩하지 않고 새 키도 만들지 않는다. 운영 서비스 장애의 기준은 그 서비스 장애용 계획서의 `incident.criteria`(3.2), 알람·무응답 신호의 기준은 그 신호를 내는 기존 감시 설정(5절)에 이미 있는 값을 쓴다. 해당 기준이 없으면 사람 지시만 받는다.

긴급이 아닌 경우: 피해가 커지지 않는 버그·오타·개선 요청, "빨리 해달라"는 말만 있는 일, 이미 멈춘 일회성 장애의 원인 분석. 이것들은 평상 사슬([개발 방법](development-method.md))로 간다.

## 2. 순서: 지혈 먼저, 그다음 고침, 마지막 사후

### 2.1 지혈 (먼저, 조정 세션(3층)이 직접)

피해 확산을 멈추는 **되돌릴 수 있는 조치**부터 한다. 끄기(기능 스위치 off)·직전 판으로 되돌리기·한도 낮추기·발송·접근 차단이 여기 속한다. 조정 세션(3층)이 직접 실행하고, **일꾼 지시서 사슬을 기다리지 않는다**. 운영을 바꾸는 지혈은 장애용 계획서의 `incident.actions`로만 한다(3.2). 지혈이 끝나면 요청자 채널에 시각(KST)과 함께 알린다(5절).

### 2.2 근본 고침 (조정 세션(3층)이 직접, 작은 diff)

지혈 뒤 같은 조정 세션(3층)이 원인을 직접 보고 작은 diff로 고친다. 일꾼 위임 사슬을 타지 않는다. 저장소 쓰기는 승인자가 연 예외 안에서만 한다(3.1). 리뷰는 **1회**([근거 우선 리뷰](evidence-first-review.md)의 실행 증명만 요구)로 끝내고, 고침 상한 회차 사슬(2연속 클린·최대 5라운드)은 생략한다.

리뷰 시한은 새 값을 두지 않는다. [무응답 관찰](response-watch.md) 설정의 `thresholds.escalateMinutes`를 쓰고, 인스턴스가 그 감시를 쓰지 않으면 [세션 헬스](session-health.md) 설정의 `repeatMinutes`를 쓴다. 사람에게 올리는 기준과 같은 값이라서, 리뷰가 늘어질 때 사람에게 결정을 올리는 시각과 맞는다. 시한 안에 리뷰가 끝나지 않으면 지혈 상태를 유지한 채 사후(2.3)로 넘기고 기록에 남긴다. 리뷰를 다시 기다리지 않는다.

### 2.3 사후 (24시간 이하 안에 평상 사슬로)

지혈·고침 뒤 **24시간 이하** 안에 평상 사슬로 돌아와 적대 리뷰·시험 보강·회고를 한다. 같은 갈래가 다시 터지지 않게 막는 장치(회귀 시험·감시 기준·스위치 중 하나 이상)를 같은 기한 안에 남긴다. 사후가 끝나면 요청자 채널에 시각(KST)과 함께 알린다(5절).

24시간은 상한이고, 사고마다 실제 기한은 긴급 시작 알림(5절)에 시각(KST)으로 적는다. 이 값을 읽는 코드가 없으므로 설정 키로 두지 않는다. 읽는 곳 없는 키는 설정만 늘린다.

## 3. 사고 중 통과해야 하는 관문

긴급이어도 아래 세 관문은 그대로 탄다. 빨리 통과하는 길은 정해져 있고, 관문을 끄거나 우회하는 길은 이 문서에 없다.

### 3.1 저장소 쓰기 관문 (lead-write-guard)

조정 세션(3층)의 저장소 쓰기는 `.claude/hooks/lead-write-guard.js`(판정 공용 모듈 `.claude/hooks/lib/lead-guard.js`)가 막는다. 푸는 길은 사람이 여는 예외 하나뿐이다. 대본은 `scripts/lead-guard-exception.mjs`이며, 열기와 닫기 모두 승인자(사람)가 직접 실행한다. 조정 세션(3층)이 스스로 여닫는 길은 없다(훅이 열기·닫기 명령을 막고, 대본이 3층 조상을 거절한다). 상세: [3층 쓰기 막기](lead-write-guard.md).

```
node scripts/lead-guard-exception.mjs open --scope <절대경로[,..]> --ttl-min <1..480> --approved-by <승인자 표시> --approval-ref "<승인자 원문 또는 링크, 8자 이상>" --reason "<이유>"
```

범위는 절대 경로 3단계 이상, 만료는 최대 8시간이다. 고침이 끝나면 승인자가 닫는다: `node scripts/lead-guard-exception.mjs close`. 상태 확인: `... status`.

### 3.2 운영 배포 관문 (deploy-gate)

운영을 바꾸는 명령은 `config/deploy-gate.json`(예시: `config/deploy-gate.example.json`)의 분류를 탄다. 평상 순서는 **양식(`template`) → 칸 확인(`check`) → 적대 리뷰(`review`) → 승인 코드 발급(`preapprove`) → 승인자 입력 → 실행 때 바이트·고정 파일 SHA-256 대조**다. 상세: [승인 계획 관문](approval-plan-gate.md).

**운영 지혈은 장애용 계획서로 한다.** 서비스마다 장애용 계획서를 **사고 전에** 만들어 적대 리뷰 PASS까지 받아 둔다. 계획서에 다음 두 칸을 채운다.

- `incident.criteria`: 장애 판단 기준(확인 실패, 5xx 급증, 비용 속도 등 수치)
- `incident.actions`: 장애 때 실행할 되돌리기·완화 명령(`id`, `commands`, `why_safe`). 기능 끄기·직전 판 되돌리기·한도 낮추기가 여기 들어간다. 단계 명령과 같은 글자는 넣을 수 없다.

사고 중 선조치는 다른 독립 세션의 장애 판정을 받은 뒤에만 돈다. 실행 직후에는 보고서 `gates/deploy-incident-report-*.md`를 써야 다음 단계로 간다. 위험 단계 규칙(`stepRisk`)에 걸리는 선조치는 승인자가 계획 승인 코드를 디스코드 본인 글로 올린 뒤 창 안에서만 돈다.

```
node .agents/scripts/approval-plan.mjs judge .agents/progress/<작업ID>/gates/deploy-plan.json --evidence <장애 로그> --executor-session <세션ID>
```

장애용 계획서가 미리 없으면 사고 중에 평상 순서 전체를 탄다. 리뷰가 몇 분 더 걸리므로, 계획서를 미리 리뷰해 두는 것이 실제로 가장 빠른 길이다.

승인이 필요한 단계는 계획서 최상위에 `"approval_mode": "preapprove_steps"`를 두고 받는다. 그러면 전체 코드(`PLAN-xxxxxx`)와 단계 코드(`STEP-xxxxxx`)가 한 번에 나온다. 승인자는 보고문을 보고 대화창에 코드를 직접 입력하거나 디스코드 본인 글로 남긴다.

```
node .agents/scripts/approval-plan.mjs preapprove .agents/progress/<작업ID>/gates/deploy-plan.json --session <세션ID>
node .agents/scripts/approval-plan.mjs report .agents/progress/<작업ID>/gates/deploy-plan.json
```

`config/deploy-gate.json`의 `readOnlyScripts`는 **상황 조회용 읽기 대본 전용**이다. 사고 중 로그·상태·비용을 코드 없이 반복 조회할 때 쓴다. 감사 기록에 `readonly-no-code`로 남고 관문은 대본 내용이 읽기 전용인지 보지 않으므로, 상태를 바꾸는 지혈 대본을 여기에 두지 않는다. 지혈은 위 `incident.actions`로 한다.

### 3.3 원격·세션 계약 관문 (session-contract-gate)

묶이지 않은(unbound) 세션의 변경은 `.codex/hooks/session-contract-gate.cjs`(Claude 측 `.claude/hooks/session-contract-gate.js`)가 막는다. 진행 기록 쓰기와 읽기 전용 조회는 통과한다. 막히면 세션을 계약에 묶는다. 가장 빠른 길은 `/harness bind` 또는 아래 대본이다.

```
node .agents/session-contracts/rebind-session.cjs <contract-id> <session-id>
```

### 3.4 승인자 한 번 복붙 묶음

**전제: 그 서비스의 장애용 계획서가 사고 전에 적대 리뷰 PASS를 받아 두었다(3.2).** 전제가 없으면 이 묶음 둘째 줄이 리뷰 영수증 없음으로 거절된다. 그때는 3.2의 평상 순서를 먼저 탄다.

아래 두 줄을 순서대로 실행한다. 첫 줄은 승인자(사람)가 실행하고, 둘째 줄은 조정 세션(3층)이 실행해 나온 코드를 승인자에게 한 글로 보낸다.

```
node scripts/lead-guard-exception.mjs open --scope <절대경로> --ttl-min <분> --approved-by <승인자 표시> --approval-ref "<승인 원문 또는 링크>" --reason "<사고 한 줄>"
node .agents/scripts/approval-plan.mjs preapprove .agents/progress/<작업ID>/gates/deploy-plan.json --session <세션ID>
```

첫 줄이 열려야 조정 세션(3층)이 저장소에 쓰고, 둘째 줄의 `PLAN`/`STEP` 코드를 승인자가 입력해야 운영 명령이 돈다. `incident.actions` 선조치는 장애 판정(`judge`)만으로 돌고, 위험 선조치만 디스코드 승인 글이 더 필요하다(3.2).

## 4. 권한 경계

긴급이어도 **운영 반영·비밀 취급·권한 변경·바깥 발송은 기존 승인 관문**([승인 계획 관문](approval-plan-gate.md))을 유지한다. 급하다고 관문을 건너뛰지 않는다. 다만 지혈용 되돌리기(직전 판으로 되돌림, 기능 끄기 스위치)는 **사고 전에 리뷰를 받은 장애용 계획서의 `incident.actions`**에 있으면 장애 판정 뒤 바로 실행한다. 거기에 없는 조치는 관문을 탄다.

승인이 필요하면 **[승인 계획 관문](approval-plan-gate.md)의 연속 승인 묶음**(`approval_mode: preapprove_steps`)으로 요청한다. PLAN 코드와 단계 코드를 한 글에 모아, 승인자가 한 번에 복사·붙여넣기로 승인할 수 있게 한다.

## 5. 알림

네 시점을 **요청자 채널에 시각(KST)과 함께** 알린다. 전송 채널 선택(디스코드·메신저)은 [감시 알림 채널](watch-notify.md)을 따른다.

- 긴급 시작 (판정 근거 한 줄, 사후 기한 시각 포함)
- 지혈 완료 (한 조치 내용 포함)
- 근본 고침 완료 (diff 위치 포함)
- 사후 완료 (재발 방지 장치 포함)

시작 뒤에는 담당자에게 **주기적으로 다시 알린다**. 재알림 주기는 새 값을 두지 않고, 기존 키를 그대로 쓴다. [무응답 관찰](response-watch.md) 설정(`config/response-watch.example.json`의 `thresholds.nudgeMinutes`·`thresholds.escalateMinutes`)과 [세션 헬스](session-health.md) 설정(`config/session-health.example.json`의 `repeatMinutes`) 중 인스턴스가 쓰는 쪽의 값을 따른다. 지혈·고침이 끝나지 않았는데 알림이 끊기면 안 된다.

## 6. 설정: 새 절을 두지 않는다

긴급에 쓰는 값은 **새 설정 절을 만들지 않고** 둔다. 자리를 고른 근거는 두 가지다. 첫째, 프로파일 원문 전체의 sha256이 일꾼 작업 예약에 묶여 있어서(`scripts/work-ledger/worker-profile.mjs`의 `profile_sha256` 묶음, 어긋나면 `scripts/work-ledger/worker-run.mjs`가 "Installed worker profile changed after reservation"으로 실패), 긴급 값을 조정할 때마다 예약된 일꾼 작업이 깨진다. 둘째, 그 파일은 3층 자기 보호 대상이라 사고 중에 조정 세션(3층)이 직접 고칠 수 없다.

| 항목 | 두는 곳 |
|---|---|
| 판정 기준 | 운영 장애: 장애용 계획서의 `incident.criteria`. 알람·무응답: 기존 감시 설정의 기준(새 키 금지) |
| 지혈 허용 목록 | 장애용 계획서의 `incident.actions`(사고 전 리뷰 PASS). `readOnlyScripts`는 조회 대본 전용 |
| 위험 선조치 규칙 | 운영 인스턴스는 승인된 `.claude/deploy/config.json`의 `stepRisk`, 아니면 `config/deploy-gate.json`의 `stepRisk`([승인 계획 관문](approval-plan-gate.md) 설정 위치) |
| 리뷰 시한 | 기존 키: `thresholds.escalateMinutes`, 없으면 `repeatMinutes`(2.2) |
| 재알림 주기 | 기존 키: `nudgeMinutes`·`escalateMinutes` 또는 `repeatMinutes`(5절) |
| 사후 기한 | 상한 24시간(문서). 사고마다 시작 알림에 시각으로 적음(2.3) |

장애용 계획서를 바꾸는 일 자체가 관문 대상이다. 바꾸면 적대 리뷰를 다시 받는다. 확정 리뷰어 목록이나 승인 설정이 바뀌어도 리뷰 영수증과 장애 판정 기록을 다시 받는다([승인 계획 관문](approval-plan-gate.md)).

모델 이름·역할 이름·사람 이름은 박지 않는다.

## 7. 평상 사슬과의 관계

| 구분 | 평상 사슬 ([개발 방법](development-method.md)) | 긴급 경로 (이 문서) |
|---|---|---|
| 대상 | 피해가 커지지 않는 일 | 피해가 지금 커지는 사고 |
| 착수 | 설계 동결 → 공통 선행 → 병행 갈래 | 지혈부터 즉시, 사슬 대기 없음 |
| 실행 | 2층 일꾼 위임 (조정자는 지시서) | 조정 세션(3층)이 직접 (위임 사슬 없음, 저장소 쓰기는 승인자 예외 안에서) |
| 리뷰 | 교차 모델 리뷰 + 사후 적대감사 2-클린 (상한 5라운드) | 1회, 시한은 기존 키, 회차 사슬 생략 |
| 승인 | 계획 관문 그대로 | 관문 유지. 사전 리뷰된 `incident.actions`만 장애 판정 뒤 바로 실행 |
| 마무리 | 통합·회귀 후 완료 | 24시간 이하 안에 평상 사슬로 사후를 닫아야 완료 |

## 8. 착수·종료 점검표

- [ ] 피해가 지금 커지는가(1절 예·신호 중 하나 해당)? 아니면 평상 사슬로 돌렸는가?
- [ ] 운영 서비스마다 장애용 계획서(`incident.criteria`·`incident.actions`)를 사고 전에 리뷰 PASS까지 받아 두었는가?
- [ ] 지혈을 되돌릴 수 있는 조치로 먼저 끝내고(장애 판정·사고 보고서 포함) 요청자 채널에 알렸는가(KST)?
- [ ] 근본 고침을 작은 diff로 하고 1회 리뷰를 기존 키 시한 안에 받았는가?
- [ ] 운영·비밀·권한·바깥 발송은 관문을 탔는가(사전 리뷰된 선조치 외)?
- [ ] 세 관문(저장소 쓰기·운영 배포·세션 계약)을 정식 길로 통과했는가(3절)?
- [ ] 네 시점 알림 + 주기적 재알림이 돌았는가?
- [ ] 시작 알림에 적은 사후 기한(24시간 이하) 안에 평상 사슬로 사후(적대 리뷰·시험 보강·회고·재발 방지)를 닫았는가?
