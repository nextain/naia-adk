# 대시보드 일꾼 칸 (실시간 AI 동시작업 쓰레드)

작업 화면의 일꾼 칸은 systemd 실측 유닛·호스트 상태·구독 사용량을 한눈에 보여준다.
기본은 접힘 상태이며, 접혀 있을 때도 한 줄 요약이 보인다.

## 동작

- 접기/펴기 단추로 펼치거나 접는다. 상태는 브라우저 `localStorage`
  (`ax-worker-panel-open`)에 저장되며, 기본값은 접힘이다.
- 접힌 한 줄 요약: `일꾼 N/24 · CPU x% · RAM y% · 디스크 z% · 구독 w%`
  (N = 실제 도는 유닛 수, 24 = 최대 일꾼 수, 디스크·구독은 최고값).
- 펼치면: CPU·RAM·디스크·구독 막대(경고 기준 초과 시 강조)와
  역할별 실제 일꾼 목록(유닛·설명·경과 시간·CPU·메모리).
  일꾼이 없는 역할은 `도는 일꾼 없음` 한 줄로 표시한다.
- `N/24`의 N은 systemd에서 실제 도는 서비스 수이며,
  화면 아래 `이슈 칸` 수는 개발→검수→전환이 한 칸으로 합쳐진 값
  (`publication.active_subagents`)이라 서로 다를 수 있다.

## 데이터 흐름

1. 투영 대본 `sync-ax-work-ledger.py`가 각 역할 payload의 `publication`에
   `workers` / `host` / `subscription` / `thresholds`를 덧붙인다
   (세 값 모두 모든 역할 파일에 같은 스냅샷으로 들어간다).
2. `@naia-adk/core` `loadWorkLedgers`가 형 검사 후 합친다
   (유닛은 이름 기준 중복 제거, host·subscription은 첫 값 사용).
3. 포털 `/api/portal/ledger`가 그대로 내려주고,
   `WorkerPanel.tsx`가 그린다. 경고 기준은 서버가 내려준 값만 쓴다.

## 설정 (단일 설정: `ledger-sources.json` 최상위 `dashboard_panel`) — 아래는 예시

새 설정 파일을 만들지 않는다. 키가 없으면 그 수집은 하지 않고, 해당 칸은
`–`/빈 목록/`null` + `reason`으로 내려간다(거짓 0 금지). 코드 안에 박힌
기본 명령·기본 주기·기본 시한은 없다.

```json
{
  "sources": [ "... (기존 그대로)" ],
  "dashboard_panel": {
    "host_mounts": ["/", "/home"],
    "systemctl_timeout_sec": 10,
    "usage_command": ["muse", "usage"],
    "usage_timeout_sec": 15,
    "subscription_cache_sec": 300,
    "stale_after_sec": 600,
    "unowned_role": "standby",
    "warn": { "cpu_pct": 80, "ram_pct": 85, "disk_pct": 90, "sub_pct": 85 }
  }
}
```

- `host_mounts`: 디스크 감시 마운트 목록. 없으면 디스크 목록이 빈다.
- `systemctl_timeout_sec`: systemd 묶음 조회 시한(초). 없으면 유닛 상세
  (시작 시각·CPU·메모리)를 수집하지 않고, 유닛은 장부 제목·이름으로만 보인다.
- `usage_command` + `subscription_cache_sec` + `usage_timeout_sec`: 세 키가
  모두 있어야 구독 명령을 실행한다. 하나라도 없으면 실행하지 않고
  `subscription`은 `null` + `reason: "not configured"`가 된다.
  느린 명령이 투영 주기를 막지 않도록 TTL 캐시를 먼저 보고,
  실패 결과도 주기 동안 캐시한다. 만료된 캐시 뒤에 실패하면
  직전 값을 `stale: true`로 표시한다.
- `stale_after_sec`: 호스트 스냅샷(`host.observed_at`)이 이보다 오래되면 칸에
  `낡음(마지막 HH:MM)`을 표시한다(서울 시각). 없으면 표시하지 않는다.
  `thresholds.stale_after_sec`으로 함께 내려간다.
- `unowned_role`: 어느 역할에도 속하지 않은 **유닛**의 패널용 묶음 이름.
  없으면 `unassigned` 묶음으로 보인다. 이 묶음 파일은 고아가 없는 회차에도
  빈 목록으로 매번 다시 쓰이므로, 낡은 유령 일꾼·카드가 남지 않는다.
  장부 **카드**의 귀속은 바뀌지 않는다: 카드는 기존처럼 자기 장부 파일
  (역할 추론 실패 시 출처 역할)에 머문다. 역할 접두가 없는 고아 유닛의
  합성 카드는 장부에서도 `<unowned_role>` 줄에 보인다.
  `unowned_role` 값을 바꾸면 옛 이름의 json 파일은 직접 지운다.
- `warn`: 막대 경고 기준(%). 범위를 벗어난 값은 무시된다.
- 최대 일꾼 수(`max_subagents`)는 별도 단일 설정
  `tier-profile.json` (`parallel.manual.total` 또는 `tiers.2.max_parallel`)에서 읽는다.

## 유닛 "무엇을 하는지"와 숫자

- 유닛 설명은 사람이 읽을 값으로, 순서대로 고른다: (a) 유닛 이름과 이어진
  장부 worker 행·카드가 있으면 그 카드 제목, (b) 없으면 유닛 ExecStart의
  `argv[]=` 인자들에서만 찾은 작업 폴더 경로의 폴더 이름
  (예: `minho-alarm30-1211`; `argv[]=`부터 다음 ` ; ` 앞까지만 자르고
  `/`로 시작하는 인자만 보며, 파일이면 부모 디렉터리 이름,
  숫자뿐인 이름·`]` 포함 이름은 버린다 — 실제 `ExecStart` 뒤에 붙는
  `stop_time=[n/a]`·`status=0/0`이 폴더 이름으로 새지 않게),
  (c) 그것도 없으면 유닛 이름. `/usr/bin/bash .../run-mem.sh` 같은
  명령줄 앞부분은 보이지 않는다. systemd Description은 실제 유닛에서
  ExecStart 명령줄과 같은 값이라 (b)보다 먼저 그대로 쓰지 않는다.
- 펼친 칸 `이슈 칸` 숫자는 장부 liveThreads 수가 아니라
  `publication.active_subagents`(서버·화면 그대로 전달)를 보여준다.
