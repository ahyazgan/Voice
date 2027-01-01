import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { apiFetch } from '../lib/api.js';
import {
  CallBadge, Field, MESSAGE, MessageBadge, LoadBadge, OfferBadge, SCENARIO, TRACKING, Transcript, price, route, tl,
  type Contact, type LaneHistory, type LoadDetail, type Offer,
} from '../lib/freight.js';
import { formatDate, formatDateTime } from '../lib/format.js';
import { ErrorState, Spinner } from '../components/ui.js';

export function FreightLoadPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const { data: l, error } = useQuery<LoadDetail>({
    queryKey: ['freight-load', id], queryFn: () => apiFetch(`/freight/loads/${id}`), refetchInterval: 4000,
  });
  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) =>
      apiFetch(`/freight/loads/${id}/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['freight-load', id] }),
  });
  const run = (path: string, body?: unknown) => act.mutate({ path, body });
  const [openCall, setOpenCall] = useState<string | null>(null);

  if (error) return <ErrorState message={(error as Error).message} />;
  if (!l) return <Spinner />;
  const sourcing = l.status === 'NEW' || l.status === 'SOURCING';
  const closed = l.status === 'DELIVERED' || l.status === 'CANCELLED';
  const chosen = l.offers.find((o) => o.id === l.assignedOfferId);

  return (
    <div>
      <p><Link to="/freight/loads">Yükler</Link></p>
      <div className="spread">
        <div>
          <h2 className="page-title">{route(l)}</h2>
          <p className="page-sub">{l.refNo} <LoadBadge s={l.status} /></p>
        </div>
        {!closed && (
          <button className="btn ghost sm" onClick={() => confirm('Bu iş iptal edilsin mi?') && run('cancel')}>İşi iptal et</button>
        )}
      </div>
      {l.attention && (
        <div className="notice">{l.attention}{l.counterOfferTRY ? `: ${tl(l.counterOfferTRY)}` : ''}</div>
      )}
      {act.error && <div className="notice error">{(act.error as Error).message}</div>}

      <section className="card">
        <dl className="facts">
          <Fact k="Yük" v={[l.cargoType, l.tonnageTon && `${l.tonnageTon} ton`].filter(Boolean).join(', ')} />
          <Fact k="Araç tipi" v={l.vehicleType} />
          <Fact k="Yükleme zamanı" v={l.loadDate} />
          <Fact k="Müşteri" v={l.customer && `${l.customer.name}, ${l.customer.phoneE164}`} />
          <Fact k="Müşteri fiyatı" v={price(l.customerPriceTRY, l.customerPriceUnit, l.customerVatIncluded)} />
          {l.plate && <Fact k="Araç ve şoför" v={`${l.plate}, ${l.driverName}, ${l.driverPhone}`} />}
          {l.trackingStatus && (
            <Fact k="Son durum" v={[TRACKING[l.trackingStatus], l.locationText, l.etaText && `varış ${l.etaText}`].filter(Boolean).join(', ')} />
          )}
          {l.notes && <Fact k="Nakliyeciye not" v={l.notes} />}
          {l.internalNotes && <Fact k="Kendi notun" v={l.internalNotes} />}
        </dl>
        <div className="row" style={{ marginTop: 16 }}>
          {l.status === 'NEW' && l.customer && (
            <button className="btn ghost sm" disabled={act.isPending} onClick={() => run('call-customer')}>Robot müşteriyi arayıp eksikleri alsın</button>
          )}
          {l.status === 'QUOTED' && (
            <button className="btn ghost sm" disabled={act.isPending} onClick={() => run('accept')}>Müşteri bana onay verdi</button>
          )}
          {(l.status === 'ASSIGNED' || l.status === 'IN_TRANSIT') && (
            <button className="btn sm" disabled={act.isPending} onClick={() => run('track')}>Robot durumu sorsun</button>
          )}
        </div>
      </section>

      {sourcing && <AskCarriers load={l} busy={act.isPending} onAsk={(contactIds) => run('ask-carriers', { contactIds })} />}

      {l.offers.length > 0 && (
        <section className="card">
          <h3 className="section-title">Nakliyeci teklifleri</h3>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Nakliyeci</th><th>Durum</th><th>Fiyat</th><th>Toplam</th><th>Uygunluk</th><th></th></tr></thead>
              <tbody>
                {l.offers.map((o) => (
                  <tr key={o.id}>
                    <td>{o.contact.name}<div className="dim num">{o.contact.phoneE164}</div></td>
                    <td><OfferBadge o={o} />{o.status === 'OFFERED' && !o.verified && <div style={{ color: 'var(--warn)' }}>Teyitsiz, önce doğrula</div>}</td>
                    <td className="num">{price(o.priceTRY, o.priceUnit, o.vatIncluded)}</td>
                    <td className="num">{tl(o.totalTRY)}</td>
                    <td>{o.availableAt ?? '—'}</td>
                    <td>
                      {o.id === l.assignedOfferId && <span className="badge ok">Seçildi</span>}
                      {l.status === 'ACCEPTED' && o.status === 'OFFERED' && (
                        <button className="btn sm" disabled={act.isPending} onClick={() => run('confirm-carrier', { offerId: o.id })}>İşi buna ver</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {(sourcing || l.status === 'QUOTED') && <PriceMemory id={l.id} />}
      {(sourcing || l.status === 'QUOTED') && (
        <Quote load={l} chosen={chosen} busy={act.isPending} onSend={(b) => run('send-quote', b)} />
      )}

      {['ACCEPTED', 'ASSIGNED', 'IN_TRANSIT'].includes(l.status) && (
        <Messages load={l} busy={act.isPending} onSend={(kind) => {
          if (confirm(`${MESSAGE[kind]} WhatsApp'tan gönderilecek. Kişi WhatsApp mesajı almayı kabul etti mi?`)) run('message', { kind, optIn: true });
        }} />
      )}

      <section className="card">
        <h3 className="section-title">Görüşmeler</h3>
        {l.calls.length === 0 && <p className="dim">Bu iş için henüz arama yapılmadı.</p>}
        {l.calls.map((c) => (
          <div key={c.id} style={{ borderTop: '1px solid var(--border)', padding: '10px 0' }}>
            <div className="spread">
              <span>{SCENARIO[c.scenario]}: {c.contact?.name ?? c.phoneE164 ?? 'Gizli numara'} <CallBadge c={c} /></span>
              <span className="row dim">
                {c.reason ?? formatDateTime(c.startedAt ?? c.scheduledFor)}
                {c.transcript && (
                  <button className="btn ghost sm" onClick={() => setOpenCall(openCall === c.id ? null : c.id)}>
                    {openCall === c.id ? 'Kapat' : 'Konuşmayı oku'}
                  </button>
                )}
              </span>
            </div>
            {openCall === c.id && <div style={{ marginTop: 12 }}><Transcript call={c} /></div>}
          </div>
        ))}
      </section>
    </div>
  );
}

