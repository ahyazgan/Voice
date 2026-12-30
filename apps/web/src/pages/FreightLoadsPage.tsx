import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { apiFetch } from '../lib/api.js';
import { Field, LoadBadge, route, tl, type Load, type LoadRow } from '../lib/freight.js';
import { EmptyState, ErrorState, Spinner } from '../components/ui.js';

export function FreightLoadsPage() {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const { data, isLoading, error } = useQuery<LoadRow[]>({
    queryKey: ['freight-loads'], queryFn: () => apiFetch('/freight/loads'), refetchInterval: 5000,
  });
  return (
    <div>
      <div className="spread">
        <div>
          <h2 className="page-title">Yükler</h2>
          <p className="page-sub">Telefondan ve siteden gelen talepler burada.</p>
        </div>
        <button className="btn" onClick={() => setOpen(!open)}>{open ? 'Vazgeç' : 'Yük ekle'}</button>
      </div>
      {open && <NewLoad onDone={(l) => nav(`/freight/loads/${l.id}`)} />}
      {isLoading && <Spinner />}
      {error && <ErrorState message={(error as Error).message} />}
      {data?.length === 0 && <EmptyState>Henüz yük yok. İlk yükü ekle ya da robotun numarasını ara.</EmptyState>}
      {!!data?.length && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Yük</th><th>Müşteri</th><th>Durum</th><th>Teklif</th><th>Fiyat</th></tr></thead>
            <tbody>
              {data.map((l) => (
                <tr key={l.id} className="clickable" onClick={() => nav(`/freight/loads/${l.id}`)}>
                  <td>
                    <a href={`/freight/loads/${l.id}`} onClick={(e) => e.preventDefault()}>{route(l)}</a>
                    <div className="dim">{[l.refNo, l.cargoType, l.tonnageTon && `${l.tonnageTon} ton`, l.loadDate].filter(Boolean).join(', ')}</div>
                  </td>
                  <td>{l.customer?.name ?? '—'}</td>
                  <td><LoadBadge s={l.status} />{l.attention && <div style={{ color: 'var(--warn)' }}>{l.attention}</div>}</td>
                  <td className="num">{l.asked ? `${l.offered}/${l.asked}` : '—'}</td>
                  <td className="num">{tl(l.customerPriceTRY)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function NewLoad({ onDone }: { onDone: (l: Load) => void }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (body: unknown) => apiFetch<Load>('/freight/loads', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: (l) => { void qc.invalidateQueries({ queryKey: ['freight-loads'] }); onDone(l); },
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    const { name, phone, tonnageTon, ...load } = f;
    m.mutate({
      ...load,
      tonnageTon: tonnageTon ? Number(tonnageTon) : null,
      customer: name && phone ? { name, phoneE164: phone } : null,
    });
  };
  return (
    <form className="card" style={{ marginBottom: 20 }} onSubmit={submit}>
      <div className="form-grid">
        <Field label="Yükleme yeri"><input className="input" name="pickup" required /></Field>
        <Field label="Boşaltma yeri"><input className="input" name="dropoff" required /></Field>
        <Field label="Yükün cinsi"><input className="input" name="cargoType" required /></Field>
        <Field label="Tonaj"><input className="input" name="tonnageTon" type="number" step="0.1" min="0.1" /></Field>
        <Field label="Araç tipi"><input className="input" name="vehicleType" placeholder="tanker, silobas, lowbed" /></Field>
        <Field label="Yükleme zamanı"><input className="input" name="loadDate" placeholder="2 Ocak sabah" /></Field>
        <Field label="Müşteri adı"><input className="input" name="name" /></Field>
        <Field label="Müşteri telefonu"><input className="input" name="phone" type="tel" /></Field>
      </div>
      <Field label="Nakliyeciye söylenecek not (robot okur; müşteri adı ve fiyat yazma)"><input className="input" name="notes" /></Field>
      <Field label="Kendi notun (robot görmez)"><input className="input" name="internalNotes" /></Field>
      {m.error && <div className="notice error">{(m.error as Error).message}</div>}
      <button className="btn" disabled={m.isPending}>Yükü kaydet</button>
    </form>
  );
}
