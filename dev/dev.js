// 로컬 전용 개발자 화면. 사용자 화면의 대화(chat:*)와 섞이지 않게 dev:* 키만 쓴다.
import { renderMarkdown } from "/static/markdown.js";
import { metricSummary } from "/static/monitor.js";
import { buildHistory, readEvents } from "/static/shared.js";

const $ = (id) => document.getElementById(id);
const STATE = "dev:state";
const PROMPTS = "dev:prompts";

let models = [];
let limits = { input_chars: 8000, system_chars: 16000 };
let state = { system: "", name: "", model: null, stream: true, messages: [] };
let controller = null; // 답변을 받는 중이면 AbortController
let picked = null; // 오른쪽에서 고른 답변. null이면 최신 요청

// --- 저장 -------------------------------------------------------------------
function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    announce("브라우저 저장 공간이 부족해 저장하지 못했습니다.");
    return false;
  }
}

const save = () => write(STATE, state);
const readPrompts = () => {
  const prompts = read(PROMPTS, []);
  return Array.isArray(prompts) ? prompts : [];
};

// --- 화면 -------------------------------------------------------------------
function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const announce = (text) => { $("status").textContent = text; };

async function confirmAction(title, text, action) {
  const dialog = $("confirm");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-ok").textContent = action;
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
  return dialog.returnValue === "ok";
}

function renderPrompt() {
  const { length } = state.system;
  const over = length > limits.system_chars;
  const empty = !state.system.trim();
  $("system-state").textContent = over
    ? `${length.toLocaleString()} / ${limits.system_chars.toLocaleString()}자. 줄여야 보낼 수 있습니다.`
    : empty
      ? "비어 있으면 system 메시지를 보내지 않습니다. 사용자 화면과 같은 동작입니다."
      : `${length.toLocaleString()}자 · 다음 메시지부터 적용됩니다.`;
  $("system-state").classList.toggle("error", over);
  $("reset-system").disabled = !state.system;
  $("save-prompt").disabled = empty || !$("prompt-name").value.trim();
  renderComposer();
}

function renderPrompts() {
  const prompts = readPrompts();
  $("prompts-empty").hidden = !!prompts.length;
  $("prompts").hidden = !prompts.length;
  $("prompts").replaceChildren(...prompts.map(({ name, text }) => {
    const open = make("button", { type: "button", className: "session-open", title: text }, name);
    open.setAttribute("aria-label", `${name} 불러오기`);
    if (name === state.name && text === state.system) open.setAttribute("aria-current", "true");
    open.onclick = () => loadPrompt(name, text);
    const remove = make("button", { type: "button", className: "session-delete" }, "삭제");
    remove.setAttribute("aria-label", `${name} 삭제`);
    remove.onclick = async () => {
      if (!await confirmAction("저장한 프롬프트를 삭제할까요?", `"${name}" 프롬프트가 이 브라우저에서 삭제되며 되돌릴 수 없습니다.`, "삭제")) return;
      write(PROMPTS, readPrompts().filter((p) => p.name !== name));
      renderPrompts();
    };
    return make("li", {}, open, remove);
  }));
}

function fillAnswer(node, message) {
  const body = make("div", { className: "answer" });
  if (message.content) body.append(renderMarkdown(message.content));
  else if (message.pending) body.append(make("p", { className: "waiting" }, "답변을 기다리는 중"));
  node.replaceChildren(make("p", { className: "speaker" }, message.modelName), body);
  if (message.note) node.append(make("p", { className: "note" }, message.note));
  if (message.error) node.append(make("p", { className: "note error" }, message.error));
  if (message.metric) node.append(metricSummary(message.metric));
}

function renderMessages() {
  $("messages").replaceChildren(...(state.messages.length
    ? state.messages.map((message) => {
        if (message.role === "user") return make("div", { className: "question" }, message.content);
        const node = make("article", { className: "reply" });
        fillAnswer(node, message);
        return node;
      })
    : [make("div", { className: "empty" },
        make("h1", {}, "프롬프트를 시험해 보세요"),
        make("p", {}, "왼쪽에 지시를 쓰고 메시지를 보내면, 오른쪽에서 실제로 전송된 내용을 볼 수 있습니다."))]));
}

