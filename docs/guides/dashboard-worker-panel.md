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
  화면 아래 `이슈 칸` 수는 개발→검수→전환이 한 칸으로 합쳐진 값이라
  서로 다를 수 있다.

## 데이터 흐름

1. 투영 대본 `sync-ax-work-ledger.py`가 각 역할 payload의 `publication`에
   `workers` / `host` / `subscription` / `thresholds`를 덧붙인다
   (세 값 모두 모든 역할 파일에 같은 스냅샷으로 들어간다).
2. `@naia-adk/core` `loadWorkLedgers`가 형 검사 후 합친다
   (유닛은 이름 기준 중복 제거, host·subscription은 첫 값 사용).
3. 포털 `/api/portal/ledger`가 그대로 내려주고,
   `WorkerPanel.tsx`가 그린다. 경고 기준은 서버가 내려준 값만 쓴다.

## 설정 (단일 설정: `ledger-sources.json` 최상위 `dashboard_panel`)

새 설정 파일을 만들지 않는다. 아래 키가 없으면 해당 칸은 `–`/빈 목록으로
조용히 비어 보인다.

```json
{
  "sources": [ "... (기존 그대로)" ],
  "dashboard_panel": {
    "host_mounts": ["/", "/home"],
    "subscription_cache_sec": 300,
    "usage_command": ["muse", "usage"],
    "warn": { "cpu_pct": 80, "ram_pct": 85, "disk_pct": 90, "sub_pct": 85 }
  }
}
```

- `host_mounts`: 디스크 감시 마운트 목록.
- `subscription_cache_sec`: `usage_command` 결과 캐시 주기(초). 느린 명령이
  투영 주기를 막지 않도록 캐시가 먼저 적용된다.
- `usage_command`: 구독 사용량 조회 명령. 기본 `["muse", "usage"]`
  (`Window: N%`, `Weekly: N%` 형식을 읽는다).
- `warn`: 막대 경고 기준(%). 범위를 벗어난 값은 무시된다.
- 최대 일꾼 수(`max_subagents`)는 별도 단일 설정
  `tier-profile.json` (`parallel.manual.total` 또는 `tiers.2.max_parallel`)에서 읽는다.

못 읽으면 `null` + `reason`으로 내려간다(거짓 0 금지).
구독 캐시가 만료되고 명령이 실패하면 직전 값을 `stale: true`로 표시한다.
