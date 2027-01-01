import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../lib/api.js';
import { Field, type Contact } from '../lib/freight.js';
import { EmptyState, ErrorState, Spinner } from '../components/ui.js';

export function FreightContactsPage() {
  const qc = useQueryClient();
  const [type, setType] = useState<Contact['type']>('CARRIER');
  const [form, setForm] = useState<'one' | 'bulk' | null>(null);
  const { data, isLoading, error } = useQuery<Contact[]>({
    queryKey: ['freight-contacts', type], queryFn: () => apiFetch(`/freight/contacts?type=${type}`),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['freight-contacts'] });
  const patch = useMutation({
    mutationFn: ({ id, ...body }: { id: string } & Partial<Contact>) =>
      apiFetch(`/freight/contacts/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: refresh,
  });
  const label = type === 'CARRIER' ? 'nakliyeci' : 'müşteri';
  return (
    <div>
      <div className="spread">
        <h2 className="page-title">Nakliyeciler ve müşteriler</h2>
        <div className="row">
          <button className="btn ghost" onClick={() => setForm(form === 'bulk' ? null : 'bulk')}>Listeden aktar</button>
          <button className="btn" onClick={() => setForm(form === 'one' ? null : 'one')}>Kişi ekle</button>
        </div>
      </div>
      <div className="row" style={{ margin: '12px 0 20px' }}>
        {(['CARRIER', 'CUSTOMER'] as const).map((t) => (
          <button key={t} className={`btn sm ${t === type ? '' : 'ghost'}`} aria-pressed={t === type} onClick={() => setType(t)}>
            {t === 'CARRIER' ? 'Nakliyeciler' : 'Müşteriler'}
          </button>
        ))}
      </div>
      {form === 'one' && <OneForm type={type} onDone={() => { setForm(null); refresh(); }} />}
      {form === 'bulk' && <BulkForm type={type} onDone={refresh} />}
      {patch.error && <div className="notice error">{(patch.error as Error).message}</div>}
      {isLoading && <Spinner />}
      {error && <ErrorState message={(error as Error).message} />}
      {data?.length === 0 && <EmptyState>Henüz {label} yok. Excel listeni "Listeden aktar" ile yapıştırabilirsin.</EmptyState>}
      {!!data?.length && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Ad</th><th>Telefon</th>{type === 'CARRIER' && <><th>Araç</th><th>Bölge</th></>}<th>Arama izni</th></tr></thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}{c.companyName && <div className="dim">{c.companyName}</div>}</td>
                  <td className="num">{c.phoneE164}</td>
                  {type === 'CARRIER' && <><td>{c.vehicleTypes ?? '—'}</td><td>{c.regions ?? '—'}</td></>}
                  <td>
                    <label className="row"><input type="checkbox" checked={c.doNotCall} onChange={(e) => patch.mutate({ id: c.id, doNotCall: e.target.checked })} /> Aranmasın</label>
                    {type === 'CARRIER' && (
                      <label className="row"><input type="checkbox" checked={c.iysRejected} onChange={(e) => patch.mutate({ id: c.id, iysRejected: e.target.checked })} /> İYS reddi var</label>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function OneForm({ type, onDone }: { type: Contact['type']; onDone: () => void }) {
  const m = useMutation({
    mutationFn: (b: unknown) => apiFetch('/freight/contacts', { method: 'POST', body: JSON.stringify(b) }), onSuccess: onDone,
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    m.mutate({ type, ...Object.fromEntries(new FormData(e.currentTarget)) });
  };
  return (
    <form className="card" style={{ marginBottom: 20 }} onSubmit={submit}>
      <div className="form-grid">
        <Field label="Ad"><input className="input" name="name" required /></Field>
        <Field label="Telefon"><input className="input" name="phoneE164" type="tel" required /></Field>
        <Field label="Firma"><input className="input" name="companyName" /></Field>
        {type === 'CARRIER' && <>
          <Field label="Araç tipi"><input className="input" name="vehicleTypes" placeholder="tanker, silobas" /></Field>
          <Field label="Çalıştığı bölge"><input className="input" name="regions" placeholder="Marmara, Ege" /></Field>
        </>}
      </div>
      {m.error && <div className="notice error">{(m.error as Error).message === 'validation' ? 'Telefon numarasını kontrol et.' : (m.error as Error).message}</div>}
      <button className="btn" disabled={m.isPending}>Kaydet</button>
    </form>
  );
}

function BulkForm({ type, onDone }: { type: Contact['type']; onDone: () => void }) {
  const [text, setText] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // Excel'den kopyala-yapıştır sekmeyle gelir; elle yazımda noktalı virgül/virgül.
    const lines = text.split(/\r?\n/).map((l) => l.split(l.includes('\t') ? '\t' : l.includes(';') ? ';' : ',').map((c) => c.trim()));
    const good: unknown[] = [];
    const bad: number[] = [];
    lines.forEach(([name, phone, vehicleTypes, regions, companyName], i) => {
      if (!name && !phone) return;
      if (!name || (phone ?? '').replace(/\D/g, '').length < 10) bad.push(i + 1);
      else good.push({ type, name, phoneE164: phone, vehicleTypes, regions, companyName });
    });
    if (!good.length) return setMsg({ ok: false, text: 'Aktarılacak satır yok. Her satırda ad ve telefon olmalı.' });
    try {
      const r = await apiFetch<{ inserted: number; skipped: number }>('/freight/contacts/bulk', { method: 'POST', body: JSON.stringify({ rows: good }) });
      setMsg({
        ok: bad.length === 0,
        text: `${r.inserted} kişi eklendi${r.skipped ? `, ${r.skipped} kişi zaten kayıtlıydı` : ''}` +
          `${bad.length ? `. Atlanan satırlar: ${bad.join(', ')} (ad veya telefon hatalı)` : ''}.`,
      });
      onDone();
    } catch (err) {
      const t = (err as Error).message;
      setMsg({ ok: false, text: t === 'validation' ? 'Bazı telefon numaraları hatalı, düzeltip tekrar dene.' : t });
    }
  };
  return (
    <form className="card" style={{ marginBottom: 20 }} onSubmit={(e) => void submit(e)}>
      <Field label="Excel'den kopyalayıp yapıştır. Sütunlar: ad, telefon, araç tipi, bölge, firma">
        <textarea className="input" rows={7} value={text} onChange={(e) => setText(e.target.value)} placeholder="Mehmet Kaya; 0532 000 00 01; tanker; Marmara" />
      </Field>
      {msg && <div className={`notice ${msg.ok ? '' : 'error'}`}>{msg.text}</div>}
      <button className="btn">Listeyi aktar</button>
    </form>
  );
}
