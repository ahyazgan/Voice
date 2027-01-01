// =============================================================================
// freight/service.ts — nakliye aramalarını planlama, çalıştırma ve sonuç işleme
// =============================================================================

import WebSocket from 'ws';
import { Prisma, type FreightContact, type Load } from '@prisma/client';
import {
  normalizePhoneE164,
  type FreightCallContext,
  type FreightFields,
  type FreightFinalize,
  type FreightScenario,
} from '@voice/shared';
import { env } from '../config.js';
import { prisma } from '../db/index.js';
import { isWithinWindow, nextWindowStart, parseWindowConfig, zonedParts } from '../scheduling/callWindow.js';
import { blockReason, buildContext } from './context.js';
import { enqueueFreight } from './queue.js';
import { sendFreightMessage, whatsappEnabled } from './whatsapp.js';

const TZ = env.CALL_DEFAULT_TIMEZONE;
const windowCfg = parseWindowConfig(env);

export interface PlannedCall {
  id: string;
  status: 'QUEUED' | 'SCHEDULED' | 'SKIPPED';
  scheduledFor: Date | null;
  reason: string | null;
}

export const ACTIVE_CALL = ['QUEUED', 'SCHEDULED', 'RUNNING'] as const;

/** Bu arama ŞU AN yapılmalı mı? Panelde karar değiştiyse eski arama düşer. */
async function gateReason(
  scenario: FreightScenario,
  contact: Pick<FreightContact, 'id' | 'doNotCall' | 'iysRejected'>,
  load: Load | null,
): Promise<string | null> {
  const reason = blockReason(scenario, contact, load);
  if (reason || !load) return reason;
  if (scenario === 'CARRIER_CONFIRM' || scenario === 'LOAD_TRACKING') {
    return (await assignedContactId(prisma, load)) === contact.id ? null : 'İş başka nakliyeciye verildi';
  }
  if (scenario === 'CARRIER_OFFER') {
    const offer = await prisma.carrierOffer.findUnique({
      where: { loadId_contactId: { loadId: load.id, contactId: contact.id } },
    });
    if (offer?.status === 'OFFERED' || offer?.status === 'DECLINED') return 'Cevabı zaten alındı';
  }
  return null;
}

/** İşin şu an verildiği nakliyeci. */
async function assignedContactId(db: Tx, load: Pick<Load, 'assignedOfferId'> | null): Promise<string | null> {
  if (!load?.assignedOfferId) return null;
  return (await db.carrierOffer.findUnique({ where: { id: load.assignedOfferId } }))?.contactId ?? null;
}

/** Aramayı kaydeder ve kuyruğa atar; mesai dışındaysa bir sonraki mesaiye zamanlar. */
export async function planCall(
  args: { scenario: FreightScenario; contactId: string; loadId: string | null; attempt?: number; notBefore?: Date },
  now = new Date(),
): Promise<PlannedCall> {
  const [contact, load] = await Promise.all([
    prisma.freightContact.findUniqueOrThrow({ where: { id: args.contactId } }),
    args.loadId ? prisma.load.findUnique({ where: { id: args.loadId } }) : null,
  ]);
  const reason = await gateReason(args.scenario, contact, load);
  const earliest = args.notBefore && args.notBefore > now ? args.notBefore : now;
  const at = nextWindowStart(earliest, TZ, windowCfg);
  const delay = Math.max(0, at.getTime() - now.getTime());
  const status = reason ? 'SKIPPED' : delay > 0 ? 'SCHEDULED' : 'QUEUED';

  const call = await prisma.freightCall.create({
    data: {
      scenario: args.scenario,
      contactId: contact.id,
      loadId: args.loadId,
      phoneE164: contact.phoneE164,
      attempt: args.attempt ?? 1,
      status,
      reason,
      scheduledFor: reason ? null : at,
    },
  });
  if (!reason) await enqueueFreight(call.id, delay);
  return { id: call.id, status, scheduledFor: reason ? null : at, reason };
}

