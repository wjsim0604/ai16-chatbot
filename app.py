import json
import logging
import os
import re
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Annotated, AsyncIterator, Literal

import httpx
from dotenv import load_dotenv
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints

from catalog import get_models

ROOT = Path(__file__).parent
log = logging.getLogger("chatbot")

# 로컬에서만 .env를 읽는다. Vercel에서는 프로젝트 환경변수가 이미 들어 있다.
if not os.getenv("OPENROUTER_API_KEY"):
    load_dotenv(ROOT / ".env")

BASE_URL = os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")

# 공개 앱이므로 요청 한 번이 쓸 수 있는 비용을 서버에서 제한한다.
MAX_OUTPUT_TOKENS = 4096
DEFAULT_OUTPUT_TOKENS = 2048
MAX_INPUT_CHARS = 8_000
MAX_CONTEXT_CHARS = 24_000
MAX_SYSTEM_CHARS = 16_000
REQUESTS_PER_MINUTE = 10

# 개발자 화면(/dev)에서 고를 수 있는 모델
DEV_MODELS = ("deepseek/deepseek-v4.1-flash-1214", "mistralai/mistral-5-flash")

TIMEOUT = httpx.Timeout(connect=10, read=240, write=30, pool=10)

app = FastAPI(title="Multi LLM Chatbot", docs_url=None, redoc_url=None, openapi_url=None)


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: Annotated[str, StringConstraints(min_length=1, max_length=100_000)]


class ChatRequest(BaseModel):
    model: str
    messages: Annotated[list[Message], Field(min_length=1, max_length=200)]
    stream: bool = True
    temperature: Annotated[float, Field(ge=0, le=2)] | None = None
    top_k: Annotated[int, Field(ge=1, le=100)] | None = None
    top_p: Annotated[float, Field(gt=0, le=1)] | None = None
    max_tokens: Annotated[int, Field(ge=1, le=MAX_OUTPUT_TOKENS)] = DEFAULT_OUTPUT_TOKENS


class DevChatRequest(ChatRequest):
    system: Annotated[str, StringConstraints(max_length=MAX_SYSTEM_CHARS)] = ""


# --- 요청 제한 ---------------------------------------------------------------
# 인스턴스 메모리 기준이라 Vercel이 인스턴스를 늘리면 느슨해진다.
# 확실한 상한은 OpenRouter 키의 Credit limit이다.
_hits: dict[str, deque[float]] = defaultdict(deque)


def check_rate(request: Request) -> None:
    ip = request.client.host if request.client else "unknown"
    if os.getenv("VERCEL"):  # Vercel이 덮어쓰는 헤더라 이때만 믿을 수 있다
        ip = request.headers.get("x-forwarded-for", ip).split(",")[0].strip()
    now = time.monotonic()
    if len(_hits) > 5_000:
        for key in [k for k, v in _hits.items() if now - v[-1] > 60]:
            del _hits[key]
    hits = _hits[ip]
    while hits and now - hits[0] > 60:
        hits.popleft()
    if len(hits) >= REQUESTS_PER_MINUTE:
        raise HTTPException(429, "요청이 너무 잦습니다. 1분 뒤에 다시 시도해 주세요.")
    hits.append(now)


# --- OpenRouter --------------------------------------------------------------
ERRORS = {
    400: "모델이 요청을 처리하지 못했습니다. 옵션을 초기화하거나 다른 모델을 선택해 주세요.",
    401: "서버의 OpenRouter API 키가 올바르지 않습니다.",
    402: "OpenRouter 크레딧 한도를 모두 썼습니다.",
    403: "이 요청은 허용되지 않았습니다. 키 한도나 모델의 콘텐츠 정책을 확인해 주세요.",
    404: "지금 이 모델과 옵션을 처리할 수 있는 공급자가 없습니다. 다른 모델을 선택해 주세요.",
    408: "모델 응답 시간이 초과됐습니다. 다시 시도해 주세요.",
    413: "대화가 너무 깁니다. 새 대화를 시작해 주세요.",
    429: "모델 이용량이 많습니다. 잠시 뒤 다시 시도하거나 다른 모델을 선택해 주세요.",
    503: "지금 이 모델과 옵션을 처리할 수 있는 공급자가 없습니다. 다른 모델을 선택해 주세요.",
    504: "모델 응답 시간이 초과됐습니다. 다시 시도해 주세요.",
}
DEFAULT_ERROR = "모델 서버에 문제가 생겼습니다. 다시 시도하거나 다른 모델을 선택해 주세요."


class UpstreamError(Exception):
    def __init__(self, code: object, reason: object = "") -> None:
        self.code = code if isinstance(code, int) and 400 <= code <= 599 else 502
        self.message = ERRORS.get(self.code, DEFAULT_ERROR)
        # 원인은 서버 로그에만 남긴다. 혹시 섞인 키는 가린다.
        self.reason = re.sub(r"sk-[\w-]+", "sk-***", " ".join(str(reason or "").split()))[:500]
        super().__init__(self.message)


