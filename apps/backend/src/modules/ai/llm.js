/**
 * Phase 6 — optional LLM narration layer.
 *
 * When AI_API_KEY is configured, Hinton can phrase the deterministic tool
 * results more naturally. The model is strictly a NARRATOR:
 *  - It receives the computed answer + figures and must not invent numbers.
 *  - On ANY failure (missing key, network, provider error) we silently fall
 *    back to the deterministic answer — the assistant never breaks.
 */
import { getConfig } from '../../config/env.js';

export function llmConfigured() {
  return Boolean(getConfig().AI_API_KEY);
}

/**
 * @param {string} deterministicAnswer The tool-computed answer (source of truth).
 * @returns {Promise<string>} narrated answer, or the deterministic one.
 */
export async function narrate(deterministicAnswer) {
  const config = getConfig();
  if (!config.AI_API_KEY) return deterministicAnswer;
  try {
    const res = await fetch(`${config.AI_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: config.AI_MODEL,
        temperature: 0.2,
        max_tokens: 500,
        messages: [
          {
            role: 'system',
            content:
              'You are Hinton, the assistant for a Sri Lankan hardware store. ' +
              'You will receive a computed business answer with exact figures. ' +
              'Restate it warmly and concisely for the owner. ' +
              'NEVER invent, round, or alter any number. Keep every figure identical. ' +
              'Keep the same conclusions. 2-4 short sentences or the same bullet structure.',
          },
          { role: 'user', content: deterministicAnswer },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return deterministicAnswer;
    const body = await res.json();
    const content = body?.choices?.[0]?.message?.content?.trim();
    return content || deterministicAnswer;
  } catch {
    return deterministicAnswer;
  }
}