function Fact({ k, v }: { k: string; v: string | null | undefined }) {
  return <div><dt>{k}</dt><dd>{v || <span className="dim">Eksik</span>}</dd></div>;
}

function PriceMemory({ id }: { id: string }) {
  const { data: h } = useQuery<LaneHistory>({
    queryKey: ['freight-prices', id], queryFn: () => apiFetch(`/freight/loads/${id}/price-history`),
  });
  if (!h) return null;
  return (
    <section className="card">
      <h3 className="section-title">Bu hatta geçmiş nakliyeci fiyatları</h3>
      {h.count === 0 ? (
        <p className="dim" style={{ margin: 0 }}>Henüz geçmiş yok. Robot fiyat topladıkça burada birikecek.</p>
      ) : (
        <>
          <dl className="facts">
            <Fact k="En düşük" v={tl(h.min)} /><Fact k="Ortanca" v={tl(h.median)} /><Fact k="En yüksek" v={tl(h.max)} />
            <Fact k="Teklif sayısı" v={String(h.count)} />
          </dl>
          <p className="dim">KDV hariç, bu yükün tonajına göre.{h.weak && ' Teklif sayısı az, tek başına karar için kullanma.'}</p>
          <p className="dim" style={{ marginBottom: 0 }}>Son: {h.recent.map((r) => `${r.carrier} ${tl(r.netTRY)} (${formatDate(r.at)})`).join('; ')}</p>
        </>
      )}
    </section>
  );
}

