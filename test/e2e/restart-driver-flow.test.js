// 端到端（瀏覽器）測試：課堂中伺服器重新啟動（Render 重新部署／當機），三人一隊，Random Driver 開啟。
// 1. 較長中斷 → 關卡自動暫停：Driver 在中斷期間輸入的公式保留（不會無聲丟失），老師按「繼續」後自動儲存；
//    中斷期間按下的提交在「繼續」後自動完成，學生不需要再按。
// 2. 短暫中斷 → 自動繼續：未儲存的輸入自動補送；提交自動重試並核實。
// 每次重新啟動後：Driver 不變、按鈕狀態正確（不需要重新整理），輪換繼續。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { /* 沒有 Playwright 時略過 */ }
const ROOT = path.resolve(import.meta.dirname, '../..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyau-e2e-restart-'));

function startServer(port, autoResumeMs) {
  const env = { ...process.env, PORT: String(port), ALLOW_DEMO_LOGIN: 'true', DEMO_TEACHER_PIN: '2468', SESSION_SECRET: 'e2e-restart-secret', SECURE_COOKIES: 'false', NODE_TEST_CONTEXT: '', DATA_DIR, AUTO_RESUME_MS: String(autoResumeMs) };
  delete env.DATABASE_URL;
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`伺服器未能啟動：${out}`)), 20000);
    child.stdout.on('data', () => { if (out.includes('伺服器：')) { clearTimeout(t); resolve(); } });
  });
  return { child, ready, out: () => out };
}

