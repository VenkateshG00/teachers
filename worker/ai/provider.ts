/**
 * The provider interface.
 *
 * Two adapters, both with a free tier: Gemini and Groq (GroqCloud — NOT xAI's
 * Grok, which is a different company with no free tier). The interface earned
 * itself: adding Groq touched this file, the factory in service.ts and the
 * config, and no route handler at all.
 *
 * What the interface has to flatten: the two providers disagree about almost
 * every field name and about where the generated text sits in the response, and
 * they fail differently. Keeping that inside the adapters is why `AiOutcome` has
 * five cases and not an error string.
 *
 * What a provider is allowed to be: a function from a bounded request to validated
 * JSON. It has NO tools, NO callbacks and NO access to the database or the request
 * context. That is the structural answer to security checks 39 and 40 — a prompt
 * injection in a teacher's pasted textbook extract can at worst produce bad lesson
 * text, because there is nothing the model can call.
 *
 * An adapter is given its API key as a plain constructor argument, and a request
 * may be served by a different key of the same provider (a teacher's own key, or
 * the platform's second key). That changes nothing here: a key is a VALUE handed
 * to a function, not a capability the provider can use to reach anything else. An
 * adapter still cannot choose its key, look one up, or learn whose it is.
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
