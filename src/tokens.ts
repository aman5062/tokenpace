export interface Tokens {
  input: number;
  output: number;
}

/** Tokens a reply says it used. Understands OpenAI and Anthropic `usage` objects. */
export function usageFrom(result: unknown): Tokens | undefined {
  const usage = (result as any)?.usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const input = usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? usage.promptTokens;
  const output = usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.completionTokens;
  if (typeof input !== 'number') return undefined;
  // Anthropic reports tokens written to the cache separately, and they count towards the limit.
  const written = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0;
  return { input: input + written, output: typeof output === 'number' ? output : 0 };
}

const MEDIA_TOKENS = 1000;

/** A rough guess from a request body: about four characters per token, and a flat amount per image or file. */
export function estimateTokens(body: unknown, defaultOutput = 500): Tokens {
  if (typeof body !== 'object' || body === null) return { input: 0, output: 0 };
  let characters = 0;
  let media = 0;
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.startsWith('data:') || (value.length > 2000 && !/[\s\u0080-\uffff]/.test(value))) media++;
      else characters += value.length;
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (typeof value === 'object' && value !== null) Object.values(value).forEach(visit);
  };
  const { messages, input, system, instructions, prompt, tools } = body as Record<string, unknown>;
  visit([messages, input, system, instructions, prompt, tools]);

  const { max_output_tokens, max_completion_tokens, max_tokens } = body as Record<string, unknown>;
  const cap = max_output_tokens ?? max_completion_tokens ?? max_tokens;
  const isEmbedding = !messages && typeof cap !== 'number' && input !== undefined && 'encoding_format' in body;
  return { input: Math.ceil(characters / 4) + media * MEDIA_TOKENS, output: typeof cap === 'number' ? cap : isEmbedding ? 0 : defaultOutput };
}
