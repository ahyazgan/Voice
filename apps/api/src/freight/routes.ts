// freight/routes.ts — nakliye paneli + servis-içi uçlar.

import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { FreightFinalizeSchema, normalizePhoneE164, type FreightScenario } from '@voice/shared';
import { z } from 'zod';
import { env } from '../config.js';
import { prisma } from '../db/index.js';
import { requireInternalSecret } from '../routes/calls.js';
import { canAskAgain, loadRef, offerTotalTRY } from './context.js';
import { laneHistory } from './priceMemory.js';
import { sendFreightMessage, whatsappEnabled } from './whatsapp.js';
import { ACTIVE_CALL, finalizeFreightCall, lockLoad, openInbound, planCall } from './service.js';

const Phone = z.string().transform((v, ctx) => {
  const n = normalizePhoneE164(v);
  if (!n) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Geçersiz telefon: "${v}"` });
    return z.NEVER;
  }
  return n;
});
const opt = z.string().trim().max(1000).transform((s) => s || null).nullish();

const ContactInput = z.object({
  type: z.enum(['CARRIER', 'CUSTOMER']),
  name: z.string().trim().min(1).max(200),
  phoneE164: Phone,
  companyName: opt,
  vehicleTypes: opt,
  regions: opt,
  notes: opt,
  iysRejected: z.boolean().optional(),
});
const LoadInput = z.object({
  cargoType: opt,
  vehicleType: opt,
  tonnageTon: z.number().positive().max(5000).nullish(),
  pickup: opt,
  dropoff: opt,
  loadDate: opt,
  notes: opt,
  internalNotes: opt,
});
const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
const idOf = (req: { params: unknown }): string => z.object({ id: z.string() }).parse(req.params).id;

export async function freightRoutes(app: FastifyInstance): Promise<void> {
  // --- Kişiler ---------------------------------------------------------------
  app.get('/freight/contacts', async (req) => {
    const q = z.object({ type: z.enum(['CARRIER', 'CUSTOMER']).optional() }).parse(req.query);
    return prisma.freightContact.findMany({ where: defined(q), orderBy: { name: 'asc' }, take: 2000 });
  });

  app.post('/freight/contacts', async (req, reply) => {
    const body = ContactInput.parse(req.body);
    try {
      reply.code(201);
      return await prisma.freightContact.create({ data: defined(body) });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        reply.code(409);
        return { error: 'Bu telefon zaten kayıtlı' };
      }
      throw err;
    }
  });

  app.post('/freight/contacts/bulk', async (req, reply) => {
    const { rows } = z.object({ rows: z.array(ContactInput).min(1).max(2000) }).parse(req.body);
    const r = await prisma.freightContact.createMany({ data: rows.map(defined), skipDuplicates: true });
    reply.code(201);
    return { inserted: r.count, skipped: rows.length - r.count };
  });

  app.patch('/freight/contacts/:id', async (req) => {
    const body = ContactInput.omit({ phoneE164: true, type: true }).partial()
      .extend({ doNotCall: z.boolean().optional() }).parse(req.body);
    return prisma.freightContact.update({ where: { id: idOf(req) }, data: defined(body) });
  });

  // KVKK silme talebi: konuşma dökümleri silinir, kişi bir daha aranmaz.
  app.post('/freight/contacts/:id/erase', async (req) => {
    const id = idOf(req);
    const [calls] = await prisma.$transaction([
      prisma.freightCall.updateMany({
        where: { contactId: id }, data: { transcript: Prisma.DbNull, fields: Prisma.DbNull },
      }),
      prisma.freightContact.update({ where: { id }, data: { doNotCall: true } }),
    ]);
    return { ok: true, callsCleared: calls.count };
  });

  // --- Yükler ----------------------------------------------------------------
  app.get('/freight/loads', async () => {
    const rows = await prisma.load.findMany({
      orderBy: { createdAt: 'desc' }, take: 300,
      include: { customer: true, offers: { select: { status: true } } },
    });
    return rows.map(({ offers, ...l }) => ({
      ...l, refNo: loadRef(l.seq),
      asked: offers.length, offered: offers.filter((o) => o.status === 'OFFERED').length,
    }));
  });

  app.post('/freight/loads', async (req, reply) => {
    const { customer, ...load } = LoadInput.extend({
      customer: z.object({ name: z.string().trim().min(1), phoneE164: Phone, companyName: opt }).nullish(),
    }).parse(req.body);
    reply.code(201);
    return createLoad('MANUAL', load, customer);
  });

  app.get('/freight/loads/:id', async (req, reply) => {
    const load = await prisma.load.findUnique({
      where: { id: idOf(req) },
      include: {
        customer: true,
        offers: { include: { contact: true } },
        messages: { orderBy: { createdAt: 'desc' }, include: { contact: { select: { name: true } } } },
        calls: { orderBy: { createdAt: 'desc' }, include: { contact: { select: { name: true } } } },
      },
    });
    if (!load) {
      reply.code(404);
      return { error: 'not_found' };
    }
    const offers = load.offers
      .map((o) => ({
        ...o,
        totalTRY: offerTotalTRY(o, load.tonnageTon),
        canAskAgain: canAskAgain(o.status, load.calls.some((c) =>
          c.scenario === 'CARRIER_OFFER' && c.contactId === o.contactId && ACTIVE_CALL.some((s) => s === c.status))),
      }))
      .sort((a, b) => (a.totalTRY ?? Infinity) - (b.totalTRY ?? Infinity));
    return { ...load, refNo: loadRef(load.seq), offers, whatsapp: whatsappEnabled() };
  });

  // Aynı hatta daha önce alınan teyitli fiyatlar (KDV hariç, bu yükün tonajına göre).
  app.get('/freight/loads/:id/price-history', async (req) => {
    const load = await prisma.load.findUniqueOrThrow({ where: { id: idOf(req) } });
    const since = new Date(Date.now() - 365 * 86_400_000);
    const past = await prisma.carrierOffer.findMany({
      where: { status: 'OFFERED', verified: true, loadId: { not: load.id }, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 5000,
      include: { load: true, contact: { select: { name: true } } },
    });
    return laneHistory(
      past.flatMap((o) => (o.priceTRY == null ? [] : [{
        priceTRY: o.priceTRY, priceUnit: o.priceUnit, vatIncluded: o.vatIncluded, createdAt: o.createdAt, carrier: o.contact.name,
        pickup: o.load.pickup, dropoff: o.load.dropoff, vehicleType: o.load.vehicleType, tonnageTon: o.load.tonnageTon,
      }])),
      load,
      env.FREIGHT_VAT_RATE,
    );
  });

  // Yazılı teyidi (yeniden) gönder. İzin telefon dışında alındıysa optIn=true ile kaydedilir.
  app.post('/freight/loads/:id/message', async (req, reply) => {
    const { kind, optIn } = z.object({
      kind: z.enum(['QUOTE_ACCEPTED', 'CARRIER_JOB', 'VEHICLE_INFO']), optIn: z.literal(true).optional(),
    }).parse(req.body);
    const load = await prisma.load.findUniqueOrThrow({ where: { id: idOf(req) }, include: { customer: true, offers: { include: { contact: true } } } });
    const ready = kind === 'QUOTE_ACCEPTED' ? ['ACCEPTED', 'ASSIGNED', 'IN_TRANSIT'] : ['ASSIGNED', 'IN_TRANSIT'];
    if (!ready.includes(load.status)) return conflict(reply, 'İş bu mesaj için henüz hazır değil');
    let contact = kind === 'CARRIER_JOB' ? load.offers.find((o) => o.id === load.assignedOfferId)?.contact : load.customer;
    if (!contact) return conflict(reply, 'Mesaj gönderilecek kişi yok');
    if (optIn) contact = await prisma.freightContact.update({ where: { id: contact.id }, data: { waOptIn: true } });
    const r = await sendFreightMessage(kind, load, contact);
    return r.status === 'SENT' ? r : conflict(reply, r.error ?? 'Gönderilemedi');
  });

  app.patch('/freight/loads/:id', async (req) => {
    const body = LoadInput.extend({ attention: z.null().optional() }).parse(req.body);
    return prisma.load.update({ where: { id: idOf(req) }, data: defined(body) });
  });

  // Robot seçilen nakliyecileri arayıp işi sorar.
  app.post('/freight/loads/:id/ask-carriers', async (req, reply) => {
    const loadId = idOf(req);
    const { contactIds } = z.object({ contactIds: z.array(z.string()).min(1).max(100) }).parse(req.body);
    const load = await prisma.load.findUniqueOrThrow({ where: { id: loadId } });
    if (!['NEW', 'SOURCING'].includes(load.status)) return conflict(reply, 'Bu iş için artık nakliyeci aranamaz');
    if (!load.pickup || !load.dropoff || !load.cargoType) {
      return conflict(reply, 'Önce yükün cinsini, yükleme ve boşaltma yerini gir');
    }
    const carriers = await prisma.freightContact.findMany({ where: { id: { in: contactIds }, type: 'CARRIER' } });
    if (load.status === 'NEW') await prisma.load.update({ where: { id: loadId }, data: { status: 'SOURCING' } });
    const results = [];
    for (const c of carriers) {
      const created = await prisma.carrierOffer.createMany({ data: [{ loadId, contactId: c.id }], skipDuplicates: true });
      // Daha önce soruldu: yalnızca cevap alınamadıysa ve bekleyen araması yoksa yeniden sor.
      if (created.count === 0 && !(await reopenOffer(loadId, c.id))) continue;
      results.push({ contactId: c.id, ...(await planCall({ scenario: 'CARRIER_OFFER', contactId: c.id, loadId })) });
    }
    return { called: results.filter((r) => r.status !== 'SKIPPED').length, results };
  });

  // YETKİLİ ONAYI: robotun müşteriye söyleyebileceği tek fiyat burada belirlenir.
  app.post('/freight/loads/:id/send-quote', async (req, reply) => {
    const loadId = idOf(req);
    const body = z.object({
      priceTRY: z.number().int().positive().max(100_000_000),
      priceUnit: z.enum(['TOTAL', 'PER_TON']),
      vatIncluded: z.boolean(),
      offerId: z.string().nullish(),
      call: z.boolean().default(true),
    }).parse(req.body);
    const load = await prisma.load.findUniqueOrThrow({ where: { id: loadId } });
    if (!['NEW', 'SOURCING', 'QUOTED'].includes(load.status)) return conflict(reply, 'Bu işin fiyatı artık değiştirilemez');
    if (body.call && !load.customerId) return conflict(reply, 'Müşterinin telefonu kayıtlı değil');
    if (body.offerId) {
      const offer = await prisma.carrierOffer.findFirst({ where: { id: body.offerId, loadId } });
      if (!offer) return conflict(reply, 'Teklif bu işe ait değil');
    }
    // Kilit altında: biz okuduktan sonra müşteri eski fiyatı kabul etmiş olabilir.
    const priced = await prisma.$transaction(async (tx) => {
      const now = await lockLoad(tx, loadId);
      if (!now || !['NEW', 'SOURCING', 'QUOTED'].includes(now.status)) return null;
      await tx.load.update({
        where: { id: loadId },
        data: {
          status: 'QUOTED', attention: null, counterOfferTRY: null,
          customerPriceTRY: body.priceTRY, customerPriceUnit: body.priceUnit, customerVatIncluded: body.vatIncluded,
          assignedOfferId: body.offerId ?? null,
        },
      });
      const unchanged = now.status === 'QUOTED' && now.customerPriceTRY === body.priceTRY
        && now.customerPriceUnit === body.priceUnit && now.customerVatIncluded === body.vatIncluded;
      return { changedAt: unchanged ? null : new Date() };
    });
    if (!priced) return conflict(reply, 'Bu işin fiyatı artık değiştirilemez');
    // Eski fiyatla bekleyen arama varsa düşür. Süren arama varsa sonucu finalize'da fiyatla karşılaştırılır.
    if (priced.changedAt || !body.call) await cancelWaiting(loadId, 'CUSTOMER_QUOTE', 'Fiyat değişti');
    if (!body.call) return { ok: true, call: null };
    return {
      ok: true,
      call: await planCall({
        scenario: 'CUSTOMER_QUOTE', contactId: load.customerId!, loadId, ...(priced.changedAt && { freshSince: priced.changedAt }),
      }),
    };
  });

  // Müşteri robot dışında (WhatsApp, yüz yüze) onay verdiyse.
  app.post('/freight/loads/:id/accept', async (req, reply) => {
    const r = await prisma.load.updateMany({
      where: { id: idOf(req), status: 'QUOTED' }, data: { status: 'ACCEPTED', attention: null },
    });
    return r.count ? { ok: true } : conflict(reply, 'Önce müşteri fiyatını belirle');
  });

  // İşi nakliyeciye ver: robot arayıp plaka ve şoför bilgisini alır.
  app.post('/freight/loads/:id/confirm-carrier', async (req, reply) => {
    const loadId = idOf(req);
    const { offerId } = z.object({ offerId: z.string() }).parse(req.body);
    const load = await prisma.load.findUniqueOrThrow({ where: { id: loadId } });
    if (load.status !== 'ACCEPTED') return conflict(reply, 'Müşteri henüz onaylamadı');
    const offer = await prisma.carrierOffer.findFirst({ where: { id: offerId, loadId, status: 'OFFERED' } });
    if (!offer) return conflict(reply, 'Geçerli bir teklif seç');
    const assigned = await prisma.load.updateMany({
      where: { id: loadId, status: 'ACCEPTED' }, data: { assignedOfferId: offer.id, attention: null },
    });
    if (!assigned.count) return conflict(reply, 'Bu iş için araç az önce kesinleşti');
    await cancelWaiting(loadId, 'CARRIER_CONFIRM', 'İş yeniden verildi', offer.contactId);
    return { ok: true, call: await planCall({ scenario: 'CARRIER_CONFIRM', contactId: offer.contactId, loadId }) };
  });

  app.post('/freight/loads/:id/track', async (req, reply) => {
    const loadId = idOf(req);
    const load = await prisma.load.findUniqueOrThrow({ where: { id: loadId } });
    if (!['ASSIGNED', 'IN_TRANSIT'].includes(load.status) || !load.assignedOfferId) {
      return conflict(reply, 'Takip için önce nakliyeci kesinleşmeli');
    }
    const offer = await prisma.carrierOffer.findUniqueOrThrow({ where: { id: load.assignedOfferId } });
    return { ok: true, call: await planCall({ scenario: 'LOAD_TRACKING', contactId: offer.contactId, loadId }) };
  });

  app.post('/freight/loads/:id/cancel', async (req) => {
    const loadId = idOf(req);
    await prisma.$transaction([
      prisma.load.update({ where: { id: loadId }, data: { status: 'CANCELLED', attention: null } }),
      prisma.freightCall.updateMany({
        where: { loadId, status: { in: ['QUEUED', 'SCHEDULED'] } },
        data: { status: 'CANCELLED', reason: 'İş iptal edildi' },
      }),
    ]);
    return { ok: true };
  });

  app.get('/freight/calls', async () =>
    prisma.freightCall.findMany({
      orderBy: { createdAt: 'desc' }, take: 200,
      include: { contact: { select: { name: true } }, load: { select: { id: true, pickup: true, dropoff: true } } },
    }),
  );

  // --- Servis-içi + web formu --------------------------------------------------
  app.post('/freight/inbound', async (req, reply) => {
    if (!requireInternalSecret(req, reply)) return reply;
    const b = z.object({ callId: z.string().min(1), phoneE164: z.string().optional() }).parse(req.body);
    return openInbound(b.callId, b.phoneE164);
  });

  app.post('/freight/calls/:id/finalize', async (req, reply) => {
    if (!requireInternalSecret(req, reply)) return reply;
    return finalizeFreightCall(idOf(req), FreightFinalizeSchema.parse(req.body));
  });

  app.post('/freight/leads', async (req, reply) => {
    if (!env.FREIGHT_LEAD_SECRET) {
      reply.code(503);
      return { error: 'FREIGHT_LEAD_SECRET ayarlı değil' };
    }
    const given = Buffer.from(String(req.headers['x-lead-secret'] ?? ''));
    const secret = Buffer.from(env.FREIGHT_LEAD_SECRET);
    if (given.length !== secret.length || !timingSafeEqual(given, secret)) {
      reply.code(401);
      return { error: 'unauthorized' };
    }
    const { name, phoneE164, companyName, ...load } = LoadInput.omit({ internalNotes: true })
      .extend({ name: z.string().trim().min(1).max(200), phoneE164: Phone, companyName: opt }).parse(req.body);
    // Formdaki serbest not nakliyeciye okunmasın (müşteri adı/fiyat içerebilir).
    const { notes, ...rest } = load;
    const created = await createLoad('WEB', { ...rest, internalNotes: notes }, { name, phoneE164, companyName });
    const call =
      env.FREIGHT_LEAD_AUTOCALL && created.customerId
        ? await planCall({ scenario: 'CUSTOMER_INTAKE', contactId: created.customerId, loadId: created.id })
        : null;
    reply.code(201);
    return { id: created.id, refNo: created.refNo, call: call?.status ?? null };
  });

  // Panelden: talebi eksik olan müşteriyi robot arasın.
  app.post('/freight/loads/:id/call-customer', async (req, reply) => {
    const load = await prisma.load.findUniqueOrThrow({ where: { id: idOf(req) } });
    if (load.status !== 'NEW' || !load.customerId) return conflict(reply, 'Müşteri telefonu yok ya da iş ilerlemiş');
    return { ok: true, call: await planCall({ scenario: 'CUSTOMER_INTAKE', contactId: load.customerId, loadId: load.id }) };
  });
}

function conflict(reply: { code: (n: number) => unknown }, error: string) {
  reply.code(409);
  return { error };
}

async function cancelWaiting(loadId: string, scenario: FreightScenario, reason: string, exceptContactId?: string): Promise<void> {
  await prisma.freightCall.updateMany({
    where: {
      loadId, scenario, status: { in: ['QUEUED', 'SCHEDULED'] }, ...(exceptContactId && { contactId: { not: exceptContactId } }),
    },
    data: { status: 'CANCELLED', reason },
  });
}

async function reopenOffer(loadId: string, contactId: string): Promise<boolean> {
  const offer = await prisma.carrierOffer.findUnique({ where: { loadId_contactId: { loadId, contactId } } });
  if (!offer) return false;
  const active = await prisma.freightCall.count({
    where: { loadId, contactId, scenario: 'CARRIER_OFFER', status: { in: [...ACTIVE_CALL] } },
  });
  if (!canAskAgain(offer.status, active > 0)) return false;
  // updatedAt koşulu: düğmeye iki kez basılırsa yalnızca biri geçer.
  const r = await prisma.carrierOffer.updateMany({
    where: { id: offer.id, updatedAt: offer.updatedAt }, data: { status: 'ASKED' },
  });
  return r.count === 1;
}

async function createLoad(
  source: 'MANUAL' | 'WEB',
  load: z.infer<typeof LoadInput>,
  customer: { name: string; phoneE164: string; companyName?: string | null | undefined } | null | undefined,
) {
  const contact = customer
    ? await prisma.freightContact.upsert({
        where: { phoneE164: customer.phoneE164 },
        create: {
          type: 'CUSTOMER', name: customer.name, phoneE164: customer.phoneE164, companyName: customer.companyName ?? null,
        },
        update: {},
      })
    : null;
  const created = await prisma.load.create({ data: { ...defined(load), source, customerId: contact?.id ?? null } });
  return { ...created, refNo: loadRef(created.seq) };
}
