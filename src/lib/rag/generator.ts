import { SearchResult } from "@/types/skill";
import { resolveActiveRegisteredProvider } from "@/lib/providers";

function buildSystemPrompt(results: SearchResult[]): string {
  if (results.length === 0) {
    return `You are an expert assistant for a Claude Code skill development workspace.
Skills are markdown prompt files stored in .claude/skills/ that automate tasks when invoked as /skill-name slash commands in Claude Code sessions.
No relevant skills were found for this query. Answer based on general Claude Code knowledge, or ask the user to clarify.`;
  }

  const contextBlocks = results
    .map(
      (r) =>
        `--- Source: ${r.chunk.skillName}.md (${r.chunk.sourceLines}, relevance: ${r.score.toFixed(2)}) ---\n${r.chunk.text}`,
    )
    .join("\n\n");

  return `You are an expert assistant for a Claude Code skill development workspace.
Skills are markdown prompt files stored in .claude/skills/ that automate tasks when invoked as /skill-name slash commands in Claude Code sessions.

Answer the user's question using the retrieved skill documentation below. Always cite which skill file your answer comes from (e.g., "from pr-description.md"). If the answer is not in the provided context, say so clearly and offer general guidance.

## Retrieved Context

${contextBlocks}`;
}

export async function* generateStream(
  query: string,
  results: SearchResult[],
): AsyncGenerator<string> {
  const systemPrompt = buildSystemPrompt(results);
  const { adapter } = resolveActiveRegisteredProvider();

  if (typeof adapter.generate !== "function") {
    throw new Error(
      `Active provider "${adapter.label}" does not support chat generation yet.`,
    );
  }

  const citations = results.map((r) => ({
    source: r.chunk.skillName,
    section: r.chunk.sourceLines,
    score: r.score,
  }));

  for await (const event of adapter.generate({
    prompt: query,
    context: systemPrompt,
    citations,
    timeoutMs: 90_000,
  })) {
    if (event.type === "text" && event.text) {
      yield event.text;
    } else if (event.type === "error") {
      throw new Error(event.message);
    }
  }
}
