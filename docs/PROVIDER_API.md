# Claude·ChatGPT·Grok API 직접 호출 (`[fork]`, 2026-12-18)

Gemini(`docs/GEMINI.md`)처럼 나머지 세 멤버도 CLI 대신 각 회사 API를 키로 직접 부른다. 지켜야 할 규칙은 `CLAUDE.md`가 기준이며, 이 문서는 설정·배경·되돌리기를 담는다.

## 켜는 법

- `config.json`의 `agents.<id>.auth = "api"` (id: `claude`, `gpt`, `grok`). 멤버별로 따로 켠다. 없으면 예전처럼 CLI(구독 로그인)를 쓴다.
- 이 Mac의 방은 2026-12-24부터 Grok만 CLI 구독 로그인으로 쓴다(`agents.grok`에서 `auth` 제거). Grok CLI 호출에는 Claude·Cursor의 지침·규칙·스킬·훅·MCP를 읽지 않게 하는 환경 변수를 넣는다(`lib/agents.mjs`의 `GROK_NO_COMPAT`). Claude 플러그인 스킬의 이름·설명 목록은 호출 단위로 끄는 방법이 없어 남는다(Grok CLI 1.0.116).
- 키는 `.env`에 둔다: `ANTHROPIC_API_KEY=...`, `OPENAI_API_KEY=...`, `XAI_API_KEY=...`. 요청 헤더로만 보내고 로그·오류 문구에서 지운다.
- 키가 없거나 틀리면 그 턴이 실패할 뿐 CLI·구독 로그인으로 넘어가지 않는다.
- 코드나 `config.json`을 바꾸면 서버 재시작.

예시(모델 이름은 API 이름을 쓴다):

```json
"agents": {
  "claude": { "auth": "api", "model": "claude-sonnet-5-6", "effort": "medium", "boost": { "model": "claude-opus-5-6", "effort": "high" } },
  "gpt":    { "auth": "api", "model": "gpt-6-sol", "effort": "low", "boost": { "model": "gpt-6-astra", "effort": "medium" }, "imageModel": "gpt-image-2.6-flare" },
  "grok":   { "auth": "api", "model": "grok-4.7", "effort": "low", "boost": { "effort": "high" }, "imageModel": "grok-imagine-image-2.0" }
}
```

## 요청 방식 (`lib/provider-api.mjs`, 외부 패키지 없음)

| 멤버 | 대화 | 그림 |
|---|---|---|
| Claude | `POST https://api.anthropic.com/v1/messages`, `anthropic-version: 2026-10-21`, effort는 `output_config.effort` | 없음(멤버 정의상 그림 안 그림) |
| ChatGPT | `POST https://api.openai.com/v1/responses`, `store: false`, `reasoning.effort` | `/v1/images/generations`, 참고 시트가 있으면 `/v1/images/edits`(data URL) |
| Grok | `POST https://api.grok.com/v1/responses`, `store: false`, `reasoning.effort` | 같은 경로, `response_format: "b64_json"`, 참고 시트는 `image.url`(data URL) |

