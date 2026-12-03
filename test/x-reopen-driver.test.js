// 驗收測試 X：Random Driver 開啟（課堂預設）時重開題目
// 課堂回報：「每次重開題目都出錯」。原因：
//   1. 補做（計分）會變成全隊的「目前題目」，正在計時的下一關全部變成「稍後開始」，全隊不能作答；
//   2. 學生畫面只在題目狀態為「開放作答／已完成」時才可以提交，補做（狀態為已重開）的提交按鈕永遠停用；
//   3. 練習重開一題仍在作答的題目時，正式作答的提交按鈕亦被停用（練習其實在獨立的練習工作表進行）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cookieJar } from './cookie-jar.js';
import { store } from './helpers.js';

const { startServer } = await import('../server/index.js');
const fx = {
  E1: await import('../server/episode1/fixtures.js'),
  E2: await import('../server/episode2/fixtures.js'),
  E3: await import('../server/episode3/fixtures.js'),
};
let srv;
let base;
let T;
let seq = 0;
const key = () => `x-reopen-${Date.now()}-${++seq}`;

function agent() {
  const jar = cookieJar();
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie: jar.header() }, body: body ? JSON.stringify(body) : undefined });
    jar.update(r);
    return { status: r.status, body: await r.json().catch(() => null) };
  };
}

before(async () => {
  srv = startServer(0);
  await new Promise((r) => srv.on('listening', r));
  base = `http://127.0.0.1:${srv.address().port}/api`;
  T = agent();
  await T('POST', '/auth/demo', { role: 'teacher', pin: '2468' });
});
after(() => srv.stop());

/** 隨機 Driver 開啟（不傳 randomDriver，與課堂相同），t1 兩名隊員、t2 一名 */
async function setup(classCode, episode = 'E1') {
  const id = (await T('POST', '/teacher/competitions', { teamCount: 4, classCode, episode })).body.id;
  for (const p of ['/generate', '/approve', '/lobby']) await T('POST', `/teacher/competitions/${id}${p}`, {});
  const joinCode = (await T('GET', `/teacher/competitions/${id}`)).body.joinCode;
  const S = [];
  for (const [i, tid] of [[0, 't1'], [1, 't1'], [2, 't2']]) {
    S[i] = agent();
    await S[i]('POST', '/auth/demo', { role: 'student', name: `${classCode}-${i}` });
    await S[i]('POST', '/student/join', { joinCode, teamId: tid });
  }
  await T('POST', `/teacher/competitions/${id}/start-episode`);
  const tp = (p, b) => T('POST', `/teacher/competitions/${id}${p}`, b || {});
  const state = (s) => s('GET', '/student/state').then((r) => r.body);
  const team1 = [S[0], S[1]];
  /** 某題的 Driver（目前題目或補做題目）及另一名隊員 */
  const driverOf = async (taskId) => {
    const v = (await T('GET', `/teacher/competitions/${id}`)).body;
    const uid = v.drivers.teams.t1.tasks[taskId]?.id;
    for (const s of team1) if ((await state(s)).me.id === uid) return { D: s, N: team1.find((x) => x !== s), uid };
    return { D: null, N: null, uid };
  };
  const put = async (s, sheet, inputs) => {
    const p = (await s('GET', `/sheet/${sheet}`)).body;
    return (await s('POST', `/sheet/${sheet}/ops`, { ops: Object.entries(inputs).map(([a, i]) => ({ a, i, base: p.cells?.[a]?.v ?? 0 })) })).body;
  };
  const submit = (s, taskId) => s('POST', '/student/submit', { taskId, idempotencyKey: key() });
  const view = async () => (await T('GET', `/teacher/competitions/${id}`)).body;
  return { id, S, tp, state, team1, driverOf, put, submit, view, fx: fx[episode] };
}

const cases = [
  { ep: 'E1', task: 'L1-T2', sheet: 'L1_Fare' },
  { ep: 'E2', task: 'E2-L1-T1', sheet: null },
  { ep: 'E3', task: 'E3-L1-T1', sheet: 'E3L1_Complaints' },
];

