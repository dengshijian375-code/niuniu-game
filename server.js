// Niuniu （牛牛/斗牛） — standalone multiplayer game, zero dependencies.
// Pure Node.js built-ins only: http server + SSE for realtime, in-memory state.
// Run: node server.js   (PORT env, default 3000)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- config ----------
const GRAB_MS = 10000;
const READY_MS = 60000;
const BET_MS = 30000;
const REVEAL_MS = 30000;
const ONLINE_MS = 20000; // no SSE/state contact within this => offline

// ---------- player identity ----------
// Fixed pool of 6 distinct color/avatar pairs, one per seat at a table.
// Assignment always picks the first pair not currently used in the room,
// so a kicked player's pair can be reused only after they are gone —
// never by seat index alone (a seat index could be reused by a new player).
const IDENTITY_POOL = [
  { color: '#e74c3c', avatar: '🦊' },
  { color: '#3498db', avatar: '🐼' },
  { color: '#2ecc71', avatar: '🐶' },
  { color: '#f39c12', avatar: '🐱' },
  { color: '#9b59b6', avatar: '🐯' },
  { color: '#1abc9c', avatar: '🦁' },
];
function assignIdentity(room, seat) {
  const used = new Set(room.players.filter((p) => p.color).map((p) => p.color + '|' + p.avatar));
  const free = IDENTITY_POOL.find((pair) => !used.has(pair.color + '|' + pair.avatar));
  if (free) return { color: free.color, avatar: free.avatar };
  // Room is max 6 so this should not happen; fall back to seat index.
  const pair = IDENTITY_POOL[seat % IDENTITY_POOL.length];
  return { color: pair.color, avatar: pair.avatar };
}

// ---------- cards ----------
const SUITS = ['S', 'H', 'C', 'D']; // spades > hearts > clubs > diamonds
const SUIT_RANK = { S: 4, H: 3, C: 2, D: 1 };
const SUIT_SYMBOL = { S: '♠', H: '♥', C: '♣', D: '♦' };
const RANK_LABEL = { 1: 'A', 11: 'J', 12: 'Q', 13: 'K' };
const rankLabel = (r) => RANK_LABEL[r] || String(r);
const cardValue = (c) => Math.min(c.rank, 10);
const cardId = (c) => c.suit + c.rank;
const cardLabel = (c) => SUIT_SYMBOL[c.suit] + rankLabel(c.rank);

function newDeck() {
  const d = [];
  for (const s of SUITS) for (let r = 1; r <= 13; r++) d.push({ suit: s, rank: r });
  return d;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- bull evaluation ----------
// Tier: 13 五小牛, 12 五花牛, 11 炸弹牛, 10 牛牛， 9..1 牛九..牛一， 0 无牛
const TIER_NAME = {
  13: '五小牛', 12: '五花牛', 11: '炸弹牛', 10: '牛牛',
  9: '牛九', 8: '牛八', 7: '牛七', 6: '牛六', 5: '牛五', 4: '牛四',
  3: '牛三', 2: '牛二', 1: '牛一', 0: '无牛',
};
const MULTIPLIER = { 13: 6, 12: 5, 11: 5, 10: 3, 9: 3, 8: 2, 7: 2, 6: 1, 5: 1, 4: 1, 3: 1, 2: 1, 1: 1, 0: 0 };

function evaluateHand(cards) {
  const ranks = cards.map((c) => c.rank);
  const sum = ranks.reduce((a, b) => a + b, 0);
  if (ranks.every((r) => r <= 5) && sum <= 10) return { tier: 13, name: TIER_NAME[13], mult: 6 };
  if (ranks.every((r) => r >= 11)) return { tier: 12, name: TIER_NAME[12], mult: 5 };
  const counts = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  if (Object.values(counts).some((n) => n === 4)) return { tier: 11, name: TIER_NAME[11], mult: 5 };
  const vals = cards.map(cardValue);
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) for (let k = j + 1; k < 5; k++) {
    if ((vals[i] + vals[j] + vals[k]) % 10 === 0) {
      const rest = vals.filter((_, idx) => idx !== i && idx !== j && idx !== k);
      const bull = (rest[0] + rest[1]) % 10;
      const tier = bull === 0 ? 10 : bull;
      return { tier, name: TIER_NAME[tier], mult: MULTIPLIER[tier] };
    }
  }
  return { tier: 0, name: TIER_NAME[0], mult: 0 };
}

