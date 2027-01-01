// Nakliye paneli ortak tipleri, etiketleri ve küçük bileşenleri.
import type { ReactNode } from 'react';

export interface Contact {
  id: string; type: 'CARRIER' | 'CUSTOMER'; name: string; companyName: string | null; phoneE164: string;
  vehicleTypes: string | null; regions: string | null; iysRejected: boolean; doNotCall: boolean;
}
export type LoadStatus = 'NEW' | 'SOURCING' | 'QUOTED' | 'ACCEPTED' | 'ASSIGNED' | 'IN_TRANSIT' | 'DELIVERED' | 'CANCELLED';
export interface Offer {
  id: string; status: 'ASKED' | 'OFFERED' | 'DECLINED' | 'NO_ANSWER'; priceTRY: number | null; priceUnit: string | null;
  vatIncluded: boolean | null; availableAt: string | null; verified: boolean; totalTRY: number | null; contactId: string; contact: Contact;
  /** Cevap alınamadı ve bekleyen araması yok: yeniden sorulabilir. */
  canAskAgain: boolean;
}
export interface FreightCall {
  id: string; scenario: string; direction: string; status: string; outcome: string | null; attempt: number; phoneE164: string | null;
  reason: string | null; scheduledFor: string | null; startedAt: string | null; createdAt: string; durationSec: number | null;
  transcript: { speaker: 'agent' | 'customer' | 'system'; text: string; at: string }[] | null;
  contact: { name: string } | null; load?: { id: string; pickup: string | null; dropoff: string | null } | null;
}
export interface Load {
  id: string; refNo: string; status: LoadStatus; source: string; createdAt: string; attention: string | null;
  cargoType: string | null; vehicleType: string | null; tonnageTon: number | null; pickup: string | null; dropoff: string | null;
  loadDate: string | null; notes: string | null; internalNotes: string | null;
  customerPriceTRY: number | null; customerPriceUnit: string | null; customerVatIncluded: boolean | null; counterOfferTRY: number | null;
  assignedOfferId: string | null; plate: string | null; driverName: string | null; driverPhone: string | null;
  trackingStatus: string | null; locationText: string | null; etaText: string | null; customer: Contact | null;
}
export interface LoadRow extends Load { asked: number; offered: number }
export interface FreightMessage {
  id: string; kind: string; status: 'SENT' | 'FAILED' | 'SKIPPED'; error: string | null; createdAt: string; contact: { name: string };
}
export interface LoadDetail extends Load { offers: Offer[]; calls: FreightCall[]; messages: FreightMessage[]; whatsapp: boolean }
export interface LaneHistory {
  count: number; min: number | null; median: number | null; max: number | null; weak: boolean;
  recent: { netTRY: number; carrier: string; at: string }[];
}
export const MESSAGE: Record<string, string> = {
  QUOTE_ACCEPTED: 'Müşteriye teklif teyidi', CARRIER_JOB: 'Nakliyeciye iş teyidi', VEHICLE_INFO: 'Müşteriye araç bilgisi',
};
const MESSAGE_STATUS: Record<FreightMessage['status'], [string, string]> = {
  SENT: ['Gönderildi', 'ok'], FAILED: ['Gönderilemedi', 'danger'], SKIPPED: ['Gönderilmedi', 'warn'],
};
export const MessageBadge = ({ s }: { s: FreightMessage['status'] }) => <Badge v={MESSAGE_STATUS[s]} />;