test('伺服器重新啟動（暫停及自動繼續）：輸入不會丟失、提交自動完成、Driver 及輪換保留', { skip: !chromium && '未安裝 Playwright', timeout: 240000 }, async () => {
  const { correctInputs } = await import('../../server/episode1/fixtures.js');
  const port = 46000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  let s = startServer(port, 120000);
  await s.ready;
  const browser = await chromium.launch();
  const errors = [];
  const newPage = async (name) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    p.on('dialog', (d) => d.accept());
    return p;
  };
  const api = (pg, method, url, body) => pg.evaluate(async ([m, u, b]) => {
    const r = await fetch(`/api${u}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, url, body]);
  const settled = (P, timeout = 15000) => P.waitForFunction(() => window.__tyEditor.pending.size === 0 && !window.__tyEditor.sending, null, { timeout });
  const kill = async () => { s.child.kill('SIGKILL'); await new Promise((r) => s.child.once('exit', r)); };
  try {
    const T = await newPage('teacher');
    await T.goto(base);
    await T.fill('#demo-pin', '2468');
    await T.click('#demo-teacher button');
    await T.waitForURL('**/teacher');
    const id = (await api(T, 'POST', '/teacher/competitions', { teamCount: 4, teamSelection: 'teacher' })).body.id;
    for (const p of ['/generate', '/approve', '/lobby']) await api(T, 'POST', `/teacher/competitions/${id}${p}`, {});
    const { joinCode } = (await api(T, 'GET', `/teacher/competitions/${id}`)).body;
    const S = [];
    for (const name of ['Amy', 'Ben', 'Cat']) {
      const P = await newPage(name);
      await P.goto(base);
      await P.fill('#demo-name', name);
      await P.click('#demo-student button');
      await P.waitForURL('**/student');
      await P.fill('.joincode', joinCode);
      await P.click('.joinbox button.primary.big:has-text("加入")');
      await P.waitForSelector('text=請等候老師把你分到隊伍');
      S.push(P);
    }
    for (const w of (await api(T, 'GET', `/teacher/competitions/${id}`)).body.waiting) await api(T, 'POST', `/teacher/competitions/${id}/assign`, { userId: w.id, teamId: 't1' });
    await api(T, 'POST', `/teacher/competitions/${id}/start-episode`);
    await api(T, 'POST', `/teacher/competitions/${id}/levels/1/start`);
    await T.click('button:has-text("D. 即時控制")');
    for (const P of S) await P.waitForSelector('#driverbar:not([hidden])');
    const driverPage = async (taskId) => {
      for (let i = 0; i < 60; i++) {
        for (const P of S) if (new RegExp(`你是 ${taskId} 的 Driver`).test(await P.textContent('#driverbar'))) return P;
        await S[0].waitForTimeout(250);
      }
      throw new Error(`沒有頁面顯示 ${taskId} 的 Driver`);
    };
    const buttons = async (taskId, D) => {
      for (let i = 0; i < 40; i++) {
        const st = [];
        for (const P of S) {
          const b = P.locator(`#task-${taskId} button:has-text("檢查／提交")`);
          st.push((await b.count()) && !(await b.isDisabled()));
        }
        if (st.every((x, k) => x === (S[k] === D))) return;
        await D.waitForTimeout(250);
      }
      throw new Error(`${taskId}：只有 Driver 的提交按鈕應可用`);
    };
    const fillRest = async (P, taskId) => {
      const sh = (await api(P, 'GET', '/sheet/L1_Fare')).body;
      const ops = Object.entries(correctInputs(taskId)).map(([a, i]) => ({ a, i, base: sh.cells[a]?.v ?? 0 }));
      assert.equal((await api(P, 'POST', '/sheet/L1_Fare/ops', { ops })).body.rejected.length, 0);
    };

    // ---- 1. 較長中斷：關卡自動暫停
    const D1 = await driverPage('L1-T1');
    await buttons('L1-T1', D1);
    await D1.click('.se-table td[data-a="D3"]');
    await kill();
    await D1.keyboard.type('=B3*C3*$H$1');
    await D1.keyboard.press('Enter');
    await D1.waitForFunction(() => window.__tyEditor.pending.size === 1);
    s = startServer(port, 1); // 中斷超過自動繼續的時限
    await s.ready;
    for (const P of [...S, T]) await P.waitForFunction(() => /已連線|即時連線/.test(document.getElementById('conn')?.textContent || ''), null, { timeout: 30000 });
    assert.equal((await api(D1, 'GET', '/student/state')).body.paused, true, '較長中斷後自動暫停');
    await D1.waitForSelector('.toast:has-text("輸入已保留")', { timeout: 10000 });
    assert.equal(await D1.evaluate(() => window.__tyEditor.inputOf('D3')), '=B3*C3*$H$1', '畫面仍顯示學生的輸入');
    assert.notEqual((await api(D1, 'GET', '/sheet/L1_Fare')).body.cells.D3?.i, '=B3*C3*$H$1', '暫停期間未寫入');
    await T.locator('button:has-text("繼續")').first().click();
    await settled(D1);
    assert.equal((await api(D1, 'GET', '/sheet/L1_Fare')).body.cells.D3?.i, '=B3*C3*$H$1', '繼續後自動儲存');
    await fillRest(D1, 'L1-T1');
    await D1.click('#task-L1-T1 button:has-text("檢查／提交")');
    await D1.waitForSelector('.toast:has-text("L1-T1 已核實")', { timeout: 20000 });

    // ---- 2. 提交途中伺服器重新啟動，回來時關卡已暫停：老師按「繼續」後自動提交
    const D2 = await driverPage('L1-T2');
    assert.notEqual(D2, D1, '輪換：下一題由另一名隊員擔任');
    await buttons('L1-T2', D2);
    await fillRest(D2, 'L1-T2');
    await kill();
    await D2.click('#task-L1-T2 button:has-text("檢查／提交")');
    await D2.waitForTimeout(1500);
    s = startServer(port, 1);
    await s.ready;
    await D2.waitForSelector('.toast:has-text("老師按「繼續」後會自動提交")', { timeout: 40000 });
    await T.waitForFunction(() => /即時連線/.test(document.getElementById('conn')?.textContent || ''), null, { timeout: 30000 });
    await T.locator('button:has-text("繼續")').first().click();
    await D2.waitForSelector('.toast:has-text("L1-T2 已核實")', { timeout: 30000 });

    // ---- 3. 提交途中伺服器重新啟動（短暫中斷，自動繼續）：自動重試並核實
    const D3 = await driverPage('L1-T3');
    assert.ok(D3 !== D2 && D3 !== D1, '三人輪流，每人一題');
    await buttons('L1-T3', D3);
    await fillRest(D3, 'L1-T3');
    await kill();
    await D3.click('#task-L1-T3 button:has-text("檢查／提交")');
    await D3.waitForTimeout(1500);
    s = startServer(port, 120000);
    await s.ready;
    await D3.waitForSelector('.toast:has-text("L1-T3 已核實")', { timeout: 60000 });
    assert.equal((await api(D3, 'GET', '/student/state')).body.paused, false, '短暫中斷自動繼續');
    // 重新整理後 Driver 保留
    const v = (await api(T, 'GET', `/teacher/competitions/${id}`)).body;
    assert.equal(v.scores.find((x) => x.teamId === 't1').levels[1].completed, true, '第 1 關三題全部計分');
    await D3.reload();
    await D3.waitForSelector('#driverbar:not([hidden])');
    assert.match(await D3.textContent('#driverbar'), /Driver/);
    assert.deepEqual(errors, []);
    assert.ok(!/ReferenceError|計時器「/.test(s.out()), s.out());
  } finally {
    await browser.close();
    s.child.kill('SIGKILL');
  }
});
