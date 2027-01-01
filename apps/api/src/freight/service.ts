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
import { parseCallback } from './callback.js';
import { UNKNOWN_NAME, VALID_STATUS, blockReason, buildContext, knownName } from './context.js';
import { enqueueFreight, queuedFreightIds } from './queue.js';
import { sendFreightMessage, whatsappEnabled } from './whatsapp.js';

const TZ = env.CALL_DEFAULT_TIMEZONE;
const windowCfg = parseWindowConfig(env);
/** Sürekli "sonra arayın" diyen kişi sonsuza dek aranmasın. */
const MAX_CALLBACK_ATTEMPTS = 4;
/** Kuyruktan düşen arama bundan eskiyse artık yapılmaz. */
const LOST_CALL_MAX_AGE_MS = 24 * 3_600_000;
/** Cevapsız aramamıza bu süre içinde dönen kişiyle kaldığımız işten devam edilir. */
const RETURN_CALL_WINDOW_MS = 24 * 3_600_000;

export interface PlannedCall {
  id: string;
  status: 'QUEUED' | 'SCHEDULED' | 'RUNNING' | 'SKIPPED';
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

/**
 * Aramayı kaydeder ve kuyruğa atar; mesai dışındaysa bir sonraki mesaiye zamanlar.
 * Aynı iş için aynı kişi zaten aranıyorsa veya sıradaysa yeni arama AÇMAZ: düğmeye iki kez
 * basılması kişiyi iki kez aratmamalı. İleri saate planlı arama varsa öne çekilir.
 */
export async function planCall(
  args: {
    scenario: FreightScenario; contactId: string; loadId: string | null; attempt?: number; notBefore?: Date;
    /** Süren arama ancak bu andan sonra başladıysa yeterlidir (öncesi eski fiyatı söylüyor). */
    freshSince?: Date;
  },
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

  const same = { scenario: args.scenario, contactId: contact.id, loadId: args.loadId };
  const { call, existing } = await prisma.$transaction(async (tx) => {
    if (!reason) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`plan:${args.scenario}:${contact.id}:${args.loadId}`}))`;
      const found = await tx.freightCall.findFirst({
        where: {
          ...same,
          OR: [
            { status: 'RUNNING', ...(args.freshSince && { startedAt: { gte: args.freshSince } }) },
            { status: { in: ['QUEUED', 'SCHEDULED'] }, scheduledFor: { lte: new Date(at.getTime() + 60_000) } },
          ],
        },
      });
      if (found) return { call: found, existing: true };
      await tx.freightCall.updateMany({
        where: { ...same, status: { in: ['QUEUED', 'SCHEDULED'] } },
        data: { status: 'CANCELLED', reason: 'Daha erkene alındı' },
      });
    }
    const created = await tx.freightCall.create({
      data: { ...same, phoneE164: contact.phoneE164, attempt: args.attempt ?? 1, status, reason, scheduledFor: reason ? null : at },
    });
    return { call: created, existing: false };
  });
  if (existing) {
    return { id: call.id, status: call.status as PlannedCall['status'], scheduledFor: call.scheduledFor, reason: 'Bu arama zaten sırada' };
  }
  if (!reason) await enqueueFreight(call.id, delay);
  else if (contact.doNotCall) await alertNotReached(args.scenario, args.loadId, 'Kişi aranmak istemiyor, robot arayamaz');
  return { id: call.id, status, scheduledFor: reason ? null : at, reason };
}

const NOT_REACHED: Partial<Record<FreightScenario, string>> = {
  CUSTOMER_INTAKE: 'Müşteriye ulaşılamadı, talep eksik',
  CUSTOMER_QUOTE: 'Müşteriye ulaşılamadı, teklif iletilemedi',
  CARRIER_CONFIRM: 'Nakliyeciye ulaşılamadı, araç bilgisi alınamadı',
  LOAD_TRACKING: 'Nakliyeciye ulaşılamadı, yükün durumu bilinmiyor',
};

/** Robot pes etti: iş sessizce beklemesin, panelde uyar. (Nakliyeci teklifleri listede zaten görünür.) */
async function alertNotReached(scenario: FreightScenario, loadId: string | null, text = NOT_REACHED[scenario]): Promise<void> {
  const statuses = VALID_STATUS[scenario];
  if (!loadId || !text || !statuses || !NOT_REACHED[scenario]) return;
  await prisma.load.updateMany({ where: { id: loadId, status: { in: [...statuses] } }, data: { attention: text } });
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
    await alertNotReached(scenario, call.loadId);
    return;
  }

  try {
    await runVoiceCall(buildContext(id, scenario, contact, call.load, whatsappEnabled() && !contact.waOptIn));
  } catch (err) {
    // Sonuç (finalize) çoktan geldiyse üzerine yazma.
    const failed = await prisma.freightCall.updateMany({
      where: { id, status: 'RUNNING' },
      data: { status: 'FAILED', endedAt: new Date(), reason: 'Arama başlatılamadı' },
    });
    if (failed.count) await alertNotReached(scenario, call.loadId);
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
  now = new Date(),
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
    const callbackAt =
      body.outcome === 'CALLBACK' && body.scenario !== 'INBOUND' && call.attempt < MAX_CALLBACK_ATTEMPTS
        ? parseCallback(body.fields.callbackAt, now, TZ)
        : null;
    const current = await applyOutcome(tx, call, body, phone, callbackAt !== null);
    return { ...call, current, callbackAt };
  });

  if (!result) return { applied: false };
  if (result.current) await sendConfirmations(result.loadId, result.contactId, body);
  if (!result.current || !result.contactId || !result.loadId || body.scenario === 'INBOUND') return { applied: true };

  const noAnswer = body.outcome === 'NO_ANSWER';
  const notBefore =
    noAnswer && result.direction === 'OUTBOUND' && result.attempt < env.FREIGHT_MAX_ATTEMPTS
      ? new Date(now.getTime() + env.FREIGHT_RETRY_MINUTES * 60_000)
      : result.callbackAt;
  if (notBefore) {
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
      notBefore,
    }, now);
    return { applied: true, retry };
  }
  if (noAnswer) await alertNotReached(body.scenario, result.loadId);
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
  willCallBack: boolean,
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
  if (f.contactName && call.contactId && body.scenario === 'CUSTOMER_INTAKE') {
    await tx.freightContact.updateMany({ where: { id: call.contactId, name: UNKNOWN_NAME }, data: { name: f.contactName } });
  }
  if (!call.loadId) return true;
  const load = { id: call.loadId };
  // Robot söz verilen saatte kendisi arayacaksa uyarıya gerek yok.
  const note = (text: string | undefined): { attention: string } | Record<string, never> =>
    text && !willCallBack ? { attention: text + (f.callbackAt ? `: ${f.callbackAt}` : '') } : {};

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
export async function lockLoad(tx: Tx, id: string): Promise<Load | null> {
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
        name: f.contactName ?? UNKNOWN_NAME,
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
    if (f.contactName && contact.name === UNKNOWN_NAME) {
      await tx.freightContact.update({ where: { id: contact.id }, data: { name: f.contactName } });
    }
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
  // Yüke bağlanmayan (şikâyet, not, "yetkiliyle görüşeyim") aramada robot "dönülecek" der: panelde görünsün.
  const owed = !loadId && (f.callerRole === 'OTHER' || body.outcome === 'HUMAN_NEEDED' || body.outcome === 'CALLBACK')
    && body.outcome !== 'OPT_OUT' && body.outcome !== 'NO_ANSWER';
  const data = {
    ...(contactId && { contactId }),
    ...(loadId && { loadId }),
    ...(!callerPhone && phone && { phoneE164: phone }),
    ...(owed && { reason: `Yetkili dönüşü bekliyor${f.callbackAt ? ` (${f.callbackAt})` : ''}` }),
  };
  if (Object.keys(data).length) await tx.freightCall.update({ where: { id: call.id }, data });
}

/** Kişiye son aramamız sonuçsuz kaldıysa o iş: kendisi geri dönünce kaldığımız yerden devam edilir. */
async function unfinishedCall(contact: FreightContact, now: Date) {
  const last = await prisma.freightCall.findFirst({
    where: {
      contactId: contact.id, direction: 'OUTBOUND', status: 'COMPLETED', loadId: { not: null },
      endedAt: { gte: new Date(now.getTime() - RETURN_CALL_WINDOW_MS) },
    },
    orderBy: { endedAt: 'desc' },
    include: { load: true },
  });
  if (!last?.load || !['NO_ANSWER', 'CALLBACK', 'INCOMPLETE'].includes(last.outcome ?? '')) return null;
  const scenario = last.scenario as FreightScenario;
  return (await gateReason(scenario, contact, last.load)) ? null : { scenario, load: last.load };
}

/** Gelen arama başladı: kaydı aç, arayanı ve varsa yarım kalan işini robota ver. */
export async function openInbound(callId: string, rawPhone: string | undefined, now = new Date()): Promise<FreightCallContext> {
  const phone = rawPhone ? normalizePhoneE164(rawPhone) : null;
  const contact = phone ? await prisma.freightContact.findUnique({ where: { phoneE164: phone } }) : null;
  const open = contact ? await unfinishedCall(contact, now) : null;
  await prisma.freightCall.upsert({
    where: { id: callId },
    create: {
      id: callId, scenario: open?.scenario ?? 'INBOUND', direction: 'INBOUND', status: 'RUNNING', startedAt: now,
      phoneE164: phone, contactId: contact?.id ?? null, loadId: open?.load.id ?? null,
    },
    update: {},
  });
  if (contact && open) {
    await prisma.freightCall.updateMany({
      where: { contactId: contact.id, loadId: open.load.id, scenario: open.scenario, status: { in: ['QUEUED', 'SCHEDULED'] } },
      data: { status: 'CANCELLED', reason: 'Kendisi geri aradı' },
    });
    return {
      ...buildContext(callId, open.scenario, contact, open.load, whatsappEnabled() && !contact.waOptIn),
      returnCall: true,
    };
  }
  return {
    callId,
    scenario: 'INBOUND',
    ...(phone && { phoneE164: phone }),
    contactName: contact ? knownName(contact.name) : null,
  };
}

/** API/voice-service çökmesiyle RUNNING'de kalan aramalar. */
export async function reapFreightCalls(maxAgeMs: number, now = new Date()): Promise<number> {
  const stuck = await prisma.freightCall.findMany({
    where: { status: 'RUNNING', startedAt: { lt: new Date(now.getTime() - maxAgeMs) } },
    select: { id: true, scenario: true, loadId: true },
  });
  let reaped = 0;
  for (const c of stuck) {
    const r = await prisma.freightCall.updateMany({
      where: { id: c.id, status: 'RUNNING' },
      data: { status: 'FAILED', endedAt: now, reason: 'Sonuç alınamadı' },
    });
    if (!r.count) continue;
    reaped++;
    await alertNotReached(c.scenario as FreightScenario, c.loadId, 'Arama yapıldı ama sonucu alınamadı, kontrol et');
  }
  return reaped;
}

/**
 * Redis silindi/kapandıysa veritabanında "sırada" görünen ama kuyrukta olmayan aramalar
 * hiç yapılmazdı. Yenileri kuyruğa geri koyar, bayatları düşürüp uyarır.
 */
export async function recoverLostCalls(now = new Date()): Promise<number> {
  const waiting = await prisma.freightCall.findMany({
    // Son bir dakikada açılanlar henüz kuyruğa yazılıyor olabilir.
    where: { status: { in: ['QUEUED', 'SCHEDULED'] }, createdAt: { lt: new Date(now.getTime() - 60_000) } },
    select: { id: true, scenario: true, loadId: true, scheduledFor: true, createdAt: true },
  });
  if (!waiting.length) return 0;
  const queued = await queuedFreightIds();
  let recovered = 0;
  for (const c of waiting) {
    if (queued.has(c.id)) continue;
    const due = (c.scheduledFor ?? c.createdAt).getTime();
    if (now.getTime() - due > LOST_CALL_MAX_AGE_MS) {
      const r = await prisma.freightCall.updateMany({
        where: { id: c.id, status: { in: ['QUEUED', 'SCHEDULED'] } },
        data: { status: 'SKIPPED', reason: 'Zamanında yapılamadı' },
      });
      if (r.count) await alertNotReached(c.scenario as FreightScenario, c.loadId);
      continue;
    }
    await enqueueFreight(c.id, Math.max(0, due - now.getTime()));
    recovered++;
  }
  return recovered;
}

/** KVKK: süresi dolan konuşma dökümlerini siler. */
export async function purgeFreightTranscripts(days: number, now = new Date()): Promise<number> {
  const r = await prisma.freightCall.updateMany({
    where: { createdAt: { lt: new Date(now.getTime() - days * 86_400_000) }, transcript: { not: Prisma.AnyNull } },
    data: { transcript: Prisma.DbNull },
  });
  return r.count;
}