const LOAD_STATUS: Record<LoadStatus, [string, string]> = {
  NEW: ['Yeni talep', 'info'], SOURCING: ['Fiyat toplanıyor', 'info'], QUOTED: ['Müşteri onayı bekleniyor', 'warn'],
  ACCEPTED: ['Müşteri onayladı', 'ok'], ASSIGNED: ['Araç belli', 'ok'], IN_TRANSIT: ['Yolda', 'info'],
  DELIVERED: ['Teslim edildi', 'ok'], CANCELLED: ['İptal', ''],
};
const OFFER_STATUS: Record<Offer['status'], [string, string]> = {
  ASKED: ['Aranıyor', 'info'], OFFERED: ['Fiyat verdi', 'ok'], DECLINED: ['Gitmiyor', ''], NO_ANSWER: ['Açmadı', 'warn'],
};
const OUTCOME: Record<string, [string, string]> = {
  COMPLETED: ['Tamamlandı', 'ok'], NOT_INTERESTED: ['İstemedi', ''], CALLBACK: ['Sonra aranacak', 'info'],
  WRONG_PERSON: ['Yanlış kişi', 'danger'], HUMAN_NEEDED: ['Yetkili bekliyor', 'warn'], OPT_OUT: ['Aranmak istemiyor', 'danger'],
  INCOMPLETE: ['Yarıda kesildi', 'warn'], NO_ANSWER: ['Açmadı', 'warn'],
};
const CALL_STATUS: Record<string, string> = {
  QUEUED: 'Sırada', SCHEDULED: 'Zamanlandı', RUNNING: 'Görüşülüyor', FAILED: 'Başarısız', CANCELLED: 'İptal', SKIPPED: 'Aranmadı', COMPLETED: 'Bitti',
};
export const SCENARIO: Record<string, string> = {
  INBOUND: 'Bizi aradı', CUSTOMER_INTAKE: 'Talep tamamlama', CARRIER_OFFER: 'Nakliyeciye iş sorma', CUSTOMER_QUOTE: 'Müşteriye teklif',
  CARRIER_CONFIRM: 'Araç bilgisi alma', LOAD_TRACKING: 'Yük takibi',
};
export const TRACKING: Record<string, string> = {
  NOT_LOADED: 'Yüklenmedi', LOADED: 'Yüklendi', ON_ROAD: 'Yolda', DELIVERED: 'Teslim edildi', PROBLEM: 'Sorun var',
};

const Badge = ({ v }: { v: [string, string] | undefined }) => <span className={`badge ${v?.[1] ?? ''}`}>{v?.[0] ?? '—'}</span>;
export const LoadBadge = ({ s }: { s: LoadStatus }) => <Badge v={LOAD_STATUS[s]} />;
export const OfferBadge = ({ o }: { o: Pick<Offer, 'status' | 'canAskAgain'> }) =>
  <Badge v={o.status === 'ASKED' && o.canAskAgain ? ['Fiyat alınamadı', 'warn'] : OFFER_STATUS[o.status]} />;
export function CallBadge({ c }: { c: FreightCall }) {
  if (c.outcome) return <Badge v={OUTCOME[c.outcome]} />;
  return <Badge v={[CALL_STATUS[c.status] ?? c.status, c.status === 'FAILED' ? 'danger' : 'info']} />;
}

export const tl = (n: number | null | undefined): string => (n == null ? '—' : `${n.toLocaleString('tr-TR')} TL`);
export function price(n: number | null, unit: string | null, vat: boolean | null): string {
  if (n == null) return '—';
  return `${tl(n)}${unit === 'PER_TON' ? ' / ton' : ''}${vat === true ? ', KDV dahil' : vat === false ? ' + KDV' : ', KDV belirsiz'}`;
}
export const route = (l: { pickup: string | null; dropoff: string | null }): string =>
  `${l.pickup ?? 'Yükleme yeri eksik'} → ${l.dropoff ?? 'boşaltma yeri eksik'}`;

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="field"><label>{label}{children}</label></div>;
}

export function Transcript({ call }: { call: FreightCall }) {
  if (!call.transcript?.length) return <p className="dim">Konuşma dökümü yok.</p>;
  return (
    <div className="thread">
      {call.transcript.map((t, i) => <div key={i} className={`bubble ${t.speaker}`}>{t.text}</div>)}
    </div>
  );
}
