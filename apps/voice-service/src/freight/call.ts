// freight/call.ts — nakliye konuşmasını telefon platformuna (Retell/Vapi) ve API'ye bağlar.

import {
  FreightCallContextSchema,
  speakTR,
  type FreightCallContext,
  type FreightFinalize,
  type IOrchestrationPlatform,
  type PlatformCallOptions,
  type PlatformCallSession,
} from '@voice/shared';
import { env, getCostRates } from '../config.js';
import { CallTelemetry, logger } from '../telemetry.js';
import type { RetellInboundCall } from '../providers/platform/retell.js';
import { FreightTurnHandler } from './engine.js';
import type { IFreightLLM } from './llm.js';

interface Deps {
  ctx: FreightCallContext;
  llm: IFreightLLM;
  onComplete?: (reason: string) => void;
  /** Test için değiştirilebilir. */
  finalize?: (callId: string, body: FreightFinalize) => Promise<void>;
}

/** Giden ve gelen aramanın ORTAK oturum ayarları. */
export function buildFreightOptions(deps: Deps): PlatformCallOptions {
  const { ctx } = deps;
  const turn = new FreightTurnHandler(ctx, deps.llm);
  const telemetry = new CallTelemetry(ctx.callId, getCostRates());
  turn.recordOpening();

  return {
    callContext: { callId: ctx.callId },
    ...(ctx.phoneE164 && {
      callee: { id: ctx.callId, fullName: ctx.contactName ?? '', phoneE164: ctx.phoneE164 },
    }),
    openingUtterance: speakTR(turn.opening),
    onTurn: async ({ userText }) => {
      telemetry.mark('stt_final');
      const d = await turn.handle(userText);
      telemetry.markOnce('llm_first_token');
      if (d.usage) telemetry.addLlmTokens(d.usage.tokensIn, d.usage.tokensOut);
      telemetry.endTurn();
      return {
        reply: speakTR(d.reply),
        state: ctx.scenario,
        shouldHangup: d.shouldHangup,
        ...(d.transferTo !== undefined && { transferTo: d.transferTo }),
      };
    },
    onReplyDropped: () => turn.replyDropped(),
    onEnd: ({ reason }) => {
      const summary = telemetry.finalize();
      logger.info({ callId: ctx.callId, scenario: ctx.scenario, outcome: turn.outcome, reason }, 'freight call ended');
      void (deps.finalize ?? postFreightFinalize)(ctx.callId, {
        scenario: ctx.scenario,
        outcome: turn.outcome,
        ...(ctx.phoneE164 && { phoneE164: ctx.phoneE164 }),
        fields: turn.fields,
        ...(ctx.scenario === 'CUSTOMER_QUOTE' &&
          ctx.approvedPriceTRY && {
            quoted: {
              priceTRY: ctx.approvedPriceTRY,
              priceUnit: ctx.approvedPriceUnit ?? 'TOTAL',
              vatIncluded: ctx.approvedVatIncluded ?? null,
            },
          }),
        durationSec: summary.durationSec,
        costTRY: summary.costBreakdown.totalTRY,
        // Kayıt istemeyen kişinin konuşma dökümü de saklanmaz; yalnızca iş bilgisi kalır.
        transcript: turn.recordingDeclined ? [] : [...turn.transcript],
      });
      deps.onComplete?.(reason);
    },
  };
}

export function startFreightCall(
  deps: Deps & { platform: IOrchestrationPlatform },
): Promise<PlatformCallSession> {
  if (!deps.ctx.phoneE164) throw new Error('Giden arama için telefon gerekli');
  return deps.platform.startCall(buildFreightOptions(deps));
}

/** Gelen arama: API'den arayanı tanımayı dener; API kapalıysa robot yine de telefonu açar. */
export async function openInboundFreight(call: RetellInboundCall, llm: IFreightLLM): Promise<PlatformCallOptions> {
  let ctx: FreightCallContext = {
    callId: `in_${call.retellCallId}`,
    scenario: 'INBOUND',
    ...(call.fromNumber && /^\+\d{8,15}$/.test(call.fromNumber) && { phoneE164: call.fromNumber }),
  };
  try {
    const res = await apiPost('/api/freight/inbound', { callId: ctx.callId, phoneE164: ctx.phoneE164 }, 1_500);
    const parsed = FreightCallContextSchema.safeParse(res ? await res.json() : null);
    if (parsed.success) ctx = parsed.data;
  } catch (err) {
    logger.warn({ err, callId: ctx.callId }, 'inbound context alınamadı; bilinmeyen arayan olarak devam');
  }
  return buildFreightOptions({ ctx, llm });
}

/** API güncellenirken/yeniden başlarken (birkaç dakika) biten aramanın sonucu da kaybolmasın. */
const RETRY_DELAYS_MS = [0, 2_000, 10_000, 30_000, 60_000, 120_000, 300_000];

/** Sonuç KAYBOLMAMALI (müşteri talebi!) → birkaç kez dene. API tarafı idempotent. */
export async function postFreightFinalize(
  callId: string,
  body: FreightFinalize,
  delays: readonly number[] = RETRY_DELAYS_MS,
): Promise<void> {
  if (!env.API_BASE_URL) {
    logger.warn({ callId }, 'API_BASE_URL yok; nakliye araması sonucu KAYDEDİLMEDİ');
    return;
  }
  for (const wait of delays) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      const res = await apiPost(`/api/freight/calls/${encodeURIComponent(callId)}/finalize`, body, 5_000);
      if (res?.ok) return;
      logger.warn({ callId, status: res?.status }, 'freight finalize reddedildi');
      if (res && res.status < 500) return; // istemci hatası: tekrar denemek düzeltmez
    } catch (err) {
      logger.warn({ callId, err }, 'freight finalize hatası');
    }
  }
  logger.error({ callId }, 'freight finalize KAYIP: API erişilemedi');
}

async function apiPost(path: string, body: unknown, timeoutMs: number): Promise<Response | null> {
  if (!env.API_BASE_URL) return null;
  return fetch(`${env.API_BASE_URL.replace(/\/$/, '')}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(env.INTERNAL_API_SECRET && { 'x-internal-secret': env.INTERNAL_API_SECRET }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}
