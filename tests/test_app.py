"""실제 OpenRouter와 .env를 쓰지 않는다. 가짜 서버가 로컬에서 응답한다."""

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

os.environ["OPENROUTER_API_KEY"] = "test-key"
sys.path.insert(0, str(Path(__file__).parents[1]))

import pytest
from fastapi.testclient import TestClient

import app as server
import catalog

ALL = "deepseek/deepseek-v4.1-flash"
LIMITED = "openai/gpt-6-luna"
USAGE = {"prompt_tokens": 12, "completion_tokens": 30, "total_tokens": 42, "cost": 0.00004, "completion_tokens_details": {"reasoning_tokens": 20}}
TOKENS = {"input": 12, "output": 30, "total": 42, "cost": 0.00004, "cached": None, "reasoning": 20}


class Fake(BaseHTTPRequestHandler):
    status, body, seen = 200, b"", []

    def log_message(self, *args):
        pass

    def reply(self, status, body):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply(500, b"")  # 모델 조회 실패 -> 내장 목록 사용

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Fake.seen.append((self.headers["Authorization"], payload))
        self.reply(Fake.status, Fake.body)


@pytest.fixture(scope="session")
def fake_url():
    fake = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{fake.server_port}"
    fake.shutdown()
    fake.server_close()


@pytest.fixture
def client(fake_url, monkeypatch):
    monkeypatch.setattr(server, "BASE_URL", fake_url)
    monkeypatch.setattr(catalog, "_cache", None)
    server._hits.clear()
    Fake.status, Fake.body, Fake.seen = 200, b"", []
    return TestClient(server.app)


def ask(client, **extra):
    body = {"model": ALL, "messages": [{"role": "user", "content": "안녕"}], **extra}
    return client.post("/api/chat", json=body)


def stream_body(*events, done=True):
    lines = [": OPENROUTER PROCESSING\n\n"]
    lines += [f"data: {json.dumps(e, ensure_ascii=False)}\n\n" for e in events]
    return ("".join(lines) + ("data: [DONE]\n\n" if done else "")).encode()


def delta(text, finish=None):
    return {"choices": [{"delta": {"content": text}, "finish_reason": finish}]}


def events(response):
    return [json.loads(line[6:]) for line in response.text.split("\n") if line.startswith("data: ")]


def test_stream(client):
    Fake.body = stream_body(delta("안\u2028녕"), delta("!", "stop"), {**delta("", "stop"), "usage": USAGE})
    result = events(ask(client, stream=True))
    assert [e.get("text") for e in result[1:3]] == ["안\u2028녕", "!"]
    assert result[-1] == {"type": "done", "finish_reason": "stop", "trimmed": False, "usage": TOKENS}
    auth, payload = Fake.seen[0]
    assert auth == "Bearer test-key" and payload["stream"] is True


def test_non_stream(client):
    Fake.body = json.dumps({"choices": [{"message": {"content": "네"}, "finish_reason": "length"}], "usage": USAGE}).encode()
    result = ask(client, stream=False).json()
    assert result.pop("sent")["message_count"] == 1
    assert result == {
        "text": "네", "finish_reason": "length", "trimmed": False, "usage": TOKENS, "model": None, "provider": None,
    }
    assert Fake.seen[0][1]["stream"] is False


@pytest.mark.parametrize("tail,done", [({"error": {"code": 429, "message": "secret"}}, True), (delta("더"), False)])
def test_broken_stream_reports_error(client, tail, done):
    Fake.body = stream_body(delta("일부"), tail, done=done)
    response = ask(client, stream=True)
    assert events(response)[-1]["type"] == "error"
    assert "secret" not in response.text


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("status", [401, 402, 429, 503])
def test_upstream_status(client, stream, status):
    Fake.status, Fake.body = status, b'{"error":{"code":1,"message":"secret user_123"}}'
    response = ask(client, stream=stream)
    assert response.status_code == status
    assert response.json()["detail"] == server.ERRORS[status]
    assert "secret" not in response.text and "test-key" not in response.text


@pytest.mark.parametrize("usage", [{}, {"usage": None}, {"usage": {"prompt_tokens": 1, "completion_tokens_details": None}}])
def test_partial_usage_does_not_break_answer(client, usage):
    Fake.body = stream_body({**delta("네", "stop"), **usage})
    assert events(ask(client, stream=True))[-1]["type"] == "done"


