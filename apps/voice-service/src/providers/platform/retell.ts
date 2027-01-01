// =============================================================================
// providers/platform/retell.ts — IOrchestrationPlatform (Retell AI, Faz 1)
// =============================================================================
// Retell telefon + STT + TTS + turn-taking + barge-in'i KENDİ yürütür. Bizim
// iş mantığımıza (state machine + tahsilat senaryosu) "Custom LLM" modu ile
// ulaşır: Retell, agent'a tanımlı llm_websocket_url'e bir WS açar ve her müşteri
// turunda bize `response_required` yollar; biz TurnHandler'ı çalıştırıp düz metin
// reply döneriz. Retell reply'i seslendirip telefona basar.
//
// MİMARİ KÖPRÜ (kritik):
//   IOrchestrationPlatform.startCall() GİDEN bir REST çağrısıdır (aramayı başlat).
//   Ama turlar GELEN bir WS'ten gelir (Retell → bizim sunucu). Bu iki yönü
//   `callId` ile bir registry üzerinden bağlarız:
//     1) startCall() → POST /v2/create-phone-call → call_id al, registry'e
//        PlatformCallOptions'ı (onTurn/onEnd) yaz, session döndür.
//     2) Retell WS açar → server.ts handleRetellWebSocket(ws, id) çağırır →
//        registry'den options bulunur, WS o oturuma pipe edilir.
//        DİKKAT: yoldaki id RETELL'in call_id'sidir, bizim callId'miz değil →
//        registry iki kimlikle de aranabilir.
//   GELEN ARAMA: registry'de kaydı olmayan ve call_details.direction="inbound"
//   olan WS, onInbound fabrikasına verilir (müşteri/nakliyeci bizi aramıştır).
//
// Bu dosya SDK'ya bağlı değil; fetch + ws ile konuşur (telnyx.ts ile aynı kalıp).
// Retell Custom-LLM protokolü: https://docs.retellai.com/api-references/llm-websocket
// =============================================================================

import type { WebSocket } from 'ws';
import type {
  IOrchestrationPlatform,
  PlatformCallOptions,
  PlatformCallSession,
  PlatformTurnDecision,
  TranscriptTurn,
} from '@voice/shared';
import { calleeOf, maskPhone } from '@voice/shared';
import { logger } from '../../telemetry.js';

export interface RetellConfig {
  apiKey: string;
  agentId: string;
  fromNumberE164: string;
}

// --- callId → bekleyen oturum kaydı -----------------------------------------
// startCall() yazar, handleRetellWebSocket() okur. Gelen WS'in startCall'dan
// önce gelmesi imkânsız (Retell önce REST'e cevap verir), ama yine de WS biraz
// erken gelirse kısa bir grace window ile bekleriz (aşağıda).
interface PendingCall {
  options: PlatformCallOptions;
  session: RetellCallSession;
}

const registry = new Map<string, PendingCall>();

/** Karşı taraf sustuğunda (reminder_required) tura giren metin. */
export const SILENCE_TEXT = '(sessizlik)';

/** Gelen aramada Retell'in verdiği asgari bilgi. */
export interface RetellInboundCall {
  retellCallId: string;
  fromNumber?: string;
  toNumber?: string;
}

/** Gelen aramayı karşılayacak oturum ayarlarını üretir; null = aramayı reddet. */
export type RetellInboundHandler = (call: RetellInboundCall) => Promise<PlatformCallOptions | null>;

// --- Retell WS mesaj tipleri (kullandığımız alt küme) -----------------------
interface RetellTranscriptUtterance {
  role: 'agent' | 'user';
  content: string;
}

interface RetellInboundEvent {
  // 'response_required' = yeni kullanıcı turu, cevap bekleniyor
  // 'reminder_required' = kullanıcı sustu, dürtme cevabı bekleniyor
  // 'ping_pong'         = keepalive
  // 'update_only'       = transcript güncellemesi, cevap beklenmiyor
  interaction_type:
    | 'response_required'
    | 'reminder_required'
    | 'ping_pong'
    | 'update_only'
    | 'call_details';
  response_id?: number;
  transcript?: RetellTranscriptUtterance[];
  timestamp?: number;
  /** Yalnızca call_details event'inde. */
  call?: {
    direction?: 'inbound' | 'outbound';
    from_number?: string;
    to_number?: string;
    metadata?: { callId?: string } | null;
  };
}