function Messages({ load, busy, onSend }: { load: LoadDetail; busy: boolean; onSend: (kind: string) => void }) {
  const kinds = load.status === 'ACCEPTED' ? ['QUOTE_ACCEPTED'] : ['QUOTE_ACCEPTED', 'CARRIER_JOB', 'VEHICLE_INFO'];
  return (
    <section className="card">
      <h3 className="section-title">WhatsApp yazılı teyit</h3>
      {!load.whatsapp && <p className="dim" style={{ margin: 0 }}>WhatsApp henüz bağlı değil. Kurulum: docs/nakliye-robotu.md</p>}
      {load.whatsapp && kinds.map((k) => {
        const last = load.messages.find((m) => m.kind === k);
        return (
          <div key={k} className="spread" style={{ padding: '6px 0' }}>
            <span>{MESSAGE[k]} {last && <MessageBadge s={last.status} />} {last?.error && <span className="dim">{last.error}</span>}</span>
            <button className="btn ghost sm" disabled={busy} onClick={() => onSend(k)}>{last?.status === 'SENT' ? 'Tekrar gönder' : 'Gönder'}</button>
          </div>
        );
      })}
    </section>
  );
}

function AskCarriers({ load, busy, onAsk }: { load: LoadDetail; busy: boolean; onAsk: (ids: string[]) => void }) {
  const { data = [] } = useQuery<Contact[]>({
    queryKey: ['freight-contacts', 'CARRIER'], queryFn: () => apiFetch('/freight/contacts?type=CARRIER'),
  });
  const [q, setQ] = useState(load.vehicleType ?? '');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const asked = new Set(load.offers.filter((o) => !o.canAskAgain).map((o) => o.contactId));
  const again = new Set(load.offers.filter((o) => o.canAskAgain).map((o) => o.contactId));
  const lc = (s: string) => s.toLocaleLowerCase('tr-TR');
  const list = data.filter(
    (c) => !asked.has(c.id) && !c.doNotCall && !c.iysRejected &&
      lc(q).split(/\s+/).every((w) => lc([c.name, c.companyName, c.vehicleTypes, c.regions].join(' ')).includes(w)),
  );
  const ids = [...sel].filter((id) => !asked.has(id));
  const fresh = list.filter((c) => !again.has(c.id)); // daha önce aranan, toplu seçime girmez
  return (
    <section className="card">
      <h3 className="section-title">Nakliyecilere sor</h3>
      <div className="row" style={{ marginBottom: 12 }}>
        <input className="input" style={{ flex: '1 1 220px' }} aria-label="Nakliyeci ara" placeholder="Araç tipi, bölge veya isim" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn ghost sm" disabled={!fresh.length} onClick={() => setSel(new Set(fresh.map((c) => c.id)))}>Yeni olanları seç</button>
        <button className="btn" disabled={busy || !ids.length} onClick={() => { onAsk(ids); setSel(new Set()); }}>
          Robot {ids.length || ''} nakliyeciyi arasın
        </button>
      </div>
      {!list.length && <p className="dim">Aranacak nakliyeci yok. Aramayı değiştir ya da <Link to="/freight/contacts">nakliyeci ekle</Link>.</p>}
      <div style={{ maxHeight: 260, overflowY: 'auto' }}>
        {list.map((c) => (
          <label key={c.id} className="row" style={{ padding: '6px 0', cursor: 'pointer' }}>
            <input
              type="checkbox" checked={sel.has(c.id)}
              onChange={() => setSel((p) => { const n = new Set(p); if (!n.delete(c.id)) n.add(c.id); return n; })}
            />
            <span>{c.name}</span>
            <span className="dim">{[c.vehicleTypes, c.regions].filter(Boolean).join(', ')}</span>
            {again.has(c.id) && <span className="badge warn">Arandı, fiyat alınamadı</span>}
          </label>
        ))}
      </div>
    </section>
  );
}