def test_error_in_200_body(client):
    Fake.body = b'{"error":{"code":402,"message":"secret"}}'
    assert ask(client, stream=False).status_code == 402


def test_options_follow_model_support(client):
    options = {"temperature": 0.0, "top_k": 5, "top_p": 0.5, "max_tokens": 100}
    ask(client, stream=False, **options)
    ask(client, stream=False, model=LIMITED, **options)
    full, limited = (payload for _, payload in Fake.seen)
    assert {k: full[k] for k in options} == options
    assert limited["max_tokens"] == 100
    assert not {"temperature", "top_k", "top_p"} & limited.keys()


def test_defaults_are_not_sent_except_output_cap(client):
    ask(client, stream=False)
    payload = Fake.seen[0][1]
    assert not {"temperature", "top_k", "top_p"} & payload.keys()
    assert payload["max_tokens"] == server.DEFAULT_OUTPUT_TOKENS
    assert "provider" not in payload


def test_tuned_options_require_provider_support(client):
    ask(client, stream=False, top_p=0.5)
    assert Fake.seen[0][1]["provider"] == {"require_parameters": True}


@pytest.mark.parametrize("stream", [True, False])
def test_reason_is_logged_without_key(client, caplog, stream):
    Fake.status, Fake.body = 404, b'{"error":{"code":404,"message":"No endpoints: policy sk-or-v1-abc"}}'
    response = ask(client, stream=stream)
    assert "policy" not in response.text
    assert f"404 ({ALL}): No endpoints: policy sk-***" in caplog.text and "abc" not in caplog.text


