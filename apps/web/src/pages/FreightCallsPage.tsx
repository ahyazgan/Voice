import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { apiFetch } from '../lib/api.js';
import { CallBadge, SCENARIO, Transcript, route, type FreightCall } from '../lib/freight.js';
import { formatDateTime, formatDuration } from '../lib/format.js';
import { EmptyState, ErrorState, Spinner } from '../components/ui.js';

export function FreightCallsPage() {
  const [open, setOpen] = useState<string | null>(null);
  const { data, isLoading, error } = useQuery<FreightCall[]>({
    queryKey: ['freight-calls'], queryFn: () => apiFetch('/freight/calls'), refetchInterval: 5000,
  });
  return (
    <div>
      <h2 className="page-title">Görüşmeler</h2>
      <p className="page-sub">Robotun yaptığı ve karşıladığı bütün aramalar.</p>
      {isLoading && <Spinner />}
      {error && <ErrorState message={(error as Error).message} />}
      {data?.length === 0 && <EmptyState>Henüz görüşme yok.</EmptyState>}
      {data?.map((c) => (
        <div key={c.id} className="card">
          <div className="spread">
            <div>
              <strong>{c.contact?.name ?? c.phoneE164 ?? 'Gizli numara'}</strong> <CallBadge c={c} />
              <div className="dim">
                {SCENARIO[c.scenario]}{c.direction === 'INBOUND' && c.scenario !== 'INBOUND' && ' (kendisi geri aradı)'}, {formatDateTime(c.startedAt ?? c.scheduledFor ?? c.createdAt)}
                {c.durationSec != null && `, ${formatDuration(c.durationSec)}`}{c.reason && c.status !== 'COMPLETED' && `, ${c.reason}`}
              </div>
              {c.reason && c.status === 'COMPLETED' && <div style={{ color: 'var(--warn)' }}>{c.reason}</div>}
              {c.load && <Link to={`/freight/loads/${c.load.id}`}>{route(c.load)}</Link>}
            </div>
            {c.transcript && (
              <button className="btn ghost sm" onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? 'Kapat' : 'Konuşmayı oku'}</button>
            )}
          </div>
          {open === c.id && <div style={{ marginTop: 14 }}><Transcript call={c} /></div>}
        </div>
      ))}
    </div>
  );
}
