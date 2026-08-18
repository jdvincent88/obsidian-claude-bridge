import { requestUrl } from "obsidian";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface StreamOptions {
  apiKey: string;
  model: string;
  maxTokens: number;
  temperature: number;
  system: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  onText: (delta: string) => void;
}

const API = "https://api.anthropic.com/v1/messages";
const VERSION = "2023-06-01";

function headers(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": VERSION,
    // Required for direct calls from a browser-like environment (Obsidian is Electron).
    "anthropic-dangerous-direct-browser-access": "true",
  };
}

function friendlyError(status: number, body: string): string {
  let detail = body;
  try {
    const j = JSON.parse(body);
    detail = j?.error?.message ?? body;
  } catch {
    /* keep raw */
  }
  if (status === 401) return "Invalid API key — check Settings → Claude Bridge.";
  if (status === 403) return `Forbidden: ${detail}`;
  if (status === 404) return `Unknown model: ${detail}`;
  if (status === 429) return "Rate limited by the API. Wait a moment and retry.";
  if (status >= 500) return `Anthropic API error (${status}). Try again.`;
  return `API error ${status}: ${detail}`;
}

/**
 * Stream a completion, calling onText for each delta.
 * Falls back to a non-streaming request if streaming is unavailable.
 */
export async function streamMessage(opts: StreamOptions): Promise<string> {
  if (!opts.apiKey) {
    throw new Error("No Anthropic API key set — add one in Settings → Claude Bridge.");
  }

  const body = JSON.stringify({
    model: opts.model,
    max_tokens: opts.maxTokens,
    temperature: opts.temperature,
    system: opts.system,
    messages: opts.messages,
    stream: true,
  });

  let res: Response;
  try {
    res = await fetch(API, {
      method: "POST",
      headers: headers(opts.apiKey),
      body,
      signal: opts.signal,
    });
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    // network/CORS problem — fall back to the non-streaming path
    return nonStreamingMessage(opts);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(friendlyError(res.status, text));
  }
  if (!res.body) return nonStreamingMessage(opts);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE frames are separated by a blank line
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);

      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const evt = JSON.parse(payload);
          if (
            evt.type === "content_block_delta" &&
            evt.delta?.type === "text_delta" &&
            typeof evt.delta.text === "string"
          ) {
            full += evt.delta.text;
            opts.onText(evt.delta.text);
          } else if (evt.type === "error") {
            throw new Error(evt.error?.message ?? "stream error");
          }
        } catch (e) {
          if (e instanceof SyntaxError) continue; // partial frame
          throw e;
        }
      }
    }
  }

  return full;
}

/** Non-streaming fallback via Obsidian's requestUrl (bypasses CORS entirely). */
export async function nonStreamingMessage(opts: StreamOptions): Promise<string> {
  const res = await requestUrl({
    url: API,
    method: "POST",
    headers: headers(opts.apiKey),
    body: JSON.stringify({
      model: opts.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      system: opts.system,
      messages: opts.messages,
    }),
    throw: false,
  });

  if (res.status >= 400) {
    throw new Error(friendlyError(res.status, res.text ?? ""));
  }

  const parts = (res.json?.content ?? []) as Array<{ type: string; text?: string }>;
  const text = parts
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  if (text) opts.onText(text);
  return text;
}