function Quote({ load, chosen, busy, onSend }: {
  load: LoadDetail; chosen: Offer | undefined; busy: boolean; onSend: (b: unknown) => void;
}) {
  const offers = load.offers.filter((o) => o.status === 'OFFERED' && o.priceTRY);
  const [offerId, setOfferId] = useState(chosen?.id ?? '');
  const [margin, setMargin] = useState('10');
  const [manual, setManual] = useState<string | null>(null);
  // Kullanıcı seçmediyse en ucuz teklif önerilir (liste API'den toplam tutara göre sıralı gelir).
  const offer = offers.find((o) => o.id === offerId) ?? offers[0];
  const suggested = offer?.priceTRY ? Math.ceil(Math.round((offer.priceTRY * (100 + Number(margin || 0))) / 100) / 10) * 10 : null;
  const value = manual ?? (suggested ? String(suggested) : '');
  const [unit, setUnit] = useState<string | null>(null);
  const [vat, setVat] = useState<string | null>(null);
  const u = unit ?? offer?.priceUnit ?? 'TOTAL';
  const v = vat ?? (offer?.vatIncluded === true ? 'incl' : 'excl');
  const send = (e: FormEvent) => {
    e.preventDefault();
    const text = `${price(Number(value), u, v === 'incl')} fiyatı müşteriye söylenecek. Onaylıyor musun?`;
    if (confirm(text)) onSend({ priceTRY: Number(value), priceUnit: u, vatIncluded: v === 'incl', offerId: offer?.id ?? null, call: !!load.customer });
  };
  return (
    <form className="card" onSubmit={send}>
      <h3 className="section-title">Müşteri fiyatını onayla</h3>
      <p className="dim" style={{ marginTop: 0 }}>Robot müşteriye yalnızca burada onayladığın fiyatı söyler.</p>
      <div className="form-grid">
        <Field label="Nakliyeci teklifi">
          <select className="select" value={offer?.id ?? ''} onChange={(e) => { setOfferId(e.target.value); setManual(null); }}>
            {!offers.length && <option value="">Teklif yok, elle fiyat gir</option>}
            {offers.map((o) => <option key={o.id} value={o.id}>{o.contact.name}: {price(o.priceTRY, o.priceUnit, o.vatIncluded)}</option>)}
          </select>
        </Field>
        <Field label="Üzerine eklenecek kâr (%)">
          <input className="input" type="number" min="0" max="200" value={margin} onChange={(e) => { setMargin(e.target.value); setManual(null); }} />
        </Field>
        <Field label="Müşteri fiyatı (TL)">
          <input className="input num" type="number" min="1" step="1" required value={value} onChange={(e) => setManual(e.target.value)} />
        </Field>
        <Field label="Birim">
          <select className="select" value={u} onChange={(e) => setUnit(e.target.value)}>
            <option value="TOTAL">Toplam</option><option value="PER_TON">Ton başı</option>
          </select>
        </Field>
        <Field label="KDV">
          <select className="select" value={v} onChange={(e) => setVat(e.target.value)}>
            <option value="excl">Hariç</option><option value="incl">Dahil</option>
          </select>
        </Field>
      </div>
      <button className="btn" disabled={busy}>{load.customer ? 'Onayla, robot müşteriyi arasın' : 'Fiyatı onayla'}</button>
    </form>
  );
}