- **OpenAI·xAI의 `store: false`는 코드에 고정돼 있고 빼면 안 된다.** 두 Responses API는 기본값이 서버 보관(xAI 30일)이라, 빼면 방 대화와 방장 사진이 남는다. 테스트(`test/provider-api.test.mjs`)가 빠지면 실패한다.
- Claude 브리프에는 `cache_control`(5분 캐시)을 붙인다. 5분 안에 같은 브리프로 다시 부르면 그 부분이 캐시 읽기 단가로 계산된다. 처음 쓸 때(5분 넘게 쉰 뒤 포함)는 입력 단가의 1.25배이고, 로그의 `cached=`로 확인한다.
- ChatGPT 브리프는 `instructions` 대신 맨 앞 `developer` 메시지로 보내고 그 끝에만 캐시 지점을 둔다(`prompt_cache_options.mode: "explicit"`). GPT-6.2 이상은 `instructions`를 캐시하지 않고, 기본 방식은 매 턴 바뀌는 대화까지 캐시 쓰기 단가(1.25배)로 계산하기 때문이다. 캐시는 30분 이상 유지된다. GPT-5.6보다 오래된 모델은 이 방식을 지원하지 않을 수 있다(미확인).
- 진심모드 턴은 브리프에 그때그때 다른 이유가 들어가 다시 쓰이지 않으므로 Claude·ChatGPT 모두 캐시 지점을 두지 않는다.
- Grok은 자동 캐시에 `prompt_cache_key`(고정값 `room-brief`)를 붙여 같은 캐시 서버로 보낸다. xAI 공식 권장이지만 매번 적중하지는 않는다(2026-12-18 방 크기 턴 시험: 키가 있으면 5번 중 2번, 없으면 1번).
- Gemini(Vertex)는 자동 캐시만 있고 4,096토큰 이상 겹쳐야 한다. 브리프가 약 3,600토큰이라 해당되지 않고, 2026-12-18에 9,500토큰으로 늘려 시험해도 적중하지 않았다. Gemini 4는 수동 캐시를 지원하지 않는다.
- 방 브리프는 system(`system`/`instructions`), 턴은 user 메시지. 사진은 요청에 inline(base64)으로 넣는다. 도구는 `webSearch: true`일 때 각 회사 웹 검색만 켠다(Claude `web_search_20260318` 최대 3회, OpenAI·xAI `web_search`). 로컬 파일·명령 도구는 없다.
- Claude 별칭: `sonnet`·`opus`·`haiku`·`fable`은 각각 `claude-sonnet-5-6`·`claude-opus-5-6`·`claude-haiku-5-5`·`claude-fable-5-2`로 바꿔 보낸다. effort를 비우면 모델 기본값(Opus·Sonnet 5.6은 둘 다 medium).
- Claude 거절 대비: Opus·Sonnet 5.6과 5.5, Fable 등은 `fallbacks: "default"`(베타 `server-side-fallback-2026-07-01`)를 보내, 안전 분류기가 거절하면 API가 같은 호출 안에서 다른 모델로 다시 돌린다(5.6은 `general_harms`·`reasoning_extraction` 거절은 다시 돌리지 않는다). Haiku 5.5는 지원하지 않아 보내지 않는다.
- max_tokens는 16,000(스트리밍 없이 한 번에 받는 상한).
- Grok은 API 모드에서 사진을 inline으로 받으므로 `seePhotos` 없이도 사진을 본다(CLI의 read_file 위험이 없다). 그림 참고 시트도 data URL로 보내므로 `imageEdit` 설정과 무관하다. CLI 모드에서는 두 설정을 계속 꺼 둔다.
- ChatGPT `imageModel`이 CLI 때 값(`gpt-6-luna`처럼 이름에 image가 없는 모델)이면 API 모드에서는 `gpt-image-2.6-flare`를 쓴다.
- 사진 설명(못 보는 멤버용)은 Claude가 API 모드면 Claude API, 아니면 ChatGPT API, 둘 다 아니면 예전 CLI 순서. 앞의 것이 실패하면 다음으로 넘어간다(의도한 동작): Claude API → ChatGPT API → Claude CLI → Codex CLI. API는 그 멤버가 API 모드일 때만, CLI는 API 모드가 아닐 때만 쓴다. 그래서 Claude가 실패하면 사진이 OpenAI로도 가고 그쪽 비용이나 사용량이 든다.
- 로그: `data/logs/<id>.log` 턴 줄에 `tokens in= cached= out= think= tool=`. xAI는 호출 비용을 알려 주므로 `cost=$` 도 붙는다.

## 지난 대화 검색과 PDF (`[fork]`)

- `"history_search": "낱말"`: 서버가 방 기록에서 낱말이 모두 들어간 메시지를 찾아(`lib/history-search.mjs`) 최근 8개를 앞뒤 한 메시지씩과 함께 붙이고 한 번 더 묻는다. 턴에 이미 보이는 최근 대화(`historyForPrompt`)와 시스템 메시지는 뺀다.
- `"open": "파일.pdf"`: PDF를 요청에 inline으로 넣어 각 회사 API가 직접 읽는다(외부 패키지 없음). 50쪽·10MB까지(`lib/pdf.mjs`), 암호가 걸렸거나 쪽수를 셀 수 없으면 거절한다. 쪽 범위만 골라 보내는 기능은 없다. CLI 모드 멤버는 못 읽는다.
- 멤버는 PDF를 만들거나 고치거나 지울 수 없다.
- 방장은 채팅창 첨부(버튼·끌어놓기)로 PDF·DOCX·XLSX·PPTX를 10MB까지 올린다. `workspace/files/`에 원래 이름으로 저장되고, 열 수 없는 파일(암호·손상·50쪽 넘는 PDF)은 올릴 때 거절한다. 올려도 멤버가 자동으로 읽지 않고, 부탁받은 멤버가 `open`으로 읽는다. `workspace/`에 직접 넣어도 된다.
- DOCX·XLSX·PPTX는 서버가 글자와 표만 뽑아(`lib/office.mjs`) 네 멤버에게 똑같이 준다(6만 자까지, CLI 모드는 기존 글 파일 한도). 머리글·각주·메모·SmartArt 글자도 들어간다. 그림·차트는 못 본다. 방 서버가 한 스레드라 압축 해제 100MB, 글자 20만 자에서 멈추며, 이 상한을 빼면 작은 파일로 방이 멈출 수 있다. 그게 필요하면 PDF로 저장해 올린다. 멤버는 고치거나 지울 수 없다.
- 파일을 그대로 보내지 않는 이유(2026-12-18 작은 시험 파일을 inline으로 보낸 결과): Claude는 세 형식 모두 400 거절(PDF만 받음), ChatGPT는 Word 표 누락, Gemini(Vertex)는 Word 표와 슬라이드 메모 누락, Grok은 PPTX 내용을 답하지 못함. XLSX는 ChatGPT·Grok·Gemini가 모두 읽음.