/** Yerel (İstanbul) günün başlangıcı, UTC olarak. */
function startOfLocalDay(now: Date): Date {
  const { minutes } = zonedParts(now, TZ);
  return new Date(now.getTime() - minutes * 60_000 - (now.getTime() % 60_000));
}

/** Kuyruktan gelen aramayı yapar. Her kapı arama ANINDA yeniden kontrol edilir. */
export async function processFreightCall(id: string, now = new Date()): Promise<void> {
  const call = await prisma.freightCall.findUnique({ where: { id }, include: { contact: true, load: true } });
  if (!call || !call.contact || !['QUEUED', 'SCHEDULED'].includes(call.status)) return;
  const scenario = call.scenario as FreightScenario;
  const { contact } = call;

  const reason = await gateReason(scenario, contact, call.load);
  if (reason) {
    await prisma.freightCall.update({ where: { id }, data: { status: 'SKIPPED', reason } });
    return;
  }
  if (!isWithinWindow(now, TZ, windowCfg)) {
    const at = nextWindowStart(now, TZ, windowCfg);
    await prisma.freightCall.update({ where: { id }, data: { status: 'SCHEDULED', scheduledFor: at } });
    await enqueueFreight(id, at.getTime() - now.getTime());
    return;
  }

  // Günlük sınır + çift arama kilidi: aynı numaraya iki iş aynı anda gelse bile
  // sayım ve RUNNING'e geçiş numara bazlı kilit altında tek tek yapılır.
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${contact.phoneE164}))`;
    const busy = await tx.freightCall.count({ where: { phoneE164: contact.phoneE164, status: 'RUNNING' } });
    if (busy > 0) return 'busy' as const;
    const today = await tx.freightCall.count({
      where: { phoneE164: contact.phoneE164, direction: 'OUTBOUND', startedAt: { gte: startOfLocalDay(now) } },
    });
    if (today >= env.FREIGHT_MAX_CALLS_PER_DAY) return 'limit' as const;
    const r = await tx.freightCall.updateMany({
      where: { id, status: { in: ['QUEUED', 'SCHEDULED'] } },
      data: { status: 'RUNNING', startedAt: now },
    });
    return r.count === 1 ? ('ok' as const) : ('taken' as const);
  });
  if (claim === 'taken') return;
  if (claim === 'busy') {
    await enqueueFreight(id, 5 * 60_000); // hat şu an bu kişiyle meşgul
    return;
  }
  if (claim === 'limit') {
    await prisma.freightCall.update({ where: { id }, data: { status: 'SKIPPED', reason: 'Günlük arama sınırı doldu' } });
    return;
  }

  try {
    await runVoiceCall(buildContext(id, scenario, contact, call.load, whatsappEnabled() && !contact.waOptIn));
  } catch (err) {
    // Sonuç (finalize) çoktan geldiyse üzerine yazma.
    await prisma.freightCall.updateMany({
      where: { id, status: 'RUNNING' },
      data: { status: 'FAILED', endedAt: new Date(), reason: 'Arama başlatılamadı' },
    });
    throw err;
  }
}

function runVoiceCall(ctx: FreightCallContext): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(env.VOICE_WS_URL, {
      headers: env.INTERNAL_API_SECRET ? { authorization: `Bearer ${env.INTERNAL_API_SECRET}` } : {},
    });
    let started = false;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('voice call timeout'));
    }, env.CALL_TIMEOUT_MS);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'start', kind: 'freight', freight: ctx })));
    ws.on('message', () => (started = true));
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('close', (code) => {
      clearTimeout(timer);
      // 1000 = konuşma normal bitti. "started" gelmeden kapanma = arama hiç başlamadı.
      if (started || code === 1000) resolve();
      else reject(new Error(`voice-service aramayı başlatmadı (${code})`));
    });
  });
}

// --- Sonuç işleme ------------------------------------------------------------

type Tx = Prisma.TransactionClient;

export async function finalizeFreightCall(
  id: string,
  body: FreightFinalize,
): Promise<{ applied: boolean; retry?: PlannedCall }> {
  const phone = body.phoneE164 ? normalizePhoneE164(body.phoneE164) : null;

  const result = await prisma.$transaction(async (tx) => {
    const done = {
      status: 'COMPLETED' as const,
      outcome: body.outcome,
      fields: body.fields as Prisma.InputJsonValue,
      transcript: body.transcript as Prisma.InputJsonValue,
      durationSec: Math.round(body.durationSec),
      costTRY: body.costTRY,
      endedAt: new Date(),
    };
    // Tek seferlik uygulama: ikinci finalize (ağ tekrarı) hiçbir şeyi değiştirmez.
    const claimed = await tx.freightCall.updateMany({ where: { id, status: { not: 'COMPLETED' } }, data: done });
    if (claimed.count === 0) {
      const exists = await tx.freightCall.findUnique({ where: { id }, select: { id: true } });
      // API kapalıyken karşılanmış gelen arama: kaydı burada ilk kez oluşur.
      if (exists || body.scenario !== 'INBOUND') return null;
      await tx.freightCall.create({ data: { id, scenario: 'INBOUND', direction: 'INBOUND', phoneE164: phone, ...done } });
    }
    const call = await tx.freightCall.findUniqueOrThrow({ where: { id } });
    const current = await applyOutcome(tx, call, body, phone);
    return { ...call, current };
  });

  if (!result) return { applied: false };
  if (result.current) await sendConfirmations(result.loadId, result.contactId, body);
  if (
    body.outcome === 'NO_ANSWER' &&
    result.direction === 'OUTBOUND' &&
    result.contactId &&
    result.attempt < env.FREIGHT_MAX_ATTEMPTS
  ) {
    // Bu arama sürerken panelden yenisi istendiyse (ör. fiyat değişti) ikinci kez arama.
    const pending = await prisma.freightCall.count({
      where: {
        scenario: result.scenario, contactId: result.contactId, loadId: result.loadId, status: { in: [...ACTIVE_CALL] },
      },
    });
    if (pending > 0) return { applied: true };
    const retry = await planCall({
      scenario: result.scenario as FreightScenario,
      contactId: result.contactId,
      loadId: result.loadId,
      attempt: result.attempt + 1,
      notBefore: new Date(Date.now() + env.FREIGHT_RETRY_MINUTES * 60_000),
    });
    return { applied: true, retry };
  }
  return { applied: true };
}

/** Onaylanan iş için yazılı teyit: müşteriye fiyat, nakliyeciye iş, müşteriye araç bilgisi. */
async function sendConfirmations(loadId: string | null, contactId: string | null, body: FreightFinalize): Promise<void> {
  const relevant = body.scenario === 'CUSTOMER_QUOTE' || body.scenario === 'CARRIER_CONFIRM';
  if (!relevant || body.outcome !== 'COMPLETED' || !loadId || !contactId || !whatsappEnabled()) return;
  const [load, contact] = await Promise.all([
    prisma.load.findUnique({ where: { id: loadId }, include: { customer: true } }),
    prisma.freightContact.findUnique({ where: { id: contactId } }),
  ]);
  if (!load || !contact) return;
  if (body.scenario === 'CUSTOMER_QUOTE') {
    if (load.status === 'ACCEPTED') await sendFreightMessage('QUOTE_ACCEPTED', load, contact);
    return;
  }
  if (load.status !== 'ASSIGNED') return;
  await sendFreightMessage('CARRIER_JOB', load, contact);
  if (load.customer) await sendFreightMessage('VEHICLE_INFO', load, load.customer);
}

/** Yük alanlarından yalnızca konuşmada GEÇENLERİ döndürür (eskiyi boşla ezme). */
function loadPatch(f: FreightFields) {
  return {
    ...(f.cargoType && { cargoType: f.cargoType }),
    ...(f.vehicleType && { vehicleType: f.vehicleType }),
    ...(f.tonnageTon && { tonnageTon: f.tonnageTon }),
    ...(f.pickup && { pickup: f.pickup }),
    ...(f.dropoff && { dropoff: f.dropoff }),
    ...(f.loadDate && { loadDate: f.loadDate }),
    ...(f.notes && { internalNotes: f.notes }),
  };
}

const ATTENTION: Partial<Record<FreightFinalize['outcome'], string>> = {
  HUMAN_NEEDED: 'Yetkili bekliyor',
  CALLBACK: 'Geri aranmak istiyor',
  INCOMPLETE: 'Görüşme yarıda kesildi, bilgileri kontrol et',
  WRONG_PERSON: 'Numara yanlış kişiye ait',
};

/** Robotun söylediği fiyat hâlâ panelde onaylı olan fiyat mı? Bilinmiyorsa HAYIR. */
function isCurrentPrice(quoted: FreightFinalize['quoted'], load: Load | null): boolean {
  return (
    !!quoted && !!load &&
    quoted.priceTRY === load.customerPriceTRY &&
    (quoted.priceUnit === 'PER_TON') === (load.customerPriceUnit === 'PER_TON') &&
    quoted.vatIncluded === load.customerVatIncluded
  );
}

/** İş kendisinde olmadığı halde telefonda kabul eden nakliyeciler: aranıp haber verilmeli. */
async function wronglyAccepted(tx: Tx, loadId: string, assigned: string | null): Promise<string | null> {
  const calls = await tx.freightCall.findMany({
    where: { loadId, scenario: 'CARRIER_CONFIRM', outcome: 'COMPLETED', contactId: { not: assigned ?? '' } },
    include: { contact: { select: { name: true } } },
  });
  const names = [...new Set(calls.map((c) => c.contact?.name ?? 'Bir nakliyeci'))];
  return names.length ? `${names.join(', ')} de işi kabul etti, iş onda değil. Arayıp haber ver` : null;
}

/** false: arama sürerken panelde karar değişmiş, sonuç güncel işe ait değil. */
async function applyOutcome(
  tx: Tx,
  call: { id: string; loadId: string | null; contactId: string | null },
  body: FreightFinalize,
  phone: string | null,
): Promise<boolean> {
  const f = body.fields;
  const { outcome } = body;

  if (body.scenario === 'INBOUND') {
    await applyInbound(tx, call, body, phone);
    return true;
  }
  if (outcome === 'OPT_OUT' && call.contactId) {
    await tx.freightContact.update({ where: { id: call.contactId }, data: { doNotCall: true } });
  }
  if (f.whatsappOk !== undefined && call.contactId) {
    await tx.freightContact.update({ where: { id: call.contactId }, data: { waOptIn: f.whatsappOk } });
  }
  if (!call.loadId) return true;
  const load = { id: call.loadId };
  const note = (text: string | undefined): { attention: string } | Record<string, never> =>
    text ? { attention: text + (f.callbackAt ? `: ${f.callbackAt}` : '') } : {};

  switch (body.scenario) {
    case 'CUSTOMER_INTAKE':
      await tx.load.update({
        where: load,
        data: {
          ...loadPatch(f),
          ...note(outcome === 'NOT_INTERESTED' ? 'Müşteri talepten vazgeçti' : ATTENTION[outcome]),
        },
      });
      break;

    case 'CARRIER_OFFER': {
      if (!call.contactId) break;
      const status =
        f.priceTRY && outcome !== 'NOT_INTERESTED' && outcome !== 'WRONG_PERSON' && outcome !== 'OPT_OUT'
          ? ('OFFERED' as const)
          : outcome === 'NOT_INTERESTED' || outcome === 'OPT_OUT' || outcome === 'WRONG_PERSON'
            ? ('DECLINED' as const)
            : outcome === 'NO_ANSWER'
              ? ('NO_ANSWER' as const)
              : ('ASKED' as const);
      const answered = status === 'OFFERED' || status === 'DECLINED';
      await tx.carrierOffer.updateMany({
        // Sonuçsuz bir arama daha önce alınmış cevabı ezmesin.
        where: { loadId: call.loadId, contactId: call.contactId, ...(!answered && { status: { notIn: ['OFFERED', 'DECLINED'] } }) },
        data: {
          status,
          ...(status === 'OFFERED' && {
            priceTRY: f.priceTRY ?? null,
            priceUnit: f.priceUnit ?? null,
            vatIncluded: f.vatIncluded ?? null,
            availableAt: f.availableAt ?? null,
            verified: outcome === 'COMPLETED',
          }),
        },
      });
      // Tek nakliyecinin geri arama isteği tüm işi "sorunlu" yapmaz; yetkili istediyse uyar.
      if (outcome === 'HUMAN_NEEDED') await tx.load.update({ where: load, data: { attention: 'Bir nakliyeci yetkiliyle görüşmek istiyor' } });
      break;
    }

    case 'CUSTOMER_QUOTE': {
      const now = await lockLoad(tx, call.loadId);
      if (!isCurrentPrice(body.quoted, now)) {
        // Müşteri ESKİ fiyata cevap verdi: yeni fiyat onaylanmış sayılamaz.
        const spoken = body.quoted ? ` (${body.quoted.priceTRY.toLocaleString('tr-TR')} TL)` : '';
        const text =
          outcome === 'COMPLETED' && !body.quoted ? 'Müşteri kabul etti ama hangi fiyat olduğu belirsiz. Müşteriyle netleştir'
          : outcome === 'COMPLETED' ? `Müşteri önceki fiyatı${spoken} kabul etti, güncel fiyatı değil. Müşteriyle netleştir`
          : f.counterOfferTRY ? 'Müşteri önceki fiyata karşı teklif verdi'
          : outcome === 'NOT_INTERESTED' ? `Müşteri önceki fiyatı${spoken} reddetti`
          : ATTENTION[outcome];
        if (text) {
          await tx.load.updateMany({
            where: { ...load, status: 'QUOTED' },
            data: { ...note(text), ...(f.counterOfferTRY && { counterOfferTRY: f.counterOfferTRY }) },
          });
        }
        return false;
      }
      if (outcome === 'COMPLETED') {
        await tx.load.updateMany({ where: { ...load, status: 'QUOTED' }, data: { status: 'ACCEPTED', attention: null } });
      } else {
        await tx.load.update({
          where: load,
          data: f.counterOfferTRY
            ? { counterOfferTRY: f.counterOfferTRY, attention: 'Müşteri karşı teklif verdi' }
            : note(outcome === 'NOT_INTERESTED' ? 'Müşteri teklifi reddetti' : ATTENTION[outcome]),
        });
      }
      break;
    }

    case 'CARRIER_CONFIRM': {
      const assigned = await assignedContactId(tx, await lockLoad(tx, call.loadId));
      const warning = outcome === 'COMPLETED' ? await wronglyAccepted(tx, call.loadId, assigned) : null;
      if (assigned !== call.contactId) {
        if (warning) await tx.load.update({ where: load, data: { attention: warning } });
        return false;
      }
      await tx.load.updateMany({
        where: { ...load, status: 'ACCEPTED' },
        data:
          outcome === 'COMPLETED'
            ? {
                status: 'ASSIGNED', attention: warning,
                plate: f.plate ?? null, driverName: f.driverName ?? null, driverPhone: f.driverPhone ?? null,
              }
            : note(outcome === 'NOT_INTERESTED' ? 'Seçilen nakliyeci artık gidemiyor' : ATTENTION[outcome]),
      });
      break;
    }

    case 'LOAD_TRACKING':
      await tx.load.update({
        where: load,
        data: {
          ...(f.trackingStatus && { trackingStatus: f.trackingStatus }),
          ...(f.locationText && { locationText: f.locationText }),
          ...(f.etaText && { etaText: f.etaText }),
          // Durum yalnızca TEYİT edilmiş görüşmede ilerler.
          ...(outcome === 'COMPLETED' && f.trackingStatus === 'DELIVERED' && { status: 'DELIVERED' as const, attention: null }),
          ...(outcome === 'COMPLETED' &&
            (f.trackingStatus === 'LOADED' || f.trackingStatus === 'ON_ROAD') && { status: 'IN_TRANSIT' as const, attention: null }),
          ...(f.trackingStatus === 'PROBLEM'
            ? { attention: `Yolda sorun: ${f.notes ?? 'detay alınamadı'}` }
            : note(ATTENTION[outcome])),
        },
      });
      break;
  }
  return true;
}

/** İşi kilitleyip okur: panelden aynı anda gelen değişiklik sonucu bekler, araya giremez. */
async function lockLoad(tx: Tx, id: string): Promise<Load | null> {
  await tx.$executeRaw`SELECT 1 FROM "Load" WHERE id = ${id} FOR UPDATE`;
  return tx.load.findUnique({ where: { id } });
}

async function applyInbound(tx: Tx, call: { id: string }, body: FreightFinalize, callerPhone: string | null): Promise<void> {
  const f = body.fields;
  // Arayan numara gizliyse söylediği geri arama numarası kullanılır.
  const phone = callerPhone ?? (f.callbackPhone ? normalizePhoneE164(f.callbackPhone) : null);

  let contactId: string | null = null;
  if (phone && (f.callerRole === 'CARRIER' || f.callerRole === 'CUSTOMER' || body.outcome === 'OPT_OUT')) {
    const isCarrier = f.callerRole === 'CARRIER';
    const contact = await tx.freightContact.upsert({
      where: { phoneE164: phone },
      create: {
        type: isCarrier ? 'CARRIER' : 'CUSTOMER',
        name: f.contactName ?? 'İsim alınamadı',
        phoneE164: phone,
        companyName: f.companyName ?? null,
        vehicleTypes: isCarrier ? (f.vehicleType ?? null) : null,
        regions: f.regions ?? null,
        doNotCall: body.outcome === 'OPT_OUT',
      },
      // Kayıtlı kişinin adını/tipini telefon konuşmasıyla değiştirme.
      update: {
        ...(isCarrier && f.vehicleType && { vehicleTypes: f.vehicleType }),
        ...(f.regions && { regions: f.regions }),
        ...(body.outcome === 'OPT_OUT' && { doNotCall: true }),
      },
    });
    contactId = contact.id;
  }

  let loadId: string | null = null;
  if (f.callerRole === 'CUSTOMER' && (f.pickup || f.dropoff || f.cargoType)) {
    const load = await tx.load.create({
      data: {
        source: 'PHONE',
        customerId: contactId,
        ...loadPatch(f),
        attention: phone ? (ATTENTION[body.outcome] ?? null) : 'Arayanın numarası gizli, iletişim bilgisi yok',
      },
    });
    loadId = load.id;
  }
  if (contactId || loadId) {
    await tx.freightCall.update({ where: { id: call.id }, data: { contactId, loadId } });
  }
}

/** Gelen arama başladı: kaydı aç, arayanı tanıyorsak adını robota ver. */
export async function openInbound(callId: string, rawPhone: string | undefined): Promise<FreightCallContext> {
  const phone = rawPhone ? normalizePhoneE164(rawPhone) : null;
  const contact = phone ? await prisma.freightContact.findUnique({ where: { phoneE164: phone } }) : null;
  await prisma.freightCall.upsert({
    where: { id: callId },
    create: {
      id: callId, scenario: 'INBOUND', direction: 'INBOUND', status: 'RUNNING', startedAt: new Date(),
      phoneE164: phone, contactId: contact?.id ?? null,
    },
    update: {},
  });
  return {
    callId,
    scenario: 'INBOUND',
    ...(phone && { phoneE164: phone }),
    contactName: contact?.name ?? null,
  };
}

/** API/voice-service çökmesiyle RUNNING'de kalan aramalar. */
export async function reapFreightCalls(maxAgeMs: number, now = new Date()): Promise<number> {
  const r = await prisma.freightCall.updateMany({
    where: { status: 'RUNNING', startedAt: { lt: new Date(now.getTime() - maxAgeMs) } },
    data: { status: 'FAILED', endedAt: now, reason: 'Sonuç alınamadı' },
  });
  return r.count;
}

/** KVKK: süresi dolan konuşma dökümlerini siler. */
export async function purgeFreightTranscripts(days: number, now = new Date()): Promise<number> {
  const r = await prisma.freightCall.updateMany({
    where: { createdAt: { lt: new Date(now.getTime() - days * 86_400_000) }, transcript: { not: Prisma.AnyNull } },
    data: { transcript: Prisma.DbNull },
  });
  return r.count;
}
