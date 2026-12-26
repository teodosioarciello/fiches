// ArCoChips su Cloudflare Workers. Ogni stanza e' un Durable Object: un piccolo server con memoria permanente.
// E' l'unica autorita' sui conteggi: i telefoni mandano solo richieste.
import { DurableObject } from 'cloudflare:workers';

const MAX = 1e9;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const V = 2; // versione dei dati: dalla 2 tutti gli importi sono in centesimi interi
// Impronta SHA-256 della chiave del pannello /gestione. La chiave (192 bit casuali) non e' nel codice e da qui non si ricava.
const ADMIN_HASH = '92e29fca61a4ee4a3aa5880c4a9e20396eb0cebf7da873e1d2e3a2b0689a10cc';
const WEEK = 7 * 864e5;

class Err extends Error {}
const fail = m => { throw new Err(m); };
const rid = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
// 123456 -> "1.234,56 €"
const eur = c => `${c < 0 ? '-' : ''}${String(Math.floor(Math.abs(c) / 100)).replace(/\B(?=(\d{3})+$)/g, '.')},${String(Math.abs(c) % 100).padStart(2, '0')} €`;
const json = (o, status = 200) => Response.json(o, { status, headers: { 'Cache-Control': 'no-store' } });

// ---------- controlli sugli input ----------
function int(v, min = 1) {
  if (!Number.isSafeInteger(v) || v < min || v > MAX) fail(v === 0 ? 'L\'importo deve essere maggiore di zero' : v < 0 ? 'L\'importo non può essere negativo' : v > MAX ? `Importo troppo alto: il massimo è ${eur(MAX)}` : 'Importo non valido');
  return v;
}
function cleanName(v) {
  const n = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 16);
  if (!n) fail('Scrivi il tuo nome');
  return n;
}
function cleanSettings(s, old = {}) {
  const o = { start: 1000, chips: [10, 50, 100, 200, 500], vis: 'free', seats: 20, take: 'all', max: 'free', ...old };
  if (s.start !== undefined) o.start = int(s.start, 0);
  if (s.chips !== undefined) {
    if (!Array.isArray(s.chips)) fail('Tagli non validi');
    o.chips = [...new Set(s.chips.map(c => int(c)))].sort((a, b) => a - b);
    if (!o.chips.length || o.chips.length > 6) fail('Servono da 1 a 6 tagli');
  }
  if (s.vis !== undefined) o.vis = ['free', 'show', 'hide'].includes(s.vis) ? s.vis : fail('Visibilità non valida');
  if (s.seats !== undefined) o.seats = Number.isInteger(s.seats) && s.seats >= 2 && s.seats <= 20 ? s.seats : fail('I posti al tavolo vanno da 2 a 20');
  if (s.max !== undefined) o.max = ['free', 'pot'].includes(s.max) ? s.max : fail('Limite non valido');
  if (s.take !== undefined) o.take = ['host', 'all'].includes(s.take) ? s.take : fail('Permesso non valido');
  return o;
}
// Porta le stanze create con la versione 1 (unita' intere) ai centesimi.
function migrate(r) {
  if (!r || r.v === V) return r;
  r.set = { ...r.set, take: 'all', start: r.set.start * 100, chips: r.set.chips.map(c => c * 100) };
  r.carry *= 100; r.undo = []; r.v = V;
  for (const p of r.players) Object.assign(p, { stack: p.stack * 100, bought: p.bought * 100, bet: p.bet * 100, pend: 0 });
  return r;
}

// ---------- logica di gioco ----------
const potOf = r => r.carry + r.players.reduce((a, p) => a + p.bet, 0);
const isHidden = (r, p) => !r.ended && (r.set.vis === 'hide' || (r.set.vis === 'free' && p.hidden));
const isAllIn = p => p.stack === 0 && p.bet > 0;