## 사용량 칸 (`lib/api-usage.mjs`)

- API 모드 멤버는 구독 한도 조회(`claude /usage`, codex rate limit)를 건너뛴다. Grok만 예외로 주간 한도를 읽는다(아래).
- Claude·ChatGPT: AI Burger Clock DB(`burgerClockDb`, 기본 `~/Library/Application Support/AIBurgerClock/burgerclock.db`)의 `ApiCreditCache.v1.Claude`·`ApiCreditCache.v1.OpenAI`를 읽기 전용으로 읽어 잔액과 가장 빠른 만료일을 보여 준다. 모든 크레딧 묶음에 처음 금액이 있으면 막대 하나(사용 비율)를, 없으면 잔액 줄만 보여 준다. 3시간보다 오래된 값·기록 없음은 오류로 표시한다. 버거클락에서 해당 API 크레딧 조회가 켜져 있어야 한다.
- Grok: 버거클락에 xAI 크레딧 화면이 없어서, 방이 xAI가 알려 준 호출 비용(`usage.cost_in_usd_ticks`)을 `data/api-spend.jsonl`에 쌓아 "오늘 · 30일" 지출을 보여 준다(32일 지난 줄은 지움). 방 밖에서 쓴 xAI 지출은 포함되지 않는다.
  막대는 SuperGrok 주간 한도다. Grok CLI 로그인으로 `_x.ai/billing`을 조회하며(모델 호출 없음) 같은 계정의 다른 Grok 사용량도 포함된다. Grok API는 구독 주간 한도와 별개로 항상 별도 과금이다(https://docs.grok.com/build/agents-window/models-and-pricing, 2026-12-24 사용자 확인). 조회가 실패하면 막대 없이 지출 줄에 "주간 한도 조회 실패"를 붙인다.

## 단가 (2026-12-18 공식 문서, 100만 토큰당 USD)

- Claude: `claude-sonnet-5-6` $2 / $10, `claude-opus-5-6` $4 / $20, `claude-haiku-5-5` $0.10 / $0.50. 캐시 읽기는 Opus·Sonnet 5.6에서 입력 단가의 5%.
- xAI: `grok-4.7` $2 / $6(20만 토큰 이하). 그림 `grok-imagine-image-2.0` 장당 $0.04.
- OpenAI: 모델별 단가는 OpenAI 가격 페이지 기준(이 문서에 적지 않음, 미확인).

## 되돌리기

- 멤버의 `auth`를 지우고, 모델 이름을 CLI 이름으로 돌린다(Claude는 `sonnet`/`opus`가 그대로 통한다. ChatGPT `imageModel`은 CLI 모델 `gpt-6-luna`). 서버 재시작.

## 수정 위치 (`[fork]`)

새 파일 `lib/provider-api.mjs`, `lib/api-usage.mjs`, `lib/history-search.mjs`, `lib/pdf.mjs`, `lib/office.mjs`, `test/office.test.mjs`, `test/provider-api.test.mjs`, `test/history-pdf.test.mjs`, 이 문서. 지난 대화 검색·PDF는 `server.mjs`(`runTurn`, `ask`, 문구), `lib/agents.mjs`(`canReadPdf`), `lib/gemini-api.mjs`(PDF 형식), `lib/store.mjs`(`isPdf`), `lib/prompt.mjs`, `dev-bridge/mcp-server.mjs`(`workspace_read`), `lib/prompts/*`, `public/app.js`·`public/i18n.js`(`viewer.pdf`)도 고쳤다. 원작자 파일은 `lib/agents.mjs`(import, available, canSee, apiMode·apiKey, chat 앞부분, describeImage, image 앞부분), `lib/usage.mjs`(overrides), `server.mjs`(UsageMonitor overrides), `public/app.js`(막대 없는 확인 완료 카드에 "불러오는 중" 안 띄움). `lib/gemini-api.mjs`는 공용 함수 export와 로그의 `end_turn`·`cost=`, `lib/burger-credits.mjs`는 `readCacheValue`·날짜 함수 export. upstream 병합 때 확인한다.