// Compare two evaluated hands: 1 = a wins, -1 = b wins, 0 = tie (dealer wins ties).
function compareHands(aCards, bCards) {
  const a = evaluateHand(aCards), b = evaluateHand(bCards);
  if (a.tier !== b.tier) return a.tier > b.tier ? 1 : -1;
  const sortKey = (cards) => [...cards].sort((x, y) =>
    (y.rank - x.rank) || (SUIT_RANK[y.suit] - SUIT_RANK[x.suit]));
  const sa = sortKey(aCards), sb = sortKey(bCards);
  for (let i = 0; i < 5; i++) {
    if (sa[i].rank !== sb[i].rank) return sa[i].rank > sb[i].rank ? 1 : -1;
    if (SUIT_RANK[sa[i].suit] !== SUIT_RANK[sb[i].suit])
      return SUIT_RANK[sa[i].suit] > SUIT_RANK[sb[i].suit] ? 1 : -1;
  }
  return 0;
}

// ---------- preset hand construction (from a deck array, removing used cards) ----------
function takeCard(deck, suit, rank) {
  const i = deck.findIndex((c) => c.suit === suit && c.rank === rank);
  if (i < 0) return null;
  return deck.splice(i, 1)[0];
}
function takeAny(deck, pred) {
  const i = deck.findIndex(pred);
  if (i < 0) return null;
  return deck.splice(i, 1)[0];
}
function buildPresetHand(deck, type) {
  // Returns 5 cards or null if the deck cannot supply the type.
  const work = [...deck];
  const hand = [];
  const take = (suit, rank) => {
    const c = takeCard(work, suit, rank);
    if (c) hand.push(c);
    return c;
  };
  const takeRank = (rank, excludeSuits = []) => {
    const c = takeAny(work, (x) => x.rank === rank && !excludeSuits.includes(x.suit));
    if (c) hand.push(c);
    return c;
  };
  if (type === 'fiveSmall') {
    // A A 2 2 3 = 9 points, all <= 5
    for (const [s, r] of [['S', 1], ['H', 1], ['S', 2], ['H', 2], ['S', 3]]) if (!take(s, r)) return null;
  } else if (type === 'fiveFlower') {
    for (const r of [11, 12, 13, 11, 12]) if (!takeRank(r)) return null;
  } else if (type === 'bomb') {
    const rank = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 1].find((r) =>
      work.filter((c) => c.rank === r).length === 4);
    if (!rank) return null;
    for (const s of SUITS) if (!take(s, rank)) return null;
    const extra = takeAny(work, () => true);
    if (!extra) return null;
    hand.push(extra);
  } else if (type === 'niuniu') {
    for (const [s, r] of [['S', 10], ['H', 10], ['C', 10], ['S', 5], ['H', 5]]) if (!take(s, r)) return null;
  } else if (/^bull[1-9]$/.test(type)) {
    const n = parseInt(type.slice(4), 10);
    // triple 10+5+5=20, remaining n + 10 -> bull n
    for (const [s, r] of [['S', 10], ['H', 5], ['C', 5]]) if (!take(s, r)) return null;
    if (!takeRank(n === 10 ? 10 : n)) return null;
    if (!takeRank(10)) return null;
  } else if (type === 'noBull') {
    // Random search for a 5-card combo with no valid triple.
    for (let attempt = 0; attempt < 200; attempt++) {
      const shuffled = shuffle([...work]);
      const cand = shuffled.slice(0, 5);
      if (evaluateHand(cand).tier === 0) { hand.push(...cand); break; }
    }
    if (hand.length !== 5) return null;
  } else return null;
  if (hand.length !== 5) return null;
  // Commit: remove the used cards from the real deck.
  for (const c of hand) {
    const i = deck.findIndex((x) => x.suit === c.suit && x.rank === c.rank);
    if (i < 0) return null;
    deck.splice(i, 1);
  }
  return hand;
}
const PRESET_LABELS = {
  fiveSmall: '五小牛', fiveFlower: '五花牛', bomb: '炸弹牛', niuniu: '牛牛',
  bull9: '牛九', bull8: '牛八', bull7: '牛七', bull6: '牛六', bull5: '牛五',
  bull4: '牛四', bull3: '牛三', bull2: '牛二', bull1: '牛一', noBull: '无牛',
};

