// Logique serveur du mode en ligne (échanges + enchères), indépendante de Netlify
// pour pouvoir être testée. Mode « entre amis, en confiance » : le serveur garde
// les objets mis de côté (échanges, enchères) et distribue le courrier ; la
// collection et les Éclats restent gérés par chaque appareil.
//
// `store` : interface type Netlify Blobs (getWithMetadata, setJSON, list, delete)
// `user`  : utilisateur Netlify Identity connecté ({ id, email }) ou null
// `push`  : facultatif, { publicKey(): Promise<string>, send(sub, payload): Promise<number> }
//           pour les notifications sur téléphone (voir lib/push.mjs)

const GAMES = ['pokemon', 'magic', 'lorcana', 'riftbound', 'yugioh'];
const AUCTION_HOURS = [1, 6, 24, 48];
const AUCTION_TAX = 0.05;          // taxe sur les ventes aux enchères (retire de la monnaie du jeu)
const MIN_RAISE = 0.05;            // une surenchère doit dépasser d'au moins 5 %
const ANTI_SNIPE_MS = 2 * 60e3;    // une mise dans les 2 dernières minutes prolonge l'enchère de 2 minutes
const MAX_CARDS_PER_SIDE = 12;
const MAX_COINS = 1_000_000;
const KEEP_FINISHED_MS = 14 * 24 * 3600e3;
const FEED_KEEP_MS = 7 * 24 * 3600e3;
const FEED_MAX = 200;
const FEED_PER_DAY = 40;
const REACTIONS = ['🔥', '😍', '😭', '👏', '🤯'];
const DUEL_MAX_STAKE = 5000;
const DUEL_EXPIRE_MS = 48 * 3600e3;
const WISH_MAX = 200;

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
const num = (v, min, max) => (typeof v === 'number' && isFinite(v) ? Math.min(max, Math.max(min, v)) : 0);
const int = (v, min, max) => Math.floor(num(v, min, max));
const shortText = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max) : '');
const GAME_OK = g => GAMES.includes(g);
const uidOk = u => typeof u === 'string' && u.length <= 100 && /^([a-z]+):[\w.\-]+$/.test(u) && GAMES.includes(u.split(':')[0]);

// Résumé public d'un joueur (classement du club)
function sanitizeSummary(x) {
  if (!x || typeof x !== 'object') return null;
  const best = x.best && typeof x.best === 'object' ? sanitizeCard(x.best.card) : null;
  return {
    uniq: int(x.uniq, 0, 1e6), copies: int(x.copies, 0, 1e7), pct: int(x.pct, 0, 100), sets100: int(x.sets100, 0, 1e4),
    packs: int(x.packs, 0, 1e7), t3: int(x.t3, 0, 1e6), value: Math.round(num(x.value, 0, 1e8) * 100) / 100,
    duelsWon: int(x.duelsWon, 0, 1e6), albums: int(x.albums, 0, 1e4), streak: int(x.streak, 0, 1e5),
    best: best ? { card: best, p: Math.round(num(x.best.p, 0, 1e6) * 100) / 100, cur: x.best.cur === '$' ? '$' : '€' } : null,
  };
}

