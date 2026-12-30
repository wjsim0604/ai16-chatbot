import { renderMarkdown } from "/static/markdown.js";
import { followLatest, refreshDev, renderDev, startTrace } from "/static/devtools.js";
import { initMonitor, metricSummary, render as renderMonitor, startMetric } from "/static/monitor.js";

const $ = (id) => document.getElementById(id);
const PREFIX = "chat:session:";
const CURRENT = "chat:current";
const DEV = "chat:dev";
const narrow = matchMedia("(max-width: 1080px)"); // 오른쪽 패널이 서랍으로 바뀌는 너비

// 값이 null이면 서버로 보내지 않아 모델 기본값이 쓰인다. (최대 출력 토큰은 서버 기본값)
const OPTIONS = {
  temperature: {
    label: "Temperature", min: 0, max: 2, step: 0.1, rest: 1,
    tip: "답변의 무작위성입니다. 낮추면 일관되고 예측 가능한 답변이, 높이면 다양하고 창의적인 답변이 나옵니다.",
  },
  top_k: {
    label: "Top-K", min: 1, max: 100, step: 1, rest: 40,
    tip: "다음 단어를 고를 때 확률이 높은 후보 K개만 남깁니다. 작을수록 무난한 표현을 쓰고, 1이면 항상 가장 유력한 후보를 고릅니다.",
  },
  top_p: {
    label: "Top-P", min: 0.05, max: 1, step: 0.05, rest: 1,
    tip: "확률이 높은 후보부터 더해 합이 P가 될 때까지만 남깁니다. 낮출수록 표현이 좁아집니다. 보통 Temperature와 둘 중 하나만 조절합니다.",
  },
  max_tokens: {
    label: "최대 출력 토큰", min: 64, max: 4096, step: 64, rest: 2048,
    tip: "답변 한 번에 생성할 수 있는 최대 길이입니다. 모델이 답하기 전에 추론하는 데 쓰는 토큰도 포함되므로, 너무 작으면 답변이 잘리거나 비어 있을 수 있습니다.",
  },
};

const FINISH_NOTES = {
  length: "최대 출력 토큰에 도달해 답변이 잘렸습니다.",
  content_filter: "콘텐츠 정책에 따라 답변이 중단됐습니다.",
};

let models = [];
let limits = { max_tokens: 4096, default_max_tokens: 2048, input_chars: 8000 };
let sessions = [];
let current = null;
const running = new Map(); // 세션 ID -> AbortController
const drafts = new Map(); // 세션 ID -> 작성 중인 메시지
let leaving = false; // 페이지를 떠나며 끊긴 요청을 네트워크 오류와 구분한다

// --- 저장 -------------------------------------------------------------------
// 세션마다 키를 나눠, 탭을 여러 개 열어도 서로의 대화를 덮어쓰지 않는다.
const storage = {
  get: (key) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key, value) => {
    try { localStorage.setItem(key, value); } catch { announce("브라우저 저장 공간이 부족해 대화를 저장하지 못했습니다."); }
  },
  remove: (key) => { try { localStorage.removeItem(key); } catch { /* 저장소를 쓸 수 없음 */ } },
};

function parseSession(raw) {
  try {
    const session = JSON.parse(raw);
    if (!session?.id || !Array.isArray(session.messages)) return null;
    for (const message of session.messages) {
      if (message.pending) Object.assign(message, { pending: false, note: "답변이 중간에 끊겼습니다." });
    }
    return session;
  } catch {
    return null;
  }
}

function loadSessions() {
  try {
    sessions = Object.keys(localStorage)
      .filter((key) => key.startsWith(PREFIX))
      .map((key) => parseSession(localStorage.getItem(key)))
      .filter(Boolean);
  } catch {
    sessions = [];
  }
  sortSessions();
}

const sortSessions = () => sessions.sort((a, b) => b.updated - a.updated);
const save = (session) => {
  if (sessions.includes(session)) storage.set(PREFIX + session.id, JSON.stringify(session));
};

// --- 세션 -------------------------------------------------------------------
const emptyOptions = () => ({ temperature: null, top_k: null, top_p: null, max_tokens: null });

function newSession() {
  let session = sessions.find((s) => !s.messages.length);
  if (!session) {
    session = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join(""),
      title: "새 대화",
      model: current?.model ?? models[0]?.id,
      stream: current?.stream ?? true,
      options: { ...(current?.options ?? emptyOptions()) },
      messages: [],
    };
    sessions.push(session);
  }
  session.updated = Date.now();
  sortSessions();
  save(session);
  select(session);
}