// ---------- rooms ----------
const rooms = new Map(); // roomId -> room
const sseClients = new Map(); // roomId -> Set(res)

function genRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = '';
  for (let i = 0; i < 6; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(id) ? genRoomId() : id;
}
function uid() { return crypto.randomBytes(8).toString('hex'); }

function createRoom(opts) {
  const room = {
    id: genRoomId(),
    adminPassword: opts.adminPassword,
    basePoints: opts.basePoints || 5,
    initialChips: opts.initialChips ?? 1000,
    betCap: opts.betCap || 500,
    totalRounds: opts.totalRounds || 10,
    round: 0,
    phase: 'lobby', // lobby|grab|ready|betting|reveal|settle|finished
    phaseEndsAt: 0,
    dealerId: null,
    dealerStreak: 0,
    prevDealerId: null,
    hostId: null,
    players: [], // {id,nickname,chips,seat,online,lastSeen,grabbed,ready,bet,revealed,hand,preset,color,avatar}
    deck: [],
    settlement: null, // {results:[{playerId,nickname,hand,eval,bet,delta}], dealerDelta}
    chat: [], // {id,playerId,nickname,text,emote,ts}
    createdAt: Date.now(),
    timer: null,
  };
  rooms.set(room.id, room);
  return room;
}

function getPlayer(room, playerId) {
  return room.players.find((p) => p.id === playerId) || null;
}
function markSeen(room, playerId) {
  const p = getPlayer(room, playerId);
  if (p) { p.lastSeen = Date.now(); p.online = true; }
}
function refreshOnline(room) {
  const now = Date.now();
  for (const p of room.players) p.online = now - (p.lastSeen || 0) < ONLINE_MS;
}
function broadcast(room) {
  const set = sseClients.get(room.id);
  if (!set) return;
  for (const res of [...set]) {
    try { res.write('event: update\ndata: {}\n\n'); } catch { set.delete(res); }
  }
}

function clearTimer(room) { if (room.timer) { clearTimeout(room.timer); room.timer = null; } }
function setPhase(room, phase, ms, onTimeout) {
  clearTimer(room);
  room.phase = phase;
  room.phaseEndsAt = ms ? Date.now() + ms : 0;
  if (ms && onTimeout) room.timer = setTimeout(() => { try { onTimeout(); } catch (e) { console.error(e); } }, ms);
  broadcast(room);
}

