# Decisions 감사 로그 저장소 계약 (`NAIA_DECISIONS_AUDIT_FILE`)

포털 결재/확인 보관함(`/api/portal/decisions`)과 메신저 승인 미러(`/api/portal/messenger/approvals/:id`)는 사람이 처리한 결정을 영구 JSONL 감사 로그에 기록한다. 워크스페이스 루트(`<root>`)가 읽기 전용으로 격리된 서비스 환경에서도 해결 요청(`POST /api/portal/decisions/:id/resolve`)이 실패하지 않도록 감사 로그 파일 경로를 환경변수로 분리할 수 있다.

## 경로 결정 규칙

`decisionsAuditPath(root, env = process.env)`가 모든 읽기·쓰기·사전 쓰기 검사·잠금의 단일 진실 원천이다.

| `NAIA_DECISIONS_AUDIT_FILE` 값 | 해석 결과 |
| --- | --- |
| 미설정(`undefined`) 또는 빈 문자열(`""`) | `<root>/.agents/work/state/decisions-audit.jsonl` (기존 기본 동작 유지) |
| 비어 있지 않은 유효한 절대 파일 경로 | 지정된 절대 경로 사용 (잠금 파일은 `<path>.lock`) |
| 상대 경로·공백만 있는 값·`..` 포함·디렉터리·제어문자·심볼릭 링크 | **Fail-closed** — HTTP `503` 오류로 즉시 거부 |

## 보안 및 Fail-Closed 계약

1. **절대 파일 경로 강제**: `NAIA_DECISIONS_AUDIT_FILE`은 절대 경로여야 하며, 후행 경로 구분자(`/`)·루트 경로(`/`)·상위 디렉터리 이동(`..`)·제어 문자(`\x00-\x1f`, `\x7f`)를 허용하지 않는다.
2. **심볼릭 링크 거부**:
   - 대상 파일 자체 및 `<path>.lock` 형제 파일이 심볼릭 링크이거나 일반 파일이 아니면 거부한다.
   - 존재하는 모든 상위 디렉터리 중 심볼릭 링크이거나 디렉터리가 아닌 경로가 있으면 거부한다.
   - 실제 파일 열기(`readAuditLog`, `appendAuditLog`, `assertDecisionAuditWritable`)에서도 `O_NOFOLLOW`를 적용해 TOCTOU 링크 치환을 차단한다.
3. **쓰기 가능성 사전 검증**: `assertDecisionAuditWritable(root, env)`는 상위 디렉터리 생성·쓰기 권한 확인·파일 생성(`0o600`)·`fsync`를 수행하고, 실패 시 HTTP `503` (`Audit log unavailable`)으로 중단한다.
4. **단일 경로 일관성**: `readAuditLog`, `appendDecisionAudit`, `assertDecisionAuditWritable`, `backfillMissingApprovalAudits`, `backfillApprovalAuditForMessage`, `collectDecisions`, `resolveDecisionItem` 모두 동일한 `decisionsAuditPath(root, env)`를 사용한다.

## 읽기 전용 서비스 격리 운영 예

서비스 유닛이 워크스페이스 루트를 읽기 전용(`ReadOnlyPaths`)으로 마운트하고 별도 상태 디렉터리만 쓰기 허용(`ReadWritePaths`)하는 경우, 다음과 같이 상태 디렉터리 내부의 절대 파일 경로를 지정한다.

```ini
ReadOnlyPaths=/path/to/workspace-root
ReadWritePaths=/var/lib/portal-state
Environment=NAIA_DECISIONS_AUDIT_FILE=/var/lib/portal-state/decisions-audit.jsonl
```

- 상위 디렉터리가 아직 없으면 최초 쓰기 또는 사전 검사 시 자동 생성된다.
- 파일은 `0o600` 권한으로 생성되며, 동시 쓰기 직렬화를 위한 잠금 파일(`/var/lib/portal-state/decisions-audit.jsonl.lock`)도 같은 쓰기 가능 디렉터리에 생성된다.