// --------------------------------------------------- notifications push
async function notify(ctx, to, payload) {
  const push = ctx.push;
  if (!push || !to) return;
  const r = await readJSON(ctx.store, `push/${to}`);
  const subs = r && Array.isArray(r.data.subs) ? r.data.subs : [];
  if (!subs.length) return;
  const keep = [];
  await Promise.all(subs.map(async sub => {
    let code = 0;
    try { code = await push.send(sub, { ...payload, at: ctx.now }); } catch (e) { code = (e && e.statusCode) || 0; }
    if (code !== 404 && code !== 410) keep.push(sub);
  }));
  if (keep.length !== subs.length) await ctx.store.setJSON(`push/${to}`, { subs: keep });
}
async function notifyMany(ctx, ids, payload) { await Promise.all([...new Set(ids)].map(id => notify(ctx, id, payload).catch(() => {}))); }
// --------------------------------------------------------------- amis
// friends/{id} = { ids: [...] } (dans les deux sens) ; freq/{id} = demande en attente
const FRIENDS_MAX = 100;
async function friendIds(store, id) {
  const r = await readJSON(store, `friends/${id}`);
  return new Set(r && Array.isArray(r.data.ids) ? r.data.ids : []);
}
async function setFriend(store, a, b, on) {
  for (const [x, y] of [[a, b], [b, a]]) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = await readJSON(store, `friends/${x}`);
      const ids = new Set(cur && Array.isArray(cur.data.ids) ? cur.data.ids : []);
      if (on) ids.add(y); else ids.delete(y);
      const res = cur ? await store.setJSON(`friends/${x}`, { ids: [...ids] }, { onlyIfMatch: cur.etag }) : await store.setJSON(`friends/${x}`, { ids: [...ids] }, { onlyIfNew: true });
      if (res && res.modified !== false) break;
    }
  }
}
async function allPlayerIds(store) { const { blobs } = await store.list({ prefix: 'profile/' }); return blobs.map(b => b.key.slice('profile/'.length)); }

// ----------------------------------------------------------------- fil
async function postFeed(store, item, now) {
  const id = newId();
  const key = `feed/${String(9e15 - now).padStart(16, '0')}-${id}`;
  const entry = { id, key, at: now, reactions: {}, ...item };
  await store.setJSON(key, entry);
  return entry;
}
async function readFeed(store, now) {
  const { blobs } = await store.list({ prefix: 'feed/' });
  blobs.sort((a, b) => (a.key < b.key ? -1 : 1)); // les plus récents d'abord
  const out = [];
  for (let i = 0; i < blobs.length; i++) {
    const b = blobs[i];
    if (i >= FEED_MAX) { await store.delete(b.key); continue; }
    const r = await readJSON(store, b.key);
    if (!r) continue;
    if (now - r.data.at > FEED_KEEP_MS) { await store.delete(b.key); continue; }
    out.push(r.data);
  }
  return out;
}

// --------------------------------------------------------------- duels
const duelScore = r => (r && typeof r === 'object' ? { score: int(r.score, 0, 10000), cards: (Array.isArray(r.cards) ? r.cards.slice(0, 8).map(sanitizeCard).filter(Boolean) : []) } : null);
async function settleDuel(ctx, entry) {
  const d = entry.data, now = ctx.now;
  if (d.status === 'pending' && now - d.createdAt > DUEL_EXPIRE_MS) {
    const res = await ctx.store.setJSON(`duel/${d.id}`, { ...d, status: 'expired', settledAt: now }, { onlyIfMatch: entry.etag });
    if (res && res.modified && d.stake) await sendMail(ctx.store, d.from, { kind: 'coins', amount: d.stake, reason: `Duel sans réponse de ${d.toPseudo} : ta mise te revient` }, now);
    return { ...d, status: 'expired', settledAt: now };
  }
  return d;
}

