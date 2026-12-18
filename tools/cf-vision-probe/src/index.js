// Minimal live probe: POST { model, imageBase64, mime, direction } -> raw env.AI.run result + timing.
// Reuses the extension's real prompt and JSON schema so results reflect production wording.
import { buildTranslationPrompt, RESPONSE_JSON_SCHEMA } from '../../../src/core/prompt-builder.js';

const ALLOWED_MODELS = new Set([
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/qwen/qwen3.8-27b',
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  '@cf/thinkingmachines/inkling-2-small',
  '@cf/moondream/moondream3.1-9B-A2B',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/mistralai/mistral-small-3.1-24b-instruct'
]);
const MAX_B64 = 4 * 1024 * 1024 * 4 / 3 + 4;

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return Response.json({ error: 'POST only' }, { status: 405 });
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'invalid json' }, { status: 400 });
    }
    const { model, imageBase64, mime = 'image/jpeg', direction = 'rtl', useSchema = true, maxTokens = 2048 } = body || {};
    if (!ALLOWED_MODELS.has(model)) return Response.json({ error: 'model not allowed' }, { status: 400 });
    if (typeof imageBase64 !== 'string' || !imageBase64 || imageBase64.length > MAX_B64) {
      return Response.json({ error: 'bad image' }, { status: 400 });
    }
    if (!/^image\/(jpeg|png)$/.test(mime)) return Response.json({ error: 'bad mime' }, { status: 400 });

    const { systemInstruction, userText } = buildTranslationPrompt({ direction, stylePreset: 'auto' });
    const input = {
      messages: [
        { role: 'system', content: systemInstruction },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${imageBase64}` } }
          ]
        }
      ],
      max_tokens: Math.min(4096, Math.max(256, Number(maxTokens) || 2048)),
      temperature: 0.2
    };
    if (useSchema) input.response_format = { type: 'json_schema', json_schema: RESPONSE_JSON_SCHEMA };
    // Allow turning off reasoning/thinking tokens for latency/Neuron benchmarks across reasoning-capable Vision models.
    if (body.thinking === false) input.chat_template_kwargs = { enable_thinking: false };

    const t0 = Date.now();
    try {
      const result = await env.AI.run(model, input);
      return Response.json({ ok: true, latencyMs: Date.now() - t0, result });
    } catch (err) {
      // Surface upstream error text (no secrets are involved in the binding path).
      return Response.json({ ok: false, latencyMs: Date.now() - t0, error: String(err?.message || err) }, { status: 502 });
    }
  }
};
