/**
 * The provider interface.
 *
 * One active provider at launch (Gemini). The interface exists so a Claude, OpenAI,
 * Grok or Workers AI adapter can be added later "when a real need and an approved
 * free configuration exist" — not as speculative abstraction, but because the brief
 * names that requirement and because it keeps provider-specific JSON out of the
 * route handlers.
 *
 * What a provider is allowed to be: a function from a bounded request to validated
 * JSON. It has NO tools, NO callbacks and NO access to the database or the request
 * context. That is the structural answer to security checks 39 and 40 — a prompt
 * injection in a teacher's pasted textbook extract can at worst produce bad lesson
 * text, because there is nothing the model can call.
 */

export interface AiRequest {
  /** Developer-authored instructions. Never contains user input. */
  readonly system: string;
  /** The task, assembled by worker/ai/prompts.ts with untrusted parts delimited. */
  readonly user: string;
  /** JSON Schema the response must satisfy. Enforced by the provider and re-checked. */
  readonly responseSchema: Record<string, unknown>;
  readonly maxOutputTokens: number;
  readonly temperature: number;
  readonly timeoutMs: number;
}

export type AiOutcome =
  | { readonly status: 'ok'; readonly data: unknown; readonly usage: AiUsage; readonly latencyMs: number }
  | { readonly status: 'invalid_output'; readonly reason: string; readonly latencyMs: number }
  | { readonly status: 'timeout'; readonly latencyMs: number }
  | { readonly status: 'quota'; readonly latencyMs: number }
  | { readonly status: 'error'; readonly reason: string; readonly latencyMs: number };

export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  generate(request: AiRequest): Promise<AiOutcome>;
}
