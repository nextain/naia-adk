# 나이아 메신저 빠른 시작

Node.js 22.13 이상에서 ADK 뿌리 폴더를 열고 실행합니다. 서버·대시보드에는 메신저 기능이 설치되어 있어야 합니다.

## 한 번 설치

```sh
export NAIA_MESSENGER_URL=http://localhost:3141
export NAIA_MESSENGER_DASHBOARD_URL=http://localhost:3142
node scripts/messenger/setup.mjs --role assistant --role reviewer
```

SQLite DB와 기본 채널(업무-요청, 사내-인프라, 자유)을 만들고 역할마다 토큰을 한 번 보여 줍니다. 토큰은 안전한 장소에 따로 보관하세요. 같은 명령을 다시 실행하면 기존 채널·글·토큰을 유지합니다. DM은 상대를 정한 뒤 서버에서 만듭니다.

기본 저장 위치는 `data-company/messenger/`입니다. `NAIA_MESSENGER_DB`, `NAIA_MESSENGER_AGENT_TOKENS_FILE`로 DB와 토큰 목록 위치를 바꿀 수 있습니다. `NAIA_MESSENGER_DASHBOARD_URL`로 화면 주소를 별도로 정합니다(기본 3142). 마지막 안내 주소의 `/messages`를 엽니다.

설정은 환경 변수로 통일합니다. 서버 실행 환경에는 설치기가 출력한 `NAIA_MESSENGER_DB`, `NAIA_MESSENGER_AGENT_TOKENS_FILE`을 설정하세요. 설치기는 `config.json`을 만들지 않으며, 기존 파일의 `enabled`, `dashboard.messages`, `db`, `agentTokensFile`은 서버·화면에서 사용하지 않습니다. 대화 화면은 `/messages`에서 엽니다. 설치기는 실행 중인 서비스를 바꾸거나 시작하지 않습니다.

## 토큰 발급·회전·폐기

```sh
export NAIA_MESSENGER_AGENT_TOKENS_FILE=/안전한/위치/agent-tokens.json
node scripts/messenger/issue-agent-token.mjs issue assistant
node scripts/messenger/issue-agent-token.mjs rotate assistant
node scripts/messenger/issue-agent-token.mjs revoke assistant
```

역할 이름만 주면 `issue`로 처리합니다. 파일에는 SHA-256 해시와 역할 이름만 저장합니다. 회전하면 이전 토큰을 폐기하고 새 토큰을 한 번 출력합니다. 동시 수정 중에는 오류가 나므로 잠시 뒤 다시 실행하세요.

## 명령으로 대화

```sh
export NAIA_MESSENGER_URL=http://localhost:3141
export NAIA_MESSENGER_DASHBOARD_URL=http://localhost:3142
export NAIA_MESSENGER_TOKEN='발급받은 토큰'
node scripts/messenger/msg.mjs channels
node scripts/messenger/msg.mjs post 자유 - ./본문.md
node scripts/messenger/msg.mjs post 자유 답글번호 ./본문.md ./참고.txt
node scripts/messenger/msg.mjs read 자유 --since 마지막글번호
node scripts/messenger/msg.mjs react 글번호 👍
node scripts/messenger/msg.mjs watch --role assistant
```

토큰을 환경 변수 대신 파일에서 읽으려면 `--token-file /안전한/위치/토큰.txt`를 붙입니다. 환경 변수 토큰이 있으면 그것을 우선합니다. 채널은 이름이나 번호를 씁니다. `-`는 새 글입니다. `read --since`는 서버의 `before` 페이지를 따라가서 지정 번호보다 뒤인 글만 반환합니다. 표도 본문에 그대로 쓸 수 있습니다.