function renderSent() {
  const answers = state.messages.filter((m) => m.role === "assistant");
  const message = answers.includes(picked) ? picked : answers.at(-1);
  $("sent-turns").replaceChildren(...answers.map((answer, i) => {
    const button = make("button", { type: "button", title: answer.modelName }, String(i + 1));
    button.setAttribute("aria-label", `${i + 1}번째 요청`);
    button.setAttribute("aria-pressed", String(answer === message));
    button.onclick = () => {
      picked = answer === answers.at(-1) ? null : answer;
      renderSent();
      $("sent-turns").children[i].focus();
    };
    return button;
  }));
  const sent = message?.sent;
  $("sent-output").hidden = !sent;
  if (!sent) {
    $("sent-caption").textContent = !message
      ? "메시지를 보내면 서버가 OpenRouter로 보낸 내용이 그대로 나타납니다."
      : message.pending ? "서버의 응답을 기다리는 중입니다." : "이 요청의 전송 내용을 받지 못했습니다.";
    return;
  }
  const { messages, ...rest } = sent;
  const system = messages.filter((m) => m.role === "system").length;
  $("sent-caption").textContent = `messages ${messages.length}개, system ${system ? `${system}개` : "없음"} · API 키는 포함하지 않습니다.`;
  $("sent-output").textContent = `"messages": ${JSON.stringify(messages, null, 2)}\n\n함께 보낸 설정:\n${JSON.stringify(rest, null, 2)}`;
}

function renderComposer() {
  const input = $("input");
  const { length } = input.value.trim();
  const over = length > limits.input_chars;
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
  input.style.overflowY = input.scrollHeight > 200 ? "auto" : "hidden";
  $("send").textContent = controller ? "중지" : "보내기";
  $("send").classList.toggle("stop", !!controller);
  $("send").disabled = !controller && !canSend();
  $("counter").textContent = length > limits.input_chars * 0.8
    ? `${length.toLocaleString()} / ${limits.input_chars.toLocaleString()}자 · ` : "";
  $("counter").classList.toggle("error", over);
}

function canSend() {
  const { length } = $("input").value.trim();
  return !controller && models.length > 0 && length > 0 && length <= limits.input_chars && state.system.length <= limits.system_chars;
}

let frame = 0;
function refreshLast() {
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const message = state.messages.at(-1);
    const node = $("messages").lastElementChild;
    if (message?.role !== "assistant" || !node?.classList.contains("reply")) return;
    const scroller = $("scroller");
    const pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    fillAnswer(node, message);
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  });
}

// --- 프롬프트 ----------------------------------------------------------------
const unsaved = () => state.system.trim() && !readPrompts().some((p) => p.text === state.system);

function setPrompt(text, name) {
  Object.assign(state, { system: text, name });
  $("system").value = text;
  $("prompt-name").value = name;
  save();
  renderPrompt();
  renderPrompts();
}

async function loadPrompt(name, text) {
  if (unsaved() && !await confirmAction("작성 중인 내용을 바꿀까요?", `저장하지 않은 프롬프트가 "${name}" 내용으로 바뀝니다.`, "불러오기")) return;
  setPrompt(text, name);
  announce(`${name} 프롬프트를 불러왔습니다.`);
}

async function savePrompt() {
  const name = $("prompt-name").value.trim();
  const text = state.system;
  if (!name || !text.trim()) return;
  const old = readPrompts().find((p) => p.name === name);
  if (old && old.text !== text && !await confirmAction("같은 이름에 덮어쓸까요?", `저장된 "${name}" 내용이 지금 내용으로 바뀝니다.`, "덮어쓰기")) return;
  const rest = readPrompts().filter((p) => p.name !== name);
  if (!write(PROMPTS, [...rest, { name, text }].sort((a, b) => a.name.localeCompare(b.name, "ko")))) return;
  state.name = name;
  save();
  renderPrompts();
  $("save-prompt").textContent = "저장됨";
  setTimeout(() => { $("save-prompt").textContent = "저장"; }, 1500);
  announce(`${name} 프롬프트를 저장했습니다.`);
}

// --- 대화 -------------------------------------------------------------------
function newChat() {
  controller?.abort();
  controller = null;
  picked = null;
  state.messages = [];
  save();
  renderMessages();
  renderSent();
  renderComposer();
  $("input").focus();
}

