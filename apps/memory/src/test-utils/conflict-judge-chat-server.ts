/**
 * test-utils/conflict-judge-chat-server.ts — 충돌 판정 시험용 로컬 HTTP 서버(Ollama `/api/chat`, stream=false).
 *
 * 마지막 사용자 메시지(판정 문구의 JSON {"A","B"})를 읽어, 시험이 정한 함수로 답 본문과 종료 사유를 돌려준다. 실제
 * OllamaClient 가 이 서버를 부르고 실제 판정기(createConflictJudge)가 응답을 해석한다 — LlmClient 를 흉내 내는 객체가
 * 아니다(test-utils/prompt-ollama-chat-server.ts 와 같은 방식). 잘림은 done_reason "length" 로 낸다(OllamaClient 가
 * stopReason "max_tokens" 로 바꾼다). 판정 문구가 아닌 요청은 500 과 사유로 돌려 시험이 조용히 지나가지 않게 한다.
 * 운영 코드는 import 하지 않는다.
 */

export interface ConflictJudgeChatRequest {
  a: string;
  b: string;
  /** 요청의 temperature(다시 묻기는 0.3). */
  temperature: number | undefined;
}

export interface ConflictJudgeChatReply {
  /** 어시스턴트 응답 본문. */
  content: string;
  /** 기본 "stop". "length" 면 출력 한도 잘림. */
  doneReason?: "stop" | "length";
}

export interface ConflictJudgeChatServer {
  /** http://127.0.0.1:<port> — OllamaClient.baseUrl 로 쓴다. */
  readonly url: string;
  /** 지금까지 받은 판정 요청(도착 순서). */
  requests(): readonly ConflictJudgeChatRequest[];
  stop(): void;
}

/** 정해 둔 판정 값을 JSON 답으로 만든다. */
export function verdictReply(verdict: "contradiction" | "compatible"): ConflictJudgeChatReply {
  return { content: JSON.stringify({ verdict }) };
}

export function startConflictJudgeChatServer(
  answer: (request: ConflictJudgeChatRequest, index: number) => ConflictJudgeChatReply,
): ConflictJudgeChatServer {
  const received: ConflictJudgeChatRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || path !== "/api/chat") {
        return new Response(`unexpected ${req.method} ${path}`, { status: 404 });
      }
      const body = await req.json() as { messages: Array<{ content: string }>; options?: { temperature?: number } };
      const prompt = body.messages.at(-1)?.content ?? "";
      let pair: { A?: unknown; B?: unknown };
      try {
        pair = JSON.parse(prompt) as { A?: unknown; B?: unknown };
      } catch {
        return new Response(`not a conflict judge prompt: ${prompt.slice(0, 200)}`, { status: 500 });
      }
      if (typeof pair.A !== "string" || typeof pair.B !== "string") {
        return new Response(`conflict judge prompt has no A/B strings: ${prompt.slice(0, 200)}`, { status: 500 });
      }
      const request: ConflictJudgeChatRequest = { a: pair.A, b: pair.B, temperature: body.options?.temperature };
      const index = received.length;
      received.push(request);
      const reply = answer(request, index);
      return Response.json({
        model: "test-judge",
        message: { role: "assistant", content: reply.content },
        done: true,
        done_reason: reply.doneReason ?? "stop",
        prompt_eval_count: 10,
        eval_count: 5,
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests: () => received,
    stop: () => server.stop(true),
  };
}
