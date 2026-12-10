// Logique serveur du mode en ligne (échanges + enchères), indépendante de Netlify
// pour pouvoir être testée. Mode « entre amis, en confiance » : le serveur garde
// les objets mis de côté (échanges, enchères) et distribue le courrier ; la
// collection et les Éclats restent gérés par chaque appareil.
//
// `store` : interface type Netlify Blobs (getWithMetadata, setJSON, list, delete)
// `user`  : utilisateur Netlify Identity connecté ({ id, email }) ou null

const GAMES = ['pokemon', 'magic', 'lorcana', 'riftbound', 'yugioh'];
const AUCTION_HOURS = [1, 6, 24, 48];
const AUCTION_TAX = 0.05;          // taxe sur les ventes aux enchères (retire de la monnaie du jeu)
const MIN_RAISE = 0.05;            // une surenchère doit dépasser d'au moins 5 %
const ANTI_SNIPE_MS = 2 * 60e3;    // une mise dans les 2 dernières minutes prolonge l'enchère de 2 minutes
const MAX_CARDS_PER_SIDE = 12;
const MAX_COINS = 1_000_000;
const KEEP_FINISHED_MS = 14 * 24 * 3600e3;

// ---------------------------------------------------------------- outils
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, message) => json({ error: message }, status);
const newId = () => (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const IMG_HOST = /^https:\/\/(leboosterclub\.netlify\.app\/cards|assets\.tcgdex\.net|cards\.scryfall\.io|cards\.lorcast\.io|([\w-]+\.)*ravensburger\.com|cmsassets\.rgpub\.io)\//;
const isCardImage = u => isHttpsUrl(u) && IMG_HOST.test(u);
const isHttpsUrl = u => typeof u === 'string' && u.length <= 500 && /^https:\/\/[^\s"'<>]+$/.test(u);

export function sanitizeCard(c) {
  if (!c || typeof c !== 'object') return null;
  if (typeof c.uid !== 'string' || c.uid.length > 100) return null;
  const m = /^([a-z]+):[\w.\-]+$/.exec(c.uid);
  if (!m || !GAMES.includes(m[1])) return null;
  const v = Array.isArray(c.v) ? c.v.slice(0, 4).filter(x => x && isCardImage(x.lo) && isCardImage(x.hi)).map(x => ({ lo: x.lo, hi: x.hi, fr: x.fr ? 1 : 0 })) : [];
  if (!v.length) return null;
  const out = {
    uid: c.uid,
    r: String(c.r ?? '').slice(0, 30),
    t: Math.min(3, Math.max(0, Number.isInteger(c.t) ? c.t : 0)),
    n: String(c.n ?? c.uid).slice(0, 120),
    v,
  };
  if (typeof c.p === 'number' && isFinite(c.p) && c.p >= 0) { out.p = c.p; out.cur = c.cur === '$' ? '$' : '€'; }
  if (typeof c.ne === 'string') out.ne = c.ne.slice(0, 120);
  if (isHttpsUrl(c.cm)) out.cm = c.cm;
  return out;
}
function sanitizeSide(side) {
  if (!side || typeof side !== 'object') return { cards: [], coins: 0 };
  const coins = side.coins == null ? 0 : side.coins;
  if (!isInt(coins, 0, MAX_COINS)) return null;
  if (!Array.isArray(side.cards) || side.cards.length > MAX_CARDS_PER_SIDE) return null;
  const cards = side.cards.map(sanitizeCard);
  if (cards.some(c => !c)) return null;
  return { cards, coins };
}
const cleanPseudo = p => (typeof p === 'string' ? p.trim().replace(/\s+/g, ' ') : '');
const validPseudo = p => /^[\p{L}\p{N}_\- ]{3,20}$/u.test(p);

async function readJSON(store, key) {
  const r = await store.getWithMetadata(key, { type: 'json' });
  return r ? { data: r.data, etag: r.etag } : null;
}
async function listJSON(store, prefix) {
  const { blobs } = await store.list({ prefix });
  const out = [];
  for (const b of blobs) {
    const r = await readJSON(store, b.key);
    if (r && r.data) out.push({ key: b.key, ...r });
  }
  return out;
}
async function sendMail(store, to, item, now) {
  const id = newId();
  await store.setJSON(`mail/${to}/${id}`, { id, at: now, ...item });
}
async function getProfile(store, id) { const r = await readJSON(store, `profile/${id}`); return r ? r.data : null; }

// ------------------------------------------------------------- enchères
async function settleAuction(store, entry, now) {
  const a = entry.data;
  if (a.status !== 'open' || a.endsAt > now) return a;
  const done = { ...a, status: 'ended', settledAt: now };
  const res = await store.setJSON(`auction/${a.id}`, done, { onlyIfMatch: entry.etag });
  if (!res || !res.modified) { const fresh = await readJSON(store, `auction/${a.id}`); return fresh ? fresh.data : a; }
  if (a.bid) {
    const net = Math.floor(a.bid.amount * (1 - AUCTION_TAX));
    await sendMail(store, a.bid.by, { kind: 'card', card: a.card, reason: `Enchère remportée : ${a.card.n}` }, now);
    await sendMail(store, a.seller, { kind: 'coins', amount: net, reason: `Vente aux enchères de ${a.card.n} (${a.bid.amount} ✦, taxe ${Math.round(AUCTION_TAX * 100)} %)` }, now);
  } else {
    await sendMail(store, a.seller, { kind: 'card', card: a.card, reason: `Enchère terminée sans offre : ${a.card.n} te revient` }, now);
  }
  return done;
}
async function settleExpired(store, now) {
  const all = await listJSON(store, 'auction/');
  const out = [];
  for (const e of all) {
    let a = e.data;
    if (a.status === 'open' && a.endsAt <= now) a = await settleAuction(store, e, now);
    if (a.status !== 'open' && now - (a.settledAt || a.endsAt) > KEEP_FINISHED_MS) { await store.delete(e.key); continue; }
    out.push(a);
  }
  return out;
}
const minBid = a => (a.bid ? Math.max(a.bid.amount + 1, Math.ceil(a.bid.amount * (1 + MIN_RAISE))) : a.start);

// ------------------------------------------------------------- routeur
export async function handle(req, { user, store, now = Date.now() }) {
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/(\.netlify\/functions\/)?api\/?/, '').split('/').filter(Boolean);
  const method = req.method.toUpperCase();
  if (!user || !user.id) return fail(401, 'Connecte-toi pour jouer en ligne.');
  const me = user.id;
  let body = {};
  if (method === 'POST' || method === 'PUT') {
    const raw = await req.text();
    if (raw.length > (parts[0] === 'save' ? 5_500_000 : 2_000_000)) return fail(413, 'Requête trop grosse.');
    if (raw.trim()) { try { body = JSON.parse(raw); } catch { return fail(400, 'Requête invalide.'); } }
    if (!body || typeof body !== 'object') return fail(400, 'Requête invalide.');
  }
  const [r0, r1, r2] = parts;
  const profile = await getProfile(store, me);
  if (r0 !== 'me' && r0 !== 'profile' && !profile) return fail(403, 'Choisis d\'abord un pseudo.');

  try {
    // -------- profil
    if (r0 === 'me' && method === 'GET') return json({ profile, email: user.email || null });
    if (r0 === 'profile' && method === 'POST') {
      const pseudo = cleanPseudo(body.pseudo);
      if (!validPseudo(pseudo)) return fail(400, 'Pseudo : 3 à 20 caractères (lettres, chiffres, espace, _ ou -).');
      const key = `pseudo/${pseudo.toLowerCase()}`;
      const owner = await readJSON(store, key);
      if (owner && owner.data.id !== me) return fail(409, 'Ce pseudo est déjà pris.');
      if (!owner) {
        const res = await store.setJSON(key, { id: me }, { onlyIfNew: true });
        if (res && res.modified === false) return fail(409, 'Ce pseudo est déjà pris.');
      }
      if (profile && profile.pseudo.toLowerCase() !== pseudo.toLowerCase()) await store.delete(`pseudo/${profile.pseudo.toLowerCase()}`);
      const p = { id: me, pseudo, createdAt: profile ? profile.createdAt : now, updatedAt: now };
      await store.setJSON(`profile/${me}`, p);
      return json({ profile: p });
    }

    // -------- joueurs et collections
    if (r0 === 'players' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const all = await listJSON(store, 'profile/');
      const players = all.map(e => e.data).filter(p => p.id !== me && (!q || p.pseudo.toLowerCase().includes(q)))
        .sort((a, b) => a.pseudo.localeCompare(b.pseudo, 'fr')).slice(0, 100).map(p => ({ id: p.id, pseudo: p.pseudo }));
      return json({ players });
    }
    if (r0 === 'collection' && method === 'PUT') {
      if (!Array.isArray(body.cards) || body.cards.length > 5000) return fail(400, 'Collection invalide.');
      const cards = [];
      for (const c of body.cards) {
        const s = sanitizeCard(c);
        if (s && isInt(c.count, 1, 9999)) cards.push({ ...s, count: c.count });
      }
      await store.setJSON(`coll/${me}`, { cards, updatedAt: now });
      return json({ ok: true, count: cards.length });
    }
    if (r0 === 'collection' && r1 && method === 'GET') {
      const r = await readJSON(store, `coll/${r1}`);
      const p = await getProfile(store, r1);
      return json({ pseudo: p ? p.pseudo : null, cards: r ? r.data.cards : [], updatedAt: r ? r.data.updatedAt : null });
    }

    // -------- échanges
    if (r0 === 'trades' && !r1 && method === 'GET') {
      const all = await listJSON(store, 'trade/');
      const mine = [];
      for (const e of all) {
        const t = e.data;
        if (t.status !== 'pending' && now - (t.settledAt || t.createdAt) > KEEP_FINISHED_MS) { await store.delete(e.key); continue; }
        if (t.from === me || t.to === me) mine.push(t);
      }
      mine.sort((a, b) => b.createdAt - a.createdAt);
      return json({ trades: mine.slice(0, 60) });
    }
    if (r0 === 'trades' && !r1 && method === 'POST') {
      const to = typeof body.to === 'string' ? body.to : '';
      if (!to || to === me) return fail(400, 'Choisis un autre joueur.');
      const target = await getProfile(store, to);
      if (!target) return fail(404, 'Joueur introuvable.');
      const give = sanitizeSide(body.give), want = sanitizeSide(body.want);
      if (!give || !want) return fail(400, `Échange invalide (12 cartes maximum de chaque côté).`);
      if (!give.cards.length && !give.coins && !want.cards.length && !want.coins) return fail(400, 'Échange vide.');
      const t = { id: newId(), from: me, fromPseudo: profile.pseudo, to, toPseudo: target.pseudo, give, want, status: 'pending', createdAt: now };
      await store.setJSON(`trade/${t.id}`, t, { onlyIfNew: true });
      return json({ trade: t });
    }
    if (r0 === 'trades' && r1 && method === 'POST' && ['accept', 'decline', 'cancel'].includes(r2)) {
      const e = await readJSON(store, `trade/${r1}`);
      if (!e) return fail(404, 'Échange introuvable.');
      const t = e.data;
      if (t.status !== 'pending') return fail(409, 'Cet échange n\'est plus en attente.');
      if ((r2 === 'accept' || r2 === 'decline') && t.to !== me) return fail(403, 'Cet échange ne t\'est pas destiné.');
      if (r2 === 'cancel' && t.from !== me) return fail(403, 'Seul l\'auteur peut annuler cet échange.');
      const status = { accept: 'accepted', decline: 'declined', cancel: 'cancelled' }[r2];
      const res = await store.setJSON(`trade/${t.id}`, { ...t, status, settledAt: now }, { onlyIfMatch: e.etag });
      if (!res || !res.modified) return fail(409, 'L\'échange vient d\'être modifié, réessaie.');
      if (status === 'accepted') {
        // l'auteur reçoit ce qu'il a demandé ; celui qui accepte reçoit la réponse tout de suite
        for (const card of t.want.cards) await sendMail(store, t.from, { kind: 'card', card, reason: `Échange accepté par ${t.toPseudo}` }, now);
        if (t.want.coins) await sendMail(store, t.from, { kind: 'coins', amount: t.want.coins, reason: `Échange accepté par ${t.toPseudo}` }, now);
        return json({ trade: { ...t, status }, receive: t.give, pay: t.want });
      }
      // refusé ou annulé : ce que l'auteur avait mis de côté lui revient
      const why = status === 'declined' ? `Échange refusé par ${t.toPseudo}` : 'Échange annulé';
      for (const card of t.give.cards) await sendMail(store, t.from, { kind: 'card', card, reason: why }, now);
      if (t.give.coins) await sendMail(store, t.from, { kind: 'coins', amount: t.give.coins, reason: why }, now);
      return json({ trade: { ...t, status } });
    }

    // -------- enchères
    if (r0 === 'auctions' && !r1 && method === 'GET') {
      const list = await settleExpired(store, now);
      list.sort((a, b) => (a.status === 'open') - (b.status === 'open') || a.endsAt - b.endsAt);
      return json({ auctions: list.reverse().slice(0, 200), now });
    }
    if (r0 === 'auctions' && !r1 && method === 'POST') {
      const card = sanitizeCard(body.card);
      if (!card) return fail(400, 'Carte invalide.');
      if (!isInt(body.start, 1, MAX_COINS)) return fail(400, 'Prix de départ invalide.');
      if (!AUCTION_HOURS.includes(body.hours)) return fail(400, 'Durée invalide.');
      const mineOpen = (await listJSON(store, 'auction/')).filter(e => e.data.seller === me && e.data.status === 'open').length;
      if (mineOpen >= 10) return fail(429, 'Tu as déjà 10 enchères en cours.');
      const a = { id: newId(), seller: me, sellerPseudo: profile.pseudo, card, start: body.start, bid: null, bids: 0, endsAt: now + body.hours * 3600e3, status: 'open', createdAt: now };
      await store.setJSON(`auction/${a.id}`, a, { onlyIfNew: true });
      return json({ auction: a });
    }
    if (r0 === 'auctions' && r1 && r2 === 'bid' && method === 'POST') {
      const e = await readJSON(store, `auction/${r1}`);
      if (!e) return fail(404, 'Enchère introuvable.');
      const a = e.data;
      if (a.status !== 'open' || a.endsAt <= now) { await settleAuction(store, e, now); return fail(409, 'Cette enchère est terminée.'); }
      if (a.seller === me) return fail(403, 'Tu ne peux pas enchérir sur ta propre carte.');
      if (a.bid && a.bid.by === me) return fail(409, 'Tu es déjà le meilleur enchérisseur.');
      const amount = body.amount;
      const min = minBid(a);
      if (!isInt(amount, min, MAX_COINS)) return fail(400, `Mise minimale : ${min} ✦.`);
      const endsAt = a.endsAt - now < ANTI_SNIPE_MS ? now + ANTI_SNIPE_MS : a.endsAt;
      const next = { ...a, bid: { amount, by: me, pseudo: profile.pseudo, at: now }, bids: (a.bids || 0) + 1, endsAt };
      const res = await store.setJSON(`auction/${a.id}`, next, { onlyIfMatch: e.etag });
      if (!res || !res.modified) return fail(409, 'Quelqu\'un vient d\'enchérir, actualise et réessaie.');
      if (a.bid) await sendMail(store, a.bid.by, { kind: 'coins', amount: a.bid.amount, reason: `Surenchère sur ${a.card.n} : ta mise t'est rendue` }, now);
      return json({ auction: next });
    }
    if (r0 === 'auctions' && r1 && r2 === 'cancel' && method === 'POST') {
      const e = await readJSON(store, `auction/${r1}`);
      if (!e) return fail(404, 'Enchère introuvable.');
      const a = e.data;
      if (a.seller !== me) return fail(403, 'Ce n\'est pas ton enchère.');
      if (a.status !== 'open') return fail(409, 'Cette enchère est terminée.');
      if (a.bid) return fail(409, 'Impossible d\'annuler : quelqu\'un a déjà enchéri.');
      const res = await store.setJSON(`auction/${a.id}`, { ...a, status: 'cancelled', settledAt: now }, { onlyIfMatch: e.etag });
      if (!res || !res.modified) return fail(409, 'L\'enchère vient d\'être modifiée, réessaie.');
      await sendMail(store, me, { kind: 'card', card: a.card, reason: `Enchère annulée : ${a.card.n} te revient` }, now);
      return json({ ok: true });
    }

    // -------- sauvegarde en ligne (une par compte, la dernière écriture gagne après confirmation)
    if (r0 === 'save' && method === 'GET') {
      const r = await readJSON(store, `save/${me}`);
      if (!r) return json({ save: null, updatedAt: null });
      if (url.searchParams.get('meta')) return json({ updatedAt: r.data.updatedAt, device: r.data.device });
      return json({ save: r.data.save, updatedAt: r.data.updatedAt, device: r.data.device });
    }
    if (r0 === 'save' && method === 'PUT') {
      const save = body.save;
      if (!save || typeof save !== 'object' || Array.isArray(save) || save.v !== 2 || typeof save.games !== 'object') return fail(400, 'Sauvegarde invalide.');
      const device = typeof body.device === 'string' ? body.device.slice(0, 20) : '';
      const cur = await readJSON(store, `save/${me}`);
      if (cur && body.force !== true && body.base !== cur.data.updatedAt) return json({ error: 'Une partie plus récente existe sur ton compte.', conflict: true, updatedAt: cur.data.updatedAt, device: cur.data.device }, 409);
      const updatedAt = Math.max(now, cur ? cur.data.updatedAt + 1 : 0);
      const res = await store.setJSON(`save/${me}`, { save, updatedAt, device }, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
      if (res && res.modified === false) return json({ error: 'Sauvegarde modifiée entre-temps.', conflict: true }, 409);
      return json({ ok: true, updatedAt });
    }

    // -------- boîte aux lettres
    if (r0 === 'mail' && !r1 && method === 'GET') {
      await settleExpired(store, now); // les enchères terminées distribuent leur courrier
      const items = (await listJSON(store, `mail/${me}/`)).map(e => e.data).sort((a, b) => a.at - b.at);
      return json({ mail: items });
    }
    if (r0 === 'mail' && r1 === 'ack' && method === 'POST') {
      const ids = Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string' && /^[\w-]{6,64}$/.test(x)).slice(0, 500) : [];
      for (const id of ids) await store.delete(`mail/${me}/${id}`);
      return json({ ok: true, deleted: ids.length });
    }

    return fail(404, 'Route inconnue.');
  } catch (err) {
    console.error(err);
    return fail(500, 'Erreur du serveur, réessaie dans un instant.');
  }
}