// Livelli del piatto: ogni all-in con puntata inferiore alla massima crea un piatto separato.
function layers(r) {
  const act = r.players.filter(p => p.bet > 0);
  const everyone = r.players.filter(p => !p.left).map(p => p.id);
  if (!act.length) return r.carry ? [{ amount: r.carry, who: everyone }] : [];
  const top = Math.max(...act.map(p => p.bet));
  const lv = [...new Set([...act.filter(isAllIn).map(p => p.bet), top])].sort((a, b) => a - b);
  let prev = 0;
  return lv.map((l, i) => {
    const amount = act.reduce((a, p) => a + Math.min(p.bet, l) - Math.min(p.bet, prev), 0) + (i ? 0 : r.carry);
    // Senza all-in puo' vincere chiunque: l'app non conosce le regole del gioco.
    const who = lv.length === 1 ? everyone : act.filter(p => p.bet > prev && !p.left).map(p => p.id);
    prev = l;
    return { amount, who };
  });
}

// k: tipo di mossa, ps: giocatori coinvolti (servono ai filtri).
// Se pub e' presente, chi non e' in who legge quel testo finche' uno stack in who e' nascosto.
function log(r, k, ps, txt, who = [], pub = null) {
  r.log.push({ id: ++r.seq, t: Date.now(), k, ps, txt, who, pub });
  if (r.log.length > 600) r.log.shift();
}
function logView(r, pid, list) {
  const hid = new Set(r.players.filter(p => isHidden(r, p)).map(p => p.id));
  return list.map(l => ({ id: l.id, t: l.t, k: l.k, ps: l.ps, txt: l.pub && !l.who.includes(pid) && l.who.some(id => hid.has(id)) ? l.pub : l.txt }));
}
function snap(r, by, label) {
  r.undo.push({ by, label, carry: r.carry, p: r.players.map(p => [p.id, p.stack, p.bet, p.bought, p.pend]) });
  if (r.undo.length > 40) r.undo.shift();
}
function newPlayer(r, name) {
  const p = { id: rid(4), token: rid(16), name, stack: r.set.start, bought: r.set.start, bet: 0, pend: 0, hidden: false, left: false, claim: false };
  r.players.push(p);
  return p;
}
function pickHost(r, room) {
  const c = r.players.filter(p => !p.left);
  const p = c.find(x => room.online(x.id)) || c[0];
  r.host = p ? p.id : null; r.hostSeen = Date.now();
  if (p) log(r, 'other', [p.id], `${p.name} è il nuovo host`);
}

