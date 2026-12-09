// Minimal OpenAI Chat Completions wrapper. Server-only — never import from
// a client component (would leak the API key into the bundle).
//
// We talk to OpenAI directly via fetch instead of pulling in the official
// SDK because all we need is a single endpoint and our own retry/timeout
// behaviour.

import { requireCredential } from "@/lib/credentials";

/** Vision-aware content part — gpt-4o(-mini) accepts a content array
 *  of `{type: "text"|"image_url"}` blocks alongside plain string. We
 *  use the array form only when the inbound message has an image, so
 *  the LLM can actually look at the photo. */
export type ChatContent =
  | string
  | Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } }
  >;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: ChatContent;
}

export interface ChatCompletionResponse {
  text: string;
  promptTokens: number;
  completionTokens: number;
  model: string;
  durationMs: number;
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  model?: string;
  error?: { message?: string; type?: string; code?: string };
}

export type ToolChatMessage =
  | ChatMessage
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type ChatToolDef = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ChatCompletionToolResponse = {
  content: string | null;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
  finishReason: string | null;
  promptTokens: number;
  completionTokens: number;
  model: string;
  durationMs: number;
};

async function resolveChatApiConfig(): Promise<{
  apiKey: string;
  baseUrl: string;
  extraHeaders: Record<string, string>;
  isOpenRouter: boolean;
}> {
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  if (openRouterKey) {
    return {
      apiKey: openRouterKey,
      baseUrl: "https://openrouter.ai/api/v1",
      extraHeaders: {
        "HTTP-Referer": "https://wa.hairscalptradingco.com",
        "X-Title": "AHL Messaging",
      },
      isOpenRouter: true,
    };
  }
  const apiKey = await requireCredential("openai_api_key", "OpenAI API key");
  return {
    apiKey,
    baseUrl: "https://api.openai.com/v1",
    extraHeaders: {},
    isOpenRouter: false,
  };
}

function isConnReset(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; cause?: { code?: string }; message?: string };
  return (
    e.code === "ECONNRESET" ||
    e.cause?.code === "ECONNRESET" ||
    /ECONNRESET/i.test(e.message ?? "")
  );
}

export async function chatCompletion(opts: {
  messages: ChatMessage[];
  model: string;
  temperature?: number;
  maxTokens?: number;
  /** Per-call abort timeout in ms. Defaults to 30s. */
  timeoutMs?: number;
  /** Force OpenAI to return strict JSON. Used by the extraction
   *  pipeline so we never get markdown-fenced or chatty replies. */
  jsonMode?: boolean;
}): Promise<ChatCompletionResponse> {
  const { apiKey, baseUrl, extraHeaders, isOpenRouter } = await resolveChatApiConfig();

  let finalModel = opts.model;
  if (isOpenRouter && !finalModel.includes("/")) {
    finalModel = `openai/${finalModel}`;
  }

  const startedAt = Date.now();
  const body: Record<string, unknown> = {
    model: finalModel,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.4,
    max_tokens: opts.maxTokens ?? 800,
  };
  if (opts.jsonMode) {
    body.response_format = { type: "json_object" };
  }

  // Node 20 undici keepalive can ECONNRESET on some VPS networks even when
  // curl works. Force connection close + one retry after reset.
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Connection: "close",
    ...extraHeaders,
  };

  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      break;
    } catch (err) {
      clearTimeout(timeoutId);
      if (attempt === 0 && isConnReset(err)) {
        await new Promise((r) => setTimeout(r, 2_000));
        continue;
      }
      throw err;
    }
  }
  if (!res) throw new Error("OpenAI fetch failed with no response");

  const json = (await res.json()) as OpenAIChatResponse;
  if (!res.ok || json.error) {
    throw new Error(
      json.error?.message || `OpenAI API ${res.status} ${res.statusText}`,
    );
  }

  const text = json.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) {
    throw new Error("OpenAI returned empty content");
  }

  return {
    text,
    promptTokens: json.usage?.prompt_tokens ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
    model: json.model ?? opts.model,
    durationMs: Date.now() - startedAt,
  };
}

/** Tool-calling chat completion (Copilot / Agent Mode). */
export async function chatCompletionWithTools(opts: {
  messages: ToolChatMessage[];
  tools: ChatToolDef[];
  model: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  toolChoice?: "auto" | "none";
}): Promise<ChatCompletionToolResponse> {
  const { apiKey, baseUrl, extraHeaders, isOpenRouter } = await resolveChatApiConfig();

  let finalModel = opts.model;
  if (isOpenRouter && !finalModel.includes("/")) {
    finalModel = `openai/${finalModel}`;
  }

  const startedAt = Date.now();
  const body: Record<string, unknown> = {
    model: finalModel,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 1200,
  };
  if (opts.tools.length > 0) {
    body.tools = opts.tools;
    body.tool_choice = opts.toolChoice ?? "auto";
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Connection: "close",
    ...extraHeaders,
  };

  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      opts.timeoutMs ?? 45_000,
    );
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      break;
    } catch (err) {
      clearTimeout(timeoutId);
      if (attempt === 0 && isConnReset(err)) {
        await new Promise((r) => setTimeout(r, 2_000));
        continue;
      }
      throw err;
    }
  }
  if (!res) throw new Error("OpenAI fetch failed with no response");

  const json = (await res.json()) as OpenAIChatResponse;
  if (!res.ok || json.error) {
    throw new Error(
      json.error?.message || `OpenAI API ${res.status} ${res.statusText}`,
    );
  }

  const msg = json.choices?.[0]?.message;
  const toolCalls = (msg?.tool_calls ?? []).map((t) => ({
    id: t.id,
    name: t.function.name,
    arguments: t.function.arguments,
  }));

  return {
    content: msg?.content?.trim() || null,
    toolCalls,
    finishReason: json.choices?.[0]?.finish_reason ?? null,
    promptTokens: json.usage?.prompt_tokens ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
    model: json.model ?? opts.model,
    durationMs: Date.now() - startedAt,
  };
}