def fail(error: Exception, model: str) -> UpstreamError:
    """원문에는 계정 정보가 섞일 수 있어 사용자에게는 안내문만 보여 준다."""
    if not isinstance(error, UpstreamError):
        error = UpstreamError(504 if isinstance(error, httpx.TimeoutException) else 502, type(error).__name__)
    log.warning("OpenRouter 오류 %s (%s): %s", error.code, model, error.reason or "이유 없음")
    return error


def check_body(data: object) -> dict:
    if not isinstance(data, dict):
        raise UpstreamError(502)
    if data.get("error"):
        detail = data["error"]
        if not isinstance(detail, dict):
            raise UpstreamError(502, detail)
        raise UpstreamError(detail.get("code"), detail.get("message"))
    return data


def read_usage(data: dict) -> dict | None:
    """화면에 표시할 사용량. 출력에는 추론 토큰이 포함된다."""
    usage = data.get("usage")
    if not isinstance(usage, dict):
        return None
    return {
        "input": usage.get("prompt_tokens"),
        "output": usage.get("completion_tokens"),
        "total": usage.get("total_tokens"),
        "cost": usage.get("cost"),
        "cached": (usage.get("prompt_tokens_details") or {}).get("cached_tokens"),
        "reasoning": (usage.get("completion_tokens_details") or {}).get("reasoning_tokens"),
    }


async def read_reason(response: httpx.Response) -> object:
    try:
        return json.loads(await response.aread())["error"]["message"]
    except (httpx.HTTPError, ValueError, LookupError, TypeError):
        return ""


def trim(messages: list[Message]) -> tuple[list[dict], bool]:
    """최근 메시지부터 예산 안에 들어오는 만큼만 보낸다. 마지막 질문은 항상 포함한다."""
    kept: list[Message] = []
    used = 0
    for message in reversed(messages):
        used += len(message.content)
        if kept and used > MAX_CONTEXT_CHARS:
            break
        kept.append(message)
    kept.reverse()
    while kept[0].role != "user":
        kept.pop(0)
    return [m.model_dump() for m in kept], len(kept) < len(messages)


def build_payload(body: ChatRequest, model: dict) -> tuple[dict, bool]:
    messages, trimmed = trim(body.messages)
    payload: dict = {
        "model": model["id"],
        "messages": messages,
        "stream": body.stream,
    }
    for option, supported in model["supported"].items():
        value = getattr(body, option)
        if supported and value is not None:
            payload[option] = value
    if payload.keys() & {"temperature", "top_k", "top_p"}:
        # 조절한 옵션을 조용히 무시하는 공급자로 보내지 않는다.
        payload["provider"] = {"require_parameters": True}
    if model["low_reasoning"]:
        payload["reasoning"] = {"effort": "low"}
    return payload, trimmed


def describe(payload: dict) -> dict:
    """개발자 모드에 보여 줄 모델 요청. 본문은 브라우저에 이미 있어 개수만 알린다."""
    return {k: v for k, v in payload.items() if k != "messages"} | {"message_count": len(payload["messages"])}


async def read_events(response: httpx.Response) -> AsyncIterator[dict]:
    """SSE의 data 줄을 JSON으로 읽는다.

    aiter_lines()는 본문 속 U+2028 같은 문자에서도 줄을 나눠 JSON을 깨뜨리므로 쓰지 않는다.
    """
    buffer = b""
    async for chunk in response.aiter_bytes():
        buffer += chunk
        *lines, buffer = buffer.split(b"\n")
        for line in lines:
            if not line.startswith(b"data:"):
                continue  # 빈 줄과 ": OPENROUTER PROCESSING" 주석
            data = line[5:].strip()
            if data == b"[DONE]":
                return
            yield json.loads(data)


def sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


async def relay(
    client: httpx.AsyncClient, response: httpx.Response, model: str, sent: dict, trimmed: bool
) -> AsyncIterator[str]:
    finish = usage = None
    source: dict = {}
    try:
        yield sse({"type": "request", "sent": sent})
        async for event in read_events(response):
            if isinstance(event, dict):
                usage = read_usage(event) or usage
                source |= {k: event[k] for k in ("model", "provider") if event.get(k)}
            for choice in check_body(event).get("choices") or []:
                text = (choice.get("delta") or {}).get("content")
                if text:
                    yield sse({"type": "delta", "text": text})
                finish = choice.get("finish_reason") or finish
        if finish is None or finish == "error":
            raise UpstreamError(502)
        yield sse({"type": "done", "finish_reason": finish, "trimmed": trimmed, "usage": usage, **source})
    except (UpstreamError, httpx.HTTPError, ValueError, AttributeError) as error:
        yield sse({"type": "error", "message": fail(error, model).message, "usage": usage, **source})
    finally:
        # 브라우저가 중단하면 여기서 연결을 끊어 생성을 멈춘다.
        await response.aclose()
        await client.aclose()


