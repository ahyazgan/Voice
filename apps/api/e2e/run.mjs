// =============================================================================
// UÇTAN UCA DENEME — gerçek API + gerçek ses servisi + gerçek PostgreSQL/Redis
// =============================================================================
// Yalnızca telefon, yapay zekâ ve WhatsApp sahtedir (fakes.mjs). Bir nakliye işi
// web formundan teslimata kadar yürütülür, araya arızalar sokulur.
//
//   E2E_DATABASE_URL=postgresql://.../voice_e2e E2E_REDIS_URL=redis://... pnpm e2e
//
// DİKKAT: verilen Redis veritabanı SİLİNİR. Bu yüzden .env'deki adresler kullanılmaz.
// =============================================================================
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import prismaPkg from '@prisma/client';
import { startFakes } from './fakes.mjs';

const DATABASE_URL = process.env.E2E_DATABASE_URL;
const REDIS_URL = process.env.E2E_REDIS_URL;
if (!DATABASE_URL || !REDIS_URL) throw new Error('E2E_DATABASE_URL ve E2E_REDIS_URL gerekli');
if (!new URL(DATABASE_URL).pathname.includes('e2e')) throw new Error('Güvenlik: veritabanı adında "e2e" geçmeli');

const API = 4100;
const VOICE = 8887;
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const GUARD = new URL('./guard.mjs', import.meta.url).href;
const SECRET = 'e2e-ic-sir';

const migrate = spawnSync('pnpm exec prisma migrate deploy --schema=prisma/schema.prisma', {
  cwd: ROOT, shell: true, stdio: 'pipe', env: { ...process.env, DATABASE_URL },
});
if (migrate.status !== 0) throw new Error(`Veritabanı kurulamadı:\n${migrate.stdout}${migrate.stderr}`);

const db = new prismaPkg.PrismaClient({ datasources: { db: { url: DATABASE_URL } } });
await db.$executeRawUnsafe('TRUNCATE "Load", "FreightContact", "FreightCall", "CarrierOffer", "FreightMessage" RESTART IDENTITY CASCADE');
const redis = new Redis(REDIS_URL);
await redis.flushdb();

const fakes = await startFakes({ voicePort: VOICE, wsToken: 'e2e-ws' });
const logs = [];

// --- Servisler -----------------------------------------------------------------
async function start(app, port, env) {
  const child = spawn(process.execPath, ['--conditions=@voice/source', '--import', 'tsx', '--import', GUARD, 'src/server.ts'], {
    cwd: `${ROOT}/apps/${app}`,
    env: { ...process.env, LOG_LEVEL: 'warn', E2E_FAKE_URL: fakes.url, INTERNAL_API_SECRET: SECRET, ...env },
  });
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => logs.push(`[${app}] ${d}`));
  await until(`${app} açılsın`, async () => {
    assert.equal(child.exitCode, null, `${app} kapandı`);
    return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
  }, 30_000);
  return child;
}
const stop = (child) => new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : (child.once('exit', r), child.kill('SIGKILL'))));

const startApi = () => start('api', API, {
  API_PORT: String(API), DATABASE_URL, REDIS_URL, VOICE_WS_URL: `ws://127.0.0.1:${VOICE}/control`,
  PANEL_PASSWORD: 'e2e-parola', PANEL_AUTH_SECRET: 'e2e-imza', FREIGHT_LEAD_SECRET: 'e2e-form', FREIGHT_LEAD_AUTOCALL: 'true',
  WHATSAPP_TOKEN: 'sahte', WHATSAPP_PHONE_NUMBER_ID: '1',
  CALL_WINDOW_START: '00:00', CALL_WINDOW_END: '23:59', CALL_WINDOW_DAYS: '1,2,3,4,5,6,7', PUBLIC_HOLIDAYS: '',
  CALL_RATE_MAX: '1000', REAPER_INTERVAL_MS: '2000',
});
const startVoice = () => start('voice-service', VOICE, {
  VOICE_WS_PORT: String(VOICE), VOICE_MODE: 'platform', API_BASE_URL: `http://127.0.0.1:${API}`, INBOUND_WS_TOKEN: 'e2e-ws',
  ORCHESTRATION_PROVIDER: 'retell', RETELL_API_KEY: 'sahte', RETELL_AGENT_ID: 'a', RETELL_FROM_NUMBER: '+905550000000',
  LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sahte', OPENAI_MODEL: 'gpt-4o-mini', OPENAI_BASE_URL: `${fakes.url}/v1`,
  TELEPHONY_PROVIDER: 'mock', STT_PROVIDER: 'mock', TTS_PROVIDER: 'mock',
  FREIGHT_INBOUND_ENABLED: 'true', FREIGHT_HUMAN_PHONE: '+905550009999', FREIGHT_COMPANY_NAME: 'Deneme Nakliyat',
});

