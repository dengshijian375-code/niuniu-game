// End-to-end test for the Niuniu server. Requires `node server.js` on :3000.
// Run: node test.js
const BASE = 'http://localhost:3000';
let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function api(path, method = 'GET', body = null) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : null });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, ...j };
}
async function state(roomId, pid) { return api(`/api/rooms/${roomId}/state?playerId=${pid}`); }

(async () => {
  console.log('== 1. create room ==');
  const c = await api('/api/rooms', 'POST', { nickname: '阿强', adminPassword: 'admin123', basePoints: 5, initialChips: 1000, betCap: 500, totalRounds: 10 });
  check('create 200', c.ok && c.roomId && c.roomId.length === 6, JSON.stringify(c));
  const roomId = c.roomId, hostId = c.playerId;
  console.log(`  room=${roomId} host=${hostId}`);

  console.log('== 2. second player joins ==');
  const j2 = await api(`/api/rooms/${roomId}/join`, 'POST', { nickname: '阿珍' });
  check('join 200', j2.ok && j2.playerId, JSON.stringify(j2));
  const p2 = j2.playerId;

  console.log('== 3. admin login ==');
  const bad = await api('/api/admin/login', 'POST', { roomId, password: 'wrong' });
  check('wrong password -> 401', bad.status === 401, JSON.stringify(bad));
  const good = await api('/api/admin/login', 'POST', { roomId, password: 'admin123' });
  check('correct password -> 200 + token', good.ok && good.token, JSON.stringify(good));
  const token = good.token;

  console.log('== 4. host starts -> grab phase ==');
  let a = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: hostId, type: 'start' });
  check('start ok', a.ok && a.state.phase === 'grab', JSON.stringify(a.state?.phase));
  a = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: hostId, type: 'grab', grab: true });
  check('host grabs', a.ok);
  a = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: p2, type: 'grab', grab: false });
  check('grab ends when all responded -> ready phase', a.ok && a.state.phase === 'ready', JSON.stringify(a.state?.phase));
  check('dealer is the only grabber (host)', a.state.dealerId === hostId, JSON.stringify(a.state?.dealerId));
  check('dealer streak 1', a.state.dealerStreak === 1);

  console.log('== 5. ready -> betting ==');
  await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: hostId, type: 'ready' });
  a = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: p2, type: 'ready' });
  check('all ready -> betting phase', a.ok && a.state.phase === 'betting', JSON.stringify(a.state?.phase));

  console.log('== 6. admin presets 阿珍 next hand = 牛牛 ==');
  a = await api('/api/admin/action', 'POST', { roomId, token, type: 'preset', playerId: p2, handType: 'niuniu' });
  check('preset ok', a.ok, JSON.stringify(a));

  console.log('== 7. betting validation ==');
  let b = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: p2, type: 'bet', amount: 3 });
  check('bet 3 (below min 5) rejected', !b.ok && b.status === 400, JSON.stringify(b));
  b = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: p2, type: 'bet', amount: 600 });
  check('bet 600 (over cap 500) rejected', !b.ok && b.status === 400, JSON.stringify(b));
  b = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: p2, type: 'bet', amount: 100 });
  check('bet 100 accepted -> deal -> reveal phase', b.ok && b.state.phase === 'reveal', JSON.stringify(b.state?.phase));

  console.log('== 8. hands dealt; preset worked; hidden from opponent ==');
  const sP2 = await state(roomId, p2);
  const me2 = sP2.players.find((p) => p.id === p2);
  check('阿珍 sees own hand, eval 牛牛', me2.eval && me2.eval.name === '牛牛', JSON.stringify(me2.eval));
  const sHost = await state(roomId, hostId);
  const opp = sHost.players.find((p) => p.id === p2);
  check('host cannot see 阿珍 cards before reveal', opp.hand && opp.hand.every((x) => x === null), JSON.stringify(opp.hand));

  console.log('== 9. reveal -> settle, payout math ==');
  await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: hostId, type: 'reveal' });
  a = await api(`/api/rooms/${roomId}/action`, 'POST', { playerId: p2, type: 'reveal' });
  check('all reveal -> settle phase', a.ok && a.state.phase === 'settle', JSON.stringify(a.state?.phase));
  const st = a.state;
  check('settlement present', !!st.settlement, '');
  const res = st.settlement.results;
  const dRes = res.find((r) => r.isDealer);
  const pRes = res.find((r) => r.playerId === p2);
  console.log(`  dealer ${dRes.nickname}: ${dRes.eval.name} (mult ${dRes.eval.mult}) | 阿珍: ${pRes.eval.name} (mult ${pRes.eval.mult}) bet=${pRes.bet} delta=${pRes.delta} dealerDelta=${dRes.delta}`);
  // Recompute expected delta from the results themselves.
  let expected;
  if (pRes.cmp > 0) expected = pRes.bet * Math.max(pRes.eval.mult, 1);
  else expected = -pRes.bet * Math.max(dRes.eval.mult, 1);
  check('阿珍 delta matches payout formula', pRes.delta === expected, `got ${pRes.delta} want ${expected}`);
  check('dealer delta = -sum of others', dRes.delta === -pRes.delta, '');
  const after = await state(roomId, p2);
  const p2After = after.players.find((p) => p.id === p2);
  check('chips updated (1000 + delta)', p2After.chips === 1000 + pRes.delta, `got ${p2After.chips}`);
  check('round counter = 1', after.round === 1);

  console.log('== 10. rejoin while online is refused ==');
  const rj = await api(`/api/rooms/${roomId}/rejoin`, 'POST', { nickname: '阿珍' });
  check('online nickname rejoin -> 409', rj.status === 409, JSON.stringify(rj));

  console.log('== 11. admin give chips ==');
  const before = p2After.chips;
  a = await api('/api/admin/action', 'POST', { roomId, token, type: 'giveChips', playerId: p2, amount: 500 });
  check('giveChips ok', a.ok, JSON.stringify(a));
  const s2 = await api(`/api/admin/state?roomId=${roomId}&token=${token}`);
  const p2Admin = s2.players.find((p) => p.id === p2);
  check('chips +500', p2Admin.chips === before + 500, `got ${p2Admin.chips} want ${before + 500}`);

  console.log('== 12. admin bad token rejected ==');
  const badTok = await api('/api/admin/action', 'POST', { roomId, token: 'nope', type: 'giveChips', playerId: p2, amount: 1 });
  check('bad admin token -> 401', badTok.status === 401, JSON.stringify(badTok));

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(2); });