# --- API ---------------------------------------------------------------------
@app.get("/api/models")
async def models() -> dict:
    keys = ("id", "name", "supported", "price")
    return {
        "models": [{k: m[k] for k in keys} for m in await get_models(BASE_URL)],
        "limits": {
            "max_tokens": MAX_OUTPUT_TOKENS,
            "default_max_tokens": DEFAULT_OUTPUT_TOKENS,
            "input_chars": MAX_INPUT_CHARS,
        },
    }


@app.post("/api/chat")
async def chat(body: ChatRequest, request: Request):
    return await respond(body, request)


async def respond(body: ChatRequest, request: Request, *, system: str = "", reveal: bool = False):
    """모델에 요청하고 답을 돌려준다. reveal이면 실제로 보낸 messages도 함께 알려 준다."""
    model = next((m for m in await get_models(BASE_URL) if m["id"] == body.model), None)
    if model is None:
        raise HTTPException(400, "사용할 수 없는 모델입니다. 다른 모델을 선택해 주세요.")
    last = body.messages[-1]
    if last.role != "user" or not last.content.strip():
        raise HTTPException(400, "보낼 메시지를 입력해 주세요.")
    if len(last.content) > MAX_INPUT_CHARS:
        raise HTTPException(400, f"메시지는 {MAX_INPUT_CHARS:,}자까지 보낼 수 있습니다.")
    key = os.getenv("OPENROUTER_API_KEY", "").strip()
    if not key:
        raise HTTPException(500, "서버에 OPENROUTER_API_KEY가 설정되지 않았습니다.")
    check_rate(request)

    payload, trimmed = build_payload(body, model)
    if system.strip():
        payload["messages"].insert(0, {"role": "system", "content": system})
    sent = payload if reveal else describe(payload)
    client = httpx.AsyncClient(timeout=TIMEOUT)
    streaming = False
    try:
        response = await client.send(
            client.build_request(
                "POST",
                f"{BASE_URL}/chat/completions",
                json=payload,
                headers={"Authorization": f"Bearer {key}"},
            ),
            stream=body.stream,
        )
        if response.status_code != 200:
            raise UpstreamError(response.status_code, await read_reason(response))
        if body.stream:
            streaming = True
            return StreamingResponse(
                relay(client, response, model["id"], sent, trimmed),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
            )
        data = check_body(response.json())
        choice = data["choices"][0]
        if choice.get("finish_reason") == "error":
            raise UpstreamError(502)
        return {
            "text": choice["message"].get("content") or "",
            "finish_reason": choice.get("finish_reason"),
            "trimmed": trimmed,
            "usage": read_usage(data),
            "model": data.get("model"),
            "provider": data.get("provider"),
            "sent": sent,
        }
    except (UpstreamError, httpx.HTTPError, ValueError, LookupError, TypeError, AttributeError) as error:
        failure = fail(error, model["id"])
        return JSONResponse({"detail": failure.message, "sent": sent}, status_code=failure.code)
    finally:
        if not streaming:
            await client.aclose()


# --- 화면 --------------------------------------------------------------------
def page(path: Path) -> FileResponse:
    return FileResponse(
        path,
        headers={
            "Cache-Control": "no-cache",
            "Content-Security-Policy": (
                "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            ),
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        },
    )


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return page(ROOT / "templates" / "index.html")


# --- 개발자 화면 (로컬 전용) ---------------------------------------------------
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
PROXY_HEADERS = ("x-forwarded-for", "x-forwarded-host", "forwarded", "x-vercel-id")


def local_only(request: Request) -> None:
    """이 컴퓨터에서 직접 연 요청만 허용하고, 나머지에는 없는 주소처럼 답한다.

    Host까지 보는 이유는 다른 사이트가 자기 도메인을 127.0.0.1로 돌려 접근하는 것을 막기 위해서다.
    """
    local = (
        not os.getenv("VERCEL")
        and request.client is not None
        and request.client.host in LOCAL_HOSTS
        and request.url.hostname in LOCAL_HOSTS
        and not any(name in request.headers for name in PROXY_HEADERS)
    )
    if not local:
        raise HTTPException(404)


dev = APIRouter(dependencies=[Depends(local_only)])


@dev.get("/dev")
async def dev_page() -> FileResponse:
    return page(ROOT / "dev" / "index.html")


@dev.get("/dev/{name}")
async def dev_asset(name: Literal["dev.js", "dev.css"]) -> FileResponse:
    return page(ROOT / "dev" / name)


@dev.get("/api/dev/models")
async def dev_models() -> dict:
    available = {m["id"]: m["name"] for m in await get_models(BASE_URL)}
    return {
        "models": [{"id": id_, "name": available[id_]} for id_ in DEV_MODELS if id_ in available],
        "limits": {"input_chars": MAX_INPUT_CHARS, "system_chars": MAX_SYSTEM_CHARS},
    }


@dev.post("/api/dev/chat")
async def dev_chat(body: DevChatRequest, request: Request):
    if body.model not in DEV_MODELS:
        raise HTTPException(400, "개발자 화면에서 사용할 수 없는 모델입니다.")
    return await respond(body, request, system=body.system, reveal=True)


app.include_router(dev)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