// --- Yardımcılar -----------------------------------------------------------------
async function until(what, check, ms = 15_000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      const v = await check();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Beklenen olmadı: ${what}${last ? ` (${last.message})` : ''}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
let token;
async function panel(method, path, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${API}/api${path}`, {
    method,
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
}
const ok = async (...a) => {
  const r = await panel(...a);
  assert.ok(r.status < 300, `${a[0]} ${a[1]} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const t = (say, ai = {}) => ({ say, ai });
const DONE = { signal: 'COMPLETE' };
const load = (id) => ok('GET', `/freight/loads/${id}`);
const offerOf = async (id, phone) => (await load(id)).offers.find((o) => o.contact.phoneE164 === phone);
const callsTo = (phone) => db.freightCall.findMany({ where: { phoneE164: phone }, orderBy: { createdAt: 'asc' } });

let passed = 0;
async function step(name, fn) {
  const at = Date.now();
  await fn();
  assert.deepEqual(fakes.problems, [], 'sahte servisler beklenmeyen istek aldı');
  console.log(`  ✓ ${name} (${((Date.now() - at) / 1000).toFixed(1)} sn)`);
  passed++;
}

// --- Kişiler -----------------------------------------------------------------
const ALI = '+905550000001'; // müşteri
const MEHMET = '+905550000011'; // fiyat verir, işi alır
const KEMAL = '+905550000012'; // açmaz, sonra kendisi arar
const HASAN = '+905550000013'; // "yarın 11'de arayın"
const OSMAN = '+905550000014'; // gitmez
const CARRIERS = [[MEHMET, 'Mehmet'], [KEMAL, 'Kemal'], [HASAN, 'Hasan'], [OSMAN, 'Osman']];

let api;
let voice;
let loadId;
let failed = false;
try {
  [voice, api] = await Promise.all([startVoice(), startApi()]);
  console.log('Uçtan uca deneme');

  await step('panel parolasız açılmaz, parolayla açılır', async () => {
    assert.equal((await panel('GET', '/freight/loads')).status, 401);
    assert.equal((await panel('POST', '/login', { password: 'yanlış' })).status, 401);
    token = (await ok('POST', '/login', { password: 'e2e-parola' })).token;
    assert.deepEqual(await ok('GET', '/freight/loads'), []);
  });

  await step('site formu → robot müşteriyi arar, eksikleri tamamlar', async () => {
    fakes.expect(ALI, {
      turns: [
        t('evet benim Ali', { say: 'Nakliye talebiniz için arıyorum. Yükün cinsi nedir?' }),
        t('25 ton motorin, 5 Ocakta', { fields: { cargoType: 'motorin', tonnageTon: 25, loadDate: '5 Ocak Salı' } }),
        t('bilgiler doğru', DONE),
      ],
      afterBye: 'size de iyi günler',
    });
    const lead = await ok('POST', '/freight/leads', { name: 'Ali Örnek', phoneE164: '0555 000 00 01', pickup: 'Körfez', dropoff: 'Ankara', notes: 'acil' }, { 'x-lead-secret': 'e2e-form' });
    loadId = lead.id;
    const l = await until('talep dolsun', async () => ((await load(loadId)).cargoType ? load(loadId) : null));
    assert.equal(l.tonnageTon, 25);
    assert.equal(l.loadDate, '5 Ocak Salı');
    assert.equal(l.attention, null);
    const call = await until('arama kapansın', () => fakes.calls.find((c) => c.phone === ALI));
    assert.ok(call.end, 'vedanın üzerine konuşulunca arama kapanmadı');
    assert.match(call.agent[0], /yapay zekâ asistanı/);
    assert.match(call.agent[2], /yirmi beş ton motorin/);
  });

  await step('dört nakliyeciye sorulur, her cevap doğru işlenir', async () => {
    await ok('POST', '/freight/contacts/bulk', { rows: CARRIERS.map(([phoneE164, name]) => ({ type: 'CARRIER', name, phoneE164, vehicleTypes: 'tanker' })) });
    const contacts = await ok('GET', '/freight/contacts?type=CARRIER');
    fakes.expect(MEHMET, { turns: [
      t('buyurun Mehmet ben', { say: 'Körfez Ankara arası motorin işi var. Fiyatınız ne olur?' }),
      t('170 bin artı KDV, 5 Ocakta hazırım', { fields: { priceTRY: 170000, priceUnit: 'TOTAL', vatIncluded: false, availableAt: '5 Ocak Salı' } }),
      t('fiyat doğru', DONE),
    ] });
    fakes.expect(KEMAL, 'NO_ANSWER');
    fakes.expect(HASAN, { turns: [t("yarın 11'de arayın", { signal: 'CALLBACK', fields: { callbackAt: "yarın 11'de" } })] });
    fakes.expect(OSMAN, { turns: [t('o tarafa gitmem', { signal: 'NOT_INTERESTED' })] });
    const r = await ok('POST', `/freight/loads/${loadId}/ask-carriers`, { contactIds: contacts.map((c) => c.id) });
    assert.equal(r.called, 4);

    await until('dört arama bitsin', async () =>
      (await db.freightCall.count({ where: { scenario: 'CARRIER_OFFER', status: 'COMPLETED' } })) === 4, 20_000);
    const m = await until('fiyat kaydedilsin', async () => ((await offerOf(loadId, MEHMET)).status === 'OFFERED' ? offerOf(loadId, MEHMET) : null));
    assert.deepEqual([m.priceTRY, m.priceUnit, m.vatIncluded, m.verified, m.totalTRY], [170000, 'TOTAL', false, true, 170000]);
    assert.equal((await offerOf(loadId, KEMAL)).status, 'NO_ANSWER');
    assert.equal((await offerOf(loadId, OSMAN)).status, 'DECLINED');

    const retry = await until('Kemal yeniden planlansın', async () => (await callsTo(KEMAL))[1]);
    assert.deepEqual([retry.status, retry.attempt], ['SCHEDULED', 2]);
    const back = await until('Hasan yarına planlansın', async () => (await callsTo(HASAN))[1]);
    const tomorrow = new Date(Date.now() + 27 * 3_600_000).toISOString().slice(0, 10); // İstanbul günü
    assert.equal(back.scheduledFor.toISOString(), `${tomorrow}T08:00:00.000Z`);
    assert.ok(!JSON.stringify(fakes.calls.filter((c) => c.phone === MEHMET)).includes('Ali'), 'müşteri adı nakliyeciye söylendi');
  });

  await step('cevapsız aramamıza dönen nakliyeciyle aynı işten devam edilir', async () => {
    const call = await fakes.dialIn(KEMAL, { turns: [
      t('beni aramışsınız', { say: 'Evet, Körfez Ankara arası bir iş için. Fiyatınız ne olur?' }),
      t('yüz altmış beş bin KDV dahil, yarın boşum', { fields: { priceTRY: 165000, priceUnit: 'TOTAL', vatIncluded: true, availableAt: '5 Ocak Salı' } }),
      t('aynen öyle', DONE),
    ] });
    assert.match(call.agent[0], /aramıştık/);
    const o = await until('Kemal fiyatı', async () => ((await offerOf(loadId, KEMAL)).status === 'OFFERED' ? offerOf(loadId, KEMAL) : null));
    assert.equal(o.priceTRY, 165000);
    const [, retry, inbound] = await callsTo(KEMAL);
    assert.equal(retry.status, 'CANCELLED');
    assert.deepEqual([inbound.direction, inbound.scenario, inbound.status], ['INBOUND', 'CARRIER_OFFER', 'COMPLETED']);
  });

  await step('Redis silinse de planlanmış geri arama yapılır', async () => {
    fakes.expect(HASAN, { turns: [
      t('şimdi müsaitim', { say: 'Körfez Ankara işi için fiyatınız ne olur?' }),
      t('ton başı 7 bin artı KDV, 6 Ocakta', { fields: { priceTRY: 7000, priceUnit: 'PER_TON', vatIncluded: false, availableAt: '6 Ocak Çarşamba' } }),
      t('öyle yazın', DONE),
    ] });
    await redis.flushdb();
    const [, back] = await callsTo(HASAN);
    await db.freightCall.update({ where: { id: back.id }, data: { scheduledFor: new Date(), createdAt: new Date(Date.now() - 300_000) } });
    const o = await until('Hasan fiyatı', async () => ((await offerOf(loadId, HASAN)).status === 'OFFERED' ? offerOf(loadId, HASAN) : null), 20_000);
    assert.equal(o.totalTRY, 175000); // 7000 × 25 ton
  });

  await step('müşteri fiyatı onaylar, yazılı teyit gider', async () => {
    fakes.expect(ALI, { turns: [
      t('evet dinliyorum', { say: 'Teklifimiz toplam 195.000 TL artı KDV. Kabul ediyor musunuz?' }),
      t('kabul', { say: "Yazılı teyidi WhatsApp'tan göndereyim mi?", fields: { accepted: true } }),
      t('olur gönderin', { fields: { whatsappOk: true } }),
      t('onaylıyorum', DONE),
    ] });
    const offer = await offerOf(loadId, MEHMET);
    await ok('POST', `/freight/loads/${loadId}/send-quote`, { priceTRY: 195000, priceUnit: 'TOTAL', vatIncluded: false, offerId: offer.id });
    await until('iş onaylansın', async () => (await load(loadId)).status === 'ACCEPTED');
    await until('müşteriye WhatsApp', () => fakes.whatsapp.some((w) => w.template === 'teklif_teyidi'));
  });

  await step('nakliyeci plaka ve şoför bilgisini verir, iş kesinleşir', async () => {
    fakes.expect(MEHMET, { turns: [
      t('evet giderim', { say: 'Plakayı alabilir miyim?', fields: { accepted: true } }),
      t('41 abc 123, şoför Veli 0532 111 22 33', { say: "Yazılı teyidi WhatsApp'tan göndereyim mi?", fields: { plate: '41abc123', driverName: 'Veli', driverPhone: '0532 111 22 33' } }),
      t('yazılı gerek yok', { fields: { whatsappOk: false } }),
      t('plaka doğru', DONE),
    ] });
    const offer = await offerOf(loadId, MEHMET);
    await ok('POST', `/freight/loads/${loadId}/confirm-carrier`, { offerId: offer.id });
    const l = await until('iş kesinleşsin', async () => ((await load(loadId)).status === 'ASSIGNED' ? load(loadId) : null));
    assert.deepEqual([l.plate, l.driverName, l.driverPhone], ['41 ABC 123', 'Veli', '05321112233']);
    await until('müşteriye araç bilgisi', () => fakes.whatsapp.some((w) => w.template === 'arac_bilgisi'));
    assert.ok(!fakes.whatsapp.some((w) => w.template === 'is_teyidi'), 'izin vermeyen nakliyeciye WhatsApp gitti');
  });

  await step('yük takip edilir ve teslim edilir', async () => {
    fakes.expect(MEHMET,
      { turns: [
        t('yoldayım, Bolu', { fields: { trackingStatus: 'ON_ROAD', locationText: 'Bolu', etaText: 'bugün 18:00' } }),
        t('konum doğru', DONE),
      ] },
      { turns: [t('teslim ettim', { fields: { trackingStatus: 'DELIVERED' } }), t('teslim tamam', DONE)] });
    await ok('POST', `/freight/loads/${loadId}/track`);
    const l = await until('yola çıksın', async () => ((await load(loadId)).status === 'IN_TRANSIT' ? load(loadId) : null));
    assert.equal(l.locationText, 'Bolu');
    await ok('POST', `/freight/loads/${loadId}/track`);
    await until('teslim', async () => (await load(loadId)).status === 'DELIVERED');
  });

  await step('düğmelere art arda basılsa da kişi bir kez aranır', async () => {
    // Konuşma biraz sürsün ki istekler arama bitmeden gelsin.
    const slow = (say, ai) => ({ turns: [t(say, ai)], beforeLast: () => new Promise((r) => setTimeout(r, 700)) });
    const many = (path, body) => Promise.all(Array.from({ length: 5 }, () => panel('POST', path, body)));
    const active = (scenario, id) => db.freightCall.count({ where: { scenario, loadId: id, status: { notIn: ['CANCELLED', 'SKIPPED'] } } });
    const VELI = '+905550000021';
    const ZEKI = '+905550000022';
    const carrier = await ok('POST', '/freight/contacts', { type: 'CARRIER', name: 'Veli', phoneE164: VELI });
    const l = await ok('POST', '/freight/loads', { cargoType: 'kum', tonnageTon: 20, pickup: 'Şile', dropoff: 'İzmit', loadDate: '8 Ocak', customer: { name: 'Zeki', phoneE164: ZEKI } });

    const counts = {};
    fakes.expect(ZEKI, slow('talep doğru değil sonra bakarız', { signal: 'HUMAN' }));
    await many(`/freight/loads/${l.id}/call-customer`);
    counts.intake = await active('CUSTOMER_INTAKE', l.id);

    fakes.expect(VELI, slow('kum işi 50 bin', { fields: { priceTRY: 50000, priceUnit: 'TOTAL', vatIncluded: false, availableAt: '8 Ocak' } }));
    await many(`/freight/loads/${l.id}/ask-carriers`, { contactIds: [carrier.id] });
    counts.offer = await active('CARRIER_OFFER', l.id);
    await until('fiyat', async () => (await offerOf(l.id, VELI)).status === 'OFFERED');

    fakes.expect(ZEKI, slow('meşgulüm kapatıyorum'));
    await many(`/freight/loads/${l.id}/send-quote`, { priceTRY: 60000, priceUnit: 'TOTAL', vatIncluded: false });
    counts.quote = await active('CUSTOMER_QUOTE', l.id);
    await until('teklif araması bitsin', async () => !(await db.freightCall.count({ where: { loadId: l.id, status: 'RUNNING' } })));
    await ok('POST', `/freight/loads/${l.id}/accept`);

    fakes.expect(VELI, { turns: [
      t('tabii giderim kum', { fields: { accepted: true, plate: '34 AB 123', driverName: 'Veli', driverPhone: '05321112233', whatsappOk: false } }),
      t('kum için doğru', DONE),
    ], beforeLast: () => new Promise((r) => setTimeout(r, 700)) }, slow('sonra konuşalım yoldayım'));
    await many(`/freight/loads/${l.id}/confirm-carrier`, { offerId: (await offerOf(l.id, VELI)).id });
    counts.confirm = await active('CARRIER_CONFIRM', l.id);
    await until('kesinleşsin', async () => (await load(l.id)).status === 'ASSIGNED');
    await many(`/freight/loads/${l.id}/track`);
    counts.track = await active('LOAD_TRACKING', l.id);
    assert.deepEqual(counts, { intake: 1, offer: 1, quote: 1, confirm: 1, track: 1 });
  });

  await step('müşteri telefondayken fiyat değişirse eski onay geçmez', async () => {
    const NUR = '+905550000031';
    const l = await ok('POST', '/freight/loads', { cargoType: 'çimento', tonnageTon: 20, pickup: 'Darıca', dropoff: 'Bolu', loadDate: '9 Ocak', customer: { name: 'Nur', phoneE164: NUR } });
    fakes.expect(NUR, {
      turns: [
        t('çimento fiyatına tamam', { fields: { accepted: true, whatsappOk: false } }),
        t('kırk bine onay', DONE),
      ],
      beforeLast: () => ok('POST', `/freight/loads/${l.id}/send-quote`, { priceTRY: 45000, priceUnit: 'TOTAL', vatIncluded: false }),
    });
    await ok('POST', `/freight/loads/${l.id}/send-quote`, { priceTRY: 40000, priceUnit: 'TOTAL', vatIncluded: false });
    const now = await until('uyarı', async () => { const x = await load(l.id); return x.attention && x; });
    assert.equal(now.status, 'QUOTED');
    assert.match(now.attention, /önceki fiyatı \(40\.000 TL\)/);
    const [, next] = await callsTo(NUR); // yeni fiyat için ikinci arama sırada (hat meşguldü, 5 dk sonra)
    assert.equal(next.status, 'QUEUED');
  });

  await step('gizli numaradan şikâyet: numara alınır, panelde dönüş bekler', async () => {
    const call = await fakes.dialIn(undefined, { turns: [
      t('faturamla ilgili arıyorum, adım Ayşe', { signal: 'COMPLETE', fields: { callerRole: 'OTHER', contactName: 'Ayşe', notes: 'fatura yanlış' } }),
      t('0555 000 00 77', { fields: { callbackPhone: '0555 000 00 77' } }),
      t('evet iletin', DONE),
    ] });
    assert.match(call.agent[1], /Numaranız görünmüyor/);
    const row = await until('kayıt', async () => (await callsTo('+905550000077'))[0]);
    assert.equal(row.reason, 'Yetkili dönüşü bekliyor');
  });

  await step('yetkili isteyen arayan aktarılır', async () => {
    const call = await fakes.dialIn('+905550000078', { turns: [t('insanla görüşmek istiyorum', { signal: 'HUMAN' })] });
    assert.equal(call.transfer, '+905550009999');
  });

  await step('arama sürerken API çökerse müşterinin talebi kaybolmaz', async () => {
    await fakes.dialIn('+905550000002', {
      turns: [
        t('yüküm var, Gebzeden Bursaya 10 ton demir, 7 Ocakta, adım Can', { fields: {
          callerRole: 'CUSTOMER', contactName: 'Can', pickup: 'Gebze', dropoff: 'Bursa', cargoType: 'demir', tonnageTon: 10, loadDate: '7 Ocak Perşembe' } }),
        t('hepsi doğru', DONE),
      ],
      beforeLast: () => stop(api),
    });
    api = await startApi();
    const l = await until('talep gelsin', () => db.load.findFirst({ where: { pickup: 'Gebze' }, include: { customer: true } }), 20_000);
    assert.deepEqual([l.source, l.customer.name, l.customer.phoneE164], ['PHONE', 'Can', '+905550000002']);
  });

  await step('aynı sonuç iki kez gelirse ikinci kez işlenmez', async () => {
    const call = await db.freightCall.findFirst({ where: { phoneE164: '+905550000002' } });
    const r = await ok('POST', `/freight/calls/${call.id}/finalize`, {
      scenario: 'INBOUND', outcome: 'COMPLETED', fields: { callerRole: 'CUSTOMER', pickup: 'Gebze' }, durationSec: 1, costTRY: 0, transcript: [],
    }, { 'x-internal-secret': SECRET });
    assert.equal(r.applied, false);
    assert.equal(await db.load.count({ where: { pickup: 'Gebze' } }), 1);
  });

  await step('ses servisi kapalıysa arama düşer, yükte uyarı çıkar', async () => {
    await stop(voice);
    const l = await db.load.findFirst({ where: { pickup: 'Gebze' } });
    await ok('POST', `/freight/loads/${l.id}/call-customer`);
    await until('uyarı', async () => /ulaşılamadı/.test((await load(l.id)).attention ?? ''));
    const [, call] = await callsTo('+905550000002');
    assert.deepEqual([call.status, call.reason], ['FAILED', 'Arama başlatılamadı']);
  });

  console.log(`\n${passed} adımın hepsi geçti.`);
} catch (err) {
  failed = true;
  console.error(`\n✗ ${err.stack}\n\nSahte servis uyarıları: ${JSON.stringify(fakes.problems)}\n\nSon kayıtlar:\n${logs.join('').slice(-6000)}`);
} finally {
  await Promise.all([api, voice].filter(Boolean).map(stop));
  await db.$disconnect();
  redis.disconnect();
  fakes.close();
}
process.exit(failed ? 1 : 0);
