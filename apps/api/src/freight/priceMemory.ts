// =============================================================================
// freight/priceMemory.ts — HAT FİYAT HAFIZASI (saf hesap)
// =============================================================================
// Robotun topladığı TEYİTLİ teklifleri hat + araç tipi + yakın tonaja göre toplar.
// KDV'siz ve bugünkü tonaja göre toplam TL'ye çevirir ki elma elmayla kıyaslansın.
// =============================================================================

const PROVINCES = `adana adıyaman afyonkarahisar ağrı aksaray amasya ankara antalya ardahan artvin aydın balıkesir bartın batman bayburt
bilecik bingöl bitlis bolu burdur bursa çanakkale çankırı çorum denizli diyarbakır düzce edirne elazığ erzincan erzurum eskişehir
gaziantep giresun gümüşhane hakkari hatay ığdır ısparta istanbul izmir kahramanmaraş karabük karaman kars kastamonu kayseri kilis
kırıkkale kırklareli kırşehir kocaeli konya kütahya malatya manisa mardin mersin muğla muş nevşehir niğde ordu osmaniye rize sakarya
samsun şanlıurfa siirt sinop şırnak sivas tekirdağ tokat trabzon tunceli uşak van yalova yozgat zonguldak`.split(/\s+/);
/** İl yazılmadan söylenen sık yükleme noktaları. */
const DISTRICTS: Record<string, string> = {
  körfez: 'kocaeli', gebze: 'kocaeli', dilovası: 'kocaeli', derince: 'kocaeli', izmit: 'kocaeli', kartepe: 'kocaeli',
  ambarlı: 'istanbul', hadımköy: 'istanbul', tuzla: 'istanbul', pendik: 'istanbul', esenyurt: 'istanbul', silivri: 'istanbul',
  çorlu: 'tekirdağ', çerkezköy: 'tekirdağ', marmaraereğlisi: 'tekirdağ', gemlik: 'bursa', inegöl: 'bursa', bandırma: 'balıkesir',
  aliağa: 'izmir', kemalpaşa: 'izmir', afşin: 'kahramanmaraş', elbistan: 'kahramanmaraş', iskenderun: 'hatay', dörtyol: 'hatay',
  yumurtalık: 'adana', ceyhan: 'adana', bozüyük: 'bilecik', polatlı: 'ankara', kahramankazan: 'ankara', adapazarı: 'sakarya',
  antakya: 'hatay', urfa: 'şanlıurfa', maraş: 'kahramanmaraş', antep: 'gaziantep', afyon: 'afyonkarahisar', izmir: 'izmir',
};

/** "Körfez, Kocaeli" ve "Gebze" → "kocaeli". Bilinmeyen yer kendi adıyla eşleşir. */
export function laneKey(place: string): string {
  const words = place.toLocaleLowerCase('tr-TR').split(/[^\p{L}]+/u).filter(Boolean);
  return words.find((w) => PROVINCES.includes(w)) ?? words.map((w) => DISTRICTS[w]).find(Boolean) ?? words.join(' ');
}

export interface PastOffer {
  priceTRY: number;
  priceUnit: string | null;
  vatIncluded: boolean | null;
  pickup: string | null;
  dropoff: string | null;
  vehicleType: string | null;
  tonnageTon: number | null;
  carrier: string;
  createdAt: Date;
}
export interface LaneQuery {
  pickup: string | null;
  dropoff: string | null;
  vehicleType: string | null;
  tonnageTon: number | null;
}
export interface LaneHistory {
  count: number;
  /** Tutarlar KDV HARİÇ, bu yükün tonajına göre toplam TL. */
  min: number | null;
  median: number | null;
  max: number | null;
  /** Az veri: karar için tek başına kullanma. */
  weak: boolean;
  recent: { netTRY: number; carrier: string; at: Date }[];
}

const TONNAGE_TOLERANCE = 0.3;
export const MIN_RELIABLE = 5;

export function laneHistory(offers: PastOffer[], q: LaneQuery, vatRate: number): LaneHistory {
  const empty: LaneHistory = { count: 0, min: null, median: null, max: null, weak: true, recent: [] };
  if (!q.pickup || !q.dropoff) return empty;
  const from = laneKey(q.pickup);
  const to = laneKey(q.dropoff);
  const veh = q.vehicleType?.toLocaleLowerCase('tr-TR').trim();

  const nets = offers.flatMap((o) => {
    if (!o.pickup || !o.dropoff || laneKey(o.pickup) !== from || laneKey(o.dropoff) !== to) return [];
    const ov = o.vehicleType?.toLocaleLowerCase('tr-TR').trim();
    if (veh && ov && !ov.includes(veh) && !veh.includes(ov)) return [];
    // KDV durumu bilinmeyen fiyat ortalamayı bozar → alma.
    if (o.vatIncluded === null) return [];
    let total: number;
    if (o.priceUnit === 'PER_TON') {
      if (!q.tonnageTon) return [];
      total = o.priceTRY * q.tonnageTon;
    } else {
      if (q.tonnageTon && o.tonnageTon && Math.abs(o.tonnageTon - q.tonnageTon) / q.tonnageTon > TONNAGE_TOLERANCE) return [];
      total = o.priceTRY;
    }
    return [{ netTRY: Math.round(o.vatIncluded ? total / (1 + vatRate / 100) : total), carrier: o.carrier, at: o.createdAt }];
  });
  if (!nets.length) return empty;

  const s = nets.map((n) => n.netTRY).sort((a, b) => a - b);
  const mid = s.length >> 1;
  return {
    count: s.length,
    min: s[0]!,
    median: s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2),
    max: s.at(-1)!,
    weak: s.length < MIN_RELIABLE,
    recent: nets.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 5),
  };
}