def test_multiturn_and_trim(client):
    turns = [{"role": r, "content": r[0] * 7000} for r in ("user", "assistant") * 3]
    turns.append({"role": "user", "content": "마지막"})
    Fake.body = json.dumps({"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]}).encode()
    assert ask(client, stream=False, messages=turns).json()["trimmed"] is True
    sent = Fake.seen[0][1]["messages"]
    assert sent == turns[-3:]
    ask(client, stream=False, messages=turns[-3:])
    assert Fake.seen[1][1]["messages"] == turns[-3:]


@pytest.mark.parametrize(
    "extra",
    [
        {"model": "openai/gpt-6-astra-pro"},
        {"max_tokens": 4097},
        {"temperature": 2.1},
        {"top_k": 0},
        {"messages": []},
        {"messages": [{"role": "system", "content": "x"}]},
        {"messages": [{"role": "user", "content": "x" * 8001}]},
    ],
)
def test_rejected_before_upstream(client, extra):
    assert ask(client, **extra).status_code in (400, 422)
    assert Fake.seen == []


def test_rate_limit(client):
    codes = [ask(client, stream=False).status_code for _ in range(server.REQUESTS_PER_MINUTE + 1)]
    assert codes[-1] == 429 and len(Fake.seen) == server.REQUESTS_PER_MINUTE


def test_missing_key(client, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY")
    response = ask(client)
    assert response.status_code == 500 and Fake.seen == []


@pytest.mark.parametrize("stream", [True, False])
def test_developer_info_matches_real_request(client, stream):
    turns = [{"role": r, "content": r[0] * 7000} for r in ("user", "assistant") * 3] + [{"role": "user", "content": "끝"}]
    source = {"model": "deepseek/x-1214", "provider": "Ionstream"}
    if stream:
        Fake.body = stream_body({**delta("네", "stop"), **source})
    else:
        Fake.body = json.dumps({"choices": [{"message": {"content": "네"}, "finish_reason": "stop"}], **source}).encode()
    response = ask(client, stream=stream, messages=turns, top_p=0.5)
    first, last = (events(response)[0], events(response)[-1]) if stream else (response.json(), response.json())
    payload = Fake.seen[0][1]
    sent = first["sent"]
    # 브라우저는 보낸 메시지의 끝에서 message_count개를 잘라 실제 요청을 되살린다.
    assert turns[-sent.pop("message_count"):] == payload.pop("messages")
    assert sent == payload
    assert source.items() <= last.items()
    assert "test-key" not in response.text


def test_catalog_merge():
    def live(id_, params):
        return {"id": id_, "supported_parameters": params, "pricing": {"prompt": "0.000001", "completion": "0.000002"}}

    models = catalog._merge([live(ALL, ["max_tokens", "top_p"]), live(LIMITED, ["temperature"])])
    assert [m["id"] for m in models] == [ALL]
    assert models[0]["supported"] == {"temperature": False, "top_k": False, "top_p": True, "max_tokens": True}
    assert models[0]["price"] == {"input": 1.0, "output": 2.0}


def test_page_and_models(client):
    page = client.get("/")
    assert page.status_code == 200 and "script-src 'self'" in page.headers["content-security-policy"]
    for name in ("app.js", "shared.js", "markdown.js", "monitor.js", "devtools.js", "style.css"):
        assert client.get(f"/static/{name}").status_code == 200
    assert len(client.get("/api/models").json()["models"]) == 10


# --- 개발자 화면 ---------------------------------------------------------------
DEV_PATHS = ("/dev", "/dev/dev.js", "/dev/dev.css", "/api/dev/models")


@pytest.fixture
def local(client, monkeypatch):
    monkeypatch.delenv("VERCEL", raising=False)
    return TestClient(server.app, base_url="http://localhost:8000", client=("127.0.0.1", 50000))


def ask_dev(client, **extra):
    body = {"model": server.DEV_MODELS[0], "messages": [{"role": "user", "content": "안녕"}], "stream": False, **extra}
    return client.post("/api/dev/chat", json=body)


def test_dev_page_opens_locally(local):
    assert all(local.get(path).status_code == 200 for path in DEV_PATHS)
    assert "script-src 'self'" in local.get("/dev").headers["content-security-policy"]
    assert [m["id"] for m in local.get("/api/dev/models").json()["models"]] == list(server.DEV_MODELS)


@pytest.mark.parametrize(
    "case",
    [
        {"vercel": True},
        {"client": "192.168.0.7"},
        {"base": "http://192.168.0.2:8000"},
        {"base": "https://evil.example"},
        {"headers": {"x-forwarded-for": "127.0.0.1"}},
        {"headers": {"x-vercel-id": "icn1::x"}},
    ],
)
def test_dev_is_hidden_outside_this_computer(local, monkeypatch, case):
    if case.get("vercel"):
        monkeypatch.setenv("VERCEL", "1")
    outside = TestClient(
        server.app,
        base_url=case.get("base", "http://localhost:8000"),
        client=(case.get("client", "127.0.0.1"), 50000),
        headers=case.get("headers"),
    )
    assert all(outside.get(path).status_code == 404 for path in DEV_PATHS)
    assert ask_dev(outside).status_code == 404 and Fake.seen == []


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("system", ["", "  \n", " 짧게 답해.\n"])
def test_dev_system_prompt(local, stream, system):
    Fake.body = stream_body(delta("네", "stop")) if stream else json.dumps(
        {"choices": [{"message": {"content": "네"}, "finish_reason": "stop"}]}
    ).encode()
    turns = [{"role": r, "content": r[0] * 7000} for r in ("user", "assistant") * 3] + [{"role": "user", "content": "끝"}]
    response = ask_dev(local, system=system, messages=turns, stream=stream)
    payload = Fake.seen[0][1]
    expected = [{"role": "system", "content": system}] if system.strip() else []
    assert payload["messages"] == expected + turns[-3:]
    sent = (events(response)[0] if stream else response.json())["sent"]
    assert sent == payload  # 화면에 보이는 내용이 실제 전송 내용과 같다
    assert "test-key" not in response.text


def test_empty_system_matches_user_screen(local):
    ask_dev(local)
    ask(local, stream=False, model=server.DEV_MODELS[0])
    assert Fake.seen[0] == Fake.seen[1]


def test_dev_rejects_other_input(local):
    assert ask_dev(local, model=ALL).status_code == 400
    assert ask_dev(local, system="x" * (server.MAX_SYSTEM_CHARS + 1)).status_code == 422
    assert ask_dev(local, messages=[{"role": "system", "content": "x"}, {"role": "user", "content": "y"}]).status_code == 422
    assert Fake.seen == []


def test_user_screen_ignores_system(client):
    ask(client, stream=False, system="몰래")
    assert [m["role"] for m in Fake.seen[0][1]["messages"]] == ["user"]


def test_dev_error_shows_sent_but_not_reason(local, caplog):
    Fake.status, Fake.body = 404, b'{"error":{"code":404,"message":"policy sk-or-v1-abc"}}'
    response = ask_dev(local, system="지시")
    assert response.json()["sent"]["messages"][0] == {"role": "system", "content": "지시"}
    assert "policy" not in response.text and "sk-or" not in response.text and "sk-or" not in caplog.text