interface RetellOutboundResponse {
  response_type: 'response';
  response_id: number;
  content: string;
  content_complete: true;
  end_call?: boolean;
  transfer_number?: string;
  /** Cümle kesilemez. Kapanışta ŞART: kesilirse Retell end_call/transfer'i de iptal eder. */
  no_interruption_allowed?: boolean;
}

export class RetellOrchestrationPlatform implements IOrchestrationPlatform {
  readonly name = 'retell';

  constructor(private readonly cfg: RetellConfig) {}

  async startCall(opts: PlatformCallOptions): Promise<PlatformCallSession> {
    const callee = calleeOf(opts);

    const res = await fetch('https://api.retellai.com/v2/create-phone-call', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from_number: this.cfg.fromNumberE164,
        to_number: callee.phoneE164,
        override_agent_id: this.cfg.agentId,
        // Retell metadata'yı call objesinde ve WS call_details'te geri verir;
        // borçlu bağlamını prompt'a değil, kendi state machine'imize taşırız.
        metadata: { callId: opts.callContext.callId, debtorId: callee.id },
        // Açılış cümlesini Custom-LLM modunda WS üzerinden biz göndeririz
        // (response_id 0, bkz. attachCall). Değişken yalnızca panelde görünsün diye.
        retell_llm_dynamic_variables: {
          opening_utterance: opts.openingUtterance,
          debtor_name: callee.fullName,
        },
      }),
      signal: AbortSignal.timeout(CREATE_CALL_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`Retell create-phone-call başarısız: ${res.status} ${await res.text()}`);
    }

    const json = (await res.json()) as { call_id: string };
    const retellCallId = json.call_id;

    const session = new RetellCallSession(
      this.cfg,
      opts.callContext.callId,
      retellCallId,
    );

    const pending: PendingCall = { options: opts, session };
    registry.set(opts.callContext.callId, pending);
    registry.set(retellCallId, pending); // Retell WS yoluna KENDİ call_id'sini koyar
    logger.info(
      // KVKK: telefon numarası PII — log'a maskeli yaz (son 4 hane).
      { callId: opts.callContext.callId, retellCallId, toMasked: maskPhone(callee.phoneE164) },
      'retell call placed; awaiting llm websocket',
    );

    // Telefon açılmazsa Retell WS'i HİÇ bağlamaz → bizim taraf sonsuza dek
    // beklerdi (worker 10 dk kilitlenirdi). Bağlanana kadar durumu yokla.
    session.watchUntilAttached((reason) => {
      opts.onEnd?.({ reason, transcript: [] });
      void session.end(reason);
    });

    return session;
  }
}