function view(r, pid, room) {
  const me = r.players.find(p => p.id === pid);
  const hiddenIds = new Set(r.players.filter(p => isHidden(r, p)).map(p => p.id));
  const last = r.undo[r.undo.length - 1];
  return {
    v: V, code: r.code, host: r.host, set: r.set, ended: r.ended, me: pid || null, pot: potOf(r), layers: layers(r),
    hostAway: !room.online(r.host),
    undo: last && !r.ended && me && (r.host === pid || last.by === pid) ? last.label : null,
    players: r.players.filter(p => !p.left || r.ended).map(p => {
      const secret = hiddenIds.has(p.id) && p.id !== pid;
      return {
        id: p.id, name: p.name, bet: p.bet, pend: p.pend, draft: p.pend || r.ended ? 0 : room.draft(p.id), online: room.online(p.id), allIn: isAllIn(p), left: p.left, claim: p.claim,
        hidden: hiddenIds.has(p.id), wantsHidden: p.id === pid ? p.hidden : undefined,
        stack: secret ? null : p.stack, bought: r.ended || p.id === pid ? p.bought : undefined
      };
    }),
seq: r.seq, log: logView(r, pid, r.log.slice(-1))
  };
}
// Ogni azione riceve: stanza, giocatore, dati, Durable Object
const actions = {
  // La puntata si dichiara (tutti la vedono), poi si trasferisce nel piatto oppure si annulla.
  bet(r, me, b, room) {
    const n = int(b.amount);
    if (me.pend) fail(`Hai già una puntata di ${eur(me.pend)}: trasferiscila o annullala`);
    budget(me, n, 'puntare');
    // A piatto vuoto il limite non vale: altrimenti nessuno potrebbe mettere la quota iniziale.
    const pot = potOf(r);
    if (r.set.max === 'pot' && pot && n > pot) fail(`Puntata oltre il piatto: vuoi puntare ${eur(n)}, nel piatto ci sono ${eur(pot)}`);
    snap(r, me.id, `puntata di ${me.name}`);
    me.pend = n; room.setDraft(me.id, 0);
    log(r, 'bet', [me.id], `${me.name} punta ${eur(n)}`);
  },
  transfer(r, me) {
    const n = me.pend || fail('Non hai puntate da trasferire');
    budget(me, n, 'trasferire');
    snap(r, me.id, `trasferimento di ${me.name}`);
    me.pend = 0; me.stack -= n; me.bet += n;
    log(r, 'transfer', [me.id], `${me.name} trasferisce ${eur(n)} nel piatto${me.stack === 0 ? ' (all-in)' : ''}`);
  },
  cancel(r, me, b) {
    const p = b.to ? find(r, b.to) : me;
    if (p !== me) hostOnly(r, me);
    const n = p.pend || fail('Non ci sono puntate da annullare');
    snap(r, me.id, `annullamento della puntata di ${p.name}`);
    p.pend = 0;
    log(r, 'cancel', [p.id], `${me.name} annulla la puntata di ${eur(n)}${p === me ? '' : ` di ${p.name}`}`);
  },
  give(r, me, b) {
    const n = int(b.amount), to = find(r, b.to);
    if (to === me) fail('Scegli un altro giocatore');
    budget(me, n, 'dare');
    snap(r, me.id, `passaggio di ${me.name}`);
    me.stack -= n; to.stack += n;
    log(r, 'give', [me.id, to.id], `${me.name} dà ${eur(n)} a ${to.name}`, [me.id, to.id], `${me.name} dà fiches a ${to.name}`);
  },
  // wins: per ogni livello del piatto, elenco dei vincitori (vuoto = resta nel piatto)
  award(r, me, b) {
    hostOnly(r, me);
    const ls = layers(r);
    if (!ls.length) fail('Il piatto è vuoto');
    // Il client dichiara il piatto che ha visto: se nel frattempo e' cambiato, si rifa'.
    if (b.pot !== potOf(r) || !Array.isArray(b.wins) || b.wins.length !== ls.length) fail('Il piatto è cambiato: ricontrolla');
    const wins = ls.map((l, i) => {
      if (!Array.isArray(b.wins[i])) fail('Vincitori non validi');
      const w = [...new Set(b.wins[i])];
      if (w.some(id => !l.who.includes(id))) fail('Vincitore non valido');
      return w;
    });
    if (wins.every(w => !w.length)) fail('Scegli almeno un vincitore');
    snap(r, me.id, 'assegnazione del piatto');
    let carry = 0; const got = new Map();
    ls.forEach((l, i) => {
      const w = wins[i];
      if (!w.length) { carry += l.amount; return; }
      const q = Math.floor(l.amount / w.length); let rest = l.amount - q * w.length;
      for (const id of w) got.set(id, (got.get(id) || 0) + q + (rest-- > 0 ? 1 : 0));
    });
    for (const p of r.players) { p.bet = 0; p.stack += got.get(p.id) || 0; }
    r.carry = carry;
    log(r, 'win', [...got.keys()], [...got].map(([id, n]) => `${find(r, id).name} vince ${eur(n)}`).join(', ') + (carry ? ` (${eur(carry)} restano nel piatto)` : ''));
  },
  take(r, me, b) {
    const n = int(b.amount), to = find(r, b.to), pot = potOf(r);
    if (to !== me) hostOnly(r, me); else if (r.set.take === 'host') hostOnly(r, me);
    if (n > pot) fail(`Prelievo oltre il piatto: vuoi prelevare ${eur(n)}, nel piatto ci sono ${eur(pot)}`);
    snap(r, me.id, 'prelievo dal piatto');
    for (const p of r.players) p.bet = 0;
    r.carry = pot - n; to.stack += n; to.pend = 0;
    log(r, 'take', [to.id], `${to.name} preleva ${eur(n)} dal piatto`);
  },
  adjust(r, me, b) {
    hostOnly(r, me);
    const to = find(r, b.to), n = b.amount;
    int(Math.abs(n));
    if (to.stack + n < 0) fail(`${to.name} non ha ${eur(-n)} da togliere`);
    snap(r, me.id, `modifica dello stack di ${to.name}`);
    to.stack += n; to.bought += n;
    log(r, 'adjust', [to.id], `${to.name}: ${n > 0 ? 'ricarica di' : 'tolte'} ${eur(Math.abs(n))}`, [to.id, me.id], `${to.name}: ${n > 0 ? 'ricarica' : 'fiches tolte'}`);
  },
  undo(r, me) {
    const s = r.undo[r.undo.length - 1];
    if (!s) fail('Niente da annullare');
    if (r.host !== me.id && s.by !== me.id) fail("Può annullare solo l'host o chi ha fatto l'ultima mossa");
    r.undo.pop(); r.carry = s.carry;
    for (const [id, stack, bet, bought, pend] of s.p) Object.assign(r.players.find(p => p.id === id), { stack, bet, bought, pend });
    log(r, 'cancel', [me.id], `${me.name} annulla: ${s.label}`);
  },
  hide(r, me, b) {
    if (r.set.vis !== 'free') fail("La visibilità è decisa dall'host");
    me.hidden = !!b.on;
  },
  settings(r, me, b) {
    hostOnly(r, me);
    const old = r.set, set = cleanSettings(b.set || {}, old), n = seated(r);
    if (set.seats < n) fail(`Ci sono già ${n} giocatori al tavolo: i posti non possono essere ${set.seats}`);
    r.set = set;
    if ((old.max || 'free') !== r.set.max) log(r, 'other', [], r.set.max === 'pot' ? 'Nuova regola: non si punta oltre il piatto' : 'Nuova regola: si può puntare oltre il piatto');
    if (old.vis !== r.set.vis) log(r, 'other', [], { free: 'Ognuno decide se mostrare il proprio stack', show: "L'host rende visibili tutti gli stack", hide: "L'host nasconde tutti gli stack" }[r.set.vis]);
  },
  host(r, me, b) {
    hostOnly(r, me);
    const to = find(r, b.to); r.host = to.id; r.hostSeen = Date.now();
    log(r, 'other', [to.id], `${to.name} è il nuovo host`);
  },
  claimHost(r, me, b, room) {
    if (room.online(r.host)) fail("L'host è ancora collegato");
    if (Date.now() - (r.hostSeen || 0) < 20000) fail("L'host si è appena scollegato: riprova tra qualche secondo");
    r.host = me.id; r.hostSeen = Date.now(); log(r, 'other', [me.id], `${me.name} è il nuovo host`);
  },
  unlock(r, me, b) { hostOnly(r, me); const p = find(r, b.to); p.claim = !p.claim; },
  leave(r, me, b, room) {
    const p = b.to ? find(r, b.to) : me;
    if (p !== me) hostOnly(r, me);
    p.left = true; p.pend = 0; log(r, 'other', [p.id], `${p.name} lascia il tavolo`);
    if (r.host === p.id) pickHost(r, room);
    room.drop(p.id);
  },
  end(r, me) {
    hostOnly(r, me);
    if (potOf(r)) fail('Prima assegna il piatto');
    for (const p of r.players) p.pend = 0;
    r.ended = true; log(r, 'other', [], 'Partita chiusa');
  },
  reopen(r, me) { hostOnly(r, me); r.ended = false; log(r, 'other', [], 'Partita riaperta'); },
  restart(r, me) {
    hostOnly(r, me);
    r.players = r.players.filter(p => !p.left);
    for (const p of r.players) Object.assign(p, { stack: r.set.start, bought: r.set.start, bet: 0, pend: 0 });
    r.carry = 0; r.undo = []; r.ended = false; log(r, 'other', [], `Nuova partita: ${eur(r.set.start)} a testa`);
  }
};
const find = (r, id) => r.players.find(p => p.id === id && !p.left) || fail('Giocatore non trovato');
const budget = (p, n, verb) => { if (n > p.stack) fail(`Fuori budget: vuoi ${verb} ${eur(n)}, hai ${eur(p.stack)}`); };
const seated = r => r.players.filter(p => !p.left).length;
const needSeat = r => { const m = r.set.seats || 20; if (seated(r) >= m) fail(`Tavolo pieno: il massimo è ${m} giocatori`); };
const hostOnly = (r, me) => { if (r.host !== me.id) fail("Può farlo solo l'host"); };
const whenEnded = new Set(['reopen', 'restart', 'leave', 'host', 'claimHost']);


