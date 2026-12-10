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

export const MAX_STREAM_BUFFER_BYTES = 1_048_576;
export const DEFAULT_MAX_ERROR_BODY_BYTES = 131_072;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

function isBlockedMetadataHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "0:0:0:0:0:0:0:0" ||
    normalized === "169.254.169.254" ||
    normalized === "metadata.google.internal" ||
    normalized === "metadata" ||
    normalized === "100.100.100.200" ||
    normalized === "fd00:ec2::254"
  ) {
    return true;
  }
  if (
    normalized.startsWith("169.254.") ||
    normalized.startsWith("fe80:") ||
    normalized.startsWith("::ffff:127.") ||
    normalized.startsWith("::ffff:7f00:") ||
    normalized.startsWith("::ffff:169.254.") ||
    normalized.startsWith("::ffff:a9fe:") ||
    normalized === "::ffff:0.0.0.0" ||
    normalized === "::ffff:0:0"
  ) {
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
      !/^[a-z]+(?:-[a-z]+)*-\.\.\.$/i.test(trimmed),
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
      redirect: init.redirect ?? "error",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes = DEFAULT_MAX_ERROR_BODY_BYTES,
): Promise<string> {
  if (!response.body) {
    return (await response.text().catch(() => "")).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value) continue;
      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) break;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      text += decoder.decode(chunk, { stream: true });
      totalBytes += chunk.byteLength;
      if (totalBytes >= maxBytes) break;
    }
    text += decoder.decode();
    return text;
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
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
    let finished = false;

    const processLine = (line: string): string | null => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return null;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") return null;
      try {
        const chunk = JSON.parse(data) as unknown;
        return extractOpenAiChatContent(chunk) || null;
      } catch {
        /* Ignore malformed SSE keepalive frames */
        return null;
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_STREAM_BUFFER_BYTES) {
          throw new Error("SSE stream buffer exceeded maximum size limit.");
        }
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const text = processLine(line);
          if (text) yield text;
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        const text = processLine(buffer);
        if (text) yield text;
      }
    } finally {
      if (!finished) {
        await reader.cancel().catch(() => {});
      }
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