// --- Tek aktif aramanın oturumu ---------------------------------------------
class RetellCallSession implements PlatformCallSession {
  private ws: WebSocket | null = null;
  private ended = false;
  private endTimer: NodeJS.Timeout | undefined;
  private watchTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly cfg: RetellConfig | null,
    readonly callId: string,
    private readonly retellCallId: string,
  ) {}

  /** handleRetellWebSocket WS'i bağladığında çağrılır. */
  attachWebSocket(ws: WebSocket): void {
    this.ws = ws;
    clearInterval(this.watchTimer);
  }

  /** WS bağlanmadan arama biterse (cevap yok/meşgul/hata) `onDead` bir kez çağrılır. */
  watchUntilAttached(onDead: (reason: string) => void): void {
    let busy = false;
    this.watchTimer = setInterval(() => {
      if (busy) return;
      busy = true;
      void this.fetchStatus()
        .then((st) => {
          if (this.ws || this.ended || !st) return;
          if (['ended', 'error', 'not_connected'].includes(st.call_status ?? '')) {
            clearInterval(this.watchTimer);
            onDead(`not_connected:${st.disconnection_reason ?? st.call_status}`);
          }
        })
        .finally(() => (busy = false));
    }, WATCH_INTERVAL_MS);
    this.watchTimer.unref();
  }

  private async fetchStatus(): Promise<{ call_status?: string; disconnection_reason?: string } | null> {
    if (!this.cfg) return null;
    try {
      const res = await fetch(`https://api.retellai.com/v2/get-call/${this.retellCallId}`, {
        headers: { Authorization: `Bearer ${this.cfg.apiKey}` },
        signal: AbortSignal.timeout(4_000),
      });
      return res.ok ? ((await res.json()) as { call_status?: string; disconnection_reason?: string }) : null;
    } catch {
      return null; // geçici hata: bir sonraki yoklamada tekrar bakılır
    }
  }

  /** Konuşma bitti; Retell kapatmazsa `ms` sonra biz kapatırız. */
  endAfter(ms: number, reason: string): void {
    this.endTimer ??= setTimeout(() => void this.end(reason), ms);
    this.endTimer.unref();
  }

  async end(reason?: string): Promise<void> {
    if (this.endTimer) clearTimeout(this.endTimer);
    clearInterval(this.watchTimer);
    if (this.ended) return;
    this.ended = true;
    registry.delete(this.callId);
    registry.delete(this.retellCallId);

    // Retell tarafındaki aramayı da kapat (state terminal'e ulaştıysa zaten
    // end_call ile kapanıyor; bu güvenlik için — örn. WS error'da).
    // Timeout ŞART: Retell API yavaşlarsa bu await orchestrator.shutdown'ı
    // (allSettled içinde) ve dolayısıyla worker job'unu askıya alır → Call
    // RUNNING'de asılı kalır. 3sn'de bırak.
    if (!this.cfg) {
      this.ws?.close(); // gelen arama: WS kapanınca Retell aramayı sonlandırır
      return;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3_000);
    try {
      await fetch(`https://api.retellai.com/v2/end-call/${this.retellCallId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.cfg.apiKey}` },
        signal: ac.signal,
      });
    } catch (err) {
      logger.warn({ err, callId: this.callId, reason }, 'retell end-call failed (ignored)');
    } finally {
      clearTimeout(timer);
      try {
        this.ws?.close();
      } catch {
        /* noop */
      }
    }
  }
}

/**
 * Retell Custom-LLM WebSocket'ini ilgili oturuma bağlar.
 *
 * `id` = Retell'in call_id'si (yoldan gelir). Giden aramada registry'den bulunur.
 * Bulunamazsa ve `onInbound` verilmişse Retell'den call_details istenir:
 *   - direction=inbound  → onInbound oturumu kurar, robot aramayı karşılar.
 *   - direction=outbound → metadata.callId ile kendi kaydımızı ararız (yarış güvencesi).
 */
export async function handleRetellWebSocket(
  ws: WebSocket,
  id: string,
  graceMs = 2000,
  onInbound?: RetellInboundHandler,
): Promise<void> {
  // Dinleyiciyi await'ten ÖNCE tak: eşleştirme sürerken gelen event kaybolmasın.
  const buffered: RetellInboundEvent[] = [];
  let deliver = (evt: RetellInboundEvent): void => void buffered.push(evt);
  let resolveDetails: (evt: RetellInboundEvent) => void = () => undefined;
  const details = new Promise<RetellInboundEvent>((r) => (resolveDetails = r));
  let closedEarly = false;
  const markClosed = (): void => void (closedEarly = true);
  ws.on('close', markClosed);

  ws.on('message', (raw) => {
    let evt: RetellInboundEvent;
    try {
      evt = JSON.parse(raw.toString()) as RetellInboundEvent;
    } catch {
      return;
    }
    if (evt.interaction_type === 'call_details') resolveDetails(evt);
    else deliver(evt);
  });

  let pending = registry.get(id) ?? null;
  if (!pending && onInbound) {
    send(ws, { response_type: 'config', config: { auto_reconnect: false, call_details: true } });
    const evt = await Promise.race([details, delay(graceMs).then(() => null)]);
    if (evt?.call?.direction === 'inbound') {
      const options = await onInbound({
        retellCallId: id,
        ...(evt.call.from_number && { fromNumber: evt.call.from_number }),
        ...(evt.call.to_number && { toNumber: evt.call.to_number }),
      });
      if (options) {
        // end() yalnızca WS'i kapatır: gelen aramada API anahtarımız session'a gerekmez.
        pending = { options, session: new RetellCallSession(null, options.callContext.callId, id) };
      }
    } else {
      pending = await waitForRegistration(evt?.call?.metadata?.callId ?? id, evt ? graceMs : 0);
    }
  } else if (!pending) {
    pending = await waitForRegistration(id, graceMs);
  }

  if (!pending) {
    logger.warn({ callId: id }, 'retell ws: no matching call session, closing');
    ws.close(1011, 'unknown call');
    return;
  }
  ws.off('close', markClosed);

  deliver = attachCall(ws, pending);
  if (closedEarly) {
    ws.emit('close');
    return;
  }
  for (const evt of buffered) deliver(evt);
}

