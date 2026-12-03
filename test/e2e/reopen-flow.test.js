// 端到端（瀏覽器）測試：Random Driver 開啟（課堂預設）時，老師以介面重開題目。
// 練習：兩名隊員都可以在練習分頁作答及提交；練習重開仍在作答的題目時，Driver 的正式提交按鈕仍然可用。
// 補做：下一關進行中時開放補做 → 下一關照常作答；補做由另一名隊員擔任 Driver，在 Driver 欄按「前往」→ 作答 → 提交。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SHOTS = process.env.E2E_SHOTS || path.join(os.tmpdir(), 'taiyau-e2e-shots');
let chromium;
try { ({ chromium } = require('playwright')); } catch { /* 沒有 Playwright 時略過 */ }

test('重開題目（練習及補做）：老師介面、學生作答及提交、下一關不受影響', { skip: !chromium && '未安裝 Playwright', timeout: 180000 }, async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyau-e2e-reopen-'));
  process.env.ALLOW_DEMO_LOGIN = 'true';
  process.env.DEMO_TEACHER_PIN = '2468';
  const { startServer } = await import('../../server/index.js');
  const { correctInputs } = await import('../../server/episode1/fixtures.js');
  const srv = startServer(0);
  await new Promise((r) => srv.on('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const errors = [];
  const newPage = async (name) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|fonts\.googleapis/.test(m.text())) errors.push(`${name}: ${m.text()}`); });
    p.on('dialog', (d) => d.accept());
    return p;
  };
  const api = (pg, method, url, body) => pg.evaluate(async ([m, u, b]) => {
    const r = await fetch(`/api${u}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body]);
  const settled = (S) => S.waitForFunction(() => window.__tyEditor.pending.size === 0 && !window.__tyEditor.sending);
  const verified = async (S, level, taskId) => {
    for (let i = 0; i < 50; i++) {
      const t = (await api(S, 'GET', '/student/state')).body.levelDetails.find((l) => l.level === level).tasks.find((x) => x.id === taskId);
      if (t.latest?.status === 'VERIFIED') return;
      await S.waitForTimeout(200);
    }
    throw new Error(`${taskId} 未核實`);
  };
  const typeInto = async (S, a, text) => { await S.click(`.se-table td[data-a="${a}"]`); await S.keyboard.type(text); await S.keyboard.press('Enter'); await settled(S); };
  try {
    const T = await newPage('teacher');
    await T.goto(base);
    await T.fill('#demo-pin', '2468');
    await T.click('#demo-teacher button');
    await T.waitForURL('**/teacher');
    const id = (await api(T, 'POST', '/teacher/competitions', { teamCount: 4, teamSelection: 'teacher' })).body.id;
    for (const p of ['/generate', '/approve', '/lobby']) assert.equal((await api(T, 'POST', `/teacher/competitions/${id}${p}`, {})).status, 200);
    const { joinCode } = (await api(T, 'GET', `/teacher/competitions/${id}`)).body;
    const join = async (name) => {
      const S = await newPage(name);
      await S.goto(base);
      await S.fill('#demo-name', name);
      await S.click('#demo-student button');
      await S.waitForURL('**/student');
      await S.fill('.joincode', joinCode);
      await S.click('.joinbox button.primary.big:has-text("加入")');
      await S.waitForSelector('text=請等候老師把你分到隊伍');
      return S;
    };
    const A = await join('Amy');
    const B = await join('Ben');
    for (const w of (await api(T, 'GET', `/teacher/competitions/${id}`)).body.waiting) await api(T, 'POST', `/teacher/competitions/${id}/assign`, { userId: w.id, teamId: 't1' });
    await api(T, 'POST', `/teacher/competitions/${id}/start-episode`);
    await api(T, 'POST', `/teacher/competitions/${id}/levels/1/start`);
    await T.reload();
    for (const S of [A, B]) await S.waitForSelector('#driverbar:not([hidden])');
    await A.waitForFunction(() => /Driver/.test(document.getElementById('driverbar').textContent));
    const D = /你是 L1-T1 的 Driver/.test(await A.textContent('#driverbar')) ? A : B;
    assert.match(await D.textContent('#driverbar'), /你是 L1-T1 的 Driver/, 'Driver 欄顯示關卡及題號');

    // ---- 練習重開 L1-T1（該隊仍在作答）：Driver 的正式提交按鈕仍然可用
    await T.click('button:has-text("G. 題目及工作表")');
    await T.click('button:has-text("重開 L1-T1")');
    await T.click('#dlg button.primary:has-text("確認重開")');
    await T.waitForSelector('text=練習（不計分）');
    await D.waitForSelector('.se-tab:has-text("練習 L1-T1")');
    await D.waitForSelector('#task-L1-T1');
    assert.equal(await D.locator('#task-L1-T1 button:has-text("檢查／提交")').isDisabled(), false, '練習重開不會停用正式作答的提交');
    // 兩名隊員都可以在練習分頁作答及提交
    for (const S of [A, B]) {
      await S.click('.se-tab:has-text("練習 L1-T1")');
      await S.waitForSelector('button:has-text("練習提交")');
      await typeInto(S, 'D3', '=B3*C3*$H$1');
      assert.equal(await S.evaluate(() => window.__tyEditor.inputOf('D3')), '=B3*C3*$H$1');
      assert.equal(await S.locator('button:has-text("練習提交")').isDisabled(), false);
      await S.click('.se-tab:has-text("L1 ")');
    }
    // Driver 在正式工作表完成 L1-T1
    const sh = (await api(D, 'GET', '/sheet/L1_Fare')).body;
    await api(D, 'POST', '/sheet/L1_Fare/ops', { ops: Object.entries(correctInputs('L1-T1')).map(([a, i]) => ({ a, i, base: sh.cells[a]?.v ?? 0 })) });
    await D.click('#task-L1-T1 button:has-text("檢查／提交")');
    await verified(D, 1, 'L1-T1');
    // 老師結束練習：練習分頁消失，學生回到正式工作表
    await T.click('.row:has-text("練習（不計分）") button:has-text("結束")');
    for (const S of [A, B]) {
      await S.waitForFunction(() => ![...document.querySelectorAll('.se-tab')].some((t) => t.textContent.includes('練習')));
      assert.equal(await S.evaluate(() => window.__tyEditor.cur?.layer), 'main');
    }

    // ---- 第 1 關結束、第 2 關進行中：老師為 L1-T3 開放補做
    await api(T, 'POST', `/teacher/competitions/${id}/levels/1/end`);
    await api(T, 'POST', `/teacher/competitions/${id}/levels/2/start`);
    await T.waitForSelector('text=第 2 關 繁忙時間（進行中）', { state: 'attached' });
    await T.selectOption('label:has-text("關卡") select', '1');
    await T.selectOption('label:has-text("題目") select', 'L1-T3');
    await T.click('button:has-text("重開 L1-T3")');
    await T.selectOption('#dlg label:has-text("模式") select', 'makeup');
    await T.click('#dlg button.primary:has-text("確認重開")');
    await T.waitForSelector('text=補做（計分）');
    for (const S of [A, B]) await S.waitForSelector('.driver-makeup:has-text("補做 L1-T3")');
    const st = (await api(A, 'GET', '/student/state')).body;
    assert.match(st.driver.taskId, /^L2-/, '補做不會取代正在計時的第 2 關');
    const M = st.driver.makeup[0].driver.isMe ? A : B;
    const O = M === A ? B : A;
    const L2D = st.driver.driver.isMe ? A : B;
    assert.notEqual(M, L2D, '補做由另一名隊員擔任 Driver');
    // 補做的 Driver：按「前往」→ 第 1 關的題目，提交按鈕可用；另一名隊員停用
    for (const S of [M, O]) {
      await S.click('.driver-makeup button:has-text("前往 L1-T3")');
      await S.waitForSelector('#task-L1-T3');
    }
    assert.equal(await M.locator('#task-L1-T3 button:has-text("檢查／提交")').isDisabled(), false, '補做的 Driver 可以提交');
    assert.equal(await O.locator('#task-L1-T3 button:has-text("檢查／提交")').isDisabled(), true, '其他隊員不能提交補做');
    await O.waitForSelector('#task-L1-T3 .notice.info:has-text("只有 Driver")');
    fs.mkdirSync(SHOTS, { recursive: true });
    await M.screenshot({ path: path.join(SHOTS, 'makeup-driver.png') });
    // 第 2 關的 Driver 同時在第 2 關輸入
    await L2D.click('.se-tab:has-text("L2 ")');
    await L2D.waitForSelector('.se-table td[data-a="D2"]');
    await typeInto(L2D, 'D2', '=B2+C2');
    assert.equal(await L2D.evaluate(() => window.__tyEditor.inputOf('D2')), '=B2+C2', '補做期間第 2 關照常作答');
    // 補做的 Driver 在工作表輸入並提交
    const ref = Object.entries(correctInputs('L1-T3'));
    await typeInto(M, ref[0][0], ref[0][1]);
    assert.equal(await M.evaluate((a) => window.__tyEditor.inputOf(a), ref[0][0]), ref[0][1]);
    await M.click('#task-L1-T3 button:has-text("檢查／提交")');
    await verified(M, 1, 'L1-T3');
    for (const S of [A, B]) await S.waitForFunction(() => !document.querySelector('.driver-makeup'));
    // 老師 H 頁：補做期間另列一行（此時已完成，只餘目前題目）
    await T.click('button:has-text("H. Driver 及對話")');
    await T.waitForSelector('td.mono:has-text("L2-T1")');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    srv.stop();
  }
});
