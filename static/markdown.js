// 모델 출력은 신뢰할 수 없으므로 innerHTML 없이 DOM 노드만 만든다.

const INLINE =
  /(`+)([\s\S]+?)\1|\*\*(?=\S)([\s\S]+?)\*\*|~~(?=\S)([\s\S]+?)~~|(?<![\w*])\*(?=\S)([^*\n]+?)\*(?![\w*])|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function el(tag, ...children) {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

function inline(text) {
  const out = document.createDocumentFragment();
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    out.append(text.slice(end, match.index));
    const [all, , code, bold, strike, italic, label, url] = match;
    if (code !== undefined) out.append(el("code", code.trim() || code));
    else if (bold !== undefined) out.append(el("strong", inline(bold)));
    else if (strike !== undefined) out.append(el("s", inline(strike)));
    else if (italic !== undefined) out.append(el("em", inline(italic)));
    else {
      const link = el("a", label);
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer nofollow";
      out.append(link);
    }
    end = match.index + all.length;
  }
  out.append(text.slice(end));
  return out;
}

function cells(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll("\\|", "|"));
}

const isTable = (lines, i) =>
  lines[i].includes("|") && lines[i + 1]?.includes("-") && lines[i + 1].includes("|") && DIVIDER.test(lines[i + 1]);

const startsBlock = (lines, i) =>
  !lines[i].trim() || FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) ||
  ITEM.test(lines[i]) || /^\s*>/.test(lines[i]) || isTable(lines, i);

const indentOf = (line) => line.length - line.trimStart().length;

function codeBlock(code, language) {
  const copy = el("button", "복사");
  copy.type = "button";
  copy.className = "copy-code";
  const bar = el("div", el("span", language || "코드"), copy);
  bar.className = "code-bar";
  const block = el("div", bar, el("pre", el("code", code)));
  block.className = "code-block";
  return block;
}

function list(lines, start) {
  const [, space, marker] = lines[start].match(ITEM);
  const ordered = /\d/.test(marker);
  const node = document.createElement(ordered ? "ol" : "ul");
  if (ordered) node.start = parseInt(marker, 10);
  let i = start;
  while (i < lines.length) {
    const match = lines[i].match(ITEM);
    if (!match || match[1].length !== space.length || /\d/.test(match[2]) !== ordered) break;
    const body = [match[3]];
    i++;
    while (i < lines.length) {
      let next = i;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next === lines.length || indentOf(lines[next]) <= space.length) break;
      for (; i < next; i++) body.push("");
      body.push(lines[i++]);
    }
    const rest = body.slice(1).filter((line) => line.trim());
    const indent = rest.length ? Math.min(...rest.map(indentOf)) : 0;
    node.append(el("li", blocks([body[0], ...body.slice(1).map((line) => line.slice(indent))])));
    let next = i;
    while (next < lines.length && !lines[next].trim()) next++;
    if (next > i && next < lines.length && ITEM.test(lines[next]) && indentOf(lines[next]) === space.length) i = next;
  }
  return [node, i];
}

function table(lines, start) {
  const head = cells(lines[start]);
  const row = (tag, values) => el("tr", ...head.map((_, n) => el(tag, inline(values[n] ?? ""))));
  const body = document.createElement("tbody");
  let i = start + 2;
  while (i < lines.length && lines[i].trim() && lines[i].includes("|")) body.append(row("td", cells(lines[i++])));
  const wrap = el("div", el("table", el("thead", row("th", head)), body));
  wrap.className = "table-wrap";
  return [wrap, i];
}

function blocks(lines) {
  const out = document.createDocumentFragment();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(FENCE);
    const heading = line.match(HEADING);
    if (!line.trim()) {
      i++;
    } else if (fence) {
      const code = [];
      const close = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.append(codeBlock(code.join("\n"), fence[2]));
    } else if (heading) {
      out.append(el(`h${Math.min(heading[1].length + 2, 6)}`, inline(heading[2])));
      i++;
    } else if (RULE.test(line)) {
      out.append(el("hr"));
      i++;
    } else if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*> ?/, ""));
      out.append(el("blockquote", blocks(quote)));
    } else if (ITEM.test(line)) {
      const [node, next] = list(lines, i);
      out.append(node);
      i = next;
    } else if (isTable(lines, i)) {
      const [node, next] = table(lines, i);
      out.append(node);
      i = next;
    } else {
      const text = [lines[i++]];
      while (i < lines.length && !startsBlock(lines, i)) text.push(lines[i++]);
      out.append(el("p", inline(text.join("\n"))));
    }
  }
  return out;
}

export const renderMarkdown = (text) => blocks(text.replaceAll("\r\n", "\n").split("\n"));
