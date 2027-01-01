// =============================================================================
// freight/whatsapp.ts — YAZILI TEYİT (WhatsApp Business Cloud API)
// =============================================================================
// Meta'nın kuralı: yalnızca İZİN VEREN kişiye, önceden ONAYLANMIŞ şablonla yazılır.
// İzin telefonda robot tarafından sorulur (whatsappOk) → waOptIn. Şablon metinleri:
// docs/nakliye-robotu.md. Ayarlanmamışsa özellik kapalıdır ve robot bunu hiç sormaz.
// =============================================================================

import type { FreightContact, Load } from '@prisma/client';
import { spokenPlace } from '@voice/shared';
import { env } from '../config.js';
import { prisma } from '../db/index.js';
import { knownName, loadRef } from './context.js';

export type MessageKind = 'QUOTE_ACCEPTED' | 'CARRIER_JOB' | 'VEHICLE_INFO';

export const whatsappEnabled = (): boolean => !!(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);

const TEMPLATE: Record<MessageKind, () => string> = {
  QUOTE_ACCEPTED: () => env.WHATSAPP_TEMPLATE_QUOTE,
  CARRIER_JOB: () => env.WHATSAPP_TEMPLATE_CARRIER,
  VEHICLE_INFO: () => env.WHATSAPP_TEMPLATE_VEHICLE,
};

const priceLine = (l: Load): string =>
  `${l.customerPriceTRY!.toLocaleString('tr-TR')} TL${l.customerPriceUnit === 'PER_TON' ? ' / ton' : ''} ${l.customerVatIncluded ? '(KDV dahil)' : '+ KDV'}`;

/** Şablon değişkenleri sırayla {{1}}, {{2}}... Eksik bilgi varsa null: yarım teyit gönderme. */
export function templateParams(kind: MessageKind, l: Load, contact: Pick<FreightContact, 'name'>): string[] | null {
  const route = l.pickup && l.dropoff ? `${spokenPlace(l.pickup)} - ${spokenPlace(l.dropoff)}` : null;
  const cargo = l.cargoType ? [l.tonnageTon && `${l.tonnageTon.toLocaleString('tr-TR')} ton`, l.cargoType].filter(Boolean).join(' ') : null;
  const name = knownName(contact.name);
  const p: (string | null)[] =
    kind === 'QUOTE_ACCEPTED'
      ? [name, loadRef(l.seq), route, cargo, l.loadDate, l.customerPriceTRY ? priceLine(l) : null]
      : kind === 'CARRIER_JOB'
        ? [name, loadRef(l.seq), route, cargo, l.loadDate, l.plate] // müşteri adı/fiyatı YOK
        : [name, loadRef(l.seq), route, l.plate, l.driverName, l.driverPhone];
  // Meta değişkende satır sonu/sekme/uzun boşluk kabul etmez.
  return p.every((x): x is string => !!x) ? p.map((x) => x.replace(/\s+/g, ' ').trim()) : null;
}

/** Gönderir ve sonucu kaydeder. ASLA fırlatmaz: mesaj hatası arama sonucunu bozmamalı. */
export async function sendFreightMessage(
  kind: MessageKind,
  load: Load,
  contact: Pick<FreightContact, 'id' | 'name' | 'phoneE164' | 'waOptIn' | 'doNotCall'>,
): Promise<{ status: 'SENT' | 'FAILED' | 'SKIPPED'; error: string | null }> {
  const params = templateParams(kind, load, contact);
  const skip = !whatsappEnabled() ? 'WhatsApp ayarlı değil'
    : !contact.waOptIn ? 'WhatsApp izni yok'
    : contact.doNotCall ? 'İletişim istemiyor'
    : !params ? 'Mesaj için bilgi eksik' : null;

  let status: 'SENT' | 'FAILED' | 'SKIPPED' = 'SKIPPED';
  let error = skip;
  let waMessageId: string | null = null;
  if (!skip) {
    try {
      const res = await fetch(`https://graph.facebook.com/${env.WHATSAPP_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: contact.phoneE164.slice(1),
          type: 'template',
          template: {
            name: TEMPLATE[kind](),
            language: { code: 'tr' },
            components: [{ type: 'body', parameters: params!.map((text) => ({ type: 'text', text })) }],
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { message?: string } };
      status = res.ok ? 'SENT' : 'FAILED';
      waMessageId = json.messages?.[0]?.id ?? null;
      error = res.ok ? null : (json.error?.message ?? `HTTP ${res.status}`).slice(0, 300);
    } catch (err) {
      status = 'FAILED';
      error = err instanceof Error && err.name === 'TimeoutError' ? 'WhatsApp zamanında yanıt vermedi' : 'WhatsApp sunucusuna ulaşılamadı';
    }
  }
  try {
    await prisma.freightMessage.create({ data: { loadId: load.id, contactId: contact.id, kind, status, error, waMessageId } });
  } catch {
    /* kayıt best-effort */
  }
  return { status, error };
}
