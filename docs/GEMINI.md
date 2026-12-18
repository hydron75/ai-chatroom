# Gemini 연동 상세 (`[fork]`)

`CLAUDE.md`의 "Gemini 규칙"에서 옮긴 상세·이력이다. 지켜야 할 규칙은 `CLAUDE.md`와 `AGENTS.md`가 기준이며, 이 문서는 배경과 절차를 담는다.

## Gemini API 직접 호출 (2026-11-22 변경)

11-16의 "agy를 API 키로 감싸는 방식"을 이 방식이 대체했다. 이유: agy가 턴마다 붙이는 자체 프롬프트(약 8,700토큰) 제거, agy 의존 제거.
(처음 agy를 구독 로그인으로 쓰지 않게 한 이유: Antigravity FAQ가 `agy -p`를 서드파티 앱에 감싸 일반 요금제로 쓰는 것을 미지원으로 명시하고, 위반 시 계정 정지 사례가 있음.)

- `config.json`의 `agents.gemini.auth = "api"`이면 `lib/gemini-api.mjs`가 Gemini API의 Interactions API(`POST /v1beta/interactions`, Google 권장 방식)를 내장 `fetch`로 직접 부른다. 예전 `generateContent`도 지원되지만 Google이 legacy로 분류한다. agy는 쓰지 않는다. 외부 패키지 없음.
- 현재 값: `model: "gemini-helium"`, `effort: "medium"`, `boost: { model: "gemini-4-neon", effort: "high" }`, `imageModel: "gemini-nano-banana-3"`(2026-12-19, Vertex). PDF는 Vertex에 `documentMetadata.contentLayers: ["PAGE_IMAGE","PAGE_TEXT"]`로 보낸다(Helium 기본값은 이미지만 읽어 작은 글씨를 틀림). 별칭(`-latest`)은 쓰지 않고 고정 이름만 쓴다.
- **`store: false`는 코드에 고정돼 있고 빼면 안 된다.** Interactions API는 기본값이 서버 저장(`store=true`, 유료 등급 55일 보관)이라, 빼면 방 대화와 방장이 올린 사진이 Google 쪽에 남는다. `store:false`이면 아무것도 저장되지 않고 상호작용 ID도 오지 않는다.
- 추론 수준: effort가 `generation_config.thinking_level`로 간다(low/medium/high, hydrogen·neon은 xhigh). `gemini-3.8-flash`와 gemini-4 계열은 minimal 불가. 모델 ID 목록은 `GET /v1beta/models`(키 필요)로 확인한다. agy의 `-medium` 같은 접미사는 API 이름이 아니다.
- 키는 `.env`의 `GEMINI_API_KEY=...`. 요청 헤더(`x-goog-api-key`)로만 보내고 로그·오류 문구·커밋에 남기지 않는다(오류 문구에서 키 값을 지운다).
- 키가 없거나 틀리면 호출이 실패할 뿐 agy·구독 로그인으로 넘어가지 않는다. 이 성질을 깨는 수정은 하지 않는다.
- 기능: 대화 턴은 방 브리프를 `system_instruction`, 턴을 `input`으로 보낸다(응답은 다른 멤버와 같이 JSON 파싱). 사진은 요청에 inline으로 포함한다. 그림은 이미지 모델 호출 결과를 `data/cwd/gemini/img-*/out.jpg`로 저장한다. 웹 검색은 `webSearch: true`일 때만 `tools: [{type: "google_search"}]`를 켠다. agy용 프롬프트 26,000자 제한은 이 모드에서 풀려 다른 멤버와 같은 120,000자다.
- 사용량 탭의 Gemini 조회는 agy `/usage`를 건너뛴다. Vertex 모드이면 대신 AI Burger Clock DB의 Google 크레딧 캐시에서 Welcome credit(Vertex 체험) 잔액만 읽기 전용으로 보여 준다(2026-12-18, `lib/burger-credits.mjs`, 3시간보다 오래된 값은 오류 표시). 그 밖에 `data/logs/gemini.log`의 턴 줄에 `tokens in= cached= out= think= tool=`(cached는 in 중 캐시 단가로 처리된 몫, tool은 검색 등 도구 토큰. 완료되지 않은 응답이면 `status=`도 붙는다)이 남는다. 요금은 Google AI Studio·Cloud Billing에서 확인한다.
- 단가(2026-11-22 공식 가격 페이지, 100만 토큰당 USD): `gemini-3.8-flash` 입력 $0.75 / 출력(추론 포함) $3.75는 2026-12-31까지이고 2027-01-01부터 $1.50 / $7.50. `gemini-4-hydrogen` $1.50 / $7.50. `gemini-4-neon` $3.00 / $15.00(무료 등급 없음). `gemini-nano-banana-2.1` 입력 $1.50, 텍스트·추론 출력 $7.50, 이미지 출력 $30(1K 약 $0.034, 2K $0.050, 4K $0.113). Google 검색 연동은 월 5,000건 무료, 이후 1,000건당 $14.
- 되돌리기: `auth`를 `"apikey"`(agy + 키, 전용 HOME `data/agy-home`)나 지우기(agy 구독 로그인)로 바꾸고, **모델 이름도 agy 이름으로** 돌린다(예: `gemini-3.8-flash-medium`, boost `gemini-4-hydrogen-high`; 목록은 `agy models`). `imageModel`은 지운다(agy는 `imageModel || model`을 쓴다). 서버 재시작 필요.
- `node setup.mjs --check`의 Gemini 줄은 agy 로그인 기준이라 이 모드와 무관하다.
- 수정 위치(`[fork]` 주석): 새 파일 `lib/gemini-api.mjs`. 원작자 파일은 `lib/agents.mjs`(import, available, maxPromptChars, geminiApiMode, chat·image의 gemini 분기, 반환값 usage, 그리고 11-16의 agyEnv·agyHome·readEnvKey), `lib/usage.mjs`(skipGemini, geminiCredits), `server.mjs`(UsageMonitor 옵션, 턴 로그의 토큰 수). 새 파일 `lib/burger-credits.mjs`. upstream 병합 때 이 부분을 확인한다.