function select(session) {
  if (current) drafts.set(current.id, $("input").value);
  current = session;
  followLatest();
  storage.set(CURRENT, session.id);
  $("input").value = drafts.get(session.id) ?? "";
  closeDrawers();
  renderAll();
  $("scroller").scrollTop = $("scroller").scrollHeight;
}

function removeSession(session) {
  running.get(session.id)?.abort();
  sessions = sessions.filter((s) => s !== session);
  drafts.delete(session.id);
  storage.remove(PREFIX + session.id);
  if (session !== current) return renderSessions();
  current = null;
  if (sessions.length) select(sessions[0]);
  else newSession();
}

async function confirmAction(title, text) {
  const dialog = $("confirm");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
  return dialog.returnValue === "delete";
}

async function confirmRemove(session) {
  if (await confirmAction("대화를 삭제할까요?", `"${session.title}" 대화가 이 브라우저에서 삭제되며 되돌릴 수 없습니다.`)) {
    removeSession(session);
    $("input").focus();
  }
}

// --- 화면 -------------------------------------------------------------------
function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const modelOf = (id) => models.find((m) => m.id === id);
const announce = (text) => { $("status").textContent = text; };

const monitoring = () => location.hash === "#monitor";

function renderView() {
  const on = monitoring();
  closeDrawers();
  $("chat").hidden = $("settings").hidden = $("dev").hidden = on;
  $("monitor").hidden = !on;
  if (on) $("open-monitor").setAttribute("aria-current", "page");
  else $("open-monitor").removeAttribute("aria-current");
  if (on) renderMonitor();
  if (!current) return;
  renderSessions();
  if (!on) {
    refreshDev();
    renderComposer(); // 숨겨진 동안에는 입력창 높이를 잴 수 없다
    $("scroller").scrollTop = $("scroller").scrollHeight;
  }
}

function showChat() {
  if (!monitoring()) return;
  location.hash = "";
  renderView();
}

function renderAll() {
  renderSessions();
  renderMessages();
  renderSettings();
  renderComposer();
  renderDev(current, buildHistory);
}

function renderSessions() {
  $("sessions").replaceChildren(
    ...sessions.map((session) => {
      const open = make("button", { type: "button", className: "session-open", title: session.title }, session.title);
      if (session === current && !monitoring()) open.setAttribute("aria-current", "true");
      if (running.has(session.id)) open.append(make("span", { className: "session-busy" }, "답변 중"));
      open.onclick = () => { select(session); showChat(); $("input").focus(); };
      const remove = make("button", { type: "button", className: "session-delete" }, "삭제");
      remove.setAttribute("aria-label", `${session.title} 삭제`);
      remove.onclick = () => confirmRemove(session);
      return make("li", {}, open, remove);
    }),
  );
}

function fillAnswer(node, message) {
  const body = make("div", { className: "answer" });
  if (message.content) body.append(renderMarkdown(message.content));
  else if (message.pending) body.append(make("p", { className: "waiting" }, "답변을 기다리는 중"));
  node.replaceChildren(make("p", { className: "speaker" }, message.modelName), body);
  if (message.note) node.append(make("p", { className: "note" }, message.note));
  if (message.error) node.append(make("p", { className: "note error" }, message.error));
  if (message.pending) return;
  if (message.metric) node.append(metricSummary(message.metric));

  const actions = make("div", { className: "actions" });
  if (message.content) {
    const copy = make("button", { type: "button", className: "text-button" }, "복사");
    copy.onclick = () => copyText(copy, message.content);
    actions.append(copy);
  }
  if (message === current.messages.at(-1) && !running.has(current.id)) {
    const retry = make("button", { type: "button", className: "text-button" }, message.error ? "다시 시도" : "다시 생성");
    retry.onclick = () => {
      if (running.has(current.id)) return;
      current.messages.pop();
      generate(current);
    };
    actions.append(retry);
  }
  node.append(actions);
}

function renderMessages() {
  const box = $("messages");
  if (!current.messages.length) {
    box.replaceChildren(
      make("div", { className: "empty" },
        make("h1", {}, "무엇이든 물어보세요"),
        make("p", {}, "모델은 대화 중에도 바꿀 수 있고, 앞의 대화 내용이 그대로 이어집니다.")),
    );
    return;
  }
  box.replaceChildren(
    ...current.messages.map((message) => {
      if (message.role === "user") return make("div", { className: "question" }, message.content);
      const node = make("article", { className: "reply" });
      fillAnswer(node, message);
      return node;
    }),
  );
}

