import { retrieve } from "@/lib/rag/retriever";
import { generateStream } from "@/lib/rag/generator";
import { ensureFreshIndex } from "@/lib/store";
import {
  forbidNonLocalCliRequest,
  withLocalDeviceGuard,
} from "@/lib/local-access";
import { isClaudeCliEnabled, sanitizeCliOutput } from "@/lib/rag/llm-config";
import {
  resolveActiveRegisteredProvider,
  sanitizeProviderText,
} from "@/lib/providers";
import { isRoutingCapability } from "@/lib/providers/routing";
import type { ProviderRoutingCapability } from "@/lib/providers/types";
import { readJsonObject } from "@/lib/api/request";
import { jsonError } from "@/lib/api/responses";

export const runtime = "nodejs";

function sanitizeStreamError(message: string): string {
  return sanitizeProviderText(sanitizeCliOutput(message));
}

function streamError(message: string): Response {
  const safeMessage = sanitizeStreamError(message);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(JSON.stringify({ type: "citations", sources: [] }) + "\n"),
      );
      controller.enqueue(
        encoder.encode(JSON.stringify({ type: "error", message: safeMessage }) + "\n"),
      );
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

interface ChatRequest {
  query: string;
  capability: ProviderRoutingCapability | null;
}

async function readChatRequest(request: Request): Promise<ChatRequest | null> {
  const body = await readJsonObject(request);
  const query = body?.query;
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  if (!trimmed) return null;
  const rawCapability = body?.capability;
  if (rawCapability === undefined || rawCapability === null) {
    return { query: trimmed, capability: "default" };
  }
  return {
    query: trimmed,
    capability: isRoutingCapability(rawCapability) ? rawCapability : null,
  };
}

export const POST = withLocalDeviceGuard(async (request: Request) => {
  const chatRequest = await readChatRequest(request);

  if (!chatRequest) {
    return jsonError("query is required", 400);
  }
  if (!chatRequest.capability) {
    return jsonError("Unsupported routing capability.", 400);
  }
  const { query, capability } = chatRequest;

  const { activeProviderId, adapter } = resolveActiveRegisteredProvider();

  if (activeProviderId === "claude_code_cli") {
    const forbidden = forbidNonLocalCliRequest(request);

    if (forbidden) return forbidden;

    if (!isClaudeCliEnabled()) {
      return jsonError(
        "Local Claude CLI mode is disabled. Set ENABLE_LOCAL_CLAUDE_CLI=true to use it.",
        403,
      );
    }
  } else if (adapter.kind === "agent_cli") {
    const forbidden = forbidNonLocalCliRequest(request);
    if (forbidden) return forbidden;
  }

  const allowLocalCli = forbidNonLocalCliRequest(request) === null;

  let index;
  try {
    index = await ensureFreshIndex();
  } catch (error) {
    return streamError(
      error instanceof Error ? error.message : "Unable to build RAG index.",
    );
  }

  const results = retrieve(query, index, 5);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      // First line: citations metadata
      const citationLine =
        JSON.stringify({
          type: "citations",
          sources: results.map((r) => ({
            skillName: r.chunk.skillName,
            section: r.chunk.sourceLines,
            score: Math.round(r.score * 100) / 100,
            preview: r.chunk.text.slice(0, 250),
          })),
        }) + "\n";

      controller.enqueue(encoder.encode(citationLine));

      try {
        for await (const textChunk of generateStream(query, results, {
          capability,
          allowAgentCli: allowLocalCli,
        })) {
          controller.enqueue(
            encoder.encode(
              JSON.stringify({ type: "text", text: textChunk }) + "\n",
            ),
          );
        }
      } catch (err) {
        const msg = sanitizeStreamError(
          err instanceof Error ? err.message : "Unknown error",
        );
        controller.enqueue(
          encoder.encode(
            JSON.stringify({ type: "error", message: msg }) + "\n",
          ),
        );
      }

      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
});