/** Oturumu WS'e bağlar, açılış cümlesini söyletir; event işleyicisini döndürür. */
function attachCall(ws: WebSocket, pending: PendingCall): (evt: RetellInboundEvent) => void {
  const { options, session } = pending;
  const callId = options.callContext.callId;
  session.attachWebSocket(ws);
  const history: TranscriptTurn[] = [];
  let turnIndex = 0;
  let latestResponseId = -1;
  // Turlar SIRAYLA işlenir: kullanıcı araya girince Retell ikinci isteği ilk
  // bitmeden yollar; paralel iki tur konuşma durumunu bozardı.
  let chain: Promise<void> = Promise.resolve();
  let endReported = false;
  /** Kapanış kararı verildiyse: karşı taraf araya girse de arama bununla biter. */
  let closing: PlatformTurnDecision | null = null;

  const reportEnd = (info: Parameters<NonNullable<PlatformCallOptions['onEnd']>>[0]): void => {
    if (endReported) return;
    endReported = true;
    options.onEnd?.(info);
  };

  logger.info({ callId }, 'retell llm websocket attached');

  // Begin message: Custom-LLM modunda ilk sözü sunucu response_id 0 ile söyletir.
  send(ws, {
    response_type: 'response',
    response_id: 0,
    content: options.openingUtterance,
    content_complete: true,
  });
  history.push({ speaker: 'agent', text: options.openingUtterance, at: new Date().toISOString() });

  ws.on('close', () => {
    logger.info({ callId, turns: turnIndex }, 'retell ws closed');
    // Sürmekte olan tur varsa bitmesini bekle: son söylenen bilgi sonuca girsin.
    void chain.then(() => {
      reportEnd({ reason: 'ws_closed', transcript: history });
      return session.end('ws_closed');
    });
  });

  ws.on('error', (err) => {
    logger.error({ err, callId }, 'retell ws error');
    void session.end('ws_error');
  });

  async function runTurn(responseId: number, userText: string): Promise<void> {
    // Daha yenisi geldiyse bu isteğin cevabını Retell zaten yok sayacak. Yeni
    // transcript bu sözü de içerir; aynı sözü iki kez işleme.
    if (responseId < latestResponseId) return;
    if (closing) {
      // Vedanın üzerine "iyi günler" denmesi en sık bitiş şeklidir. Retell yeni cevap
      // bekler; cevap vermezsek hat sessiz kalır ve aktarma da hiç yapılmaz.
      sendReply(responseId, closing, closing.transferTo ? 'Bağlıyorum.' : 'İyi günler.');
      return;
    }
    if (endReported) return;

    let decision: PlatformTurnDecision;
    try {
      decision = await options.onTurn({ userText, turnIndex: turnIndex++ });
    } catch (err) {
      logger.error({ err, callId }, 'retell onTurn failed');
      send(ws, {
        response_type: 'response',
        response_id: responseId,
        content: 'Şu an bir aksaklık var, sizi sonra tekrar arayacağız.',
        content_complete: true,
        end_call: true,
      });
      return;
    }

    // Biz düşünürken karşı taraf konuşmaya devam etti: Retell bu cevabı atacak.
    // Duyulmamış bir özeti "okundu" ya da vedayı "söylendi" sayma.
    if (responseId < latestResponseId && options.onReplyDropped?.()) return;

    history.push({ speaker: 'agent', text: decision.reply, at: new Date().toISOString() });
    sendReply(responseId, decision, decision.reply);

    if (decision.shouldHangup) {
      closing = decision;
      reportEnd({
        reason: `state_terminal:${decision.outcome ?? 'unknown'}`,
        transcript: history,
        ...(decision.outcome !== undefined && { outcome: decision.outcome }),
      });
      // Aramayı BURADA kapatma: end_call/transfer, Retell son cümleyi SÖYLEDİKTEN
      // sonra uygulanır. Hemen end-call REST'i atmak vedayı yarıda keserdi.
      // Retell bir sebeple kapatmazsa güvenlik zamanlayıcısı devreye girer.
      session.endAfter(TERMINAL_GRACE_MS, 'state_terminal');
    }
  }

  function sendReply(responseId: number, d: PlatformTurnDecision, content: string): void {
    send(ws, {
      response_type: 'response',
      response_id: responseId,
      content,
      content_complete: true,
      ...(d.shouldHangup && { no_interruption_allowed: true }),
      ...(d.transferTo ? { transfer_number: d.transferTo } : d.shouldHangup && { end_call: true }),
    });
  }

  return (evt) => {
    if (evt.interaction_type !== 'response_required' && evt.interaction_type !== 'reminder_required') {
      return; // ping_pong / update_only
    }
    if (evt.response_id === undefined) return;
    const responseId = evt.response_id;
    latestResponseId = Math.max(latestResponseId, responseId);
    // reminder: müşteri SUSTU. Eski sözünü tekrar işlemek (örn. "ödemem"i ikinci
    // ret saymak) yanlış olur → sessizlik işareti ver.
    const userText =
      evt.interaction_type === 'reminder_required' ? SILENCE_TEXT : extractLatestUser(evt.transcript);
    chain = chain.then(() => runTurn(responseId, userText));
  };
}

