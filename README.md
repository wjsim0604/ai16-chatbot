# 다중 LLM 챗봇

OpenRouter로 여러 모델과 대화하는 챗봇입니다. FastAPI가 API와 화면을 함께 제공하며, 프론트엔드는 빌드가 필요 없는 HTML/CSS/JavaScript입니다.

## 로컬 실행

Python 3.12 이상이 필요합니다. `.env`에 `OPENROUTER_API_KEY=발급받은키`를 저장한 뒤 실행하세요.

```bash
python3 -m venv .venv
```

```bash
.venv/bin/python -m pip install -r requirements.txt
```

```bash
.venv/bin/python -m uvicorn app:app --reload --port 8000
```

<http://localhost:8000>을 엽니다. `.env`를 바꾸면 서버를 다시 시작해야 합니다.
Windows에서는 `.venv/bin/python` 대신 `.venv\Scripts\python`을 씁니다.

## Vercel 배포

`app.py`를 FastAPI 앱으로 자동 인식하므로 `vercel.json`이나 빌드 설정은 필요 없습니다.

1. 이 폴더를 Vercel 프로젝트로 연결합니다. (Git 저장소 가져오기 또는 `npx vercel`)
2. Settings > Environment Variables에서 Production에 `OPENROUTER_API_KEY`를 등록합니다.
3. Production으로 배포합니다. (`npx vercel --prod`) 환경변수를 나중에 바꿨다면 다시 배포해야 적용됩니다.
4. 시크릿 창에서 Production 도메인이 로그인 없이 열리는지 확인합니다.

`.env`는 `.gitignore`와 `.vercelignore`에 들어 있어 올라가지 않습니다.

## 공개 운영 시 비용

누구나 이 앱으로 키의 한도를 쓸 수 있습니다. **확실한 상한은 OpenRouter 키의 Credit limit뿐입니다.** 앱은 소모 속도만 늦춥니다.

| 제한 | 값 | 위치 |
|---|---|---|
| 호출 가능한 모델 | 저가 모델 10개 | `catalog.py`의 `_DEFAULTS` |
| 최대 출력 토큰 | 기본 2,048 / 최대 4,096 | `app.py` |
| 메시지 길이 | 8,000자 | `app.py` |
| 모델에 보내는 대화 | 최근 24,000자 | `app.py` |
| IP당 요청 | 분당 10회 | `app.py` |

IP 제한은 서버 인스턴스마다 따로 세므로 완전하지 않습니다. 더 엄격하게 막으려면 Vercel Firewall에서 `/api/chat`에 Rate limit 규칙을 추가하세요.

## 동작 방식

- 대화와 모니터링 기록은 서버가 아니라 각 브라우저의 localStorage에 저장됩니다. 기기 간에 공유되지 않고, 브라우저 데이터를 지우면 사라집니다.
- 모델별 지원 옵션은 OpenRouter 모델 API에서 1시간마다 갱신합니다. 미지원 옵션은 화면에서 비활성화되고 서버에서도 보내지 않습니다.
- 조절하지 않은 Temperature, Top-K, Top-P는 보내지 않아 모델 기본값이 쓰입니다.
- 추론 모델이 출력 한도를 추론에 다 쓰지 않도록 추론 강도를 `low`로 요청합니다.

## 개발자 화면 (로컬 전용)

로컬 서버를 켜고 사용자 화면 왼쪽 아래 **개발자 화면**을 누르거나 <http://localhost:8000/dev>를 열면 시스템 프롬프트를 실험할 수 있습니다. 이 버튼은 로컬에서만 보입니다.

- 시스템 프롬프트를 비우면 system 메시지를 보내지 않아 사용자 화면과 똑같이 동작합니다. 입력하면 그 내용만 system 메시지로 한 번 보냅니다.
- 오른쪽에는 서버가 OpenRouter로 실제 보낸 `messages`가 요청별로 나타납니다. API 키는 포함하지 않습니다.
- 프롬프트와 대화는 이 브라우저의 localStorage(`dev:*`)에 저장됩니다. `localhost`와 `127.0.0.1`은 저장 공간이 서로 다릅니다.
- 서버는 이 컴퓨터에서 `localhost`나 `127.0.0.1`로 직접 연 요청만 받고, Vercel, 다른 기기, 프록시를 거친 요청에는 404로 답합니다. 화면 파일(`dev/`)은 `.vercelignore`로 배포에서도 뺍니다.

## 개발자 모드

대화 화면 위쪽 **개발자 모드**를 누르면 오른쪽에 이번 대화의 요청 기록이 열립니다.

| 탭 | 내용 |
|---|---|
| 브라우저 | 브라우저가 `/api/chat`으로 보낸 요청 |
| 모델 요청 | 서버가 OpenRouter로 보낸 요청. API 키는 브라우저로 전달하지 않음 |
| 스트림 | 브라우저가 받은 이벤트와 도착 시각. 요청당 처음 300개 조각까지 |
| 사용량 | 실제 모델, 공급자, 종료 사유, 토큰 수, 비용(USD 크레딧), 시간 |

공개 앱이므로 모든 이용자가 자기 요청에 대해 이 정보를 볼 수 있습니다.

## 모니터링

각 답변 바로 아래에 그 요청의 시간, 토큰 수, 종료 사유가 표시됩니다. 전체 기록은 왼쪽 아래 **모니터링**(`/#monitor`)에서 이 브라우저가 보낸 최근 요청 500건을 봅니다. 대화 내용은 기록하지 않으며, 다른 이용자의 요청은 보이지 않습니다.

| 항목 | 기준 |
|---|---|
| 첫 본문 수신 | 전송부터 첫 답변 글자가 도착할 때까지. 추론만 진행 중인 시간도 포함. Stream을 끄면 답변이 한 번에 오므로 전체 응답 시간과 거의 같음 |
| 전체 응답 | 전송부터 응답이 끝날 때까지 |
| 입력·출력 토큰 | OpenRouter가 보고한 값. 출력에는 추론 토큰이 포함됨. 중지하거나 실패한 요청은 값이 없을 수 있음 |
| 종료 사유 | 정상 종료, 출력 토큰 한도 도달, 콘텐츠 정책, 사용자 중지, 페이지를 벗어남, 오류 |

## 테스트

가짜 OpenRouter 서버를 쓰므로 키와 크레딧을 사용하지 않습니다.

```bash
.venv/bin/python -m pip install -r requirements-dev.txt
```

```bash
.venv/bin/python -m pytest
```