let frame = 0;
function refreshLast(session) {
  if (session !== current || frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    renderDev(current, buildHistory);
    const message = current.messages.at(-1);
    const node = $("messages").lastElementChild;
    if (message?.role !== "assistant" || !node?.classList.contains("reply")) return;
    const scroller = $("scroller");
    const pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    fillAnswer(node, message);
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  });
}

function renderSettings() {
  const model = modelOf(current.model);
  if (!model) return;
  $("model").value = model.id;
  const won = (value) => `$${Number(value.toFixed(3))}`;
  $("price").textContent = model.price.output
    ? `100만 토큰당 입력 ${won(model.price.input)}, 출력 ${won(model.price.output)}`
    : "무료 모델은 이용량 제한이 잦습니다";
  $("stream").checked = current.stream;
  for (const [key, option] of Object.entries(OPTIONS)) {
    const value = current.options[key];
    const supported = model.supported[key];
    const range = $(`option-${key}`);
    range.disabled = !supported;
    range.value = value ?? option.rest;
    const shown = value ?? (key === "max_tokens" ? option.rest : "모델 기본값");
    $(`value-${key}`).textContent = supported ? shown : "미지원";
    range.setAttribute("aria-valuetext", supported ? String(shown) : "이 모델에서 지원하지 않음");
    range.closest(".option").classList.toggle("unsupported", !supported);
    $(`why-${key}`).hidden = supported;
  }
}

function renderComposer() {
  const input = $("input");
  const length = input.value.trim().length;
  const over = length > limits.input_chars;
  const busy = running.has(current.id);
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
  input.style.overflowY = input.scrollHeight > 200 ? "auto" : "hidden";
  $("send").textContent = busy ? "중지" : "보내기";
  $("send").classList.toggle("stop", busy);
  $("send").disabled = !busy && (!length || over || !models.length);
  $("counter").textContent = length > limits.input_chars * 0.8
    ? `${length.toLocaleString()} / ${limits.input_chars.toLocaleString()}자 · ` : "";
  $("counter").classList.toggle("error", over);
}

function buildOptions() {
  for (const [key, option] of Object.entries(OPTIONS)) {
    if (key === "max_tokens") Object.assign(option, { max: limits.max_tokens, rest: limits.default_max_tokens });
    const range = make("input", { type: "range", id: `option-${key}`, min: option.min, max: option.max, step: option.step });
    range.setAttribute("aria-describedby", `tip-${key} why-${key}`);
    range.oninput = () => {
      current.options[key] = Number(range.value);
      renderSettings();
    };
    range.onchange = () => save(current);

    const help = make("button", { type: "button", className: "help" }, "?");
    help.setAttribute("aria-label", `${option.label} 설명`);
    help.setAttribute("aria-describedby", `tip-${key}`);
    const tip = make("div", { id: `tip-${key}`, className: "tooltip", role: "tooltip" }, option.tip);
    const anchor = make("span", { className: "tip-anchor" }, help, tip);
    const show = (on) => anchor.classList.toggle("open", on);
    anchor.onmouseenter = () => show(true);
    anchor.onmouseleave = () => show(false);
    help.onfocus = help.onclick = () => show(true);
    help.onblur = () => show(false);
    help.onkeydown = (event) => {
      if (event.key !== "Escape" || !anchor.classList.contains("open")) return;
      event.stopPropagation();
      show(false);
    };

    $("options").append(
      make("div", { className: "option" },
        make("div", { className: "option-head" },
          make("label", { htmlFor: range.id }, option.label), anchor,
          make("output", { id: `value-${key}`, htmlFor: range.id })),
        range,
        make("p", { id: `why-${key}`, className: "why" }, "선택한 모델이 지원하지 않는 옵션입니다.")),
    );
  }
}

async function copyText(button, text) {
  let label = "복사됨";
  try { await navigator.clipboard.writeText(text); } catch { label = "복사 실패"; }
  button.textContent = label;
  setTimeout(() => { button.textContent = "복사"; }, 1500);
}

// --- 대화 -------------------------------------------------------------------
// 답을 받지 못한 질문은 다음 요청의 문맥에서 뺀다.
function buildHistory(messages) {
  const history = [];
  for (const { role, content } of messages) {
    if (role === "assistant" && !content) history.pop();
    else history.push({ role, content });
  }
  // 서버 상한(200개) 안에서 최근 대화만 보낸다. 글자 수 기준 정리는 서버가 한다.
  return history.slice(-199);
}

