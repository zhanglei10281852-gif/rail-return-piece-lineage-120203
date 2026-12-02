import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createWorkbench } from './lib/server.mjs';
import { createFaultProxy } from './lib/fault-proxy.mjs';
import { loadCaseData } from './lib/case-data.mjs';
import { buildPairings, decodeScan, evaluateOrder } from './lib/domain.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const sim = join(root, 'field-sim.mjs');
const cfgA = join(root, 'inputs', 'station-a.json');
const cfgB = join(root, 'inputs', 'station-b.json');
const caseData = await loadCaseData();

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

async function startSim(config, stateFile) {
  const child = spawn(process.execPath, [sim, config, stateFile, '0'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line');
  return { child, url: JSON.parse(line).url };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  const down = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([down, new Promise((r) => setTimeout(r, 2000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function startWb(stateDir, opts = {}, port = 0) {
  const wb = await createWorkbench({ stateDir, pollIntervalMs: 0, ...opts });
  const actual = await wb.listen(port);
  return { wb, base: `http://127.0.0.1:${actual}` };
}

async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function panel(simUrl, key, command) {
  const body = { key };
  if (command) body.command = command;
  const r = await api(simUrl, 'POST', '/panel/report', body);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

// ---------- 纯领域规则 ----------

function demoState(overrides = {}) {
  return {
    clock: 160,
    pieces: {
      'S:P': { stock: 'S', id: 'P', span: [2, 5], known: true, origin: 'downstream' },
      'S:Q': { stock: 'S', id: 'Q', span: [5, 8], known: true, origin: 'downstream' },
      'S:R': { stock: 'S', id: 'R', span: [8, 11], known: true, origin: 'downstream' },
      'S:T': { stock: 'S', id: 'T', span: [11, 14], known: true, origin: 'upstream' },
    },
    evidence: {
      scans: [{ id: 'scan:pass-1', pass: 'pass-1', stock: 'S', head: 'hR', ticks: [12, 17], mountCandidates: ['m1', 'm2'] }],
      cuts: [],
      receipts: [
        { proof: 'rec-P', stock: 'S', piece: 'P' },
        { proof: 'rec-Q', stock: 'S', piece: 'Q' },
        { proof: 'rec-R', stock: 'S', piece: 'R' },
      ],
      inspections: [{ witness: 'face-R', stock: 'S', piece: 'R', pass: 'pass-1', verdict: 'verified' }],
      handouts: [],
    },
    orders: {},
    manifests: {},
    pairValidity: [],
    mountStatus: {},
    independentPairs: {},
    ...overrides,
  };
}

test('几何解码：R 行程在两个装夹解释下给出不同坐标命中', () => {
  const scan = { pass: 'pass-1', head: 'hR', ticks: [12, 17], mountCandidates: ['m1', 'm2'] };
  const decoded = decodeScan(scan, caseData);
  const byMount = Object.fromEntries(decoded.map((d) => [d.mount, d]));
  assert.deepEqual(byMount.m1.mapped, [10, 5]);
  assert.deepEqual(byMount.m2.mapped, [11, 6]);
  assert.equal(byMount.m1.faceChecks[1].exact, true); // 5 = Q 左端面
  assert.equal(byMount.m2.faceChecks[0].exact, true); // 11 = R 右端面
});

test('保证规则：P 借出过期后，未具名保证在 m1/m2 下仍可由 QR 兑现；m2 被推翻后只剩 m1', () => {
  const state = demoState({
    orders: {
      show: { id: 'show', stock: 'S', need: 'single', piece: 'P', due: 60, returnDue: 190, status: 'loaned',
        handout: { proof: 'take-P', minute: 20 } },
    },
    evidence: {
      ...demoState().evidence,
      handouts: [{ proof: 'take-P', stock: 'S', piece: 'P', orderId: 'show', minute: 20 }],
    },
  });
  const frame = { id: 'frame', stock: 'S', need: 'pair', due: 160 };
  let ev = evaluateOrder(frame, state, caseData, 160);
  assert.equal(ev.ok, true);
  assert.deepEqual(ev.liveMounts.sort(), ['m1', 'm2']);
  assert.deepEqual(ev.byMount.m1.feasiblePairs, [['Q', 'R']]);

  // reject-R 推翻 m2/QR 解释。
  state.mountStatus.m2 = 'rejected';
  state.pairValidity.push({ mount: 'm2', pair: ['Q', 'R'], witness: 'reject-R' });
  ev = evaluateOrder(frame, state, caseData, 160);
  assert.deepEqual(ev.liveMounts, ['m1']);
  assert.equal(ev.byMount.m1.ok, true);
  const m2qr = buildPairings(state, caseData, 160).find((p) => p.id === 'm2:Q+R');
  assert.equal(m2qr.status, 'rejected');
  assert.equal(m2qr.rejectedBy.witness, 'reject-R');
});

test('供给单调：QR 被 crate 分配后，frame 在唯一存活解释下被 crate+show 挡住', () => {
  const state = demoState({
    orders: {
      show: { id: 'show', stock: 'S', need: 'single', piece: 'P', due: 60, returnDue: 190, status: 'loaned',
        handout: { proof: 'take-P', minute: 20 } },
      crate: { id: 'crate', stock: 'S', need: 'pair', manifestRequired: true, status: 'fulfilled',
        allocation: { pieceIds: ['Q', 'R'], pieceKeys: ['S:Q', 'S:R'], manifestRevision: 2 } },
    },
    evidence: {
      ...demoState().evidence,
      handouts: [{ proof: 'take-P', stock: 'S', piece: 'P', orderId: 'show', minute: 20 }],
    },
    mountStatus: { m2: 'rejected' },
    pairValidity: [{ mount: 'm2', pair: ['Q', 'R'], witness: 'reject-R' }],
  });
  const ev = evaluateOrder({ id: 'frame', stock: 'S', need: 'pair', due: 160 }, state, caseData, 160);
  assert.equal(ev.ok, false);
  const commitments = new Set(ev.blockers.flatMap((b) => b.blockers ?? [b]).map((b) => b.orderId).filter(Boolean));
  assert.ok(commitments.has('show'));
  assert.ok(commitments.has('crate'));
});

// ---------- HTTP + 真实模拟台集成 ----------

test('工作台双设备对接：预约/保证/阻挡/换版/签收/重启幂等全链路', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-integration-'));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });
  const [saw, receiving] = await Promise.all([
    startSim(cfgA, join(temp, 'a.json')), startSim(cfgB, join(temp, 'b.json')),
  ]);
  t.after(() => Promise.all([stop(saw.child), stop(receiving.child)]));

  const port = await freePort();
  const { wb, base } = await startWb(join(temp, 'wb'), { sawUrl: saw.url, receivingUrl: receiving.url }, port);
  t.after(() => wb.close());

  // 初始同步与设备身份。
  await api(base, 'POST', '/sync', {});
  let r = await api(base, 'GET', '/devices');
  assert.equal(r.json.devices.saw.wire, 'object');
  assert.equal(r.json.devices.receiving.wire, 'lines');

  // 证据到达。
  await panel(saw.url, 'pass');
  await panel(receiving.url, 'place');
  await api(base, 'POST', '/sync', {});
  await api(base, 'POST', '/receipts', { piece: 'P', proof: 'rec-P', requestId: 't-rec-P' });
  await api(base, 'POST', '/receipts', { piece: 'Q', proof: 'rec-Q', requestId: 't-rec-Q' });

  // frame 保证。
  r = await api(base, 'POST', '/orders', { id: 'frame', at: 10, requestId: 't-frame' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.order.status, 'guaranteed');
  assert.deepEqual(r.json.guarantee.liveMounts.sort(), ['m1', 'm2']);

  // show 借用 P 并取得设备交接回证。
  r = await api(base, 'POST', '/orders', { id: 'show', at: 12, requestId: 't-show' });
  assert.equal(r.status, 201);
  r = await api(base, 'POST', '/orders/show/hand-out', { requestId: 't-ho' });
  assert.equal(r.status, 202);
  await panel(receiving.url, 'display-P', 'handout-show-P');
  await api(base, 'POST', '/sync', {});
  r = await api(base, 'GET', '/orders/show');
  assert.equal(r.json.order.status, 'loaned');

  // crate 旧清单被 show 挡住。
  r = await api(base, 'POST', '/orders', { id: 'crate', manifestId: 'wrap-PQ', at: 24, requestId: 't-crate' });
  assert.equal(r.status, 201);
  r = await api(base, 'POST', '/orders/crate/claim', { at: 160, requestId: 't-crate-r1' });
  assert.equal(r.status, 409);
  assert.ok(r.json.blockingCommitments.includes('show'));

  // 换版 r2 + 收件设备确认 + 兑现。
  r = await api(base, 'POST', '/manifests', { manifestId: 'wrap-PQ', revision: 2, pieceIds: ['Q', 'R'], revises: 1, requestId: 't-mf-r2' });
  assert.equal(r.status, 201);
  r = await api(base, 'POST', '/manifests/wrap-PQ/request-ack', { revision: 2, commandId: 't-ack-r2' });
  assert.equal(r.status, 202);
  await panel(receiving.url, 'wrap-change', 't-ack-r2');
  await api(base, 'POST', '/sync', {});
  r = await api(base, 'GET', '/packing/current');
  assert.equal(r.json.revision, 2);
  assert.deepEqual(r.json.pieceIds, ['Q', 'R']);
  r = await api(base, 'POST', '/orders/crate/claim', { at: 160, requestId: 't-crate-r2', signoffProofs: { Q: 't-sign-Q', R: 't-sign-R' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.allocation.pieceIds, ['Q', 'R']);

  // 重启工作台（同一端口、同一状态目录），重放旧回证与重复签领。
  await wb.close();
  const restarted = await startWb(join(temp, 'wb'), { sawUrl: saw.url, receivingUrl: receiving.url }, port);
  const wb2 = restarted.wb;
  t.after(() => wb2.close());
  r = await api(base, 'GET', '/orders/crate');
  assert.equal(r.json.order.status, 'fulfilled');
  assert.deepEqual(r.json.order.allocation.pieceIds, ['Q', 'R']);
  await panel(saw.url, 'pass'); // 旧测头重传
  await panel(receiving.url, 'place'); // 后站重复确认 R
  await api(base, 'POST', '/receipts', { piece: 'P', proof: 'rec-P', requestId: 't-rec-P-replay' });
  await api(base, 'POST', '/sync', {});
  r = await api(base, 'GET', '/evidence');
  assert.equal(r.json.evidence.receipts.filter((x) => x.proof === 'rec-P').length, 1);
  assert.equal(r.json.evidence.receipts.filter((x) => x.proof === 'rec-R').length, 1);
  assert.equal(r.json.evidence.scans.filter((s) => s.pass === 'pass-1').length, 1);
  r = await api(base, 'GET', '/availability?at=160');
  assert.ok(!r.json.deliverable.some((p) => ['P', 'Q', 'R'].includes(p.id)));
});

test('断网窗口内接受的补截回条，重连后接回同一命令且未证实件不入池', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-cut-'));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });
  const saw = await startSim(cfgA, join(temp, 'a.json'));
  t.after(() => stop(saw.child));
  const proxy = await createFaultProxy(saw.url);
  t.after(() => proxy.close());
  const { wb, base } = await startWb(join(temp, 'wb'), { sawUrl: proxy.url });
  t.after(() => wb.close());

  const r = await api(base, 'POST', '/cuts', { piece: 'T', span: [11, 14], commandId: 'cut-net-1', requestId: 'cut-req' });
  assert.equal(r.status, 202);
  proxy.setDown(true);
  const syncOut = await api(base, 'POST', '/sync', {});
  assert.ok(syncOut.json.reports.saw.error);
  await panel(saw.url, 'done-4', 'cut-net-1'); // 面板直连刀台送达回条
  let pieces = (await api(base, 'GET', '/pieces?at=160')).json.views;
  const tPending = pieces.find((v) => v.id === 'T');
  assert.ok(tPending.blockers.some((b) => b.code === 'CUT_NOT_CONFIRMED'));
  proxy.setDown(false);
  await api(base, 'POST', '/sync', {});
  const ev = (await api(base, 'GET', '/evidence')).json.evidence;
  const tCuts = ev.cuts.filter((c) => c.piece === 'T');
  assert.equal(tCuts.length, 1);
  assert.equal(tCuts[0].commandId, 'cut-net-1');
  assert.equal(tCuts[0].status, 'confirmed');
  assert.equal(tCuts[0].proof, 'blade16');
  pieces = (await api(base, 'GET', '/pieces?at=160')).json.views;
  const tView = pieces.find((v) => v.id === 'T');
  assert.equal(tView.deliverable, false); // 无后站签收/补验，仍不进可选范围
});

test('设备重启换 boot 后 409 游标重置，新代事件继续去重', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-boot-'));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });
  const saw = await startSim(cfgA, join(temp, 'a.json'));
  t.after(() => stop(saw.child));
  const { wb, base } = await startWb(join(temp, 'wb'), { sawUrl: saw.url });
  t.after(() => wb.close());

  await panel(saw.url, 'pass');
  await api(base, 'POST', '/sync', {});
  let dev = (await api(base, 'GET', '/devices')).json.devices.saw;
  assert.equal(dev.boot, 1);
  assert.equal(dev.cursorAfter, 1);

  const reboot = await api(saw.url, 'POST', '/panel/reboot', {});
  assert.equal(reboot.status, 200);
  const syncR = await api(base, 'POST', '/sync', {});
  assert.equal(syncR.json.reports.saw.rebooted, true);
  dev = (await api(base, 'GET', '/devices')).json.devices.saw;
  assert.equal(dev.boot, 2);
  assert.equal(dev.cursorBoot, 2);
  assert.equal(dev.cursorAfter, 0);

  await panel(saw.url, 'pass'); // 新 boot seq1 重发同一报告键
  await api(base, 'POST', '/sync', {});
  const ev = (await api(base, 'GET', '/evidence')).json.evidence;
  assert.equal(ev.scans.filter((s) => s.pass === 'pass-1').length, 1);
  assert.ok(ev.scans[0].retransmissions >= 1);
});

test('清单版本不可变；未确认的新版本不改变当前有效列表', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'wb-manifest-'));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });
  const { wb, base } = await startWb(join(temp, 'wb'), {});
  t.after(() => wb.close());

  let r = await api(base, 'POST', '/manifests', { manifestId: 'M', revision: 1, stock: 'S', pieceIds: ['P', 'Q'], requestId: 'm1' });
  assert.equal(r.status, 201);
  r = await api(base, 'POST', '/manifests', { manifestId: 'M', revision: 1, stock: 'S', pieceIds: ['Q', 'R'], requestId: 'm1-bad' });
  assert.equal(r.status, 409);
  r = await api(base, 'POST', '/manifests', { manifestId: 'M', revision: 2, stock: 'S', pieceIds: ['Q', 'R'], revises: 1, requestId: 'm2' });
  assert.equal(r.status, 201);
  assert.equal(r.json.revision.status, 'pending-ack');
  r = await api(base, 'GET', '/packing/current?manifestId=M');
  assert.equal(r.json.revision, 1);
  r = await api(base, 'GET', '/manifests/M/history');
  assert.equal(r.json.history.length, 2);
  assert.deepEqual(r.json.history[0].pieceIds, ['P', 'Q']);
});