// ------------------------------------------------------------- enchères
async function settleAuction(store, entry, now, ctx) {
  const a = entry.data;
  if (a.status !== 'open' || a.endsAt > now) return a;
  const done = { ...a, status: 'ended', settledAt: now };
  const res = await store.setJSON(`auction/${a.id}`, done, { onlyIfMatch: entry.etag });
  if (!res || !res.modified) { const fresh = await readJSON(store, `auction/${a.id}`); return fresh ? fresh.data : a; }
  if (a.bid) {
    const net = Math.floor(a.bid.amount * (1 - AUCTION_TAX));
    await sendMail(store, a.bid.by, { kind: 'card', card: a.card, reason: `Enchère remportée : ${a.card.n}` }, now);
    await sendMail(store, a.seller, { kind: 'coins', amount: net, reason: `Vente aux enchères de ${a.card.n} (${a.bid.amount} ✦, taxe ${Math.round(AUCTION_TAX * 100)} %)` }, now);
    if (ctx) {
      await notify(ctx, a.bid.by, { title: '🏆 Enchère remportée !', body: a.card.n, tag: 'auction', url: '#auctions' }).catch(() => {});
      await notify(ctx, a.seller, { title: '💰 Carte vendue !', body: `${a.card.n} · ${a.bid.amount} ✦`, tag: 'auction', url: '#auctions' }).catch(() => {});
    }
  } else {
    await sendMail(store, a.seller, { kind: 'card', card: a.card, reason: `Enchère terminée sans offre : ${a.card.n} te revient` }, now);
  }
  return done;
}
async function settleExpired(store, now, ctx) {
  const all = await listJSON(store, 'auction/');
  const out = [];
  for (const e of all) {
    let a = e.data;
    if (a.status === 'open' && a.endsAt <= now) a = await settleAuction(store, e, now, ctx);
    if (a.status !== 'open' && now - (a.settledAt || a.endsAt) > KEEP_FINISHED_MS) { await store.delete(e.key); continue; }
    out.push(a);
  }
  return out;
}
const minBid = a => (a.bid ? Math.max(a.bid.amount + 1, Math.ceil(a.bid.amount * (1 + MIN_RAISE))) : a.start);

