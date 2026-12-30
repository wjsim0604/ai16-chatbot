// 요청별 성능 기록. 대화 내용은 저장하지 않고, 이 브라우저에만 남긴다.

const KEY = "chat:metrics";
const LIMIT = 500;
const STALE_MS = 6 * 60 * 1000; // 서버 최대 실행 시간(5분)보다 길면 끝을 기록하지 못한 요청

const FINISH = {
  stop: "정상 종료",
  length: "출력 토큰 한도 도달",
  content_filter: "콘텐츠 정책",
  tool_calls: "도구 호출",
  aborted: "사용자 중지",
  interrupted: "페이지를 벗어남",
  error: "오류",
};

const $ = (id) => document.getElementById(id);
const active = new Map(); // 진행 중인 기록 ID -> 시작 시각(performance.now)

function read() {
  try {
    const records = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function write(records) {
  try {
    localStorage.setItem(KEY, JSON.stringify(records.slice(-LIMIT)));
  } catch { /* 저장 공간 부족: 기록 때문에 대화를 막지 않는다 */ }
  render();
}

// 다른 탭의 기록을 덮어쓰지 않도록 매번 다시 읽고 고친다.
const patch = (id, values) => write(read().map((r) => (r.id === id ? { ...r, ...values } : r)));

export function startMetric({ model, stream }) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let first = null;
  active.set(id, elapsed);
  write([...read(), { id, at: Date.now(), model, stream, finish: null }]);
  return {
    firstText() { first ??= elapsed(); },
    end({ finish, usage, error }) {
      const total = elapsed();
      active.delete(id);
      const result = {
        first, total, finish, error,
        input: usage?.input ?? null, output: usage?.output ?? null, reasoning: usage?.reasoning ?? null,
        cost: usage?.cost ?? null,
      };
      patch(id, result);
      return result;
    },
  };
}

// --- 화면 -------------------------------------------------------------------
function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const seconds = (ms) => (ms == null ? "–" : `${(ms / 1000).toFixed(2)}초`);
const count = (n) => (n == null ? "–" : n.toLocaleString());
const clock = new Intl.DateTimeFormat("ko-KR", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

// 대화 화면의 답변 아래에 붙는 요약
export function metricSummary({ first, total, input, output, reasoning, cost, finish }) {
  const items = [
    ["첫 본문", seconds(first)],
    ["전체", seconds(total)],
    ["입력", `${count(input)}토큰`],
    ["출력", `${count(output)}토큰${reasoning ? ` (추론 ${count(reasoning)})` : ""}`],
    ["비용", cost == null ? "–" : `$${Number(cost.toFixed(8)).toLocaleString("en-US", { maximumFractionDigits: 8 })}`],
    ["종료", FINISH[finish] ?? finish],
  ].filter(([, value]) => !value.startsWith("–"));
  return make("dl", { className: "reply-metric" },
    ...items.map(([label, value]) => make("div", {}, make("dt", {}, label), make("dd", {}, value))));
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function finishCell(record) {
  if (!record.finish) {
    return make("td", {}, Date.now() - record.at > STALE_MS ? "기록 끊김" : "진행 중");
  }
  const cell = make("td", {}, FINISH[record.finish] ?? record.finish);
  if (record.finish === "error") cell.className = "error";
  if (record.error) cell.append(make("small", {}, record.error));
  return cell;
}

function row(record) {
  const output = make("td", { className: "number" }, count(record.output));
  if (record.reasoning) output.append(make("small", {}, `추론 ${count(record.reasoning)}`));
  return make("tr", {},
    make("td", {}, clock.format(record.at)),
    make("th", { scope: "row" }, record.model),
    make("td", {}, record.stream ? "Stream" : "일괄"),
    make("td", { className: "number" }, seconds(record.first)),
    make("td", { className: "number" }, seconds(record.total)),
    make("td", { className: "number" }, count(record.input)),
    output,
    finishCell(record));
}

function renderFilter(records) {
  const filter = $("metric-model");
  const names = [...new Set(records.map((r) => r.model))].sort();
  const chosen = names.includes(filter.value) ? filter.value : "";
  filter.replaceChildren(
    make("option", { value: "" }, "모든 모델"),
    ...names.map((name) => make("option", { value: name }, name)));
  filter.value = chosen;
  return chosen;
}

export function render() {
  if ($("monitor").hidden) return;
  const all = read();
  const model = renderFilter(all);
  const records = all.filter((r) => !model || r.model === model);
  // 실패하거나 중지한 요청은 응답 시간을 왜곡하므로 중앙값에서 뺀다.
  const done = records.filter((r) => r.finish && !["error", "aborted", "interrupted"].includes(r.finish));
  const failed = records.filter((r) => r.finish === "error").length;
  const sum = (key) => (records.some((r) => r[key] != null) ? records.reduce((n, r) => n + (r[key] ?? 0), 0) : null);
  const stats = [
    ["요청", count(records.length), failed ? `오류 ${count(failed)}건` : ""],
    ["첫 본문 수신", seconds(median(done.filter((r) => r.stream && r.first != null).map((r) => r.first))), "중앙값, Stream만"],
    ["전체 응답", seconds(median(done.map((r) => r.total))), "중앙값"],
    ["입력 토큰", count(sum("input")), "합계"],
    ["출력 토큰", count(sum("output")), "합계, 추론 포함"],
  ];
  $("metric-stats").replaceChildren(
    ...stats.map(([label, value, note]) => make("div", {}, make("dt", {}, label), make("dd", {}, value, make("small", {}, note)))));
  $("metric-rows").replaceChildren(...records.toReversed().map(row));
  $("metric-table").hidden = $("metric-stats").hidden = !records.length;
  $("metric-empty").hidden = !!records.length;
  $("metric-clear").disabled = !all.length;
}

export function initMonitor(confirmAction) {
  $("metric-model").onchange = render;
  $("metric-clear").onclick = async () => {
    const ok = await confirmAction("모니터링 기록을 삭제할까요?", "이 브라우저의 요청 기록이 모두 삭제되며 되돌릴 수 없습니다. 대화는 그대로 남습니다.");
    if (!ok) return;
    // 진행 중인 요청은 끝날 때 결과를 기록해야 하므로 남긴다.
    write(read().filter((r) => active.has(r.id)));
  };
  window.addEventListener("storage", ({ key }) => { if (key === KEY || key === null) render(); });
  window.addEventListener("pagehide", () => {
    for (const [id, elapsed] of active) patch(id, { finish: "interrupted", total: elapsed() });
  });
}
