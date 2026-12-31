// 대화 화면과 개발자 화면이 함께 쓰는 함수

// 답을 받지 못한 질문은 다음 요청의 문맥에서 뺀다.
export function buildHistory(messages) {
  const history = [];
  for (const { role, content } of messages) {
    if (role === "assistant" && !content) history.pop();
    else history.push({ role, content });
  }
  // 서버 상한(200개) 안에서 최근 대화만 보낸다. 글자 수 기준 정리는 서버가 한다.
  return history.slice(-199);
}

export async function* readEvents(response) {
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
