# NAIA Team IR 실화면 스크린샷 (SC 4종)

실제 구동 `naia-adk` 서버 + 대시보드(`packages/dashboard/server.mjs`)를 Playwright Chromium으로 촬영한 IR 삽입용 실화면 스크린샷입니다.

| 파일 | 해상도 | 설명 |
|---|---|---|
| `01-team-onboarding-wizard.png` | `1440×900` | `/team/new` 5초 팀 생성 위자드 (Track A 내 PC `NAIA Bridge` / Track B 온프레미스, `www.naia.land/team/{slug}` 실시간 미리보기) |
| `02-team-workspace-messenger.png` | `1440×900` | `/team/{slug}` 풀폭 메신저 + 오른쪽 워크스페이스 문서 미리보기/인라인 편집 |
| `03-team-admin-bridge-billing.png` | `1440×900` | `/team/{slug}` 관리자 설정 패널 (`NAIA Bridge` CLI 풀·교차 공급사 리뷰 배지·1회용 초대 링크·단일 크레딧 7일 유예 카드·커스텀 도메인) |
| `04-team-mobile-pwa.png` | `390×844` | 모바일 `NAIA Team` PWA 메신저 (확대된 모바일 글씨·`나에게 온 메시지` 1탭 버튼·원터치 음성 녹음 버튼) |

## 재촬영 명령
```bash
node --test packages/dashboard/tests/naia-team-ir-capture.spec.mjs
```