async function send() {
  if (!canSend()) return;
  const model = models.find((m) => m.id === state.model);
  const { messages } = state;
  messages.push({ role: "user", content: $("input").value.trim() });
  $("input").value = "";
  const request = { model: model.id, system: state.system, messages: buildHistory(messages), stream: state.stream };
  const answer = { role: "assistant", content: "", modelName: model.name, pending: true, sent: null };
  messages.push(answer);
  const own = controller = new AbortController();
  picked = null;
  save();
  renderMessages();
  renderSent();
  renderComposer();
  $("scroller").scrollTop = $("scroller").scrollHeight;
  announce("답변을 생성하고 있습니다.");

  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let first = null;
  let usage = null;
  let reason = "error";
  const showSent = (sent) => { answer.sent = sent ?? null; if (state.messages === messages) renderSent(); };
  const finish = (result) => {
    ({ usage, finish_reason: reason } = result);
    const notes = [];
    if (reason === "length") notes.push("최대 출력 토큰에 도달해 답변이 잘렸습니다.");
    if (reason === "content_filter") notes.push("콘텐츠 정책에 따라 답변이 중단됐습니다.");
    if (result.trimmed) notes.push("대화가 길어 오래된 메시지는 모델에 보내지 않았습니다.");
    answer.note = notes.join(" ");
    if (!answer.content.trim()) Object.assign(answer, { content: "", error: "모델이 빈 답변을 보냈습니다." });
  };

  try {
    const response = await fetch("/api/dev/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: own.signal,
    });
    if (!response.ok) {
      const { detail, sent } = await response.json().catch(() => ({}));
      showSent(sent);
      throw new Error(typeof detail === "string" ? detail : `요청을 처리하지 못했습니다. (${response.status})`);
    }
    if (request.stream) {
      let ended = false;
      for await (const event of readEvents(response)) {
        if (event.type === "request") showSent(event.sent);
        else if (event.type === "delta") { first ??= elapsed(); answer.content += event.text; }
        else if (event.type === "error") { usage = event.usage; throw new Error(event.message); }
        else if (event.type === "done") { finish(event); ended = true; }
        if (state.messages === messages) refreshLast();
      }
      if (!ended) throw new Error("답변이 끝나기 전에 연결이 끊겼습니다.");
    } else {
      const result = await response.json();
      showSent(result.sent);
      answer.content = result.text;
      if (result.text) first = elapsed();
      finish(result);
    }
  } catch (error) {
    if (own.signal.aborted) {
      answer.note = "답변 생성을 중지했습니다.";
      reason = "aborted";
    } else {
      answer.error = error instanceof TypeError ? "서버에 연결하지 못했습니다. 로컬 서버가 켜져 있는지 확인해 주세요." : error.message;
      reason = "error";
    }
  }
  answer.pending = false;
  answer.metric = { ...usage, first, total: elapsed(), finish: reason };
  if (state.messages !== messages) return; // 그사이 새 대화를 시작했다
  controller = null;
  save();
  refreshLast();
  renderSent();
  renderComposer();
  announce(answer.error || answer.note || "답변이 완료됐습니다.");
}

// --- 시작 -------------------------------------------------------------------
function bindEvents() {
  $("system").oninput = () => { state.system = $("system").value; renderPrompt(); };
  $("system").onchange = () => { save(); renderPrompts(); };
  $("prompt-name").oninput = renderPrompt;
  $("save-form").onsubmit = (event) => { event.preventDefault(); savePrompt(); };
  $("reset-system").onclick = async () => {
    if (unsaved() && !await confirmAction("프롬프트를 초기화할까요?", "저장하지 않은 내용이 지워집니다. 대화는 그대로 남습니다.", "초기화")) return;
    setPrompt("", "");
    $("system").focus();
  };
  $("new-chat").onclick = newChat;
  $("model").onchange = () => { state.model = $("model").value; save(); };
  $("stream").onchange = () => { state.stream = $("stream").checked; save(); };
  $("input").oninput = renderComposer;
  $("input").onkeydown = (event) => {
    // 한글 조합 중의 Enter는 글자 확정이므로 보내지 않는다. (Safari는 keyCode 229)
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    send();
  };
  $("composer").onsubmit = (event) => {
    event.preventDefault();
    if (controller) controller.abort();
    else send();
  };
  $("messages").onclick = async (event) => {
    const button = event.target.closest(".copy-code");
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.closest(".code-block").querySelector("pre").textContent);
      button.textContent = "복사됨";
    } catch { button.textContent = "복사 실패"; }
    setTimeout(() => { button.textContent = "복사"; }, 1500);
  };
  window.addEventListener("pagehide", save);
  window.addEventListener("storage", ({ key }) => { if (key === PROMPTS) renderPrompts(); });
}

async function start() {
  const stored = read(STATE, {});
  state = { ...state, ...stored, messages: Array.isArray(stored.messages) ? stored.messages : [] };
  for (const message of state.messages) {
    if (message.pending) Object.assign(message, { pending: false, note: "답변이 중간에 끊겼습니다." });
  }
  $("system").value = state.system;
  $("prompt-name").value = state.name;
  $("stream").checked = state.stream;
  bindEvents();
  renderMessages();
  renderSent();
  renderPrompt();
  renderPrompts();
  $("scroller").scrollTop = $("scroller").scrollHeight;
  try {
    const response = await fetch("/api/dev/models");
    if (!response.ok) throw new Error();
    ({ models, limits } = await response.json());
    if (!models.length) throw new Error();
  } catch {
    $("model").replaceChildren(make("option", {}, "모델 목록을 불러오지 못했습니다"));
    return;
  }
  if (!models.some((m) => m.id === state.model)) state.model = models[0].id;
  $("model").replaceChildren(...models.map((m) => make("option", { value: m.id }, m.name)));
  $("model").value = state.model;
  $("model").disabled = false;
  renderPrompt();
}

start();