// ---------- una stanza ----------
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Il "ping" dei telefoni riceve risposta senza risvegliare la stanza: non consuma la quota gratuita di durata.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => { this.r = migrate(await ctx.storage.get('room')); });
  }

  // Un telefono bloccato puo' lasciare aperta una connessione morta: contano solo i ping recenti.
  online(pid) {
    return this.ctx.getWebSockets(pid).some(ws => ws.readyState === 1 &&
      Date.now() - (this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? ws.deserializeAttachment().t) < 70000);
  }
  // Importo che il giocatore sta scrivendo: vive solo nella connessione, non viene salvato.
  draft(pid) {
    return this.online(pid) ? Math.max(0, ...this.ctx.getWebSockets(pid).map(ws => ws.deserializeAttachment().draft || 0)) : 0;
  }
  setDraft(pid, n) { for (const ws of this.ctx.getWebSockets(pid)) ws.serializeAttachment({ ...ws.deserializeAttachment(), draft: n }); }
  // Iscrive la stanza nel registro usato dal pannello di gestione (una volta sola).
  register() {
    if (this.r.reg) return;
    this.r.reg = true;
    this.ctx.storage.put('room', this.r);
    this.ctx.waitUntil(this.env.INDEX.get(this.env.INDEX.idFromName('index')).add(this.r.code));
  }
  push() {
    const r = this.r;
    this.register();
    this.ctx.storage.put('room', r);
    if (Date.now() - (r.alarm || 0) > 36e5) { r.alarm = Date.now(); this.ctx.storage.put('room', r); this.ctx.storage.setAlarm(Date.now() + WEEK); }
    this.send();
  }
  send() {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      try { ws.send(JSON.stringify(view(this.r, ws.deserializeAttachment().pid, this))); } catch { /* si ricollega da solo */ }
    }
  }
  drop(pid) {
    for (const ws of this.ctx.getWebSockets(pid)) try { ws.send('{"gone":true}'); ws.close(1000); } catch { /* gia' chiuso */ }
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/api/ws') return this.connect(url.searchParams.get('token'), url.searchParams.get('v'));
    try {
      const b = await req.json();
      return json(this[{ '/api/create': 'create', '/api/join': 'join', '/api/act': 'act', '/api/log': 'list' }[url.pathname]](b));
    } catch (e) {
      if (e instanceof Err) return json({ error: e.message }, 400);
      console.error(e); return json({ error: 'Errore del server' }, 500);
    }
  }
  connect(token, v) {
    const { 0: client, 1: ws } = new WebSocketPair();
    const r = this.r, p = r && token ? r.players.find(x => x.token === token && !x.left) : null;
    if (Number(v) !== V) { ws.accept(); ws.send('{"gone":true,"old":true}'); ws.close(1000); }
    else if (!r || (token && !p)) { ws.accept(); ws.send('{"gone":true}'); ws.close(1000); }
    else {
      this.register();
      this.ctx.acceptWebSocket(ws, p ? [p.id] : []);
      ws.serializeAttachment({ pid: p ? p.id : null, t: Date.now() });
      this.send();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  create(b) {
    if (this.r) return { taken: true };
    const name = cleanName(b.name), set = cleanSettings(b.set || {});
    const r = { code: b.code, set, players: [], carry: 0, log: [], undo: [], seq: 0, v: V, ended: false, hostSeen: Date.now(), created: Date.now(), reg: true };
    const p = newPlayer(r, name); r.host = p.id;
    log(r, 'other', [p.id], `${name} apre la stanza`);
    this.r = r; this.push();
    return { code: r.code, token: p.token };
  }
  join(b) {
    const r = this.r || fail('Stanza non trovata: controlla il codice');
    let p = b.token && r.players.find(x => x.token === b.token);
    if (p) { if (p.left) { needSeat(r); p.left = false; log(r, 'other', [p.id], `${p.name} torna al tavolo`); } }
    else {
      const name = cleanName(b.name);
      p = r.players.find(x => x.name.toLowerCase() === name.toLowerCase());
      if (p) {
        if (!p.claim) fail("Nome già usato. Se sei tu da un altro telefono, chiedi all'host di sbloccare il tuo posto");
        if (p.left) needSeat(r);
        p.token = rid(16); p.claim = false; p.left = false; this.drop(p.id);
        log(r, 'other', [p.id], `${p.name} rientra da un altro dispositivo`);
      } else {
        if (r.ended) fail('La partita è chiusa');
        needSeat(r);
        if (r.players.length >= 60) fail('Troppi giocatori sono passati da questa stanza: aprine una nuova');
        p = newPlayer(r, name); log(r, 'other', [p.id], `${name} si siede al tavolo`);
      }
    }
    if (!r.host) r.host = p.id;
    this.push();
    return { code: r.code, token: p.token };
  }
  // Elenco completo delle mosse, chiesto solo quando si apre la finestra.
  list(b) {
    const r = this.r || fail('Stanza non trovata');
    const me = b.token ? r.players.find(p => p.token === b.token && !p.left) || fail('Non sei più a questo tavolo') : null;
    return { log: logView(r, me?.id, r.log), players: r.players.map(p => ({ id: p.id, name: p.name })) };
  }
  act(b) {
    const r = this.r || fail('Stanza non trovata');
    const me = r.players.find(p => p.token === b.token && !p.left) || fail('Non sei più a questo tavolo');
    if (!Object.hasOwn(actions, b.type)) fail('Azione sconosciuta');
    if (r.ended && !whenEnded.has(b.type)) fail('La partita è chiusa');
    actions[b.type](r, me, b, this);
    this.push();
    return { ok: true };
  }

  webSocketMessage(ws, m) {
    let n; try { n = JSON.parse(m).draft; } catch { return; }
    const a = ws.deserializeAttachment();
    if (!this.r || !a.pid || !Number.isSafeInteger(n) || n < 0 || n > MAX || n === (a.draft || 0)) return;
    ws.serializeAttachment({ ...a, draft: n }); this.send();
  }
  webSocketClose(ws) {
    try { ws.close(); } catch { /* gia' chiuso */ }
    if (!this.r) return;
    if (ws.deserializeAttachment()?.pid === this.r.host) { this.r.hostSeen = Date.now(); this.ctx.storage.put('room', this.r); }
    this.send();
  }
  webSocketError(ws) { this.webSocketClose(ws); }

  // Dopo 7 giorni senza attivita' la stanza si cancella.
  async alarm() {
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(Date.now() + WEEK);
    await this.wipe();
  }

  // ---------- chiamate dal pannello di gestione ----------
  // Gli stack nascosti restano nascosti anche qui: chi gestisce puo' essere al tavolo.
  info() {
    const r = this.r;
    if (!r) return null;
    return {
      code: r.code, host: r.host, ended: r.ended, pot: potOf(r), seats: r.set.seats || 20,
      created: r.created || r.log[0]?.t || null, last: r.log.at(-1)?.t || null,
      players: r.players.filter(p => !p.left).map(p => ({ id: p.id, name: p.name, online: this.online(p.id), pend: p.pend, stack: isHidden(r, p) ? null : p.stack }))
    };
  }
  setHost(id) {
    const r = this.r, p = r?.players.find(x => x.id === id && !x.left);
    if (!p) return false;
    r.host = p.id; r.hostSeen = Date.now();
    log(r, 'other', [p.id], `Il gestore nomina ${p.name} nuovo host`);
    this.push();
    return true;
  }
  async wipe() {
    const code = this.r?.code;
    this.r = undefined;
    for (const ws of this.ctx.getWebSockets()) try { ws.send('{"gone":true}'); ws.close(1000); } catch { /* gia' chiuso */ }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (code) await this.env.INDEX.get(this.env.INDEX.idFromName('index')).remove(code);
  }
}

// ---------- registro dei tavoli: uno solo per tutta l'app ----------
export class Index extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.d = await ctx.storage.get('index') || { codes: [], open: true, max: 100 }; });
  }
  save() { this.ctx.storage.put('index', this.d); }
  // Prenota un posto prima di creare: due richieste insieme non possono superare il limite.
  reserve(code) {
    if (!this.d.open) return 'La creazione di nuovi tavoli è sospesa';
    if (this.d.codes.length >= this.d.max) return `Raggiunto il numero massimo di tavoli (${this.d.max})`;
    this.add(code); return null;
  }
  add(code) { if (!this.d.codes.includes(code)) { this.d.codes.push(code); this.save(); } }
  remove(code) { this.d.codes = this.d.codes.filter(c => c !== code); this.save(); }
  get() { return this.d; }
  set(open, max) { this.d.open = open; this.d.max = max; this.save(); }
}

