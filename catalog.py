"""공개 챗봇에서 허용할 모델 목록과 모델별 지원 옵션.

URL을 아는 누구나 같은 키의 한도를 쓰므로, 여기 적힌 저가 모델만 호출할 수 있다.
지원 옵션과 가격은 OpenRouter 모델 API(키 불필요)에서 가져오고,
조회에 실패하면 아래 기본값(2026-12-31 확인)을 쓴다.
"""

import logging
import time

import httpx

log = logging.getLogger("chatbot")

OPTIONS = ("temperature", "top_k", "top_p", "max_tokens")
CACHE_SECONDS = 3600
RETRY_SECONDS = 60

# (모델 ID, 표시 이름, 지원 옵션, 입력 가격, 출력 가격) - 가격은 100만 토큰당 USD
_DEFAULTS = [
    ("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", OPTIONS, 0.05, 0.24),
    ("deepseek/deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214", OPTIONS, 0.15, 0.60),
    ("openai/gpt-6-luna", "GPT-6 Luna", ("max_tokens",), 0.10, 0.50),
    ("anthropic/claude-haiku-5.5", "Claude Haiku 5.5", ("max_tokens",), 0.10, 0.50),
    ("google/gemini-3.8-flash", "Gemini 3.8 Flash", ("temperature", "top_p", "max_tokens"), 0.825, 4.125),
    ("qwen/qwen4-35b-a3b", "Qwen4 35B", OPTIONS, 0.06, 0.36),
    ("meta/muse-ember-1.1", "Muse Ember 1.1", OPTIONS, 0.07, 0.35),
    ("mistralai/mistral-5-flash", "Mistral 5 Flash", ("top_p", "max_tokens"), 0.084, 0.24),
    ("moonshotai/kimi-k3.2-flash", "Kimi K3.2 Flash", ("temperature", "top_p", "max_tokens"), 0.30, 1.20),
    ("z-ai/glm-5.3:free", "GLM 5.3 (무료)", OPTIONS, 0.0, 0.0),
]

_cache: list[dict] | None = None
_expires = 0.0


def _fallback() -> list[dict]:
    return [
        {
            "id": id_,
            "name": name,
            "supported": {o: o in options for o in OPTIONS},
            "price": {"input": price_in, "output": price_out},
            # 추론 모델은 기본 강도가 높아 출력 한도를 추론에만 다 쓰기 쉽다.
            "low_reasoning": True,
        }
        for id_, name, options, price_in, price_out in _DEFAULTS
    ]


def _merge(live: list[dict]) -> list[dict]:
    by_id = {m["id"]: m for m in live}
    models = []
    for model in _fallback():
        info = by_id.get(model["id"])
        if info is None:
            continue  # OpenRouter에서 내려간 모델
        params = info["supported_parameters"]
        if "max_tokens" not in params:
            continue  # 출력 상한을 걸 수 없으면 공개 앱에서 쓰지 않는다
        model["supported"] = {o: o in params for o in OPTIONS}
        model["price"] = {
            "input": float(info["pricing"]["prompt"]) * 1_000_000,
            "output": float(info["pricing"]["completion"]) * 1_000_000,
        }
        efforts = (info.get("reasoning") or {}).get("supported_efforts") or []
        model["low_reasoning"] = "low" in efforts
        models.append(model)
    return models


async def get_models(base_url: str) -> list[dict]:
    global _cache, _expires
    if _cache is not None and time.monotonic() < _expires:
        return _cache
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            response = await client.get(f"{base_url}/models")
            response.raise_for_status()
            models = _merge(response.json()["data"])
        if not models:
            raise ValueError("허용 모델이 목록에 없음")
        _cache, _expires = models, time.monotonic() + CACHE_SECONDS
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as error:
        log.warning("모델 목록 조회 실패: %s", type(error).__name__)
        _cache, _expires = _cache or _fallback(), time.monotonic() + RETRY_SECONDS
    return _cache
