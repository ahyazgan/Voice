// Servislere --import ile yüklenir: dış dünyaya GERÇEK istek çıkamaz. Retell ve
// WhatsApp çağrıları sahte sunucuya gider, başka her adres hata verir.
const real = globalThis.fetch;
const FAKE = process.env.E2E_FAKE_URL;
const ROUTES = { 'api.retellai.com': '/retell', 'graph.facebook.com': '/whatsapp' };

globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : (input.url ?? input));
  if (['localhost', '127.0.0.1'].includes(url.hostname)) return real(input, init);
  const prefix = ROUTES[url.hostname];
  if (!FAKE || !prefix) return Promise.reject(new Error(`e2e: dış ağa çıkış engellendi (${url.hostname})`));
  return real(`${FAKE}${prefix}${url.pathname}`, init);
};