## Gemini 대화를 Vertex AI로 (2026-12-05)

- 목적: 대화 턴 요금을 AI Studio 키(Developer Program 월 크레딧) 대신 GCP 프로젝트(ID는 Mac `config.json`의 `agents.gemini.vertex`에만 둠)의 무료 체험 크레딧으로 낸다. **결제 계정을 유료로 업그레이드하면 이 크레딧을 Vertex Gemini에 못 쓰게 되므로 업그레이드하지 않는다.**
- `config.json`의 `agents.gemini`에 `vertex: { project, location: "global", gcloud: "/opt/homebrew/bin/gcloud" }`가 있으면(그리고 `auth: "api"`) 대화 턴만 Vertex `generateContent`(global 엔드포인트)로 보낸다. Vertex Interactions API는 실험 단계이고 모델 지원이 일부라 쓰지 않는다. generateContent는 요청을 저장하지 않는다.
- 인증은 ADC 토큰(`gcloud auth application-default print-access-token`)을 `Authorization` 헤더로만 보내고 45분 캐시한다. 토큰을 못 얻으면 실패할 뿐 키 경로로 넘어가지 않는다.
- 리전은 반드시 `global`(us-central1은 2026-12-05 테스트에서 전부 404). 모델은 Vertex에서 200이 확인된 이름만 쓴다: gemini-helium, gemini-4-argon·carbon·hydrogen·neon, gemini-3.8/3.7/3.5-flash, 3.5-flash-lite, 3.1-pro-preview, 3.1-flash-lite, 3-flash-preview.
- 그림(`imageModel`)도 `vertex`가 있으면 Vertex `generateContent`(같은 ADC 토큰, `responseModalities: [TEXT, IMAGE]`)로 보낸다(2026-12-18). `gemini-nano-banana-3`이 global에서 200·이미지 반환 확인. `vertex`가 없을 때만 `.env`의 `GEMINI_API_KEY`(AI Studio) 경로를 쓰고, 토큰이 없으면 키 경로로 넘어가지 않는다. 테스트: `test/gemini-vertex-image.test.mjs`.
- 2026-12-05부터 `agents.gemini.imageGen: false`로 Gemini의 그림 생성을 껐다(그림은 GPT가 Codex CLI로, `gpt-6-luna`). 멤버별 끄기는 `server.mjs`(멤버 상태, 이미지 액션)와 `lib/prompt.mjs`(브리프)의 `[fork]` 줄. Gemini는 그림 요청을 받으면 SVG로 그린다. 다시 켜려면 이 항목을 지우고 서버 재시작. 2026-12-18에 Vertex 그림 경로(`gemini-nano-banana-3`)를 만들고 `imageGen: true`로 다시 켰다.
- 되돌리기: `vertex` 항목을 지우고 서버 재시작. 테스트: `test/gemini-vertex.test.mjs`.