// --- yardımcılar ------------------------------------------------------------

interface RetellConfigEvent {
  response_type: 'config';
  config: { auto_reconnect: boolean; call_details: boolean };
}

/** Veda cümlesi + aktarma için tanınan süre; sonra aramayı biz kapatırız. */
const TERMINAL_GRACE_MS = 20_000;

/** Retell aramayı bu sürede kabul etmezse başlatılamadı say; hat boşuna beklemesin. */
const CREATE_CALL_TIMEOUT_MS = 20_000;

/** Cevapsız arama yoklama aralığı. */
const WATCH_INTERVAL_MS = 5_000;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function send(ws: WebSocket, payload: RetellOutboundResponse | RetellConfigEvent): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

/**
 * Retell, call_id'yi adresin SON yol parçası olarak ekler. Token iki biçimde gelebilir:
 *   /llm-websocket/{token}/{call_id}   (önerilen) veya  /llm-websocket/{call_id}?token=...
 */
export function parseRetellPath(url: string): { callId: string; pathToken: string | null } | null {
  const m = (url.split('?')[0] ?? '').match(/^\/llm-websocket(?:\/([^/]+))?\/([^/]+)$/);
  return m ? { callId: decodeURIComponent(m[2]!), pathToken: m[1] ? decodeURIComponent(m[1]) : null } : null;
}

/** Retell transcript'inin son `user` ifadesini döndürür (en güncel kullanıcı turu). */
function extractLatestUser(transcript?: RetellTranscriptUtterance[]): string {
  if (!transcript?.length) return '';
  for (let i = transcript.length - 1; i >= 0; i--) {
    const u = transcript[i];
    if (u?.role === 'user' && u.content.trim()) return u.content.trim();
  }
  return '';
}

/**
 * Registry'de callId belirene kadar kısa süre bekler. startCall REST'i WS'ten
 * önce dönmüş olmalı; bu yalnızca event-loop sırası / mikro yarış güvencesi.
 */
function waitForRegistration(callId: string, timeoutMs: number): Promise<PendingCall | null> {
  const immediate = registry.get(callId);
  if (immediate) return Promise.resolve(immediate);
  if (timeoutMs <= 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    const startedAt = performance.now();
    const tick = (): void => {
      const found = registry.get(callId);
      if (found) return resolve(found);
      if (performance.now() - startedAt >= timeoutMs) return resolve(null);
      setTimeout(tick, 50);
    };
    setTimeout(tick, 50);
  });
}
