/**
 * test-utils/derived-rebuild-chat-server.ts — 파생물 다시 만들기 시험용 로컬 HTTP 서버(Ollama `/api/chat`, stream=false).
 *
 * 한 서버가 두 종류의 요청을 받는다(2026-12-08 단계 F 설계 3.9, R80):
 *   - 충돌 판정 요청 — 마지막 사용자 메시지가 JSON {"A","B"}(C 의 conflict-judge). judge 함수가 답하고 따로 센다.
 *   - 그 밖의 요청은 추출 요청 — extract 함수가 답한다. 추출 문구 전체(prompt)를 넘겨 시험이 본문별로 답을 고르게 한다.
 * 답은 정상 본문, HTTP 오류 상태, 연결 끊기(응답 머리를 보낸 뒤 본문 흐름을 오류로 끝낸다) 가운데 하나다. 실제 OllamaClient 가
 * 이 서버를 부른다 — LlmClient 를 흉내 내는 객체가 아니다(test-utils/conflict-judge-chat-server.ts 와 같은 방식).
 * 운영 코드는 import 하지 않는다.
 */

export type ChatReply =
  | { kind: "ok"; content: string; doneReason?: "stop" | "length" }
  | { kind: "status"; status: number; body: string }
  | { kind: "drop" };

export interface JudgeRequest { a: string; b: string }

export interface DerivedRebuildChatServer {
  readonly url: string;
  /** 지금까지 받은 추출 요청의 문구(도착 순서). */
  extractPrompts(): readonly string[];
  /** 지금까지 받은 충돌 판정 요청(도착 순서). */
  judgeRequests(): readonly JudgeRequest[];
  stop(): void;
}

/** 추출 결과 배열을 정상 답으로. */
export function extractionReply(items: ReadonlyArray<{ content: string; memoryType?: string; importance?: number }>): ChatReply {
  return {
    kind: "ok",
    content: JSON.stringify(items.map((item) => ({
      content: item.content, memoryType: item.memoryType ?? "fact", importance: item.importance ?? 0.8,
    }))),
  };
}

function parseJudge(prompt: string): JudgeRequest | null {
  try {
    const parsed = JSON.parse(prompt) as { A?: unknown; B?: unknown };
    return typeof parsed.A === "string" && typeof parsed.B === "string" ? { a: parsed.A, b: parsed.B } : null;
  } catch {
    return null;
  }
}

function okResponse(content: string, doneReason: "stop" | "length"): Response {
  return Response.json({
    model: "test-model",
    message: { role: "assistant", content },
    done: true,
    done_reason: doneReason,
    prompt_eval_count: 10,
    eval_count: 10,
  });
}

/** 머리는 200 으로 보내고 본문 흐름을 오류로 끝낸다 — 클라이언트는 본문을 읽다가 연결 오류를 만난다. */
function droppedResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"model\":\"test-model\",\"message\":"));
      controller.error(new Error("test server dropped the connection"));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

export function startDerivedRebuildChatServer(handlers: {
  extract: (prompt: string, index: number) => ChatReply | Promise<ChatReply>;
  /** 판정 요청 답. 없으면 판정 요청은 500 과 사유로 끝난다(시험이 조용히 지나가지 않게). */
  judge?: (request: JudgeRequest, index: number) => ChatReply;
}): DerivedRebuildChatServer {
  const extractPrompts: string[] = [];
  const judgeRequests: JudgeRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || path !== "/api/chat") {
        return new Response(`unexpected ${req.method} ${path}`, { status: 404 });
      }
      const body = await req.json() as { messages: Array<{ content: string }> };
      const prompt = body.messages.map((message) => message.content).join("\n");
      const last = body.messages.at(-1)?.content ?? "";
      const judge = parseJudge(last);
      let reply: ChatReply;
      if (judge !== null) {
        const index = judgeRequests.length;
        judgeRequests.push(judge);
        if (handlers.judge === undefined) return new Response("judge request not expected by this test", { status: 500 });
        reply = handlers.judge(judge, index);
      } else {
        const index = extractPrompts.length;
        extractPrompts.push(prompt);
        reply = await handlers.extract(prompt, index);
      }
      if (reply.kind === "status") return new Response(reply.body, { status: reply.status });
      if (reply.kind === "drop") return droppedResponse();
      return okResponse(reply.content, reply.doneReason ?? "stop");
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    extractPrompts: () => extractPrompts,
    judgeRequests: () => judgeRequests,
    stop: () => server.stop(true),
  };
}