async function* readEvents(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split("\n\n");
    buffer = parts.pop();
    for (const part of parts) if (part.startsWith("data: ")) yield JSON.parse(part.slice(6));
  }
}

async function generate(session) {
  leaving = false;
  const model = modelOf(session.model);
  const request = { model: model.id, messages: buildHistory(session.messages), stream: session.stream };
  for (const key of Object.keys(OPTIONS)) {
    if (model.supported[key] && session.options[key] !== null) request[key] = session.options[key];
  }
  const tracer = startTrace(request);
  const answer = { role: "assistant", content: "", modelName: model.name, pending: true, trace: tracer.trace };
  session.messages.push(answer);
  session.updated = Date.now();
  sortSessions();
  const controller = new AbortController();
  running.set(session.id, controller);
  save(session);
  if (session === current) {
    followLatest();
    renderAll();
    $("scroller").scrollTop = $("scroller").scrollHeight;
  }
  announce("답변을 생성하고 있습니다.");
  const metric = startMetric({ model: model.name, stream: request.stream });
  let outcome = {};

  const finish = ({ finish_reason, trimmed, usage }) => {
    outcome = { finish: finish_reason ?? "unknown", usage };
    const notes = [];
    if (FINISH_NOTES[finish_reason]) notes.push(FINISH_NOTES[finish_reason]);
    if (trimmed) notes.push("대화가 길어 오래된 메시지는 모델에 보내지 않았습니다.");
    answer.note = notes.join(" ");
    if (!answer.content.trim()) {
      answer.content = "";
      answer.error = finish_reason === "length"
        ? "모델이 추론에 토큰을 모두 써서 답변이 비었습니다. 최대 출력 토큰을 늘려 주세요."
        : "모델이 빈 답변을 보냈습니다.";
    }
  };

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    tracer.status(response.status);
    if (!response.ok) {
      const { sent, ...failure } = await response.json().catch(() => ({}));
      const { detail } = failure;
      tracer.sent(sent);
      tracer.end(failure);
      throw new Error(typeof detail === "string" ? detail : `요청을 처리하지 못했습니다. (${response.status})`);
    }
    if (request.stream) {
      let ended = false;
      for await (const event of readEvents(response)) {
        if (event.type === "request") tracer.sent(event.sent);
        else if (event.type !== "delta") tracer.end(event);
        if (event.type === "delta") { metric.firstText(); tracer.chunk(event.text); answer.content += event.text; }
        else if (event.type === "error") { outcome.usage = event.usage; throw new Error(event.message); }
        else if (event.type === "done") { finish(event); ended = true; }
        refreshLast(session);
      }
      if (!ended) throw new Error("답변이 끝나기 전에 연결이 끊겼습니다.");
    } else {
      const { sent, ...result } = await response.json();
      const { text, ...rest } = result; // 본문은 답변에 저장되므로 기록에서는 뺀다
      tracer.sent(sent);
      tracer.end(rest);
      if (text) metric.firstText();
      answer.content = text;
      finish(result);
    }
  } catch (error) {
    if (controller.signal.aborted) {
      answer.note = "답변 생성을 중지했습니다.";
      outcome.finish = "aborted";
    } else if (leaving) {
      answer.note = "답변이 중간에 끊겼습니다.";
      outcome.finish = "interrupted";
    } else {
      answer.error = error instanceof TypeError ? "서버에 연결하지 못했습니다. 네트워크를 확인해 주세요." : error.message;
      Object.assign(outcome, { finish: "error", error: answer.error });
    }
  } finally {
    answer.metric = metric.end(outcome);
    answer.pending = false;
    running.delete(session.id);
    save(session);
    announce(answer.error || (controller.signal.aborted ? "답변 생성을 중지했습니다." : "답변이 완료됐습니다."));
    renderSessions();
    if (session === current) {
      renderComposer();
      refreshLast(session);
    }
  }
}

function send() {
  const content = $("input").value.trim();
  if (!content || content.length > limits.input_chars || running.has(current.id) || !models.length) return;
  if (!current.messages.length) current.title = content.replace(/\s+/g, " ").slice(0, 40);
  current.messages.push({ role: "user", content });
  $("input").value = "";
  drafts.delete(current.id);
  generate(current);
}

// --- 이벤트 -----------------------------------------------------------------
function toggleDrawer(id) {
  const open = !$(id).classList.contains("open");
  closeDrawers();
  if (!open) return;
  $(id).classList.add("open");
  $(`open-${id}`).setAttribute("aria-expanded", "true");
  $("backdrop").hidden = false;
  if (id === "dev") refreshDev();
  $(id).querySelector("button, input").focus();
}

