// freight/llm.ts — nakliye konuşması için yapay zekâ bağlantısı (yapılandırılmış çıktı).

import OpenAI from 'openai';
import {
  FREIGHT_FIELD_KEYS,
  FreightSignalSchema,
  pickValidFreightFields,
  type FreightCallContext,
  type FreightFields,
  type FreightSignal,
  type TranscriptTurn,
} from '@voice/shared';
import { env } from '../config.js';
import { SCENARIOS } from './scenarios.js';

export interface FreightLLMRequest {
  ctx: FreightCallContext;
  systemPrompt: string;
  history: readonly TranscriptTurn[];
}

export interface FreightLLMReply {
  say: string;
  signal: FreightSignal;
  fields: FreightFields;
  usage?: { tokensIn: number; tokensOut: number };
}

export interface IFreightLLM {
  readonly name: string;
  respond(req: FreightLLMRequest): Promise<FreightLLMReply>;
}

const ENUMS: Record<string, readonly string[]> = {
  callerRole: ['CUSTOMER', 'CARRIER', 'OTHER'],
  priceUnit: ['TOTAL', 'PER_TON'],
  trackingStatus: ['NOT_LOADED', 'LOADED', 'ON_ROAD', 'DELIVERED', 'PROBLEM'],
};
const INTEGERS = new Set(['priceTRY', 'counterOfferTRY']);
const NUMBERS = new Set(['tonnageTon']);
const BOOLEANS = new Set(['vatIncluded', 'accepted', 'whatsappOk']);

/** OpenAI strict şeması: tüm alanlar zorunlu + null olabilir. */
export function buildFreightSchema(signals: readonly FreightSignal[]) {
  const properties: Record<string, unknown> = {};
  for (const k of FREIGHT_FIELD_KEYS) {
    properties[k] = ENUMS[k]
      ? { type: ['string', 'null'], enum: [...ENUMS[k]!, null] }
      : { type: [INTEGERS.has(k) ? 'integer' : NUMBERS.has(k) ? 'number' : BOOLEANS.has(k) ? 'boolean' : 'string', 'null'] };
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      say: { type: 'string', description: 'Telefonda söylenecek kısa Türkçe cümle.' },
      signal: { type: 'string', enum: [...signals] },
      fields: { type: 'object', additionalProperties: false, properties, required: [...FREIGHT_FIELD_KEYS] },
    },
    required: ['say', 'signal', 'fields'],
  };
}

/**
 * Yeni nesil (gpt-5 ve sonrası) modeller temperature/max_tokens kabul etmez;
 * eski gpt-4 ailesi reasoning_effort tanımaz. Modeli .env'den değiştirmek kod
 * değişikliği gerektirmesin.
 */
export function samplingParams(model: string): Record<string, number | string> {
  if (/^(gpt-4|gpt-3|chatgpt-4)/.test(model)) {
    // Bilgi toplama işi: tahsilattaki 0.55'ten düşük → rakam/yer adı daha tutarlı.
    return { temperature: Math.min(env.OPENAI_TEMPERATURE, 0.3), max_tokens: 600 };
  }
  // Düşünme token'ları da bu sınıra dahildir; dar tutmak cümleyi yarıda keser.
  return { max_completion_tokens: 2000, reasoning_effort: env.OPENAI_REASONING_EFFORT };
}

export class OpenAIFreightLLM implements IFreightLLM {
  readonly name = 'openai';
  private readonly client: OpenAI;

  constructor(apiKey: string) {
    // Karşı taraf hatta bekliyor: kısa timeout, tek tekrar.
    this.client = new OpenAI({ apiKey, timeout: 8_000, maxRetries: 1 });
  }

  async respond(req: FreightLLMRequest): Promise<FreightLLMReply> {
    const completion = await this.client.chat.completions.create({
      model: env.OPENAI_MODEL,
      ...samplingParams(env.OPENAI_MODEL),
      messages: [
        { role: 'system', content: req.systemPrompt },
        ...req.history.slice(-24).map((t) => ({
          role: t.speaker === 'agent' ? ('assistant' as const) : ('user' as const),
          content: t.text,
        })),
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'freight_turn',
          strict: true,
          schema: buildFreightSchema(SCENARIOS[req.ctx.scenario].signals),
        },
      },
    });
    const content = completion.choices[0]?.message?.content;
    if (!content) throw new Error('empty llm content');
    const raw = JSON.parse(content) as { say?: unknown; signal?: unknown; fields?: unknown };
    return {
      say: typeof raw.say === 'string' ? raw.say.trim() : '',
      signal: FreightSignalSchema.parse(raw.signal),
      fields: pickValidFreightFields(raw.fields),
      ...(completion.usage && {
        usage: { tokensIn: completion.usage.prompt_tokens, tokensOut: completion.usage.completion_tokens },
      }),
    };
  }
}

/** Önceden yazılmış cevapları sırayla döndürür (test + anahtarsız geliştirme). */
export class ScriptedFreightLLM implements IFreightLLM {
  readonly name = 'mock';
  readonly requests: FreightLLMRequest[] = [];
  constructor(private readonly script: (Partial<FreightLLMReply> | Error)[] = []) {}

  async respond(req: FreightLLMRequest): Promise<FreightLLMReply> {
    this.requests.push(req);
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    return { say: 'Anladım.', signal: 'CONTINUE', fields: {}, ...next };
  }
}

export function loadFreightLLM(): IFreightLLM {
  if (env.LLM_PROVIDER === 'openai') {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error('Missing env: OPENAI_API_KEY');
    return new OpenAIFreightLLM(key);
  }
  return new ScriptedFreightLLM();
}
