// freight/context.ts — robota ne söyleneceğinin (ve SÖYLENMEYECEĞİNİN) tek noktası. Saf.

import type { CarrierOffer, FreightContact, Load, LoadStatus, OfferStatus } from '@prisma/client';
import type { FreightCallContext, FreightScenario } from '@voice/shared';

/** Adını söylemeden arayan kişinin kaydı. Robot bunu isim sanıp SÖYLEMEMELİ. */
export const UNKNOWN_NAME = 'İsim alınamadı';
export const knownName = (name: string): string | null => (name === UNKNOWN_NAME ? null : name);

export const loadRef = (seq: number): string => `YK-${1000 + seq}`;

/**
 * Veri minimizasyonu: onaylı müşteri fiyatı YALNIZCA CUSTOMER_QUOTE'a girer;
 * internalNotes, müşteri adı ve nakliyeci fiyatları hiçbir senaryoya girmez.
 */
export function buildContext(
  callId: string,
  scenario: FreightScenario,
  contact: Pick<FreightContact, 'name' | 'companyName' | 'phoneE164'>,
  load: Load | null,
  askWhatsapp = false,
): FreightCallContext {
  return {
    callId,
    scenario,
    phoneE164: contact.phoneE164,
    contactName: knownName(contact.name),
    ...(askWhatsapp && (scenario === 'CUSTOMER_QUOTE' || scenario === 'CARRIER_CONFIRM') && { askWhatsapp: true }),
    companyName: contact.companyName,
    load: load && {
      id: load.id,
      refNo: loadRef(load.seq),
      cargoType: load.cargoType,
      vehicleType: load.vehicleType,
      tonnageTon: load.tonnageTon,
      pickup: load.pickup,
      dropoff: load.dropoff,
      loadDate: load.loadDate,
      notes: load.notes,
    },
    ...(scenario === 'CUSTOMER_QUOTE' &&
      load && {
        approvedPriceTRY: load.customerPriceTRY,
        approvedPriceUnit: load.customerPriceUnit === 'PER_TON' ? ('PER_TON' as const) : ('TOTAL' as const),
        approvedVatIncluded: load.customerVatIncluded,
      }),
  };
}

/** Kuyrukta beklerken iş kapandıysa eski aramayı YAPMA. */
export const VALID_STATUS: Partial<Record<FreightScenario, readonly LoadStatus[]>> = {
  CUSTOMER_INTAKE: ['NEW'],
  CARRIER_OFFER: ['NEW', 'SOURCING'],
  CUSTOMER_QUOTE: ['QUOTED'],
  CARRIER_CONFIRM: ['ACCEPTED'],
  LOAD_TRACKING: ['ASSIGNED', 'IN_TRANSIT'],
};

export function blockReason(
  scenario: FreightScenario,
  contact: Pick<FreightContact, 'doNotCall' | 'iysRejected'>,
  load: Pick<Load, 'status'> | null,
): string | null {
  if (contact.doNotCall) return 'Aranmak istemiyor';
  if (contact.iysRejected && scenario === 'CARRIER_OFFER') return 'İYS reddi var';
  const valid = VALID_STATUS[scenario];
  if (valid && (!load || !valid.includes(load.status))) return 'İşin durumu değişti';
  return null;
}

/** Cevap alınamamış ve süren/bekleyen araması olmayan nakliyeciye iş yeniden sorulabilir. */
export const canAskAgain = (status: OfferStatus, hasActiveCall: boolean): boolean =>
  !hasActiveCall && (status === 'ASKED' || status === 'NO_ANSWER');

/** Karşılaştırma için teklifi toplam TL'ye çevirir (KDV durumunu DEĞİŞTİRMEZ). */
export function offerTotalTRY(
  offer: Pick<CarrierOffer, 'priceTRY' | 'priceUnit'>,
  tonnageTon: number | null,
): number | null {
  if (offer.priceTRY == null) return null;
  if (offer.priceUnit !== 'PER_TON') return offer.priceTRY;
  return tonnageTon ? Math.round(offer.priceTRY * tonnageTon) : null;
}
