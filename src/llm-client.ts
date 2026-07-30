import type { Env } from "./types";

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export interface CaptaincyAdvice {
  captain_pick: number;
  reasoning: string;
  alternatives_considered: number[];
  // Optional: which stored record backs this claim (e.g. "squad[0]",
  // "gameweek 8 snapshot", "preferences[2]"). Requested but not enforced
  // here — src/validate-advice.ts is what actually checks it, since a
  // missing citation is a flag, not a parse failure.
  cites?: string[];
}

export interface LlmClient {
  getCaptaincyAdvice(messages: ChatMessage[]): Promise<CaptaincyAdvice>;
}

export class LlmClientError extends Error {
  constructor(
    message: string,
    public readonly provider: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "LlmClientError";
  }
}

/** Strips a ```json ... ``` or ``` ... ``` fence if the model wrapped its
 * JSON in one despite being asked not to — common enough with Claude that
 * it's worth handling rather than failing on it. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return fenced ? fenced[1] : trimmed;
}

function parseCaptaincyAdvice(rawText: string, provider: string): CaptaincyAdvice {
  const jsonText = stripCodeFence(rawText);
  let parsed: CaptaincyAdvice;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new LlmClientError(
      `${provider} response was not valid JSON: ${rawText.slice(0, 500)}`,
      provider,
    );
  }
  if (typeof parsed.captain_pick !== "number" || typeof parsed.reasoning !== "string") {
    throw new LlmClientError(
      `${provider} response JSON didn't match the expected shape: ${rawText.slice(0, 500)}`,
      provider,
    );
  }
  return parsed;
}

// --- Qwen (DashScope), OpenAI-compatible chat completions ---

const DEFAULT_QWEN_BASE_URL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
const DEFAULT_QWEN_MODEL = "qwen-plus";

interface OpenAiCompatibleResponse {
  choices: { message: { content: string } }[];
}

class QwenClient implements LlmClient {
  constructor(private readonly env: Env) {}

  async getCaptaincyAdvice(messages: ChatMessage[]): Promise<CaptaincyAdvice> {
    if (!this.env.QWEN_API_KEY) {
      throw new LlmClientError("QWEN_API_KEY is not set", "qwen");
    }
    const baseUrl = this.env.QWEN_BASE_URL ?? DEFAULT_QWEN_BASE_URL;
    const model = this.env.QWEN_MODEL ?? DEFAULT_QWEN_MODEL;

    let res: Response;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.env.QWEN_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.2,
          response_format: { type: "json_object" },
        }),
      });
    } catch (err) {
      throw new LlmClientError(`Network error calling Qwen: ${(err as Error).message}`, "qwen");
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new LlmClientError(
        `Qwen API returned ${res.status} ${res.statusText}: ${bodyText.slice(0, 500)}`,
        "qwen",
        res.status,
      );
    }

    const data = await res.json<OpenAiCompatibleResponse>();
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new LlmClientError("Qwen response had no message content", "qwen");
    }
    return parseCaptaincyAdvice(content, "qwen");
  }
}

// --- Anthropic (Claude), Messages API — deliberately a different shape ---
// from Qwen's OpenAI-compatible one, to prove the LlmClient interface does
// real translation work rather than just swapping a base URL.

const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5";

interface AnthropicResponse {
  content: { type: string; text?: string }[];
}

class AnthropicClient implements LlmClient {
  constructor(private readonly env: Env) {}

  async getCaptaincyAdvice(messages: ChatMessage[]): Promise<CaptaincyAdvice> {
    if (!this.env.ANTHROPIC_API_KEY) {
      throw new LlmClientError("ANTHROPIC_API_KEY is not set", "anthropic");
    }
    const model = this.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL;

    // The Messages API has no "system" role in its messages array — system
    // content is a separate top-level field. And unlike OpenAI-compatible
    // APIs, it expects strictly alternating turns, so our two consecutive
    // "user" messages (manager context, then the question) get merged into
    // one rather than sent as two.
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const userContent = messages
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n\n");

    let res: Response;
    try {
      res = await fetch(ANTHROPIC_BASE_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.env.ANTHROPIC_API_KEY,
          "anthropic-version": ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1024,
          // No `temperature` — newer Claude models (including
          // claude-sonnet-5) reject it as deprecated. Consistency is
          // handled via the explicit JSON-shape instructions instead.
          system,
          messages: [{ role: "user", content: userContent }],
        }),
      });
    } catch (err) {
      throw new LlmClientError(
        `Network error calling Anthropic: ${(err as Error).message}`,
        "anthropic",
      );
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new LlmClientError(
        `Anthropic API returned ${res.status} ${res.statusText}: ${bodyText.slice(0, 500)}`,
        "anthropic",
        res.status,
      );
    }

    const data = await res.json<AnthropicResponse>();
    const text = data.content?.find((b) => b.type === "text")?.text;
    if (!text) {
      throw new LlmClientError("Anthropic response had no text content", "anthropic");
    }
    return parseCaptaincyAdvice(text, "anthropic");
  }
}

const PROVIDERS: Record<string, (env: Env) => LlmClient> = {
  qwen: (env) => new QwenClient(env),
  anthropic: (env) => new AnthropicClient(env),
};

/**
 * Selects the provider by env.MODEL_PROVIDER (default "qwen") — this is
 * the entire swap: no code path in src/advise.ts or src/manager-do.ts
 * knows or cares which provider is behind the LlmClient interface.
 */
export function createLlmClient(env: Env): LlmClient {
  const provider = env.MODEL_PROVIDER ?? "qwen";
  const factory = PROVIDERS[provider];
  if (!factory) {
    throw new LlmClientError(
      `Unknown MODEL_PROVIDER "${provider}". Valid values: ${Object.keys(PROVIDERS).join(", ")}`,
      provider,
    );
  }
  return factory(env);
}