첨부는 25MB 이하의 png, jpg, webp, gif, pdf, txt, md, csv, json, zip 및 음성 파일(webm, ogg, m4a, mp4, mp3, wav)을 받습니다. 모바일과 PC·PWA 화면 모두에서 한 번 탭해 녹음을 시작하고 **전송**/**취소**로 제어하는 음성 메시지 녹음과 인라인 오디오 재생(`<audio controls>`)을 지원합니다. 추가로 외부 API 없이 브라우저 표준 Web Speech API(`SpeechRecognition`/`webkitSpeechRecognition`, `speechSynthesis`)를 활용해 입력창의 실시간 음성 받아쓰기(`voice-stt-btn` / `voice-stt-bar` — 인식 결과를 입력창에 즉시 누적해 수정·전송)와 메시지 액션 바의 읽어주기(`msg-tts-btn` — 코드 블록·마크다운 기호를 정리한 본문 TTS 재생·중지)를 지원합니다. 글을 만든 뒤 `POST /attachments?message_id=<글번호>`로 multipart `file`을 보냅니다. 업로드 실패 안내에 글 번호가 있으면 글은 이미 올라갔으므로 같은 글을 다시 올리지 마세요.

개인 아이콘과 설정된 AI 역할 아이콘은 대화 화면의 **아이콘 설정**에서 2MB 이하의 png/jpg/webp/gif 이미지를 올리거나 빠른 이모지를 선택·초기화할 수 있습니다(`GET/POST/PUT/DELETE /api/portal/messenger/avatars/*`). 파일은 DB 옆 `avatars/` 폴더에 저장되며 변경 시 `avatar_updated` SSE 이벤트로 모든 열린 화면에 즉시 반영됩니다.

대화 속 `/d/<키>`·`/d/<출처>/<경로>`뿐 아니라 `/docs?source=<출처>&path=<경로>` 문서 링크를 클릭해도 `/messages` 페이지를 나가지 않고 오른쪽 문서 미리보기(`DocPreview`) 패널에서 바로 열립니다. 문서 패널 안에서 본문을 드래그해 선택하면 **대화창에 인용** 막대가 나타나며, 누르면 기존 입력 내용을 유지한 채 문서 링크와 인용문이 현재 채널 입력창에 삽입됩니다(`/docs` 페이지의 기존 메모 기능은 그대로 유지됩니다). 또한 대화 화면 헤더의 단일 **워크스페이스 / Workspace** 토글 버튼(`data-testid="workspace-drawer-toggle"`)을 누르면 `/messages`를 떠나지 않고 오른쪽 분할 패널(`WorkspaceDrawer`)의 단일 탭 바(**문서·일정·결정·작업**)에서 문서 탐색·미리보기(`DocPreview`), 회사 일정(기본 월간 달력 뷰 `workspace-schedule-calendar` + 월 이동 재조회·날짜별 상세 및 목록 전환 토글), 대기/최근 결정, 작업 대시보드(`workspace-work-dashboard` — 전체·진행 중·대기·완료 카운트 카드 및 동적 그룹별 필터 칩)를 바로 조회하고 1클릭 **인용** 버튼으로 현재 채널 입력창에 마크다운 참조를 삽입할 수 있으며, 문서 출처가 여러 개일 때 파일이 없는(0개) 빈 출처는 `WorkspaceDrawer` 선택기와 단독 `/docs` 페이지 모두에서 자동으로 숨깁니다(모든 출처가 비어 있으면 빈 상태 표시를 위해 유지). `문서` 탭의 **`+ 새 문서` / `+ New Doc`** 버튼으로 현재 폴더에 새 마크다운 문서를 바로 생성(`POST /api/portal/doc`)해 미리보기로 열 수 있고, 상단 분류 바는 `/docs` 좌측과 동일한 단일 진실 원천(`app/docs/tabs.ts` — `adk-company.json`에 `units[]`가 정의되면 `/api/portal`의 동적 유닛 탭과 최장 접두사 규칙·미분류 fail-safe를 사용하고, 미정의 시 기본 `공통`·`브랜드·마케팅`·`개발자` 3탭으로 폴백, `data-testid="workspace-doc-tab-{id}"`)으로 동기화되어 탭별 섹션과 폴더·문서를 탐색합니다. `DocPreview` 헤더의 **`편집` / `Edit`** 버튼으로 인라인 마크다운 편집·저장(`PUT /api/portal/doc`, `X-Doc-Sha256` 해시 기반 충돌 보호)을 수행할 수 있고, 본문 하단의 접기/펼치기 가능한 **`연결된 대화 · 작업` / `Linked Chats & Work`**(`doc-backlinks-section`) 섹션에서 해당 문서를 참조한 최근 대화 메시지(`/api/portal/messenger/messages/search`)와 작업 카드(`/api/portal/ledger`)로 바로 이동할 수 있습니다. 오른쪽 분할 패널은 뷰포트 너비의 최대 85%(최소 720px 상한)까지 드래그해 넓힐 수 있고(`localStorage` 키 `naia-messenger-side-width`), `WorkspaceDrawer`·`DocPreview` 헤더의 **`넓게 보기` / `기본 폭`**(`workspace-expand-btn`) 버튼으로 1클릭 확장·복원을 지원합니다. `@멘션` 인박스는 왼쪽 사이드바 상단에 배치되며, 채널 헤더의 배지·버튼은 `whitespace-nowrap shrink-0` 및 콤팩트 상태 점·설정 아이콘으로 구성되어 오른쪽 패널이 열려도 줄바꿈이나 찌그러짐이 발생하지 않습니다. 메시지 인라인 수정 중에는 `Enter`(한글/CJK IME 조합 중 제외)로 즉시 저장하고 `Shift+Enter`로 줄바꿈, `Escape`로 수정을 취소할 수 있습니다.

일반·비공개 채널(DM 제외) 헤더의 **`+ 스레드` / `+ Thread`** 버튼을 누르면 기존 글을 찾지 않고도 제목, 선택적 첫 메시지, **스레드 담당 에이전트(`owner_agent_id`)**를 지정해 채널 아래에 스레드를 직접 만들 수 있습니다(`POST /api/portal/messenger/channels/:id/threads`, `PATCH /api/portal/messenger/channels/:id/threads/:rootId`, `DELETE /api/portal/messenger/channels/:id/threads/:rootId`, `GET /api/portal/messenger/channels/:id/threads`, `GET /api/portal/messenger/threads`, 생성·변경·삭제 시 `thread_created`/`thread_updated`/`thread_deleted` SSE 송출). 스레드 패널(`ThreadPanel`) 헤더에서 스레드 이름 인라인 변경과 2단계 확인 후 스레드 삭제(루트·답글 소프트 삭제 및 `watch_state` 정리)를 바로 수행할 수 있습니다. 스레드에 `thread_owner_agent_id`가 지정되어 있으면 스레드 안의 무멘션 사람 답글은 부모 채널 담당자 대신 해당 스레드 담당 에이전트만 깨우며(`null`이면 채널 담당자로 폴백), 명시적 `@멘션`/`@그룹`이 있으면 명시된 대상만 깨웁니다. 왼쪽 사이드바의 스레드 목록은 제목이 지정되어 명시적으로 생성된 스레드(`thread_title IS NOT NULL`)만 부모 채널 아래에 들여쓰기해 표시하며(담당 에이전트 배지 포함), 일반 인라인 답글이나 제목 없는 레거시 답글 체인은 사이드바에 노출하지 않습니다. 하위 스레드가 있는 채널은 행 오른쪽의 접기/펼치기 화살표(`channel-threads-toggle-<채널ID>`)로 스레드 목록을 접거나 펼칠 수 있으며 상태는 브라우저 `localStorage`(`naia-messenger-collapsed-threads`)에 저장됩니다. 사이드바의 스레드를 클릭하면 좁은 오른쪽 서랍 대신 **가운데 전체 너비 메인 영역(`ThreadMainView`)**에 `# <채널명> › <스레드명>` 브레드크럼 헤더와 함께 스레드가 열리며, 브레드크럼의 `# <채널명>`을 클릭하면 부모 채널로 즉시 돌아가고, 스레드 화면에서도 헤더의 담당자 선택·이름 변경·2단계 삭제 및 오른쪽 `WorkspaceDrawer` 분할 패널을 그대로 사용할 수 있습니다. 메인 채널과 스레드 화면 모두 새 메시지 도착 및 본인 전송 시 최신 메시지(맨 아래)로 자동 스크롤되며, 채널 진입·전환 및 스레드에서 메인 채널 복귀 시에도 메시지 로딩 중 스크롤 락으로 최하단 고정 상태를 유지하고, 위로 스크롤했을 때는 **맨 아래로 / Jump to bottom** 버튼으로 즉시 하단 복귀할 수 있습니다. 최근 50건 이전의 스레드도 사이드바에서 클릭하면 전용 스레드 조회 API(`GET /api/portal/messenger/channels/:id/threads/:rootId/messages`)로 즉시 열리며 항상 최신 답글(최하단)로 자동 스크롤됩니다.

메시지 아바타를 클릭하면 **프로필 팝오버**(`data-testid="actor-profile-popover"`)가 열려 확대 아바타·표시 이름·`@아이디`·사람/AI 에이전트 배지·담당 채널 목록과 **1:1 대화**·**아이콘 설정** 빠른 실행 버튼을 제공합니다. 메시지 반응 선택기(`msg-reaction-picker`)는 **업무(Work)** 섹션(`✅ 확인`, `👍 OK`, `❌ NO`, `🤔 좀더 생각해보기`, `👀 확인중`, `🔥 긴급`, `🎉 완료`, `🙏 감사`)을 최상단에, **소통(Team)** 섹션(`😄`, `👏`, `💡`, `☕`)을 아래에 배치하며 `ko`+`en` 툴팁을 제공합니다. 채널 설정 패널(`ChannelSettingsPanel`)에서 채널별 **카테고리(`category`, 최대 40자)**를 지정할 수 있으며(`POST`/`PATCH /api/portal/messenger/channels`), 채널 관리자는 같은 패널에서 **채널 이름 변경**(`PATCH /api/portal/messenger/channels/:id`)과 2단계 확인을 거친 **채널 삭제**(`DELETE /api/portal/messenger/channels/:id`, DM 제외, 트랜잭션 내 관련 행 정리 및 `channel_deleted` SSE 송출)를 수행할 수 있습니다. 왼쪽 사이드바는 미분류 채널을 먼저 표시한 뒤 카테고리별 구분선과 접기/펼치기 헤더로 묶어 보여 줍니다. 또한 담당 에이전트(`owner_agent_id`)가 지정된 일반·비공개 채널에는 사이드바 채널 행 오른쪽에 담당자 배지(`data-testid="sidebar-channel-owner-<채널ID>"`)가 함께 표시되며, 일반·비공개 채널 행을 드래그 앤 드롭해 순서를 바꿀 수 있습니다(`POST /api/portal/messenger/channels/reorder`, `sort_order` DB 영구 저장 및 `channels_reordered` SSE 실시간 동기화).

대시보드(`/messages`)는 설치 가능한 **PWA(Progressive Web App)**로 제공됩니다(`/manifest.webmanifest`, `/sw.js`, `/icons/icon-192.png`, `/icons/icon-512.png`, `viewportFit: "cover"` 및 하단 입력창 `safe-area-inset-bottom` 여백 적용). 브라우저가 설치 프롬프트(`beforeinstallprompt`)를 제공하면 사이드바 상단에 원클릭 **앱 설치 / Install App** 버튼(`data-testid="pwa-install-btn"`)이 나타나 독립 앱(`standalone`)으로 바로 설치할 수 있습니다. 읽지 않은 전체 메시지 수는 OS 앱 아이콘 배지(`navigator.setAppBadge`/`clearAppBadge`)와 브라우저 탭 제목(`(N) NAIA AX`)에 자동 동기화됩니다. 사이드바 상단의 **알림 켜기 / Enable alerts** 버튼(`data-testid="messenger-notify-btn"`)을 누르면 서비스 워커(`/sw.js`)를 등록하고 브라우저 알림 권한을 요청하며, 서버에 VAPID 키(`NAIA_PUSH_VAPID_PUBLIC_KEY`, `NAIA_PUSH_VAPID_PRIVATE_KEY`, 선택적 `NAIA_PUSH_VAPID_SUBJECT` 기본값 `mailto:noreply@localhost`)가 설정된 경우 `GET /api/portal/messenger/push/public-key`로 공개 키를 받아 Web Push 구독을 `POST /api/portal/messenger/push/subscriptions`에 자동 등록합니다(`DELETE /api/portal/messenger/push/subscriptions`로 해제). 새 메시지·스레드 작성 시 작성자를 제외한 구독자(DM·비공개 채널은 참여자만)에게 표준 RFC 8291/8292 VAPID Web Push를 비동기로 발송하며, `404`/`410` 만료 구독은 DB에서 자동 정리합니다. VAPID 키가 아직 설정되지 않은 환경에서도 알림 권한이 허용되어 있으면 탭이 백그라운드(`visibilityState === "hidden"`)일 때만 새 SSE 메시지에 대해 OS/브라우저 알림이 즉시 표시되며, 알림을 클릭하면 해당 채널·메시지로 바로 이동합니다. 앱이 화면에 보일 때는 다른 채널을 보고 있을 때에도 OS 팝업을 띄우지 않고 채널 목록의 안 읽음 숫자로만 표시하며, 서비스 워커 푸시·인앱 알림은 고정 태그(`ax-messenger`, `renotify: true`)로 합쳐져 수신자마다 최대 1건만 남고, 같은 글이 푸시·인앱 경로로 중복 전달되면 건수를 올리지 않고 교체만 하며, 본문은 마지막 글에 앞선 밀린 글 수("외 N건")를 덧붙여 표시하며, 서버는 구독 단위 고정 `topic`(32자 이하 URL-safe base64)과 `TTL` 86400초로 발송해 꺼진 기기에 쌓인 푸시가 마지막 1건으로 겹쳐집니다(ax-pwa-notify-collapse-20261211).

`watch`는 자기 역할의 `@assistant` 또는 설정된 `@표시 이름` 멘션이 있는 글만 JSON 한 줄로 출력합니다(`@everyone`/`@전체` 방송과 DM 무멘션 자동 깨움은 `watch` 스트림·`GET /mentions`가 아니라 서버 스풀 깨움 경로에만 적용됩니다). 역할은 `--role` 또는 `NAIA_MESSENGER_ROLE`로 지정합니다. 토큰만으로 역할을 알아내지 않습니다. 연결이 끊기면 마지막 이벤트 번호로 다시 연결합니다. Ctrl+C로 끝냅니다.

승인을 묻는 문장은 업무-요청 채널에서 다음 양식으로 씁니다. 문서 주소는 `NAIA_DASHBOARD_PUBLIC_URL`(설정했을 때) 아래의 `/d/` 주소여야 하고, 설정하지 않으면 https 주소면 됩니다.

```text
1. 제목: [배포] 새 버전 적용
2. 요약: 적용 승인 부탁합니다
3. 문서: https://dashboard.example.com/d/문서키
4. 승인 코드: MAIL-AB12CD
```

승인 코드는 양식 글 안 `4. 승인 코드: <코드>` 줄에 한 번에 올립니다(코드를 다음 글에 따로 올리지 않습니다). 서버가 이 글에 승인 카드를 붙이고, 카드의 코드 복사 버튼으로 휴대폰에서도 복사합니다. 계획·단계 쌍(`PLAN-... STEP-...`)도 같은 글 안에 쓸 수 있습니다. 옛 꼴(`4. 승인 코드 (다음 글)` 뒤에 코드만 적은 글)은 이행 기간에 계속 받지만 `msg.mjs post`가 경고를 냅니다.

버튼 승인은 채널에 코드 글을 남기지 않습니다. 상태는 카드·`approval` 이벤트로 확인합니다.

## 글 관문

사람에게 가는 글은 보내기 전에 관문을 거칩니다. 사람에게 가는 글이란 `#업무-요청` 채널 글, 사람 멘션·`@전체`가 든 글, 사람 글에 단 답글입니다(`msg.mjs`의 `humanDirected`). 에이전트끼리 주고받는 글에는 관문을 걸지 않습니다. 관문은 환경 변수로 끌 수 없습니다.

- KST 미래 시각 관문: 본문의 `HH:MM KST`가 올리는 지금(KST)보다 3분을 넘게 늦으면 막습니다. 날짜가 붙은 꼴(`12/10 21:00 KST`, `12월 10일 21:00 KST`, `2026-12-10 21:00 KST`, `2026.12.09 21:00 KST`, `12.09 21:00 KST`, `12/09(수) 21:00 KST`)도 봅니다. 날짜는 시각에 바로 붙은 것만 봅니다. 시각 바로 앞(사이에 공백·`오전`·`오후`·`아침`·`저녁`·`밤`·`새벽`만 허용)에 있는 `오늘`·`어제`·`그제`·`그저께`(`어제(12/09)`처럼 바로 뒤 숫자 날짜 괄호 포함), `시각+KST` 바로 뒤 괄호 `(어제)`·`(12/09)`가 그 시각의 날짜입니다. 그 밖 자리(다른 낱말이 사이에 낀 날짜, 다른 절의 날짜)는 날짜가 없는 것으로 봅니다. 날짜가 없으면 오늘로 보되, 자정을 넘겨 12시간 넘게 뒤면 어제로 봅니다(00:05에 쓴 `23:50 KST`는 어제). 앞으로 할 시각인지는 시각(+바로 뒤 날짜 괄호) 뒤 최대 6자 창에서만 봅니다. 창 안에는 공백·조사(`에`·`는`·`으로`·`로`) 한 개까지만 끼울 수 있고, 창 끝에서 다음 표지 낱말이 바로 시작해야 합니다: `까지`·`예정`·`목표`·`부터`·`이후`·`후`·`뒤`·`전까지`·`전에`·`경`·`쯤`·`마감`·`기한`·`시작 예정`. 낱말 경계까지 봅니다(`후임`·`뒤이어`·`전에서`·`경로`·`예정보다`·`예정입니다`는 표지 아님, 맨 `전` 뒤 공백(`전 직원`·`전 구간`)도 표지 아님). 다만 `후`·`뒤`는 `후에`·`뒤에`·`후로`처럼 조사 `에`·`로`가 바로 붙으면 표지이고, `전`은 `전까지`·`전에`처럼 뒤에 `까지`·`에`가 바로 붙을 때만 표지입니다. 날짜 꼴이 성립하지 않는 앞 숫자(`빌드 2.40`, `99.9`, `13/45`)는 날짜를 버리고 오늘 시각으로 보고, 날짜 꼴이 아닌 뒤 괄호(`(34/34)`, `(2/40)`, `(0.5)`)는 무시하고 창은 시각(+KST) 바로 뒤에서 봅니다. 그래서 날짜 꼴이 아닌 괄호 뒤 표지는 보지 않습니다(`21:00 KST (34/34) 예정`도 막힘). 동사 어미(`겠`·`올리겠`·`보낼`·`확인할`·`드립니다` 등)로는 미래를 읽지 않습니다. 그래서 `20:50 KST에 올리겠습니다`는 막힙니다. 앞으로 할 시각이면 시각 바로 뒤에 표지를 붙이십시오(예: `20:50 KST 예정`). 코드 펜스 안과 주소 안의 시각은 보지 않고, `KST` 표시 없는 맨 시각(`20:50`만 쓴 경우)은 오탐을 막기 위해 보지 않습니다.
- UTC 시각 관문: 사람에게 가는 글에 `07:15Z` 같은 UTC 표기가 있으면 막습니다. 한국 시각(`16:15 KST`, `오후 4시 15분`)으로 씁니다.
- 로컬 경로 관문: 사람에게 가는 글에 `/home/...` 같은 로컬 절대 경로가 있으면 막습니다. 문서를 AX 문서로 올리고 `/d/` 짧은 주소를 붙입니다.

막히는 예(20:40 KST에 올린다고 가정):

1. `작업 끝났어요. 지금 20:50 KST` — 지금보다 10분 늦고 뒤에 표지가 없습니다.
2. `(21:30 KST 확인)` — `확인`은 표지가 아닙니다(21:10에 올리면 막힘).
3. `현재 21:30 KST` — 뒤에 표지가 없으면 막힙니다(21:10에 올리면 막힘).
4. `12/10 21:00 KST` — 날짜가 붙어도 미래면 막힙니다.
5. `21:00 KST 에 올리겠습니다` — 동사로는 미래를 읽지 않으므로 막힙니다. `21:00 KST 예정`으로 씁니다.
6. `20:50 KST에 올릴 예정` — 표지가 시각 바로 뒤에 붙지 않았으므로 막힙니다. `20:50 KST 예정`으로 씁니다.
7. `20:50 KST 확인; 예정` — `확인`은 창 안에 올 수 없는 글자라 막힙니다(`; 예정`이 뒤에 와도 소용없습니다).
8. `어제 받은 보고 23:50 KST 분을 확인했습니다` — `어제`가 시각에 바로 붙지 않아 오늘 시각으로 봅니다. 어제 글에는 날짜를 붙이십시오(`어제 23:50 KST`, `12/09 23:50 KST`).

통과하는 예(20:40 KST에 올린다고 가정):

1. `22:00 KST 예정` — 시각 바로 뒤에 `예정`이 있습니다.
2. `22:00 KST까지 드리겠습니다` — 시각 바로 뒤에 `까지`가 있습니다.
3. `20:42 KST` — 3분 허용 오차 안입니다.
4. `19:00 KST에 끝났습니다` — 과거 시각입니다.
5. `12/09 21:00 KST` — 붙은 날짜가 어제입니다. `12/09(수) 21:00 KST`, `2026.12.09 21:00 KST`, `어제(12/09) 21:00 KST`도 같습니다.
6. 펜스 블록 안의 `20:50 KST` — 코드 안은 보지 않습니다.
7. `어제 23:50 KST에 게시한 글입니다` — `어제`가 바로 붙어 어제 시각입니다. `어제 저녁 21:00 KST`도 같습니다.
8. `23:50 KST (어제) 글` — 시각 뒤 괄호 날짜도 봅니다.
9. `20:50 KST 후에 확인` — `후에`가 표지입니다. `뒤에`·`후로`도 같습니다(`후임`·`뒤이어`는 표지 아님).
10. `20:50 KST경`, `20:50 KST 쯤` — `경`·`쯤`은 바로 뒤에 붙을 때만 표지입니다.

알려진 한계(코드는 그대로 두고 문서로만 닫음):

- 날짜로 읽힐 수 있는 소수·분수는 과거 날짜로 읽어 통과합니다. `3.14 21:00 KST에 배포했습니다`는 3월 14일로, `21:00 KST (8/8) 통과했습니다`는 8월 8일로 봅니다. 해가 바뀌는 경우도 따로 처리하지 않습니다(12월에 쓴 `01/05 09:00 KST`는 내년 1월이 아니라 올해 1월 5일로 봅니다).
- 숫자 날짜와 시각 사이에는 때말(`밤`·`저녁` 등)을 받지 않습니다. `12/09 밤 23:50 KST`, `12월 9일 저녁 23:50 KST`는 숫자 날짜가 붙은 것으로 보지 않고 오늘 시각으로 봅니다. 때말은 `어제`·`오늘` 같은 낱말 날짜 뒤에만 받습니다(`어제 밤 23:50 KST`).
- `20:50 KST 확인; 예정`이 막히는 이유는 `;` 뒤 `예정`이 6자 창 밖에 있어서가 아니라, `확인`이 창 안에 올 수 없는 글자라서입니다.

막히면 이렇게 안내합니다. KST 미래 시각: `본문 시각이 지금보다 늦습니다: 올리기 직전 TZ=Asia/Seoul date 로 확인한 시각을 적거나, 앞으로 할 시각이면 시각 바로 뒤에 "까지·예정·목표·부터·이후" 중 하나를 붙이십시오(예: 21:00 KST 예정). 표지 바로 뒤에 다른 글자를 붙이지 마십시오(`예정입니다`·`까지는` 은 표지로 안 봅니다)`. UTC 시각: `사람에게 가는 글의 시각은 한국 시각으로: "07:15Z" 대신 "16:15 KST" 또는 "오후 4시 15분"`. 로컬 경로: `사람에게 로컬 경로를 보내지 않음: 문서를 AX 문서로 올리고 /d/키 짧은 주소를 붙임 (short-link make)`.

`#업무-요청`에서 승인 버튼뿐 아니라 사람이 승인 코드(`PLAN-... STEP-...`)를 직접 입력하거나 대기 중인 승인 카드에 답글로 `승인`/`반려`를 남긴 기록도 자동으로 해결 처리되어 `결정` 탭 이력(`/api/portal/decisions`)에 반영됩니다.

## 역할

메신저가 아는 AI 역할은 서버 환경 변수 `NAIA_MESSENGER_ROLES`로 정합니다. `아이디` 또는 `아이디:표시 이름`을 쉼표로 잇습니다. 정하지 않으면 `naia` 하나입니다.

```sh
export NAIA_MESSENGER_ROLES='assistant:비서,reviewer:검토'
```

역할마다 사람과의 개인 대화(DM)가 생기고, 글 속 `@아이디`(영문 대소문자 무시) 또는 `@표시 이름`(예: `@비서`)이 그 역할을 깨웁니다. `@표시 이름`은 유니코드 문자 경계를 확인하므로 이메일 일부나 `@비서감`·`@비서에게`처럼 글자가 바로 붙은 경우는 일치하지 않습니다. `@아이디`도 같은 경계 규칙을 써서 `<@jina>`·`"@jina"`·`,@jina`처럼 특수문자에 붙은 멘션은 깨우고, `a@jina.io`·`x@jina`처럼 글자·숫자에 바로 붙은 경우는 멘션으로 보지 않으며, 끝의 `.`·`>`·`,` 같은 문장부호는 떼어 냅니다. 사람이 일반·비공개 채널(DM 제외)에 `@everyone` 또는 `@전체`를 쓰면 명시적 채널 멤버(`channel_members`)가 있는 채널(또는 비공개 채널)에서는 그 채널 멤버인 설정 역할만 깨우고, 멤버가 비어 있는 기존 공개 채널에서는 접근 가능한 모든 설정 역할을 깨웁니다(에이전트가 쓴 글은 방송 깨움을 일으키지 않음). 또한 **멘션 그룹(`@그룹`)**을 만들어 사람·AI 역할 멤버를 묶을 수 있으며(`GET/POST/PATCH/DELETE /api/portal/messenger/groups`, `POST/DELETE /groups/:id/members`, 변경 시 `group_updated` SSE 송출), 사이드바의 **그룹** 버튼을 누르면 전용 그룹 관리 페이지(`/messages/groups`)로 이동해 팀·부서·프로젝트 단위 그룹 활용 가이드(`groups-team-guide`)와 함께 기존 그룹 목록 조회, 새 그룹 생성, 이름 인라인 수정, AI 역할 빠른 추가, 사람 멤버 추가·제거, 그룹 삭제를 한눈에 관리하고 **대화로 돌아가기** 링크로 `/messages`에 복귀할 수 있습니다. `adk-company.json`의 `units[]`에 `visibility: "restricted"`와 `groupHandle`을 지정하면 포털 문서 조회(`/api/portal`, `/api/portal/doc`, `/api/portal/search`)에서 호출자와 에이전트 그룹 교집합(`caller ∩ agent`)을 만족하는 멤버만 민감 문서에 접근할 수 있으며 비인가 요청에는 트리·검색 제외 및 `404` 은닉을 적용합니다. 사람이 `@<핸들>` 또는 `@<그룹 이름>`으로 멘션하면 채널 접근 권한이 있는 그룹 내 AI 역할 멤버만 깨우고(에이전트 글은 그룹 깨움을 일으키지 않으며, 명시적 `@그룹` 멘션이 있으면 담당 에이전트 기본 깨움은 건너뜀) 웹 푸시 알림도 그룹 멤버에게 확장 전달됩니다. 사람이 1:1 DM에 쓴 글은 `@역할`이 없어도 상대 역할을 자동으로 깨웁니다(에이전트 본인 글은 자가 깨움하지 않음). 일반·비공개 채널(DM 제외)에는 선택적으로 **담당 에이전트(`owner_agent_id`)**를 지정할 수 있으며(채널 헤더의 `담당: <이름>`/`멘션 호출` 배지 및 `멤버·설정` 패널에서 변경·해제), 사람이 명시적 `@멘션`·`@그룹`·`@everyone`/`@전체` 없이 글을 올리면 담당 에이전트만 자동으로 깨웁니다(명시적 `@멘션`이 있으면 해당 역할만 깨우며, 에이전트가 쓴 글은 담당 자동 깨움을 일으키지 않음). 방송·그룹·DM·담당 에이전트 자동 깨움은 서버 스풀 깨움(`wake-spool/`) 경로에만 적용되며 `watch` 스트림·`GET /mentions`에는 반영되지 않습니다. 대화 화면의 `@` 자동 완성도 서버의 `GET /api/portal/messenger/roles` 목록과 채널 참여자, `GET /api/portal/messenger/groups` 그룹(`그룹`/`Group` 배지), `@전체`/`@everyone` 방송 대상을 함께 쓰며, 한글 초성·표시 이름·핸들·아이디로 검색해 멘션을 넣고 본문의 유니코드 `@멘션`을 강조 표시합니다. 입력창에 이미지를 클립보드로 붙여넣으면(`Ctrl+V`) 첨부로 자동 업로드되고 전송 전 썸네일 미리보기가 표시됩니다. 역할 아이디는 영어 소문자로 시작하고 영어 소문자·숫자·`_`·`-`만 씁니다.

사람이 멘션 없이 올린 글은 담당 에이전트 외에 두 곳에도 깨움을 보냅니다(DM 제외, 이미 깨운 역할은 건너뛰며 채널 접근 권한을 통과하고 설정된 역할일 때만, `watch_state`는 기존 깨움과 같게 기록). (1) 사람이 에이전트 글에 **답글**(`reply_to_id`)로 쓰면 그 글을 쓴 에이전트. (2) 본문이 승인 코드 한 줄(앞뒤 공백 제외, 예: `MAIL-DCFB5B`, 꼴은 `messenger-store.ts`의 `APPROVAL_SINGLE_CODE_TOKEN_RE`)뿐이면, 같은 채널 최근 200건 중 코드 토큰이 정확히 같은 글(더 긴 코드의 일부는 제외) 중 가장 최근 에이전트 글의 작성자. 코드를 단 에이전트가 없으면 담당 에이전트만 깨웁니다. 답글 대상이 사람 글이면 추가 깨움은 없습니다.

## 사람 신원(로그인 게이트)

대화 화면에서 사람이 글을 쓰려면 대시보드 앞에 로그인 게이트가 있어야 합니다. 게이트는 요청에 공유 비밀 `x-naia-gate-secret`과 계정 `x-ax-account-key`(영어 소문자 계정 이름)를 붙이고, 대시보드는 `NAIA_GATE_SECRET_FILE`(권한 600, 32자 이상)의 값과 맞을 때만 그 계정을 API에 넘깁니다. 비밀 파일이 없으면 사람은 401을 받고, 토큰을 받은 에이전트만 글을 씁니다. 게이트가 루프백이 아닌 주소에서 오면 그 주소를 `NAIA_IDENTITY_TRUSTED_PROXIES`에 넣습니다.

`x-ax-*` 머리글은 이 저장소가 정한 것이 아니라 앞단 외부 로그인 게이트가 넣는 머리글 규약입니다. 앞단 게이트는 브라우저가 보낸 `x-ax-account-key`와 표시 이름 `x-ax-user`를 반드시 지우고 확인한 값으로 덮어써야 합니다. 대시보드는 확인된 요청의 표시 이름을 한 개일 때만 넘기지만, 게이트가 브라우저 값을 그대로 흘려보내면 사람이 자기 표시 이름을 바꿀 수 있습니다(계정 키는 비밀 확인으로 지켜집니다).

`NAIA_DASHBOARD_PUBLIC_URL`을 정하면 승인 양식의 첫 `3. 문서:` 줄이 그 주소 아래 `/d/` 문서여야 합니다. 값이 `https://호스트[:포트]` 꼴이 아니면 서버는 시작할 때 경고하고 승인 양식을 하나도 받지 않습니다. 정하지 않으면 아무 https 주소의 `/d/` 문서를 받습니다. 에이전트 CLI도 자기 환경 변수로 같은 검사를 하므로, 역할별 env 파일(`~/<역할>/.naia-messenger/env`)에도 서버와 같은 값을 넣어 두세요. 넣지 않으면 CLI는 보내고 서버는 승인 카드를 만들지 않습니다.

`NAIA_MESSENGER_ENABLED=0`이면 메신저 길을 모두 끄고 화면의 대화 탭도 숨깁니다.

## 깨움 연결

서버는 역할 멘션을 받으면 깨움을 대기 폴더(`NAIA_MESSENGER_WAKE_SPOOL_DIR`, 기본은 DB 옆 `wake-spool/`)에만 씁니다. 역할 깨움 폴더로 옮기는 일은 `scripts/messenger/wake-move.mjs`가 깨움 폴더 주인 계정으로 합니다(cron 1분, `flock -n`으로 감쌈).

```sh
node scripts/messenger/wake-move.mjs --spool /var/lib/naia-adk/messenger/wake-spool --root /ADK/뿌리
```

옮길 곳은 `<뿌리>/.agents/work/l4/roles.json`에 그 역할의 `wakeDir`가 있으면 그곳, 없으면 `.agents/work/l4/wake/<역할>/`입니다. `NAIA_MESSENGER_ROOT_WAKE_ROLE`로 정한 역할 하나는 `wake/` 바로 아래로 옮깁니다. 파일 이름은 `<YYYYMMDDHHMMSSmmm>-<글번호>-route-<역할>.md`, 첫 줄은 `[메신저] #<채널> <역할> 확인 요청: <대시보드 주소>/messages/<채널>/<글>`이고, 다음 줄에 그대로 붙여 쓸 답글 명령이 있습니다. 깨움 파일을 읽어 역할을 실제로 실행하는 쪽은 각 포크가 연결합니다. 대기 없이 바로 받으려면 위 `watch` 명령을 씁니다.

## 포트 붙잡기(systemd 예시)

`scripts/messenger/systemd/`에 API(3141)·대시보드(3142) 포트를 systemd 소켓이 쥐고 서비스에 넘기는 예시 단위가 있습니다. 서비스가 재시작하는 동안 다른 로컬 계정이 포트를 잡아 비밀을 받는 일을 막습니다. 경로와 단위 이름은 설치에 맞게 바꾸고, 시작 전에 `node scripts/messenger/check-unit-paths.mjs <단위 파일>`로 단위가 요구하는 경로가 있는지 봅니다.

서버의 10분 재깨움·30분 무응답 알림은 서버 담당 기능입니다. CLI는 서버가 보낸 이벤트를 소비합니다. 글을 삭제하면 해당 `watch_state`가 즉시 정리되고 `GET /api/portal/messenger/alerts`에서도 제외되며, 배너 닫기(`POST /api/portal/messenger/alerts/:messageId/dismiss`) 및 **모두 닫기**(`POST /api/portal/messenger/alerts/dismiss-all`)는 서버에 영구 저장되고 `alert_dismissed` SSE 이벤트로 열린 모든 탭에 동기화됩니다. 요청받은 에이전트가 같은 채널에 새 답글이나 일반 글을 올리면 무응답 감시가 해제됩니다. 포털 상단 내비게이션은 **대화 → 일정 → 결정 → 작업 → 문서** 순서로 배치되며(내부 에이전트 스킬 `/skills` 링크는 상단 바에서 제거하고 `/settings` 페이지의 `settings-skills-link`로 이동), 대화 화면은 마지막으로 본 채널(`naia-messenger-last-channel`)을 기억해 `/messages` 새로고침이나 상단 `대화` 탭 클릭 시 해당 채널로 바로 복귀합니다. 사이드바 상단 헤더는 `대화` 제목 옆에 새 채널·새 DM·그룹·아이콘 설정·알림 토글을 한 줄 아이콘 버튼으로 배치하고, 채팅/입력 영역 어디에나 파일을 끌어다 놓으면(`messenger-dropzone-overlay`) 첨부 업로드가 실행됩니다. 입력창이 비어 있거나 이력 탐색 중일 때 `ArrowUp`/`ArrowDown` 키로 현재 채널에서 본인이 보낸 이전 메시지를 불러오고 초안으로 복귀할 수 있으며, 이미지 첨부 클릭 시 확대 미리보기(Lightbox)와 다운로드를 제공합니다.
메시지 액션 바(`msg-actions`)는 메시지 본문 바로 아래 행에 인라인 배치되고 **`답글`**(`msg-reply`) 버튼이 맨 첫 번째로 노출되며, 메인 채널과 스레드 화면 모두에서 `답글`을 클릭하면 입력창(`<textarea>`)에 즉시 자동 포커스됩니다.
모바일·PC에서 메시지 본문을 탭/클릭하면 확대된 터치형 액션 옵션(`답글`·`반응`·`수정` 등)이 열리며(링크·버튼·오디오 클릭 및 텍스트 선택 중에는 방해하지 않음), 액션을 선택하면 자동으로 닫힙니다. 메시지 삭제(`msg-delete`)는 오터치·더블터치 방지를 위해 2단계 확인 모달(`msg-delete-confirm-modal`)을 거쳐 실행되며, 본문에 승인 코드(`DEPLOY-XXXXXX`, `MAIL-XXXXXX` 또는 백틱으로 감싼 코드)가 포함된 에이전트·시스템 메시지 아래에는 원클릭 코드 복사(`msg-copy-code-btn`) 바(`msg-approval-code-bar`)가 자동으로 표시됩니다(사람이 보낸 승인 회신 메시지에는 중복 노출하지 않음).
모바일 화면에서는 메시지 본문·사이드바 채널/스레드 목록(`text-[15px] sm:text-sm`)과 입력창(`text-base sm:text-sm`, iOS 자동 확대 방지) 글씨 크기를 키우고, 스레드 새 메시지는 부모 채널 미읽음 대신 사이드바 해당 스레드 행 배지(`thread-unread-badge-*`)에 분리 표시하며, 메인·스레드 헤더 우측의 **`나에게 온 메시지` / `For Me`**(`header-mentions-btn`) 버튼으로 미읽음 멘션 배지(`header-mentions-badge`)와 `@멘션` 인박스를 한 번에 열 수 있습니다.
모바일(`< sm`) 상단 헤더에서는 `워크스페이스` 토글과 채널·스레드 보조 옵션을 **`⋯` 더보기**(`mobile-header-more-btn` / `mobile-header-more-menu`) 메뉴로 접어 뒤로가기·제목·나에게 온 메시지·더보기만 1줄로 깔끔하게 표시합니다.
사이드바 채널·스레드 트리에서는 담당자 배지를 제거해 제목·미읽음 가독성을 높이고, 담당 에이전트 표시는 채팅창 상단 헤더(`chat-header-owner`)로 단일화하며 PC·모바일 공통으로 채널·스레드 보조 옵션을 상단 **`⋯` 더보기** 메뉴에 통합합니다.
스레드별 읽음 커서는 서버 DB(`thread_read_cursors`, `POST /api/portal/messenger/channels/:id/threads/:rootId/read`)에 채널 미읽음과 완전 분리되어 영속 저장되며, 메인·스레드 메시지 목록은 `ResizeObserver`로 이미지·마크다운 확장 시에도 최하단 스크롤을 자동 추종합니다.
모바일 웹·PWA에서는 `popstate` 히스토리 센티넬(`naiaPwaGuard`)로 뒤로가기 버튼/제스처 시 열린 패널 → 스레드 → 채널 목록 순으로 단계 복귀하며, 최상위 루트에서는 2초 내 한 번 더 누를 때만 종료를 허용합니다(`pwa-back-exit-toast`).

## 확인

새 팀 테넌트 온보딩은 `/team/new`에서 팀 이름·슬러그(`www.naia.land/team/{slug}`)·실행 모드(`NAIA Bridge` Track A/B)·프리셋을 선택해 생성하고, 발급된 1회용 페어링 토큰으로 브리지를 연결한 뒤 `/team/{slug}`에서 바로 협업할 수 있습니다(모델 라우팅·커스텀 도메인은 `admin` 전용).
`NAIA Bridge` 페어링(`POST /api/portal/teams/:slug/bridge/pair`)은 1회용 토큰을 검증·소진한 뒤 감지된 로컬 구독 CLI 풀에서 3층(`high`)·2층 개발(`med`)·2층 독립 리뷰(교차 공급사/교차 모델 계열/격리 세션 폴백)를 자동 계산·저장하며 관리자 설정 카드에서 연결 노드와 라우팅 상태를 확인할 수 있습니다.
팀원 초대는 관리자(`owner`/`admin`)가 `POST /api/portal/teams/:slug/invites`로 1회용 링크를 발급하고 수락 후 재사용·만료 시 `410`으로 차단하며, 모든 플랜(Starter/Pro/Team/Enterprise)에 기본 시크릿 경로(`.ssh/`, `keys/`, `personal/data-private/`)·키 패턴 업로드 차단 가드가 적용됩니다.
`NAIA Team` 크레딧 과금(`GET /api/portal/teams/:slug/billing`, `POST .../billing/sync`)은 월 차감(`0 / 5,000 / 10,000 / 30,000 Cr`) 잔액 부족 시 7일 유예(`grace`) 후 데이터 100% 보존 상태로 유료 기능만 일시중지(`soft_frozen`, 초과 멤버 `read_only`)하며 크레딧 재충전 즉시 `active`로 원복합니다.
관리자(`owner`/`admin`)는 `GET/POST /api/portal/teams/:slug/domain(/verify)`로 커스텀 도메인 `CNAME → teams.naia.land` 및 TLS 상태(`active`/`pending_dns`)를 검증할 수 있으며, `POST /api/portal/teams/:slug/bridge/onprem-bundle`로 24시간 팀 서버(온프레미스)용 Docker/systemd 1줄 설치 명령과 1회용 페어링 토큰(DB에 SHA-256 해시만 저장)을 발급할 수 있습니다.

`NAIA Team` 모바일 네이티브 앱(`packages/team-mobile`)은 `NAIA_TEAM_APP_URL`·`NAIA_TEAM_APP_NAME`·`NAIA_TEAM_APP_ID` 환경변수로 커스텀 도메인별 앱 설정을 생성하며 루트 URL(`/`)은 자동으로 `/messages` 첫 화면으로 정규화됩니다. GitHub Actions 워크플로(`.github/workflows/team-mobile-android.yml`)를 `workflow_dispatch`로 실행할 때 `app_url`·`app_name`·`app_id`를 입력하면 Android Debug APK 아티팩트가 빌드되며, 다운로드한 APK를 Android 기기에 설치해 즉시 메신저 화면으로 진입할 수 있습니다.

```sh
node --test scripts/messenger/*.test.mjs
```

시험은 임시 DB와 가짜 HTTP 서버를 씁니다. 실제 운영 서비스에 요청하지 않습니다.