async function isAdmin(req) {
  const key = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (!key || key.length > 100) return false;
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return [...h].map(b => b.toString(16).padStart(2, '0')).join('') === ADMIN_HASH;
}
async function admin(b, room, index) {
  const code = String(b.code || '');
  if (b.op !== 'list' && b.op !== 'set' && !/^[A-Z]{4}$/.test(code)) return json({ error: 'Codice non valido' }, 400);
  if (b.op === 'set') {
    if (typeof b.open !== 'boolean' || !Number.isInteger(b.max) || b.max < 1 || b.max > 300) return json({ error: 'I tavoli vanno da 1 a 300' }, 400);
    await index.set(b.open, b.max);
  } else if (b.op === 'delete') await room(code).wipe();
  else if (b.op === 'host') { if (!await room(code).setHost(String(b.to))) return json({ error: 'Giocatore non trovato' }, 400); }
  else if (b.op !== 'list') return json({ error: 'Azione sconosciuta' }, 400);
  const d = await index.get(), all = await Promise.all(d.codes.map(async c => [c, await room(c).info()]));
  for (const [c, i] of all) if (!i) await index.remove(c);
  return json({ open: d.open, max: d.max, rooms: all.map(x => x[1]).filter(Boolean) });
}

// ---------- ingresso: smista le richieste alla stanza giusta ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url), room = code => env.ROOM.get(env.ROOM.idFromName(code));
    const index = env.INDEX.get(env.INDEX.idFromName('index'));
    const valid = c => /^[A-Z]{4}$/.test(c);
    if (url.pathname === '/api/ws') {
      const code = (url.searchParams.get('code') || '').toUpperCase();
      if (req.headers.get('Upgrade') !== 'websocket' || !valid(code)) return json({ error: 'Richiesta non valida' }, 400);
      return room(code).fetch(req);
    }
    if (req.method !== 'POST' || !['/api/create', '/api/join', '/api/act', '/api/log', '/api/admin'].includes(url.pathname)) return json({ error: 'Non trovato' }, 404);
    let b;
    try { const t = await req.text(); if (t.length < 10000) b = JSON.parse(t); } catch { /* sotto */ }
    if (!b || typeof b !== 'object') return json({ error: 'Richiesta non valida' }, 400);
    if (url.pathname === '/api/admin') return await isAdmin(req) ? admin(b, room, index) : json({ error: 'Accesso non consentito' }, 403);
    // Una pagina rimasta aperta da prima dell'aggiornamento manderebbe importi in unita' sbagliate.
    if (b.v !== V) return json({ error: "L'app è stata aggiornata: ricarica la pagina", old: true }, 400);
    const send = code => room(code).fetch(new Request(url, { method: 'POST', body: JSON.stringify({ ...b, code }) }));
    if (url.pathname !== '/api/create') {
      const code = String(b.code || '').toUpperCase().trim();
      return valid(code) ? send(code) : json({ error: 'Stanza non trovata: controlla il codice' }, 400);
    }
    for (let i = 0; i < 8; i++) {
      const code = [...crypto.getRandomValues(new Uint8Array(4))].map(n => LETTERS[n % LETTERS.length]).join('');
      if (await room(code).info()) continue; // codice gia' in uso
      const no = await index.reserve(code);
      if (no) return json({ error: no }, 400);
      const res = await send(code), o = await res.json();
      if (!res.ok) await index.remove(code);
      if (!o.taken) return json(o, res.status);
    }
    return json({ error: 'Riprova tra poco' }, 503);
  }
};