// 넓은 화면에서는 오른쪽 자리에 옵션과 개발자 패널 중 하나를 보여 준다.
function showDev(on) {
  document.body.classList.toggle("show-dev", on);
  $("open-dev").setAttribute("aria-expanded", String(on && !narrow.matches));
  storage.set(DEV, on ? "1" : "");
  refreshDev();
}

function closeDrawers() {
  for (const id of ["sidebar", "settings", "dev"]) {
    if (!$(id).classList.contains("open")) continue;
    $(id).classList.remove("open");
    $(`open-${id}`).setAttribute("aria-expanded", "false");
    $(`open-${id}`).focus();
  }
  $("backdrop").hidden = true;
}

function bindEvents() {
  $("new-chat").onclick = () => { newSession(); showChat(); $("input").focus(); };
  $("open-monitor").onclick = closeDrawers;
  window.addEventListener("hashchange", renderView);
  initMonitor(confirmAction);
  $("open-sidebar").onclick = () => toggleDrawer("sidebar");
  $("open-settings").onclick = () => (narrow.matches ? toggleDrawer("settings") : showDev(false));
  $("open-dev").onclick = () => (narrow.matches ? toggleDrawer("dev") : showDev(!document.body.classList.contains("show-dev")));
  $("close-dev").onclick = () => (narrow.matches ? closeDrawers() : ($("open-dev").focus(), showDev(false)));
  narrow.onchange = () => { closeDrawers(); showDev(document.body.classList.contains("show-dev")); };
  showDev(storage.get(DEV) === "1");
  $("backdrop").onclick = closeDrawers;
  $("model").onchange = () => { current.model = $("model").value; save(current); renderSettings(); };
  $("stream").onchange = () => { current.stream = $("stream").checked; save(current); };
  $("reset-options").onclick = () => { current.options = emptyOptions(); save(current); renderSettings(); };
  $("input").oninput = renderComposer;
  $("input").onkeydown = (event) => {
    // 한글 조합 중의 Enter는 글자 확정이므로 보내지 않는다. (Safari는 keyCode 229)
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    send();
  };
  $("composer").onsubmit = (event) => {
    event.preventDefault();
    if (running.has(current.id)) running.get(current.id).abort();
    else send();
  };
  $("messages").onclick = (event) => {
    const button = event.target.closest(".copy-code");
    if (button) copyText(button, button.closest(".code-block").querySelector("pre").textContent);
  };
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("confirm").open) closeDrawers();
  });
  // 새로고침하면 pagehide보다 연결 끊김이 먼저 처리되므로 beforeunload에서 표시한다.
  window.addEventListener("beforeunload", () => { leaving = true; });
  window.addEventListener("pageshow", () => { leaving = false; });
  window.addEventListener("pagehide", () => {
    leaving = true;
    for (const session of sessions) if (running.has(session.id)) save(session);
  });
  // 다른 탭에서 바뀐 대화를 반영한다.
  window.addEventListener("storage", ({ key, newValue }) => {
    if (!key?.startsWith(PREFIX)) return;
    const id = key.slice(PREFIX.length);
    if (running.has(id)) return;
    const session = newValue && JSON.parse(newValue);
    sessions = sessions.filter((s) => s.id !== id);
    if (session) sessions.push(session);
    sortSessions();
    if (current.id !== id) return renderSessions();
    if (session) { current = session; renderAll(); }
    else if (sessions.length) { current = null; select(sessions[0]); }
    else { current = null; newSession(); }
  });
}

async function start() {
  bindEvents();
  renderView();
  try {
    const response = await fetch("/api/models");
    if (!response.ok) throw new Error();
    ({ models, limits } = await response.json());
  } catch {
    const reload = make("button", { type: "button", className: "button" }, "새로고침");
    reload.onclick = () => location.reload();
    $("messages").replaceChildren(
      make("div", { className: "empty" }, make("h1", {}, "모델 목록을 불러오지 못했습니다"), reload),
    );
    $("input").disabled = $("new-chat").disabled = true;
    return;
  }
  $("model").replaceChildren(...models.map((m) => make("option", { value: m.id }, m.name)));
  $("model").disabled = false;
  buildOptions();
  loadSessions();
  for (const session of sessions) if (!modelOf(session.model)) session.model = models[0].id;
  const last = sessions.find((s) => s.id === storage.get(CURRENT)) ?? sessions[0];
  if (last) select(last);
  else newSession();
  if (!monitoring()) $("input").focus();
}

start();
