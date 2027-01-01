// Sahte Retell (telefon), OpenAI (yapay zekâ) ve WhatsApp. Protokol gerçek: REST + WebSocket.
import { createServer } from 'node:http';
import WebSocket from 'ws';

const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));

export async function startFakes({ voicePort, wsToken }) {
  /** Söylenen söz → yapay zekânın cevabı. */
  const brain = new Map();
  /** Numara → sıradaki aramalarda ne yapacağı. */
  const people = new Map();
  /** Biten aramalar: { phone, direction, agent: [...], end, transfer } */
  const calls = [];
  const whatsapp = [];
  const problems = [];
  const status = new Map();
  let seq = 0;

  const learn = (turns) => {
    for (const { say, ai } of turns) {
      const known = brain.get(say);
      if (known && JSON.stringify(known) !== JSON.stringify(ai)) throw new Error(`Aynı söze iki farklı cevap: ${say}`);
      brain.set(say, ai);
    }
  };

  /** Telefondaki insan: robotu dinler, sırayla sözlerini söyler, robot kapatınca kapatır. */
  function talk(callId, direction, phone, { turns, beforeLast, afterBye }) {
    learn(turns);
    const call = { phone, direction, agent: [], end: false, transfer: null };
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${voicePort}/llm-websocket/${wsToken}/${callId}`);
      const transcript = [];
      let id = 0;
      const speak = async () => {
        if (id >= turns.length) return ws.close();
        if (id === turns.length - 1) await beforeLast?.();
        transcript.push({ role: 'user', content: turns[id].say });
        ws.send(JSON.stringify({ interaction_type: 'response_required', response_id: ++id, transcript }));
      };
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.response_type === 'config') {
          ws.send(JSON.stringify({ interaction_type: 'call_details', call: { direction, ...(phone && { from_number: phone }) } }));
          return;
        }
        if (m.response_id !== id) return;
        call.agent.push(m.content);
        transcript.push({ role: 'agent', content: m.content });
        if (m.end_call || m.transfer_number) {
          call.end = true;
          call.transfer = m.transfer_number ?? null;
          if (afterBye) {
            // Vedanın üzerine konuşmak Retell'de kapanışı iptal eder, yeni cevap beklenir.
            transcript.push({ role: 'user', content: afterBye });
            afterBye = undefined;
            call.end = false;
            ws.send(JSON.stringify({ interaction_type: 'response_required', response_id: ++id, transcript }));
            return;
          }
          ws.close();
          return;
        }
        void speak().catch(reject);
      });
      ws.on('close', () => {
        status.set(callId, { call_status: 'ended' });
        calls.push(call);
        resolve(call);
      });
      ws.on('error', reject);
    });
  }

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const data = body ? JSON.parse(body) : {};
      if (req.url === '/retell/v2/create-phone-call') {
        const callId = `retell_${++seq}`;
        const plan = people.get(data.to_number)?.shift();
        if (!plan) problems.push(`Beklenmeyen arama: ${data.to_number}`);
        json(res, 201, { call_id: callId });
        if (!plan || plan === 'NO_ANSWER') status.set(callId, { call_status: 'not_connected', disconnection_reason: 'dial_no_answer' });
        else talk(callId, 'outbound', data.to_number, plan).catch((e) => problems.push(String(e)));
      } else if (req.url.startsWith('/retell/v2/get-call/')) {
        json(res, 200, status.get(req.url.split('/').at(-1)) ?? { call_status: 'ongoing' });
      } else if (req.url.startsWith('/retell/v2/end-call/')) {
        res.writeHead(204).end();
      } else if (req.url === '/v1/chat/completions') {
        const said = data.messages.filter((m) => m.role === 'user').at(-1)?.content;
        const ai = brain.get(said);
        if (!ai) {
          problems.push(`Yapay zekâya beklenmeyen söz: ${said}`);
          return json(res, 500, { error: { message: 'bilinmeyen söz' } });
        }
        const schema = data.response_format.json_schema.schema;
        const fields = Object.fromEntries(schema.properties.fields.required.map((k) => [k, ai.fields?.[k] ?? null]));
        const content = JSON.stringify({ say: ai.say ?? 'Anladım.', signal: ai.signal ?? 'CONTINUE', fields });
        json(res, 200, {
          id: 'x', object: 'chat.completion', created: 0, model: data.model,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        });
      } else if (req.url.startsWith('/whatsapp/')) {
        whatsapp.push({ to: data.to, template: data.template?.name });
        json(res, 200, { messages: [{ id: `wamid.${whatsapp.length}` }] });
      } else {
        problems.push(`Bilinmeyen istek: ${req.method} ${req.url}`);
        json(res, 404, {});
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls, whatsapp, problems,
    /** Bu numara arandığında sırayla böyle davransın. */
    expect: (phone, ...plans) => people.set(phone, [...(people.get(phone) ?? []), ...plans]),
    /** Dışarıdan biri bizi arıyor. phone boşsa numara gizlidir. */
    dialIn: (phone, plan) => talk(`retell_in_${++seq}`, 'inbound', phone, plan),
    close: () => server.close(),
  };
}
