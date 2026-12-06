export type EndpointValidationPolicy =
  | "loopback_only"
  | "https_or_loopback"
  | "https_only";

export type ValidatedEndpointResult =
  | {
      ok: true;
      baseUrl: string;
      origin: string;
      isLoopback: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

function isBlockedMetadataHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "169.254.169.254" || normalized === "metadata.google.internal") {
    return true;
  }
  if (normalized.startsWith("169.254.") || normalized.startsWith("fe80:")) {
    return true;
  }
  return false;
}

export function validateProviderEndpoint(
  rawUrl: string,
  policy: EndpointValidationPolicy,
): ValidatedEndpointResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "Endpoint URL must not be empty." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Endpoint URL is not a valid HTTP(S) URL." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "Endpoint URL must use the http:// or https:// scheme.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "Endpoint URL must not embed credentials.",
    };
  }

  if (!parsed.hostname || isBlockedMetadataHost(parsed.hostname)) {
    return {
      ok: false,
      reason: "Endpoint host is not permitted.",
    };
  }

  const isLoopback = isLoopbackHostname(parsed.hostname);

  if (policy === "loopback_only" && !isLoopback) {
    return {
      ok: false,
      reason:
        "Local model servers only allow loopback endpoints (localhost, 127.0.0.1, or ::1).",
    };
  }

  if (policy === "https_only" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "Hosted API gateway endpoints must use https://.",
    };
  }

  if (
    policy === "https_or_loopback" &&
    parsed.protocol !== "https:" &&
    !isLoopback
  ) {
    return {
      ok: false,
      reason:
        "Remote gateway endpoints must use https://; http:// is only allowed for loopback hosts.",
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const baseUrl = `${parsed.origin}${cleanPath}`;

  return {
    ok: true,
    baseUrl,
    origin: parsed.origin,
    isLoopback,
  };
}

export function isNonPlaceholderSetting(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(
    trimmed &&
      trimmed !== "your-api-key-here" &&
      trimmed !== "changeme" &&
      trimmed !== "sk-..." &&
      trimmed !== "sk-ant-..." &&
      trimmed !== "sk-or-...",
  );
}

export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export function extractOpenAiChatContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0] as {
    message?: { content?: unknown };
    delta?: { content?: unknown };
  };
  const content = first?.message?.content ?? first?.delta?.content;
  return typeof content === "string" ? content : "";
}

export function extractOpenAiModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const item of data) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { id?: unknown }).id === "string"
    ) {
      const id = (item as { id: string }).id.trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

export async function* streamOpenAiChatResponse(
  response: Response,
): AsyncIterable<string> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const chunk = JSON.parse(data) as unknown;
            const text = extractOpenAiChatContent(chunk);
            if (text) yield text;
          } catch {
            /* Ignore malformed SSE keepalive frames */
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }

  const payload = (await response.json()) as unknown;
  const text = extractOpenAiChatContent(payload);
  if (text) {
    yield text;
  }
}