for (const c of cases) {
  test(`補做（${c.ep}）：下一關進行中時開放補做，不會阻擋正在計時的關卡；補做由另一名隊員擔任 Driver 並可提交`, async () => {
    const x = await setup(`4X${c.ep}`, c.ep);
    await x.tp('/levels/1/start');
    const sheet = c.sheet || (await x.state(x.S[0])).levelDetails[0].sheet;
    await x.tp('/levels/1/end');
    await x.tp('/levels/2/start');
    const cur = (await x.view()).drivers.teams.t1.current;
    assert.match(cur, /L2-T1$/, '第 2 關的第一題是目前題目');
    const curDriver = (await x.view()).drivers.teams.t1.driver.id;
    const scoreBefore = (await x.view()).scores.find((s) => s.teamId === 't1');

    assert.equal((await x.tp('/reopen', { taskId: c.task, teamIds: ['t1'], mode: 'makeup' })).status, 200);
    let v = await x.view();
    assert.equal(v.drivers.teams.t1.current, cur, '補做不會取代正在計時的關卡的目前題目');
    assert.deepEqual(v.drivers.teams.t1.makeup, [c.task], '老師畫面列出補做題目');
    const mk = await x.driverOf(c.task);
    assert.ok(mk.D, '補做題目已指派 Driver');
    assert.notEqual(mk.uid, curDriver, '有兩名隊員時，補做由另一名隊員負責，兩題可以同時進行');

    // 學生畫面：補做題目顯示為「補做」，並列出補做的 Driver
    const st = await x.state(mk.D);
    const t = st.levelDetails.find((l) => l.level === 1).tasks.find((k) => k.id === c.task);
    assert.equal(t.state, 'reopened');
    assert.equal(t.reopen.mode, 'makeup');
    assert.equal(st.driver.taskId, cur);
    assert.deepEqual(st.driver.makeup.map((m) => [m.taskId, m.level, m.driver.isMe]), [[c.task, 1, true]]);

    // 非 Driver 不能修改或提交補做
    const inputs = c.ep === 'E3' ? x.fx.correctInputs(c.task) : x.fx.correctInputs(c.task);
    const bad = await x.put(mk.N, sheet, inputs);
    assert.ok(bad.rejected.length && bad.rejected.every((r) => r.code === 'NOT_DRIVER'), JSON.stringify(bad.rejected.slice(0, 2)));
    assert.equal((await x.submit(mk.N, c.task)).body.code, 'NOT_DRIVER');

    // 第 2 關的 Driver 同時可以作答第 2 關（不會被補做阻擋）
    const l2 = await x.driverOf(cur);
    const l2sub = await x.submit(l2.D, cur);
    assert.equal(l2sub.status, 200, JSON.stringify(l2sub.body));
    assert.notEqual(l2sub.body.code, 'NOT_CURRENT_TASK');

    // 補做的 Driver 作答並提交：計基礎分
    const ok = await x.put(mk.D, sheet, inputs);
    assert.equal(ok.rejected.length, 0, JSON.stringify(ok.rejected.slice(0, 2)));
    const r = await x.submit(mk.D, c.task);
    assert.equal(r.body.status, 'VERIFIED', JSON.stringify(r.body.errors || r.body));
    v = await x.view();
    const scoreAfter = v.scores.find((s) => s.teamId === 't1');
    assert.ok(scoreAfter.levels[1].base > scoreBefore.levels[1].base, '補做計基礎分');
    assert.equal(scoreAfter.levels[1].speed, scoreBefore.levels[1].speed, '補做不計速度獎勵');
    assert.deepEqual(v.drivers.teams.t1.makeup, [], '完成後補做不再列出');
    assert.equal(v.drivers.teams.t1.current, cur, '第 2 關的目前題目不變');
  });
}

test('補做：老師可以為補做題目重新指派 Driver；伺服器重新啟動後補做 Driver 保留', async () => {
  const x = await setup('4XR');
  await x.tp('/levels/1/start');
  await x.tp('/levels/1/end');
  await x.tp('/levels/2/start');
  await x.tp('/reopen', { taskId: 'L1-T1', teamIds: ['t1'], mode: 'makeup' });
  const before1 = await x.driverOf('L1-T1');
  const other = (await x.state(before1.N)).me.id;
  assert.equal((await x.tp('/drivers', { teamId: 't1', taskId: 'L1-T1', userId: other })).status, 200);
  const after1 = await x.driverOf('L1-T1');
  assert.equal(after1.uid, other, '老師可以指派補做的 Driver');
  assert.match((await x.view()).drivers.teams.t1.current, /L2-T1$/, '第 2 關的目前題目不受影響');
  await store.flush();
  store.load();
  assert.equal((await x.driverOf('L1-T1')).uid, other, '重新載入後保留');
  assert.deepEqual((await x.view()).drivers.teams.t1.makeup, ['L1-T1']);
});

test('補做：沒有其他開放題目時（例如兩關之間），補做成為目前題目', async () => {
  const x = await setup('4XB');
  await x.tp('/levels/1/start');
  await x.tp('/levels/1/end');
  assert.equal((await x.view()).drivers.teams.t1.current, null);
  await x.tp('/reopen', { taskId: 'L1-T3', teamIds: ['t1'], mode: 'makeup' });
  const v = await x.view();
  assert.equal(v.drivers.teams.t1.current, 'L1-T3');
  assert.deepEqual(v.drivers.teams.t1.makeup, [], '已是目前題目，不重複列出');
  const { D } = await x.driverOf('L1-T3');
  assert.equal((await x.put(D, 'L1_Fare', fx.E1.correctInputs('L1-T3'))).rejected.length, 0);
  assert.equal((await x.submit(D, 'L1-T3')).body.status, 'VERIFIED');
  assert.equal((await x.view()).drivers.teams.t1.current, null);
});