// ---------- game flow ----------
function startRound(room) {
  room.round += 1;
  room.dealerId = null;
  room.settlement = null;
  room.deck = [];
  for (const p of room.players) {
    p.grabbed = null; p.ready = false; p.bet = 0; p.revealed = false; p.hand = null;
  }
  setPhase(room, 'grab', GRAB_MS, () => endGrab(room));
}
function endGrab(room) {
  if (room.phase !== 'grab') return;
  const grabbers = room.players.filter((p) => p.grabbed === true);
  const pool = grabbers.length ? grabbers : room.players;
  const dealer = pool[Math.floor(Math.random() * pool.length)];
  room.dealerId = dealer.id;
  room.dealerStreak = (room.prevDealerId === dealer.id) ? room.dealerStreak + 1 : 1;
  room.prevDealerId = dealer.id;
  setPhase(room, 'ready', READY_MS, () => endReady(room));
}
function endReady(room) {
  if (room.phase !== 'ready') return;
  for (const p of room.players) p.ready = true;
  setPhase(room, 'betting', BET_MS, () => endBetting(room));
}
function dealCards(room) {
  const deck = shuffle(newDeck());
  // Preset hands first: build them from the full deck so an admin preset
  // never silently fails because another player's random draw took its cards.
  for (const p of room.players) {
    if (p.preset) {
      const hand = buildPresetHand(deck, p.preset);
      p.hand = hand || deck.splice(0, 5);
      p.preset = null;
    }
  }
  for (const p of room.players) {
    if (!p.hand) p.hand = deck.splice(0, 5);
  }
  room.deck = deck; // remaining deck (for admin swaps)
}
function endBetting(room) {
  if (room.phase !== 'betting') return;
  for (const p of room.players) {
    if (p.id === room.dealerId) continue;
    if (!p.bet && p.chips > 0) p.bet = Math.min(room.basePoints, p.chips); // timeout auto-bets minimum
  }
  dealCards(room);
  setPhase(room, 'reveal', REVEAL_MS, () => endReveal(room));
}
function endReveal(room) {
  if (room.phase !== 'reveal') return;
  for (const p of room.players) p.revealed = true;
  settle(room);
}
function settle(room) {
  const dealer = getPlayer(room, room.dealerId);
  const dealerEval = dealer && dealer.hand ? evaluateHand(dealer.hand) : { tier: 0, name: '无牛', mult: 0 };
  const results = [];
  let dealerDelta = 0;
  for (const p of room.players) {
    if (p.id === room.dealerId) continue;
    const ev = p.hand ? evaluateHand(p.hand) : { tier: 0, name: '无牛', mult: 0 };
    const cmp = p.hand && dealer && dealer.hand ? compareHands(p.hand, dealer.hand) : -1;
    let delta = 0;
    // A winning 无牛 hand (only possible vs another 无牛 on tie-break) pays 1x.
    if (cmp > 0) delta = p.bet * Math.max(ev.mult, 1);
    else delta = -p.bet * Math.max(dealerEval.mult, 1);
    p.chips += delta;
    dealerDelta -= delta;
    results.push({
      playerId: p.id, nickname: p.nickname,
      hand: p.hand, eval: ev, bet: p.bet, delta, cmp,
    });
  }
  if (dealer) {
    dealer.chips += dealerDelta;
    results.unshift({
      playerId: dealer.id, nickname: dealer.nickname, isDealer: true,
      hand: dealer.hand, eval: dealerEval, bet: 0, delta: dealerDelta, cmp: 0,
    });
  }
  room.settlement = { results, dealerDelta, round: room.round };
  clearTimer(room);
  room.phase = room.round >= room.totalRounds ? 'finished' : 'settle';
  room.phaseEndsAt = 0;
  broadcast(room);
}

// ---------- state shaping (never leak hidden cards) ----------
function publicState(room, viewerId) {
  refreshOnline(room);
  const viewer = getPlayer(room, viewerId);
  const showAll = room.phase === 'settle' || room.phase === 'finished';
  return {
    roomId: room.id,
    basePoints: room.basePoints,
    initialChips: room.initialChips,
    betCap: room.betCap,
    totalRounds: room.totalRounds,
    round: room.round,
    phase: room.phase,
    phaseEndsAt: room.phaseEndsAt,
    dealerId: room.dealerId,
    dealerStreak: room.dealerStreak,
    hostId: room.hostId,
    onlineCount: room.players.filter((p) => p.online).length,
    players: room.players.map((p) => ({
      id: p.id, nickname: p.nickname, chips: p.chips, seat: p.seat,
      color: p.color, avatar: p.avatar,
      online: p.online, grabbed: p.grabbed, ready: p.ready, bet: p.bet,
      revealed: p.revealed, isDealer: p.id === room.dealerId, isHost: p.id === room.hostId,
      isMe: p.id === viewerId,
      hand: (showAll || p.revealed || p.id === viewerId) ? p.hand : (p.hand ? p.hand.map(() => null) : null),
      eval: (showAll || p.revealed || p.id === viewerId) && p.hand ? evaluateHand(p.hand) : null,
    })),
    settlement: room.settlement,
    chat: room.chat.slice(-20),
    you: viewer ? { id: viewer.id, nickname: viewer.nickname, chips: viewer.chips } : null,
    presets: PRESET_LABELS,
  };
}