// ------------------------------------------------------------- routeur
export async function handle(req, { user, store, now = Date.now(), push = null }) {
  const ctx = { store, now, push };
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
      const players = [];
      for (const id of await friendIds(store, me)) {
        const p = await getProfile(store, id);
        if (p && (!q || p.pseudo.toLowerCase().includes(q))) players.push({ id: p.id, pseudo: p.pseudo });
      }
      players.sort((a, b) => a.pseudo.localeCompare(b.pseudo, 'fr'));
      return json({ players });
    }

    // -------- amis : demandes par pseudo, acceptées ou refusées
    if (r0 === 'friends' && !r1 && method === 'GET') {
      const fr = await friendIds(store, me);
      const friends = [];
      for (const id of fr) { const p = await getProfile(store, id); if (p) friends.push({ id: p.id, pseudo: p.pseudo }); }
      friends.sort((a, b) => a.pseudo.localeCompare(b.pseudo, 'fr'));
      const reqs = (await listJSON(store, 'freq/')).map(e => e.data);
      return json({ friends, incoming: reqs.filter(r => r.to === me), outgoing: reqs.filter(r => r.from === me) });
    }
    if (r0 === 'friends' && r1 === 'request' && method === 'POST') {
      const pseudo = cleanPseudo(body.pseudo);
      const owner = validPseudo(pseudo) ? await readJSON(store, `pseudo/${pseudo.toLowerCase()}`) : null;
      const target = owner ? await getProfile(store, owner.data.id) : null;
      if (!target) return fail(404, 'Aucun joueur avec ce pseudo. Vérifie l\'orthographe.');
      if (target.id === me) return fail(400, 'C\'est toi !');
      const fr = await friendIds(store, me);
      if (fr.has(target.id)) return fail(409, `${target.pseudo} est déjà ton ami.`);
      if (fr.size >= FRIENDS_MAX) return fail(429, `${FRIENDS_MAX} amis maximum.`);
      const reqs = (await listJSON(store, 'freq/')).map(e => e.data);
      const back = reqs.find(r => r.from === target.id && r.to === me);
      if (back) { // il t'avait déjà demandé : vous devenez amis
        await setFriend(store, me, target.id, true);
        await store.delete(`freq/${back.id}`);
        await notify(ctx, target.id, { title: '👥 Nouvel ami !', body: `${profile.pseudo} a accepté ta demande`, tag: 'friend', url: '#club' }).catch(() => {});
        return json({ friend: { id: target.id, pseudo: target.pseudo } });
      }
      if (reqs.some(r => r.from === me && r.to === target.id)) return fail(409, 'Demande déjà envoyée.');
      if (reqs.filter(r => r.from === me).length >= 30) return fail(429, 'Trop de demandes en attente.');
      const r = { id: newId(), from: me, fromPseudo: profile.pseudo, to: target.id, toPseudo: target.pseudo, at: now };
      await store.setJSON(`freq/${r.id}`, r, { onlyIfNew: true });
      await notify(ctx, target.id, { title: '👥 Demande d\'ami', body: `${profile.pseudo} veut t'ajouter à ses amis`, tag: 'friend', url: '#club' }).catch(() => {});
      return json({ request: r });
    }
    if (r0 === 'friends' && r1 && ['accept', 'decline', 'cancel'].includes(r2) && method === 'POST') {
      const e = await readJSON(store, `freq/${r1}`);
      if (!e) return fail(404, 'Demande introuvable.');
      const r = e.data;
      if ((r2 === 'cancel' && r.from !== me) || (r2 !== 'cancel' && r.to !== me)) return fail(403, 'Cette demande ne te concerne pas.');
      await store.delete(`freq/${r.id}`);
      if (r2 === 'accept') {
        await setFriend(store, r.from, r.to, true);
        await notify(ctx, r.from, { title: '👥 Nouvel ami !', body: `${profile.pseudo} a accepté ta demande`, tag: 'friend', url: '#club' }).catch(() => {});
        return json({ friend: { id: r.from, pseudo: r.fromPseudo } });
      }
      return json({ ok: true });
    }
    if (r0 === 'friends' && r1 && !r2 && method === 'DELETE') {
      await setFriend(store, me, r1, false);
      return json({ ok: true });
    }
    if (r0 === 'collection' && method === 'PUT') {
      if (!Array.isArray(body.cards) || body.cards.length > 5000) return fail(400, 'Collection invalide.');
      const cards = [];
      for (const c of body.cards) {
        const s = sanitizeCard(c);
        if (s && isInt(c.count, 1, 9999)) cards.push({ ...s, count: c.count });
      }
      const wish = Array.isArray(body.wish) ? [...new Set(body.wish.filter(uidOk))].slice(0, WISH_MAX) : [];
      const fav = Array.isArray(body.fav) ? body.fav.slice(0, 10).map(sanitizeCard).filter(Boolean) : [];
      const summary = sanitizeSummary(body.summary);
      await store.setJSON(`coll/${me}`, { cards, wish, fav, updatedAt: now });
      await store.setJSON(`sum/${me}`, { summary, wish, fav, updatedAt: now });
      return json({ ok: true, count: cards.length });
    }
    if (r0 === 'collection' && r1 && method === 'GET') {
      if (r1 !== me && !(await friendIds(store, me)).has(r1)) return fail(403, 'Seuls tes amis peuvent voir ta collection.');
      const r = await readJSON(store, `coll/${r1}`);
      const p = await getProfile(store, r1);
      return json({ pseudo: p ? p.pseudo : null, cards: r ? r.data.cards : [], wish: r ? r.data.wish || [] : [], fav: r ? r.data.fav || [] : [], updatedAt: r ? r.data.updatedAt : null });
    }

    // -------- club : classement et vitrines de tous les joueurs
    if (r0 === 'club' && method === 'GET') {
      const ids = [me, ...(await friendIds(store, me))];
      const players = [];
      for (const id of ids) {
        const p = await getProfile(store, id);
        if (!p) continue;
        const s = await readJSON(store, `sum/${p.id}`);
        players.push({ id: p.id, pseudo: p.pseudo, me: p.id === me, summary: s ? s.data.summary : null, fav: s ? s.data.fav || [] : [], wish: s ? s.data.wish || [] : [], updatedAt: s ? s.data.updatedAt : null });
      }
      return json({ players, now });
    }

    // -------- fil d'activité
    if (r0 === 'feed' && !r1 && method === 'GET') {
      const ok = new Set([me, ...(await friendIds(store, me))]);
      const feed = (await readFeed(store, now)).filter(f => (f.who && f.who.length ? f.who.every(id => ok.has(id)) : ok.has(f.by)));
      return json({ feed: feed.slice(0, 60), now });
    }
    if (r0 === 'feed' && !r1 && method === 'POST') {
      const kind = ['pull', 'set', 'album'].includes(body.kind) ? body.kind : null;
      if (!kind) return fail(400, 'Type de publication inconnu.');
      const mine = (await readFeed(store, now)).filter(f => f.by === me && now - f.at < 24 * 3600e3).length;
      if (mine >= FEED_PER_DAY) return fail(429, 'Assez de publications pour aujourd\'hui !');
      const card = body.card ? sanitizeCard(body.card) : null;
      if (kind === 'pull' && !card) return fail(400, 'Carte invalide.');
      const item = { by: me, pseudo: profile.pseudo, kind, card, gid: GAME_OK(body.gid) ? body.gid : null, setName: shortText(body.setName, 60), pct: int(body.pct, 0, 100), title: shortText(body.title, 60), p: card && typeof body.p === 'number' ? Math.round(num(body.p, 0, 1e6) * 100) / 100 : null, cur: body.cur === '$' ? '$' : '€' };
      const entry = await postFeed(store, item, now);
      if ((kind === 'pull' && card && card.t >= 3) || (kind === 'set' && item.pct >= 100)) {
        const others = [...(await friendIds(store, me))];
        await notifyMany(ctx, others, kind === 'pull'
          ? { title: `🔥 ${profile.pseudo} a tiré une pépite !`, body: card.n, tag: 'feed', url: '#club' }
          : { title: `🏆 ${profile.pseudo} a complété une extension !`, body: item.setName, tag: 'feed', url: '#club' });
      }
      return json({ entry });
    }
    if (r0 === 'feed' && r1 && r2 === 'react' && method === 'POST') {
      if (!REACTIONS.includes(body.emoji)) return fail(400, 'Réaction inconnue.');
      const { blobs } = await store.list({ prefix: 'feed/' });
      const b = blobs.find(x => x.key.endsWith('-' + r1));
      if (!b) return fail(404, 'Publication introuvable.');
      const seeOk = new Set([me, ...(await friendIds(store, me))]);
      const fe = await readJSON(store, b.key);
      if (!fe || !(fe.data.who && fe.data.who.length ? fe.data.who.every(id => seeOk.has(id)) : seeOk.has(fe.data.by))) return fail(404, 'Publication introuvable.');
      for (let attempt = 0; attempt < 4; attempt++) {
        const e = await readJSON(store, b.key);
        if (!e) return fail(404, 'Publication introuvable.');
        const reactions = { ...(e.data.reactions || {}) };
        const list = new Set(reactions[body.emoji] || []);
        if (list.has(me)) list.delete(me); else list.add(me);
        if (list.size) reactions[body.emoji] = [...list]; else delete reactions[body.emoji];
        const res = await store.setJSON(b.key, { ...e.data, reactions }, { onlyIfMatch: e.etag });
        if (res && res.modified) return json({ reactions });
      }
      return fail(409, 'Réessaie dans un instant.');
    }

    // -------- duels d'ouverture
    if (r0 === 'duels' && !r1 && method === 'GET') {
      const all = await listJSON(store, 'duel/');
      const mine = [];
      for (const e of all) {
        let d = e.data;
        if (d.from !== me && d.to !== me) { if (d.status !== 'pending' && now - (d.settledAt || d.createdAt) > KEEP_FINISHED_MS) await store.delete(e.key); continue; }
        d = await settleDuel(ctx, e);
        if (d.status !== 'pending' && now - (d.settledAt || d.createdAt) > KEEP_FINISHED_MS) { await store.delete(e.key); continue; }
        mine.push(d);
      }
      mine.sort((a, b) => b.createdAt - a.createdAt);
      return json({ duels: mine.slice(0, 40), now });
    }
    if (r0 === 'duels' && !r1 && method === 'POST') {
      const to = typeof body.to === 'string' ? body.to : '';
      if (!to || to === me) return fail(400, 'Choisis un adversaire.');
      const target = await getProfile(store, to);
      if (!target) return fail(404, 'Joueur introuvable.');
      if (!(await friendIds(store, me)).has(to)) return fail(403, 'Tu ne peux défier que tes amis.');
      if (!isInt(body.stake, 0, DUEL_MAX_STAKE)) return fail(400, `Mise : de 0 à ${DUEL_MAX_STAKE} ✦.`);
      if (!GAME_OK(body.game)) return fail(400, 'Jeu inconnu.');
      const a = duelScore(body.result);
      if (!a || !a.cards.length) return fail(400, 'Résultat invalide.');
      const open = (await listJSON(store, 'duel/')).filter(e => e.data.from === me && e.data.status === 'pending').length;
      if (open >= 5) return fail(429, 'Tu as déjà 5 défis en attente.');
      const d = { id: newId(), from: me, fromPseudo: profile.pseudo, to, toPseudo: target.pseudo, stake: body.stake, game: body.game, a, b: null, status: 'pending', winner: null, createdAt: now };
      await store.setJSON(`duel/${d.id}`, d, { onlyIfNew: true });
      await notify(ctx, to, { title: `⚔️ ${profile.pseudo} te défie !`, body: `Duel de boosters${d.stake ? ` · mise ${d.stake} ✦` : ''}`, tag: 'duel', url: '#duels' }).catch(() => {});
      return json({ duel: d });
    }
    if (r0 === 'duels' && r1 && method === 'POST' && ['accept', 'decline', 'cancel'].includes(r2)) {
      const e = await readJSON(store, `duel/${r1}`);
      if (!e) return fail(404, 'Duel introuvable.');
      const d0 = await settleDuel(ctx, e);
      if (d0.status !== 'pending') return fail(409, 'Ce duel n\'est plus en attente.');
      if ((r2 === 'accept' || r2 === 'decline') && d0.to !== me) return fail(403, 'Ce défi ne t\'est pas destiné.');
      if (r2 === 'cancel' && d0.from !== me) return fail(403, 'Seul l\'auteur peut annuler ce défi.');
      if (r2 !== 'accept') {
        const status = r2 === 'decline' ? 'declined' : 'cancelled';
        const res = await store.setJSON(`duel/${d0.id}`, { ...d0, status, settledAt: now }, { onlyIfMatch: e.etag });
        if (!res || !res.modified) return fail(409, 'Le duel vient d\'être modifié, réessaie.');
        if (d0.stake) await sendMail(store, d0.from, { kind: 'coins', amount: d0.stake, reason: status === 'declined' ? `Défi refusé par ${d0.toPseudo} : ta mise te revient` : 'Défi annulé : ta mise te revient' }, now);
        if (status === 'declined') await notify(ctx, d0.from, { title: '⚔️ Défi refusé', body: `${d0.toPseudo} a refusé ton duel`, tag: 'duel', url: '#duels' }).catch(() => {});
        return json({ duel: { ...d0, status } });
      }
      const b = duelScore(body.result);
      if (!b || !b.cards.length) return fail(400, 'Résultat invalide.');
      const winner = b.score > d0.a.score ? d0.to : b.score < d0.a.score ? d0.from : null;
      const done = { ...d0, b, status: 'done', winner, settledAt: now };
      const res = await store.setJSON(`duel/${d0.id}`, done, { onlyIfMatch: e.etag });
      if (!res || !res.modified) return fail(409, 'Le duel vient d\'être modifié, réessaie.');
      const pot = d0.stake * 2;
      if (pot) {
        if (winner) await sendMail(store, winner, { kind: 'coins', amount: pot, reason: `Duel gagné contre ${winner === d0.from ? d0.toPseudo : d0.fromPseudo} (${Math.max(b.score, d0.a.score)} contre ${Math.min(b.score, d0.a.score)})` }, now);
        else { for (const id of [d0.from, d0.to]) await sendMail(store, id, { kind: 'coins', amount: d0.stake, reason: `Duel à égalité (${b.score} partout) : mise rendue` }, now); }
      }
      const wp = winner === d0.from ? d0.fromPseudo : d0.toPseudo, lp = winner === d0.from ? d0.toPseudo : d0.fromPseudo;
      await postFeed(store, { by: winner || d0.to, who: [d0.from, d0.to], pseudo: winner ? wp : d0.toPseudo, kind: 'duel', card: null, gid: d0.game, title: winner ? `${wp} a battu ${lp} en duel` : `${d0.fromPseudo} et ${d0.toPseudo} : égalité !`, setName: `${Math.max(b.score, d0.a.score)} contre ${Math.min(b.score, d0.a.score)}${pot ? ` · ${pot} ✦ en jeu` : ''}`, pct: 0, p: null, cur: '€' }, now);
      await notify(ctx, d0.from, { title: winner === d0.from ? '🏆 Duel gagné !' : winner ? '⚔️ Duel perdu' : '🤝 Duel à égalité', body: `${d0.toPseudo} : ${b.score} · toi : ${d0.a.score}`, tag: 'duel', url: '#duels' }).catch(() => {});
      return json({ duel: done });
    }

    // -------- notifications sur téléphone
    if (r0 === 'push' && r1 === 'key' && method === 'GET') {
      if (!ctx.push) return fail(501, 'Notifications indisponibles sur ce serveur.');
      return json({ key: await ctx.push.publicKey() });
    }
    if (r0 === 'push' && (r1 === 'subscribe' || r1 === 'unsubscribe') && method === 'POST') {
      const sub = body.sub;
      const endpoint = sub && typeof sub.endpoint === 'string' ? sub.endpoint : typeof body.endpoint === 'string' ? body.endpoint : '';
      if (!isHttpsUrl(endpoint) || endpoint.length > 500) return fail(400, 'Abonnement invalide.');
      const cur = await readJSON(store, `push/${me}`);
      let subs = cur && Array.isArray(cur.data.subs) ? cur.data.subs.filter(x => x.endpoint !== endpoint) : [];
      if (r1 === 'subscribe') {
        const k = sub && sub.keys;
        if (!k || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 200 || k.auth.length > 100) return fail(400, 'Abonnement invalide.');
        subs = [{ endpoint, keys: { p256dh: k.p256dh, auth: k.auth } }, ...subs].slice(0, 5);
      }
      await store.setJSON(`push/${me}`, { subs });
      return json({ ok: true, devices: subs.length });
    }
    if (r0 === 'push' && r1 === 'test' && method === 'POST') {
      await notify(ctx, me, { title: '🔔 Booster Club', body: 'Les notifications marchent !', tag: 'test', url: '#' });
      return json({ ok: true });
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
      if (!(await friendIds(store, me)).has(to)) return fail(403, 'Tu ne peux proposer un échange qu\'à tes amis.');
      if (!target) return fail(404, 'Joueur introuvable.');
      const give = sanitizeSide(body.give), want = sanitizeSide(body.want);
      if (!give || !want) return fail(400, `Échange invalide (12 cartes maximum de chaque côté).`);
      if (!give.cards.length && !give.coins && !want.cards.length && !want.coins) return fail(400, 'Échange vide.');
      const t = { id: newId(), from: me, fromPseudo: profile.pseudo, to, toPseudo: target.pseudo, give, want, status: 'pending', createdAt: now };
      await store.setJSON(`trade/${t.id}`, t, { onlyIfNew: true });
      await notify(ctx, to, { title: `🤝 ${profile.pseudo} te propose un échange`, body: [...give.cards.map(c => c.n), give.coins ? `${give.coins} ✦` : ''].filter(Boolean).slice(0, 3).join(', ') || 'Ouvre le jeu pour voir', tag: 'trade', url: '#trades' }).catch(() => {});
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
        await notify(ctx, t.from, { title: '🤝 Échange accepté !', body: `${t.toPseudo} a accepté ta proposition`, tag: 'trade', url: '#trades' }).catch(() => {});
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
      // place du marché : toutes les ventes en cours sont visibles, mais seuls les pseudos
      // de tes amis apparaissent ; les terminées ne restent que si tu y as participé
      const ok = new Set([me, ...(await friendIds(store, me))]);
      const list = (await settleExpired(store, now, ctx)).filter(a => a.status === 'open' || a.seller === me || (a.bid && a.bid.by === me))
        .map(a => ({
          ...a,
          seller: ok.has(a.seller) ? a.seller : null,
          sellerPseudo: ok.has(a.seller) ? a.sellerPseudo : null,
          friend: a.seller !== me && ok.has(a.seller),
          bid: a.bid ? (ok.has(a.bid.by) ? a.bid : { amount: a.bid.amount, at: a.bid.at, by: null, pseudo: null }) : null,
        }));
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
      // les joueurs qui ont cette carte dans leur liste de souhaits sont prévenus
      const wishers = [], myFriends = await friendIds(store, me);
      for (const id of await allPlayerIds(store)) {
        if (id === me) continue;
        const s = await readJSON(store, `sum/${id}`);
        if (s && Array.isArray(s.data.wish) && s.data.wish.includes(card.uid)) wishers.push(id);
      }
      for (const id of wishers) await notify(ctx, id, { title: '🔔 Une carte de ta liste de souhaits !', body: `${card.n} est sur le marché${myFriends.has(id) ? ` (vendue par ${profile.pseudo})` : ''}`, tag: 'wish', url: '#auctions' }).catch(() => {});
      return json({ auction: a });
    }
    if (r0 === 'auctions' && r1 && r2 === 'bid' && method === 'POST') {
      const e = await readJSON(store, `auction/${r1}`);
      if (!e) return fail(404, 'Enchère introuvable.');
      const a = e.data;
      if (a.status !== 'open' || a.endsAt <= now) { await settleAuction(store, e, now, ctx); return fail(409, 'Cette enchère est terminée.'); }
      if (a.seller === me) return fail(403, 'Tu ne peux pas enchérir sur ta propre carte.');
      if (a.bid && a.bid.by === me) return fail(409, 'Tu es déjà le meilleur enchérisseur.');
      const amount = body.amount;
      const min = minBid(a);
      if (!isInt(amount, min, MAX_COINS)) return fail(400, `Mise minimale : ${min} ✦.`);
      const endsAt = a.endsAt - now < ANTI_SNIPE_MS ? now + ANTI_SNIPE_MS : a.endsAt;
      const next = { ...a, bid: { amount, by: me, pseudo: profile.pseudo, at: now }, bids: (a.bids || 0) + 1, endsAt };
      const res = await store.setJSON(`auction/${a.id}`, next, { onlyIfMatch: e.etag });
      if (!res || !res.modified) return fail(409, 'Quelqu\'un vient d\'enchérir, actualise et réessaie.');
      if (a.bid) {
        await sendMail(store, a.bid.by, { kind: 'coins', amount: a.bid.amount, reason: `Surenchère sur ${a.card.n} : ta mise t'est rendue` }, now);
        const pf = await friendIds(store, a.bid.by);
        await notify(ctx, a.bid.by, { title: '🔨 Tu as été surenchéri', body: `${pf.has(me) ? profile.pseudo : 'Quelqu\'un'} mise ${amount} ✦ sur ${a.card.n}`, tag: 'auction', url: '#auctions' }).catch(() => {});
      }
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
      await settleExpired(store, now, ctx); // les enchères terminées distribuent leur courrier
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