test('補做：老師未完成就結束補做，第 2 關照常進行；結束後不能再提交補做', async () => {
  const x = await setup('4XC');
  await x.tp('/levels/1/start');
  await x.tp('/levels/1/end');
  await x.tp('/levels/2/start');
  const r = (await x.tp('/reopen', { taskId: 'L1-T1', teamIds: ['t1'], mode: 'makeup' })).body;
  const { D } = await x.driverOf('L1-T1');
  await x.tp(`/reopen/${r.id}/close`);
  const v = await x.view();
  assert.deepEqual(v.drivers.teams.t1.makeup, []);
  assert.match(v.drivers.teams.t1.current, /L2-T1$/);
  assert.equal((await x.submit(D, 'L1-T1')).status, 409);
  const t = (await x.state(D)).levelDetails[0].tasks.find((k) => k.id === 'L1-T1');
  assert.notEqual(t.state, 'reopened');
});

test('練習重開一題仍在作答的題目：正式作答狀態不變（不會變成「已重開」），Driver 仍可在正式工作表提交', async () => {
  const x = await setup('4XP');
  await x.tp('/levels/1/start');
  const cur = (await x.view()).drivers.teams.t1.current;
  assert.equal(cur, 'L1-T1');
  assert.equal((await x.tp('/reopen', { taskId: 'L1-T1', teamIds: ['t1'], mode: 'practice' })).status, 200);
  const { D, N } = await x.driverOf('L1-T1');
  const st = await x.state(D);
  const t = st.levelDetails[0].tasks.find((k) => k.id === 'L1-T1');
  assert.equal(t.state, 'active', '學生畫面仍顯示開放作答（提交按鈕可用）');
  assert.equal(st.practice.length, 1, '同時有練習');
  const sheet = (await D('GET', '/sheet/L1_Fare')).body;
  assert.equal(sheet.tasks.find((k) => k.id === 'L1-T1').state, 'active', '正式工作表的題目狀態不變');
  // 正式作答：只有 Driver；練習：任何隊員
  assert.equal((await x.put(D, 'L1_Fare', fx.E1.correctInputs('L1-T1'))).rejected.length, 0);
  assert.equal((await x.submit(D, 'L1-T1')).body.status, 'VERIFIED');
  const pr = (await x.state(N)).practice[0];
  const ps = (await N('GET', `/practice/${pr.compId}/${pr.reopenId}/sheet`)).body;
  const w = (await N('POST', `/practice/${pr.compId}/${pr.reopenId}/ops`, { ops: [{ a: 'D2', i: '=B2*C2*$H$1', base: ps.cells.D2?.v ?? 0 }] })).body;
  assert.equal(w.rejected.length, 0, '練習不受 Driver 限制');
  assert.equal((await x.view()).taskStates.t1['L1-T1'], 'reopened', '老師畫面仍顯示該隊有重開');
});

test('補做給所有隊伍：已全對的隊伍顯示「已完成」，不會出現停用的補做卡', async () => {
  const x = await setup('4XA');
  await x.tp('/levels/1/start');
  const { D } = await x.driverOf('L1-T1');
  await x.put(D, 'L1_Fare', fx.E1.correctInputs('L1-T1'));
  assert.equal((await x.submit(D, 'L1-T1')).body.status, 'VERIFIED');
  await x.tp('/levels/1/end');
  await x.tp('/levels/2/start');
  assert.equal((await x.tp('/reopen', { taskId: 'L1-T1', teamIds: 'all', mode: 'makeup' })).status, 200);
  const done = (await x.state(D)).levelDetails[0].tasks.find((k) => k.id === 'L1-T1');
  assert.equal(done.state, 'completed', '已全對的隊伍不需要補做');
  assert.deepEqual((await x.state(D)).driver.makeup, []);
  const t2 = (await x.state(x.S[2])).levelDetails[0].tasks.find((k) => k.id === 'L1-T1');
  assert.equal(t2.state, 'reopened', '未完成的隊伍可以補做');
  const solo = (await x.state(x.S[2])).driver;
  assert.match(solo.taskId, /^L2-/, '只有一名隊員的隊伍：目前題目仍是第 2 關');
  assert.deepEqual(solo.makeup.map((m) => [m.taskId, m.driver.isMe]), [['L1-T1', true]], '補做亦由該名隊員負責');
});