// ---------- HTTP helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
function serveFile(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    sendJson(res, 404, { error: 'not found' }); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    if (req.method === 'GET' && url.pathname === '/') return serveFile(res, 'index.html');
    if (req.method === 'GET' && url.pathname === '/admin') return serveFile(res, 'admin.html');
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true });
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'events') {
      const room = rooms.get(parts[2]);
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      const playerId = url.searchParams.get('playerId');
      markSeen(room, playerId);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      if (!sseClients.has(room.id)) sseClients.set(room.id, new Set());
      sseClients.get(room.id).add(res);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { clearInterval(hb); } }, 20000);
      req.on('close', () => { clearInterval(hb); sseClients.get(room.id)?.delete(res); });
      return;
    }
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'state') {
      const room = rooms.get(parts[2]);
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      markSeen(room, url.searchParams.get('playerId'));
      return sendJson(res, 200, publicState(room, url.searchParams.get('playerId')));
    }

    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      const b = await readBody(req);
      const nickname = String(b.nickname || '').trim();
      if (!nickname) return sendJson(res, 400, { error: 'nickname required' });
      if (!b.adminPassword || String(b.adminPassword).length < 4)
        return sendJson(res, 400, { error: 'admin password (min 4 chars) required' });
      const room = createRoom({
        adminPassword: String(b.adminPassword),
        basePoints: [1, 2, 5, 10].includes(b.basePoints) ? b.basePoints : (Number(b.basePoints) > 0 ? Number(b.basePoints) : 5),
        initialChips: Number(b.initialChips) > 0 ? Math.floor(Number(b.initialChips)) : 1000,
        betCap: Number(b.betCap) > 0 ? Math.floor(Number(b.betCap)) : 500,
        totalRounds: Number(b.totalRounds) > 0 ? Math.floor(Number(b.totalRounds)) : 10,
      });
      const ident = assignIdentity(room, 0);
      const player = { id: uid(), nickname, chips: room.initialChips, seat: 0, color: ident.color, avatar: ident.avatar, online: true, lastSeen: Date.now(), grabbed: null, ready: false, bet: 0, revealed: false, hand: null, preset: null };
      room.players.push(player);
      room.hostId = player.id;
      return sendJson(res, 200, { roomId: room.id, playerId: player.id, state: publicState(room, player.id) });
    }

    if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'rooms' && (parts[3] === 'join' || parts[3] === 'rejoin')) {
      const room = rooms.get(parts[2]);
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      const b = await readBody(req);
      const nickname = String(b.nickname || '').trim();
      if (!nickname) return sendJson(res, 400, { error: 'nickname required' });
      refreshOnline(room);
      const existing = room.players.find((p) => p.nickname === nickname);
      if (existing) {
        if (existing.online) return sendJson(res, 409, { error: '该昵称已有人在牌桌上使用（在线），请换一个昵称' });
        existing.online = true; existing.lastSeen = Date.now();
        return sendJson(res, 200, { roomId: room.id, playerId: existing.id, rejoined: true, state: publicState(room, existing.id) });
      }
      if (room.players.length >= 6) return sendJson(res, 403, { error: '房间已满（6人）' });
      if (room.phase !== 'lobby' && room.phase !== 'finished' && room.phase !== 'settle')
        return sendJson(res, 403, { error: '本局进行中，无法加入' });
      const ident = assignIdentity(room, room.players.length);
      const player = { id: uid(), nickname, chips: room.initialChips, seat: room.players.length, color: ident.color, avatar: ident.avatar, online: true, lastSeen: Date.now(), grabbed: null, ready: false, bet: 0, revealed: false, hand: null, preset: null };
      room.players.push(player);
      broadcast(room);
      return sendJson(res, 200, { roomId: room.id, playerId: player.id, state: publicState(room, player.id) });
    }

    if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'rooms' && parts[3] === 'action') {
      const room = rooms.get(parts[2]);
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      const b = await readBody(req);
      const player = getPlayer(room, b.playerId);
      if (!player) return sendJson(res, 401, { error: 'unknown player' });
      markSeen(room, player.id);
      const type = b.type;
      if (type === 'start') {
        if (player.id !== room.hostId) return sendJson(res, 403, { error: 'only host can start' });
        if (!['lobby', 'settle', 'finished'].includes(room.phase))
          return sendJson(res, 400, { error: 'cannot start now' });
        if (room.phase === 'finished') { room.round = 0; room.prevDealerId = null; room.dealerStreak = 0; }
        if (room.players.length < 1) return sendJson(res, 400, { error: 'no players' });
        startRound(room);
      } else if (type === 'grab') {
        if (room.phase !== 'grab') return sendJson(res, 400, { error: 'not grab phase' });
        player.grabbed = !!b.grab;
        if (room.players.every((p) => p.grabbed !== null)) endGrab(room);
      } else if (type === 'ready') {
        if (room.phase !== 'ready') return sendJson(res, 400, { error: 'not ready phase' });
        player.ready = true;
        if (room.players.every((p) => p.ready)) endReady(room);
      } else if (type === 'bet') {
        if (room.phase !== 'betting') return sendJson(res, 400, { error: 'not betting phase' });
        if (player.id === room.dealerId) return sendJson(res, 400, { error: 'dealer does not bet' });
        const amount = Math.floor(Number(b.amount));
        if (!Number.isFinite(amount)) return sendJson(res, 400, { error: 'invalid amount' });
        if (amount < room.basePoints) return sendJson(res, 400, { error: `下注不能低于底分 ${room.basePoints}` });
        if (amount > room.betCap) return sendJson(res, 400, { error: `下注不能超过本局上限 ${room.betCap}` });
        if (amount > player.chips) return sendJson(res, 400, { error: '筹码不足' });
        player.bet = amount;
        if (room.players.filter((p) => p.id !== room.dealerId).every((p) => p.bet > 0 || p.chips === 0)) endBetting(room);
      } else if (type === 'reveal') {
        if (room.phase !== 'reveal') return sendJson(res, 400, { error: 'not reveal phase' });
        player.revealed = true;
        if (room.players.every((p) => p.revealed)) endReveal(room);
      } else if (type === 'chat') {
        const text = String(b.text || '').slice(0, 40);
        const emote = String(b.emote || '').slice(0, 8);
        if (!text && !emote) return sendJson(res, 400, { error: 'empty chat' });
        room.chat.push({ id: uid(), playerId: player.id, nickname: player.nickname, text, emote, ts: Date.now() });
        if (room.chat.length > 50) room.chat = room.chat.slice(-50);
      } else if (type === 'leave') {
        room.players = room.players.filter((p) => p.id !== player.id);
        if (room.hostId === player.id && room.players[0]) room.hostId = room.players[0].id;
      } else return sendJson(res, 400, { error: 'unknown action' });
      broadcast(room);
      return sendJson(res, 200, { ok: true, state: publicState(room, player.id) });
    }

    // ---------- admin ----------
    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
      const b = await readBody(req);
      const room = rooms.get(String(b.roomId || '').toUpperCase());
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      if (String(b.password) !== room.adminPassword) return sendJson(res, 401, { error: '密码错误' });
      const token = crypto.createHash('sha256').update(room.id + ':' + room.adminPassword).digest('hex');
      return sendJson(res, 200, { ok: true, token, roomId: room.id });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/action') {
      const b = await readBody(req);
      const room = rooms.get(String(b.roomId || '').toUpperCase());
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      const token = crypto.createHash('sha256').update(room.id + ':' + room.adminPassword).digest('hex');
      if (b.token !== token) return sendJson(res, 401, { error: 'unauthorized' });
      const t = getPlayer(room, b.playerId);
      switch (b.type) {
        case 'giveChips': {
          if (!t) return sendJson(res, 404, { error: 'player not found' });
          t.chips += Math.floor(Number(b.amount) || 0);
          break;
        }
        case 'preset': {
          if (!t) return sendJson(res, 404, { error: 'player not found' });
          if (!PRESET_LABELS[b.handType]) return sendJson(res, 400, { error: 'bad hand type' });
          t.preset = b.handType;
          break;
        }
        case 'clearPreset': if (t) t.preset = null; break;
        case 'swap': {
          if (!t || !t.hand) return sendJson(res, 400, { error: 'no hand to swap' });
          const idx = Number(b.cardIndex);
          const nc = room.deck.find((c) => cardId(c) === String(b.newCardId));
          if (!Number.isInteger(idx) || idx < 0 || idx > 4 || !nc) return sendJson(res, 400, { error: 'bad swap' });
          const old = t.hand[idx];
          t.hand[idx] = nc;
          room.deck = room.deck.filter((c) => cardId(c) !== String(b.newCardId));
          room.deck.push(old);
          break;
        }
        case 'changeDealer': {
          if (!t) return sendJson(res, 404, { error: 'player not found' });
          if (!['grab', 'ready', 'betting', 'reveal'].includes(room.phase))
            return sendJson(res, 400, { error: 'cannot change dealer now' });
          room.dealerId = t.id;
          room.dealerStreak = (room.prevDealerId === t.id) ? room.dealerStreak + 1 : 1;
          room.prevDealerId = t.id;
          break;
        }
        case 'kick': {
          if (!t) return sendJson(res, 404, { error: 'player not found' });
          room.players = room.players.filter((p) => p.id !== t.id);
          if (room.dealerId === t.id) room.dealerId = room.players[0]?.id || null;
          break;
        }
        case 'start': {
          if (!['lobby', 'settle', 'finished'].includes(room.phase)) return sendJson(res, 400, { error: 'cannot start now' });
          if (room.phase === 'finished') { room.round = 0; room.prevDealerId = null; room.dealerStreak = 0; }
          startRound(room);
          break;
        }
        case 'advance': { // force current phase to end now
          if (room.phase === 'grab') endGrab(room);
          else if (room.phase === 'ready') endReady(room);
          else if (room.phase === 'betting') endBetting(room);
          else if (room.phase === 'reveal') endReveal(room);
          else return sendJson(res, 400, { error: 'nothing to advance' });
          break;
        }
        case 'settle': {
          if (room.phase !== 'reveal') return sendJson(res, 400, { error: 'not reveal phase' });
          endReveal(room);
          break;
        }
        default: return sendJson(res, 400, { error: 'unknown admin action' });
      }
      broadcast(room);
      return sendJson(res, 200, { ok: true, state: adminState(room) });
    }
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'state') {
      const room = rooms.get(String(url.searchParams.get('roomId') || '').toUpperCase());
      if (!room) return sendJson(res, 404, { error: 'room not found' });
      const token = crypto.createHash('sha256').update(room.id + ':' + room.adminPassword).digest('hex');
      if (url.searchParams.get('token') !== token) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, adminState(room));
    }

    // static files under /public (index.html served at /)
    if (req.method === 'GET') return serveFile(res, url.pathname.replace(/^\//, '') || 'index.html');
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: String(e.message || e) });
  }
});

function adminState(room) {
  refreshOnline(room);
  const st = publicState(room, null);
  st.players = room.players.map((p) => ({
    ...st.players.find((x) => x.id === p.id),
    hand: p.hand, preset: p.preset || null,
    eval: p.hand ? evaluateHand(p.hand) : null,
  }));
  st.remainingDeck = room.deck.map((c) => ({ id: cardId(c), label: cardLabel(c), suit: c.suit, rank: c.rank }));
  st.admin = true;
  return st;
}

server.listen(PORT, () => console.log(`Niuniu server on http://localhost:${PORT} (admin: /admin)`));
