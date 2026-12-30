// 개발자 모드: 현재 대화의 요청이 브라우저 -> 서버 -> 모델로 오간 내용을 보여 준다.
// 메시지 본문은 대화에 이미 있으므로 따로 저장하지 않고 화면을 그릴 때 되살린다.

const MAX_CHUNKS = 300;
const SECTIONS = {
  browser: ["브라우저", "브라우저가 이 앱의 서버로 보낸 요청", browserView],
  model: ["모델 요청", "서버가 OpenRouter로 보낸 요청 · API 키는 표시하지 않음", modelView],
  stream: ["스트림", "브라우저가 서버에서 받은 응답", streamView],
  usage: ["사용량", "종료와 사용량 · 표시용 필드만 추출", usageView],
};

const $ = (id) => document.getElementById(id);
const json = (value) => JSON.stringify(value, null, 2);
let section = "usage";
let picked = null; // 고른 답변. null이면 항상 최신 요청을 보여 준다.
let shown = null;

// --- 기록 -------------------------------------------------------------------
export function startTrace(request) {
  const { messages, ...rest } = request;
  const started = performance.now();
  const trace = { request: rest, sent: null, chunks: [], skipped: 0, end: null, endMs: null, status: null };
  const elapsed = () => Math.round(performance.now() - started);
  return {
    trace,
    status(code) { trace.status = code; },
    sent(sent) { trace.sent = sent ?? null; },
    chunk(text) {
      if (trace.chunks.length < MAX_CHUNKS) trace.chunks.push([elapsed(), text.length]);
      else trace.skipped++;
    },
    end(event) { trace.end = event; trace.endMs = elapsed(); },
  };
}

// --- 탭별 내용 ----------------------------------------------------------------
function browserView({ trace, history }) {
  return `POST /api/chat\nContent-Type: application/json\n\n${json({ ...trace.request, messages: history })}`;
}

function modelView({ trace, history, message }) {
  if (!trace.sent) return message.pending ? "서버의 응답을 기다리는 중입니다." : "모델로 보낸 요청 정보를 받지 못했습니다.";
  const { message_count: total, ...payload } = trace.sent;
  const { model, ...rest } = payload;
  return `POST /chat/completions\nAuthorization: Bearer (숨김)\n\n${json({ model, messages: history.slice(-total), ...rest })}`;
}

function streamView({ trace, message }) {
  const lines = [];
  if (trace.status) lines.push(`HTTP ${trace.status}`, "");
  let at = 0;
  for (const [ms, length] of trace.chunks) {
    lines.push(`+${ms} ms  ${JSON.stringify({ type: "delta", text: message.content.slice(at, at + length) })}`);
    at += length;
  }
  if (trace.skipped) lines.push(`… 이후 본문 조각 ${trace.skipped.toLocaleString()}개는 생략했습니다.`);
  if (trace.end) {
    // 일괄 응답의 본문은 답변에 저장돼 있어 다시 합친다. 실패한 응답에는 본문이 없다.
    const whole = trace.status === 200 && !trace.request.stream;
    const end = whole ? json({ text: message.content, ...trace.end }) : JSON.stringify(trace.end);
    lines.push(`+${trace.endMs} ms  ${end}`);
  }
  if (!trace.end) lines.push(message.pending ? "응답을 기다리는 중입니다." : message.error || message.note || "종료 이벤트를 받지 못했습니다.");
  return lines.join("\n");
}

function usageView({ trace, message }) {
  if (message.pending) return "응답이 끝나면 표시됩니다.";
  const { metric = {} } = message;
  const { usage, model, provider } = trace.end ?? {};
  return json({
    model: model ?? trace.request.model,
    provider: provider ?? null,
    finish_reason: metric.finish ?? null,
    usage: !usage ? null : {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.total,
      cost: usage.cost,
      cached_tokens: usage.cached,
      reasoning_tokens: usage.reasoning,
    },
    first_text_ms: metric.first ?? null,
    ms: metric.total ?? null,
  });
}

// --- 화면 -------------------------------------------------------------------
function tab(text, pressed, onclick) {
  const button = Object.assign(document.createElement("button"), { type: "button", textContent: text, onclick });
  button.setAttribute("aria-pressed", String(pressed));
  return button;
}

export const followLatest = () => { picked = null; };

export function renderDev(session, buildHistory) {
  shown = { session, buildHistory };
  if (!$("dev").checkVisibility({ visibilityProperty: true })) return;
  const { messages } = session;
  const answers = messages.filter((m) => m.role === "assistant");
  const message = answers.includes(picked) ? picked : answers.at(-1);
  const again = () => renderDev(session, buildHistory);

  $("dev-empty").hidden = !!message;
  $("dev-body").hidden = !message;
  if (!message) return;

  $("dev-requests").replaceChildren(...answers.map((answer, i) => {
    const button = tab(`${i + 1} · ${answer.modelName.split(" ")[0]}`, answer === message, () => {
      picked = answer === answers.at(-1) ? null : answer;
      again();
      $("dev-requests").children[i].focus();
    });
    button.title = answer.modelName;
    return button;
  }));
  $("dev-sections").replaceChildren(...Object.entries(SECTIONS).map(([key, [label]], i) =>
    tab(label, key === section, () => {
      section = key;
      again();
      $("dev-output").scrollTop = 0;
      $("dev-sections").children[i].focus();
    })));

  const [, caption, view] = SECTIONS[section];
  $("dev-caption").textContent = caption;
  $("dev-output").textContent = message.trace
    ? view({ message, trace: message.trace, history: buildHistory(messages.slice(0, messages.indexOf(message))) })
    : "개발자 모드를 추가하기 전에 받은 답변이라 기록이 없습니다.";
}

export const refreshDev = () => { if (shown) renderDev(shown.session, shown.buildHistory); };
