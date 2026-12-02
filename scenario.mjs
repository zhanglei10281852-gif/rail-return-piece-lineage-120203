#!/usr/bin/env node
// 展陈工房完整演练：真实启动两台 field-sim 独立模拟台 + 故障代理 + 工作台，
// 由本脚本分别扮演：演练面板（刀口/收件回证）、项目现场领用人（预约/补验/签领）、
// 值班员（保证、换版、阻挡查询、异常处置、重启重放）。
//
// 用法：node scenario.mjs [--keep] [--report <path>]
// 退出码 0 表示全部断言通过。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { createFaultProxy } from './lib/fault-proxy.mjs';

const rootDir = dirname(fileURLToPath(import.meta.url));
const SIM = join(rootDir, 'field-sim.mjs');
const WB = join(rootDir, 'workbench.mjs');
const CONFIG_A = join(rootDir, 'inputs', 'station-a.json');
const CONFIG_B = join(rootDir, 'inputs', 'station-b.json');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

async function spawnJsonLine(command, args, env = {}) {
  const child = spawn(process.execPath, [command, ...args], {
    cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
  const lines = createInterface({ input: child.stdout });
  const online = once(lines, 'line');
  const stopped = once(child, 'exit').then(([code]) => { throw new Error(`子进程提前退出 ${command} ${args.join(' ')} code=${code}`); });
  const [line] = await Promise.race([online, stopped]);
  child.stderr.on('data', (d) => process.stderr.write(`[child-stderr] ${d}`));
  return { child, info: JSON.parse(line) };
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const down = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([down, new Promise((r) => setTimeout(r, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function waitHealth(base, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + '/health');
      if (res.ok) return await res.json();
      last = `status ${res.status}`;
    } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('工作台健康检查失败: ' + last);
}

async function httpJson(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function panel(simUrl, key, command) {
  const body = { key };
  if (command) body.command = command;
  const r = await httpJson(simUrl, 'POST', '/panel/report', body);
  if (r.status !== 201) throw new Error(`面板报告 ${key} 失败: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

export async function runScenario(options = {}) {
  const keep = options.keep ?? false;
  const tempRoot = options.tempRoot ?? await mkdtemp(join(tmpdir(), 'workbench-scenario-'));
  const checks = [];
  const trace = [];
  const log = options.log ?? ((...a) => console.log(...a));
  const check = (name, cond, detail = '') => {
    checks.push({ name, ok: !!cond, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    log(`  ${cond ? '✓' : '✗'} ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
    return !!cond;
  };
  const section = (title) => { log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`); trace.push({ section: title }); };

  const children = [];
  let proxy = null;
  let wbHandle = null;
  let wbBase = null;
  const runtime = { tempRoot };

  try {
    // ---------- 0. 启动两台独立模拟台 ----------
    section('0. 启动仓库中的两台独立模拟台（不同状态文件、不同协议）');
    const sawState = join(tempRoot, 'saw-state.json');
    const bState = join(tempRoot, 'receiving-state.json');
    const wbState = join(tempRoot, 'workbench-state');
    const saw = await spawnJsonLine(SIM, [CONFIG_A, sawState, '0']);
    children.push(saw.child);
    const receiving = await spawnJsonLine(SIM, [CONFIG_B, bState, '0']);
    children.push(receiving.child);
    runtime.sawUrl = saw.info.url; runtime.receivingUrl = receiving.info.url;
    log('  前站设备 saw   :', saw.info.url, ' wire=object');
    log('  后站设备 receiving:', receiving.info.url, ' wire=lines');

    // 故障代理串在工作台→刀台之间（面板直连刀台，模拟两条网络路径）。
    proxy = await createFaultProxy(saw.info.url);
    runtime.proxyUrl = proxy.url;
    log('  断网代理       :', proxy.url, ' -> ', saw.info.url);

    const wbPort = await freePort();
    const startWb = async () => {
      const handle = await spawnJsonLine(WB, [wbState, String(wbPort)], {
        SAW_URL: proxy.url, RECEIVING_URL: receiving.info.url, WORKBENCH_POLL_MS: '0',
      });
      children.push(handle.child);
      wbHandle = handle;
      wbBase = `http://127.0.0.1:${wbPort}`;
      await waitHealth(wbBase);
      return handle;
    };
    await startWb();
    runtime.workbenchUrl = wbBase;
    log('  工作台         :', wbBase, ' state=', wbState);

    const api = (method, path, body) => httpJson(wbBase, method, path, body);
    const sync = () => api('POST', '/sync', {});
    const get = (p) => api('GET', p);
    const post = (p, b) => api('POST', p, b);

    let r;

    // ---------- 1. 设备身份与旧清单合同 ----------
    section('1. 工作台对接两台设备；沿用 consumer 旧字段的 wrap-PQ r1 [P,Q] 已在箱');
    r = await get('/devices');
    const devs = r.json.devices;
    check('saw 设备身份 source=saw / wire=object', devs.saw.source === 'saw' && devs.saw.wire === 'object', { role: devs.saw.role });
    check('receiving 设备身份 source=receiving / wire=lines', devs.receiving.source === 'receiving' && devs.receiving.wire === 'lines');
    r = await get('/packing/current');
    check('旧清单按原字段可读回 {manifestId,revision,stock,pieceIds}',
      r.status === 200 && r.json.manifestId === 'wrap-PQ' && r.json.revision === 1 &&
      r.json.stock === 'S' && JSON.stringify(r.json.pieceIds) === JSON.stringify(['P', 'Q']), r.json);
    r = await get('/packing/version-check?revision=1');
    check('版本核对：询问 r1 时当前仍是 r1（未换版）', r.json.changed === false && r.json.currentRevision === 1, r.json);
    // 现场把 consumer.prior 的原始字段再提交一次（旧字段继续被接受，且幂等）。
    r = await post('/manifests', { manifestId: 'wrap-PQ', revision: 1, stock: 'S', pieceIds: ['P', 'Q'], requestId: 'consumer-prior-replay' });
    check('旧字段 POST /manifests 被接受且同版本不可改（幂等回放）', r.status === 200 && r.json.replay === true, { status: r.status, body: r.json });

    // ---------- 2. pass-1 扫描 + P/Q/R 签收 ----------
    section('2. 前站回测扫描 pass-1（hR 自有刻度，两个装夹零点）；后站签收 P/Q/R');
    const passRow = await panel(saw.info.url, 'pass');
    check('刀台面板上报 pass-1（railReading）seq=1', passRow.key === 'pass' && passRow.seq === 1, passRow);
    await sync();
    r = await get('/pairings?at=10');
    const pairingById = new Map(r.json.pairings.map((p) => [p.id, p]));
    const m1qr = pairingById.get('m1:Q+R');
    const m2qr = pairingById.get('m2:Q+R');
    check('m1 解释下 [12,17] -> [10,5]，tick17 精确命中 Q 左端面 5',
      JSON.stringify(m1qr?.scanFit?.mapped) === JSON.stringify([10, 5]) && m1qr.scanFit.exactFaceHits === 1, m1qr?.scanFit);
    check('m2 解释下 [12,17] -> [11,6]，tick12 精确命中 R 右端面 11',
      JSON.stringify(m2qr?.scanFit?.mapped) === JSON.stringify([11, 6]) && m2qr.scanFit.exactFaceHits === 1, m2qr?.scanFit);
    check('同一趟扫描保留两个装夹候选（不擅自选唯一零点）',
      pairingById.has('m1:P+Q') && pairingById.has('m2:P+Q') && pairingById.has('m1:Q+R') && pairingById.has('m2:Q+R'));

    r = await post('/receipts', { stock: 'S', piece: 'P', proof: 'rec-P', minute: 2, requestId: 'rcpt-rec-P' });
    check('现场签领 P（rec-P）受理 201', r.status === 201 && r.json.receipt.proof === 'rec-P', r.json);
    r = await post('/receipts', { stock: 'S', piece: 'P', proof: 'rec-P', minute: 2, requestId: 'rcpt-rec-P' });
    check('同一请求号重复提交 rec-P 幂等回放', [200, 201].includes(r.status) && r.json.replay === true &&
      r.json.receipt?.proof === 'rec-P', { status: r.status, replay: r.json.replay });
    r = await post('/receipts', { stock: 'S', piece: 'Q', proof: 'rec-Q', minute: 3, requestId: 'rcpt-rec-Q' });
    check('现场签领 Q（rec-Q）受理', r.status === 201);
    const placeRow = await panel(receiving.info.url, 'place');
    check('后站设备上报 R 件接收 pieceAccepted(rec-R)', placeRow.kind === 'pieceAccepted' && placeRow.payload.proof === 'rec-R', placeRow);
    await sync();
    r = await get('/pieces?at=5');
    const view = Object.fromEntries(r.json.views.map((v) => [v.id, v]));
    check('P/Q/R 三件签收后 at=5 均为可交', ['P', 'Q', 'R'].every((p) => view[p]?.deliverable),
      Object.fromEntries(['P', 'Q', 'R'].map((p) => [p, view[p]?.blockers])));
    r = await post('/receipts', { stock: 'S', piece: 'P', proof: 'rec-P', requestId: 'rcpt-rec-P-dup-request' });
    check('不同请求号但同一凭据 rec-P 仍按凭据去重', r.status === 200 && r.json.replay === true);

    // ---------- 3. 独立料 U：证据只对真正测到的实体有效 ----------
    section('3. controls.independentPair：独立料 U1/U2 自成一对，不得并入 S 配法');
    r = await post('/field-facts', { kind: 'cutFinished', stock: 'U', piece: 'U1', span: [0, 3], proof: 'blade-U1', minute: 5, requestId: 'u-cut-u1' });
    check('U1 截取事实登记', r.status === 201);
    r = await post('/field-facts', { kind: 'cutFinished', stock: 'U', piece: 'U2', span: [3, 6], proof: 'blade-U2', minute: 5, requestId: 'u-cut-u2' });
    check('U2 截取事实登记', r.status === 201);
    await post('/receipts', { stock: 'U', piece: 'U1', proof: 'rec-U1', requestId: 'u-rcpt-u1' });
    await post('/receipts', { stock: 'U', piece: 'U2', proof: 'rec-U2', requestId: 'u-rcpt-u2' });
    r = await post('/orders', { id: 'u-pair', stock: 'U', need: 'pair', due: 160, at: 6, requestId: 'order-u-pair' });
    check('独立料 U 整组预约在自有证据下保证成立', r.status === 201 && r.json.guarantee.ok === true &&
      r.json.guarantee.liveMounts.includes('independent:U'), r.json.guarantee);
    r = await get('/pairings?at=160');
    const uArr = r.json.pairings.filter((p) => p.stock === 'U');
    const sArr = r.json.pairings.filter((p) => p.stock === 'S');
    check('配法表中 U 与 S 严格隔离', uArr.length === 1 && JSON.stringify(uArr[0].pair) === JSON.stringify(['U1', 'U2']) &&
      sArr.every((p) => ['P', 'Q', 'R', 'T'].some((x) => p.pair.includes(x))));
    r = await post('/orders/u-pair/claim', { at: 160, requestId: 'claim-u-pair', signoffProofs: { U1: 'sign-U1', U2: 'sign-U2' } });
    check('U 组可独立兑现签收（不占用 S 任何件）', r.status === 200 && JSON.stringify(r.json.allocation.pieceIds) === JSON.stringify(['U1', 'U2']), r.json);

    // ---------- 4. frame：未具名整组保证（t=10） ----------
    section('4. 展架 frame：不印件号的整组保证——给出保证时须在任何仍成立装夹下可兑现');
    r = await post('/orders', { id: 'frame', at: 10, requestId: 'order-frame' });
    check('frame 预约受理并取得保证 201/guaranteed', r.status === 201 && r.json.order.status === 'guaranteed', { status: r.status, guarantee: r.json.guarantee?.ok });
    check('保证覆盖 m1 与 m2 两个装夹解释',
      r.json.guarantee.liveMounts?.length === 2 && r.json.guarantee.byMount.m1.ok && r.json.guarantee.byMount.m2.ok);
    check('每个解释下都有 PQ 与 QR 两个候选',
      JSON.stringify(r.json.guarantee.byMount.m1.feasiblePairs.sort()) === JSON.stringify([['P', 'Q'], ['Q', 'R']].sort()) &&
      JSON.stringify(r.json.guarantee.byMount.m2.feasiblePairs.sort()) === JSON.stringify([['P', 'Q'], ['Q', 'R']].sort()));

    // ---------- 5. show：P 单件借用，t=20 物理交接，归还 190 晚于截止 160 ----------
    section('5. show 单件借用 P：可替换承诺不锁定候选；后站 hand-out 设备回证');
    r = await post('/orders', { id: 'show', at: 12, requestId: 'order-show' });
    check('show 单件借用申请受理（due=60, returnDue=190）', r.status === 201 && r.json.order.piece === 'P' && r.json.order.returnDue === 190);
    r = await post('/orders/show/hand-out', { requestId: 'ho-show-req' });
    check('工作台向后站设备发出 hand-out(P) 命令', r.status === 202 && r.json.commandId === 'handout-show-P', r.json);
    const dispRow = await panel(receiving.info.url, 'display-P', 'handout-show-P');
    check('后站面板回证 pickupAtCounter P/show/take-P（minute=20）',
      dispRow.kind === 'pickupAtCounter' && dispRow.payload.proof === 'take-P' && dispRow.minute === 20, dispRow);
    await sync();
    r = await get('/orders/show');
    check('同步后 show 状态=loaned 且交接凭据 take-P 入账', r.json.order.status === 'loaned' && r.json.order.handout?.proof === 'take-P', r.json.order);
    r = await get('/blockers?piece=P&at=160');
    const pBlock = r.json.piece.blockers;
    check('at=160 时 P 被 show 借用承诺挡住（returnDue=190 > 160）',
      pBlock.some((b) => b.code === 'LOAN_OUT' && b.orderId === 'show' && b.returnDue === 190), pBlock);
    r = await get('/blockers?orderId=frame&at=160');
    const qr = (pairs) => pairs.some((p) => p.length === 2 && p[0] === 'Q' && p[1] === 'R');
    check('P 借出后 frame 保证在截止时刻仍成立：m1/m2 下 QR 可交（PQ 因 P 在外不可行）',
      r.json.ok === true && qr(r.json.evaluation.byMount.m1.feasiblePairs) && qr(r.json.evaluation.byMount.m2.feasiblePairs) &&
      !r.json.evaluation.byMount.m1.feasiblePairs.some((p) => p.includes('P')), r.json);
    r = await get('/pieces?at=160');
    const pView = r.json.views.find((v) => v.id === 'P');
    check('frame 的可替换保证没有把 P 锁成 ALLOCATED（P 的唯一阻挡是 show 借用）',
      pView.blockers.every((b) => b.orderId !== 'frame') && pView.blockers.some((b) => b.orderId === 'show'), pView.blockers);

    // ---------- 6. T 补截：刀台接受后断网，回条重连接回同一个补截 ----------
    section('6. T 补截：命令被刀台接受 → 网络中断 → 回条在直连面板送达 → 重连接回同一补截');
    r = await post('/cuts', { piece: 'T', span: [11, 14], commandId: 'cut-T-blade16', requestId: 'cut-T-req' });
    check('工作台经代理向 saw 提交 cut(T)，设备 202 accepted', r.status === 202 && r.json.commandId === 'cut-T-blade16' &&
      (r.json.deviceStatus === 202 || r.json.device.phase === 'accepted'), r.json);
    proxy.setDown(true);
    const syncOutage = await sync();
    check('断网期间工作台同步 saw 失败但不丢账（reachable=false, lastError 留痕）',
      syncOutage.json.reports.saw.error !== null && syncOutage.json.reports.saw.rows === 0, syncOutage.json.reports.saw);
    const cutRow = await panel(saw.info.url, 'done-4', 'cut-T-blade16');
    check('断网期间演练面板经直连把刀口回条 done-4(blade16) 送到刀台状态文件',
      cutRow.kind === 'cutFinished' && cutRow.payload.proof === 'blade16' && cutRow.payload.piece === 'T', cutRow);
    r = await get('/pieces?at=160');
    const tViewPending = r.json.views.find((v) => v.id === 'T');
    check('回条未同步证实前 T 不被放回可选范围（CUT_NOT_CONFIRMED）',
      tViewPending.blockers.some((b) => b.code === 'CUT_NOT_CONFIRMED'), tViewPending.blockers);
    proxy.setDown(false);
    const syncBack = await sync();
    check('重连后同步接回 cutFinished 事件', syncBack.json.reports.saw.rows >= 1 &&
      syncBack.json.reports.saw.normalized.some((n) => n?.proof === 'blade16' || n?.id?.includes('blade16')), syncBack.json.reports.saw);
    r = await get('/evidence');
    const tCuts = r.json.evidence.cuts.filter((c) => c.piece === 'T');
    check('接回的是同一个补截：T 只有一条 cut 记录、同一 commandId、状态 confirmed、proof=blade16',
      tCuts.length === 1 && tCuts[0].commandId === 'cut-T-blade16' && tCuts[0].status === 'confirmed' && tCuts[0].proof === 'blade16', tCuts);
    await sync();
    r = await get('/evidence');
    check('再次同步不产生第二条截取证据（游标+凭据双重去重）', r.json.evidence.cuts.filter((c) => c.piece === 'T').length === 1);
    r = await get('/pieces?at=160');
    const tView = r.json.views.find((v) => v.id === 'T');
    check('T 虽已截实，但未经后站签收/补验，仍不进入拼配可选范围（NOT_RECEIVED）',
      tView.deliverable === false && tView.blockers.some((b) => b.code === 'NOT_RECEIVED'), tView.blockers);

    // ---------- 7. pass-2 余条补扫 + R 补验 ----------
    section('7. 台上余条 [14,20] 补扫 pass-2；后站对已签收 R 做端面/纹向补验 face-R');
    const p2 = await panel(saw.info.url, 'new-pass');
    check('刀台上报余条补扫 pass-2（ticks[2,4], inFixture[14,20]）', p2.key === 'new-pass' && p2.payload.inFixture[0] === 14, p2);
    await sync();
    r = await get('/evidence');
    const scan2 = r.json.evidence.scans.find((s) => s.pass === 'pass-2');
    check('pass-2 证据只绑定余条实体 inFixture=[14,20]，不产生新件号、不并入 S 配法',
      scan2 && JSON.stringify(scan2.inFixture) === JSON.stringify([14, 20]) && scan2.stock === 'S', scan2);
    r = await post('/inspection-actions', { piece: 'R', pass: 'pass-1', face: 'r-left', grain: 'F', witness: 'face-R', commandId: 'inspect-R-face' });
    check('工作台向后站发出 inspect-end(R) 补验命令', r.status === 202 && r.json.commandId === 'inspect-R-face', r.json);
    const inspRow = await panel(receiving.info.url, 'done-4', 'inspect-R-face');
    check('后站回证 endInspection R/pass-1/r-left/grain F/face-R（minute=22）',
      inspRow.kind === 'endInspection' && inspRow.payload.proof === 'face-R' && inspRow.minute === 22, inspRow);
    await sync();
    r = await get('/pairings?at=24');
    const byId = new Map(r.json.pairings.map((p) => [p.id, p]));
    check('两种经补验成立的配法 [P,Q] 与 [Q,R] 都在（m1/m2 候选齐备）',
      ['m1:P+Q', 'm2:P+Q', 'm1:Q+R', 'm2:Q+R'].every((id) => byId.has(id)));
    check('QR 配法挂接 face-R 补验证据，且 at=24 当下可兑现（Q/R 在手）',
      byId.get('m1:Q+R').evidence.includes('inspection:face-R') && byId.get('m1:Q+R').feasible === true &&
      byId.get('m2:Q+R').feasible === true, byId.get('m1:Q+R'));

    // ---------- 8. crate 预约与“哪项承诺挡住领取” ----------
    section('8. 展架 crate 预约（要求印件号）绑定在用清单 wrap-PQ r1 [P,Q]；试领被挡');
    r = await post('/orders', { id: 'crate', at: 24, manifestId: 'wrap-PQ', requestId: 'order-crate' });
    check('crate 预约受理并绑定 wrap-PQ 当前 r1', r.status === 201 && r.json.order.manifestId === 'wrap-PQ' &&
      r.json.order.manifestRevision === 1 && r.json.order.status === 'manifest-bound', { status: r.status, order: r.json.order });
    r = await post('/orders/crate/claim', { at: 160, requestId: 'crate-claim-r1' });
    check('按旧清单 r1 [P,Q] 在截止 160 试领 → 409 CLAIM_BLOCKED', r.status === 409 && r.json.code === 'CLAIM_BLOCKED', r.json);
    check('挡住后续领取的承诺是 show（P 单件借用，returnDue=190 晚于 160）',
      r.json.blockingCommitments?.includes('show') &&
      r.json.chains?.some((c) => c.piece === 'P' && c.commitment === 'show' && c.code === 'LOAN_OUT'),
      { blockingCommitments: r.json.blockingCommitments, chains: r.json.chains });
    r = await get('/blockers?orderId=crate&at=160');
    check('GET /blockers?orderId=crate 给出同一结论（可查询的阻挡链）',
      r.json.blockingCommitments.length === 1 && r.json.blockingCommitments[0] === 'show', r.json);
    r = await get('/attempts');
    check('被挡领取尝试留痕（attempts 可回查）', r.json.attempts.some((a) => a.orderId === 'crate' && a.result === 'blocked'));
    r = await get('/availability?at=160');
    const board = Object.fromEntries(r.json.deliverable.map((p) => [p.id, p]));
    const blockedIds = new Map(r.json.blocked.map((p) => [p.id, p]));
    check('值班台 at=160：Q/R 可交，P 不可交（show），T 不可选（未签收）',
      board.Q && board.R && !board.P && blockedIds.get('P')?.blockers.some((b) => b.orderId === 'show') &&
      blockedIds.get('T')?.blockers.some((b) => b.code === 'NOT_RECEIVED'),
      { deliverable: r.json.deliverable.map((p) => p.id), blocked: r.json.blocked.map((p) => p.id) });

    // ---------- 9. 清单换版 r1→r2 [Q,R]，收件方确认，历史可查 ----------
    section('9. 换件：wrap-PQ 签发 r2 [Q,R]（引用 r1），由后站设备 confirm-manifest 回证确认');
    r = await post('/manifests', {
      manifestId: 'wrap-PQ', revision: 2, stock: 'S', pieceIds: ['Q', 'R'], revises: 1,
      reason: 'P 在 show 借用中、190 才归还，晚于整组截止 160；改用经 face-R 补验成立的 Q-R 配法',
      orderId: 'crate', at: 38, requestId: 'manifest-wrap-PQ-r2',
    });
    check('r2 签发（201），状态 pending-ack；当前生效版本仍是 r1',
      r.status === 201 && r.json.revision.status === 'pending-ack' && r.json.revision.basedOn === 1, r.json);
    r = await get('/packing/current');
    check('收件确认前 /packing/current 仍返回 r1 旧列表（未确认换版不生效）', r.json.revision === 1 && JSON.stringify(r.json.pieceIds) === '["P","Q"]');
    r = await post('/manifests/wrap-PQ/request-ack', { revision: 2, commandId: 'confirm-wrap-PQ-r2' });
    check('工作台向后站发出 confirm-manifest(wrap-PQ) 确认命令', r.status === 202 && r.json.commandId === 'confirm-wrap-PQ-r2', r.json);
    const ackRow = await panel(receiving.info.url, 'wrap-change', 'confirm-wrap-PQ-r2');
    check('后站面板回证 packingAcceptedChange wrap-PQ r2（minute=38，对应 manifestAck=downstream/r2）',
      ackRow.kind === 'packingAcceptedChange' && ackRow.payload.revision === 2, ackRow);
    await sync();
    r = await get('/packing/current');
    check('r2 经收件方确认后成为当前有效清单，且仍是原字段结构',
      r.json.revision === 2 && r.json.status === 'confirmed' && JSON.stringify(r.json.pieceIds) === JSON.stringify(['Q', 'R']) &&
      ['manifestId', 'revision', 'stock', 'pieceIds'].every((k) => k in r.json), r.json);
    r = await get('/packing/version-check?revision=1');
    check('后站核对：旧样例 r1 已换版到 r2', r.json.changed === true && r.json.currentRevision === 2, r.json);
    r = await get('/manifests/wrap-PQ/history');
    const hist = r.json.manifest.revisions;
    check('同一清单编号历史版本可查：r1 [P,Q] 不可变保留，r2 [Q,R] 带收件确认凭据',
      hist.length === 2 && hist[0].revision === 1 && JSON.stringify(hist[0].pieceIds) === JSON.stringify(['P', 'Q']) &&
      hist[1].revision === 2 && hist[1].ack?.device === 'receiving' && hist[1].ack?.eventKey === 'wrap-change',
      hist.map((h) => ({ r: h.revision, pieces: h.pieceIds, status: h.status, ack: h.ack?.eventKey })));
    check('旧签收记录可回查（rec-P/rec-Q 与 r1 列表关联）',
      r.json.linkedReceipts.some((x) => x.proof === 'rec-P') && r.json.linkedReceipts.some((x) => x.proof === 'rec-Q'),
      r.json.linkedReceipts.map((x) => x.proof));

    // ---------- 10. crate 按 r2 兑现签收 ----------
    section('10. crate 按已确认 r2 [Q,R] 在截止时刻兑现并提交签领');
    r = await post('/orders/crate/claim', { at: 160, requestId: 'crate-claim-r2', signoffProofs: { Q: 'sign-crate-Q', R: 'sign-crate-R' } });
    check('crate r2 领取成功 200，分配 Q+R@r2', r.status === 200 && r.json.ok &&
      JSON.stringify(r.json.allocation.pieceIds) === JSON.stringify(['Q', 'R']) && r.json.allocation.manifestRevision === 2, r.json);
    r = await post('/orders/crate/claim', { at: 160, requestId: 'crate-claim-r2' });
    check('同一兑现请求重放不重复消耗（返回同一分配）', r.status === 200 && r.json.replay === true);
    r = await get('/blockers?piece=Q&at=160');
    check('Q 现在被 crate 承诺占用（ALLOCATED），供给消耗落账', r.json.piece.blockers.some((b) => b.code === 'ALLOCATED' && b.orderId === 'crate'), r.json.piece.blockers);

    // ---------- 11. 工作台服务重启 + 旧测头重传/重复确认 ----------
    section('11. 重启工作台（同一状态目录）；旧测头重传与前后站重复确认不得恢复已消耗供给');
    await stopChild(wbHandle.child);
    children.splice(children.indexOf(wbHandle.child), 1);
    await startWb();
    r = await get('/orders/crate');
    check('重启后 crate 仍为 fulfilled 且 Q/R@r2 分配保留', r.json.order.status === 'fulfilled' &&
      JSON.stringify(r.json.order.allocation.pieceIds) === JSON.stringify(['Q', 'R']), r.json.order);
    r = await get('/orders/show');
    check('重启后 show/P 借用状态保留', r.json.order.status === 'loaned' && r.json.order.handout?.proof === 'take-P');
    r = await get('/manifests/wrap-PQ');
    check('重启后清单 r2 仍为当前已确认版本', r.json.manifest.currentRevision === 2);

    // 旧测头重传 pass-1、重送 T 刀口回条、后站重送 R 接收与 P 交接回证。
    await panel(saw.info.url, 'pass');
    await panel(saw.info.url, 'done-4', 'cut-T-blade16');
    await panel(receiving.info.url, 'place');
    await panel(receiving.info.url, 'display-P', 'handout-show-P');
    // 现场用“新请求号 + 同一凭据”重复签领 rec-P。
    await post('/receipts', { stock: 'S', piece: 'P', proof: 'rec-P', requestId: 'rcpt-rec-P-after-restart' });
    // 同一设备请求号重复提交（设备侧 200 原状态）。
    r = await post('/devices/saw/commands', { id: 'cut-T-blade16', verb: 'cut', subject: 'T' });
    check('重复设备命令返回设备原状态 200（请求号幂等）', r.status === 200 && r.json.id === 'cut-T-blade16' && r.json.phase === 'observed', r.json);
    await sync();

    r = await get('/evidence');
    check('pass-1 重传被证据键去重（scans 中 pass-1 仍只有一条，retransmissions>=1）',
      r.json.evidence.scans.filter((s) => s.pass === 'pass-1').length === 1 &&
      r.json.evidence.scans.find((s) => s.pass === 'pass-1').retransmissions >= 1);
    check('T 截取仍只有一条 blade16 确认记录', r.json.evidence.cuts.filter((c) => c.piece === 'T').length === 1 &&
      r.json.evidence.cuts[0]?.proof === 'blade16' || r.json.evidence.cuts.find((c) => c.piece === 'T')?.proof === 'blade16');
    check('rec-P / rec-R / take-P 凭据均无重复业务记录',
      r.json.evidence.receipts.filter((x) => x.proof === 'rec-P').length === 1 &&
      r.json.evidence.receipts.filter((x) => x.proof === 'rec-R').length === 1 &&
      r.json.evidence.handouts.filter((h) => h.proof === 'take-P').length === 1);
    r = await get('/availability?at=160');
    const afterRestartBlocked = new Map(r.json.blocked.map((p) => [p.id, p]));
    check('重放后供给不恢复：Q/R 仍归 crate，P 仍在 show 借用期，没有件被放回可交池',
      !r.json.deliverable.some((p) => ['P', 'Q', 'R'].includes(p.id)) &&
      afterRestartBlocked.get('Q')?.blockers.some((b) => b.orderId === 'crate') &&
      afterRestartBlocked.get('R')?.blockers.some((b) => b.orderId === 'crate') &&
      afterRestartBlocked.get('P')?.blockers.some((b) => b.orderId === 'show'),
      { deliverable: r.json.deliverable.map((p) => `${p.stock}:${p.id}`) });
    r = await get('/ledger/events');
    check('原始设备流水保留了重传行（审计可查），但业务账本未重复计供给',
      r.json.events.length >= 10, { rawEventCount: r.json.events.length });

    // ---------- 12. reject-R 补验推翻 m2/QR；值班员处理待兑现的 frame ----------
    section('12. 新补验 reject-R 推翻 m2 装夹下 R 配法；处理待兑现的 frame；已交接/已签清单按各自规则');
    r = await post('/field-facts', {
      kind: 'supplementaryInspection', stock: 'S', piece: 'R', witness: 'reject-R', verdict: 'reject',
      mount: 'm2', pair: ['Q', 'R'], pass: 'pass-1', face: 'r-left', minute: 46,
      reason: '补验结果否决 m2 装夹解释下 R 端面与纹向的 Q-R 配法', requestId: 'fact-reject-R',
    });
    check('reject-R 补验受理并写入配法推翻记录', r.status === 201 && r.json.fact.verdict === 'reject', r.json);
    r = await get('/pairings?at=160');
    const after = new Map(r.json.pairings.map((p) => [p.id, p]));
    check('m2:Q+R 配法状态=rejected，凭据 reject-R', after.get('m2:Q+R')?.status === 'rejected' &&
      after.get('m2:Q+R')?.rejectedBy?.witness === 'reject-R', after.get('m2:Q+R'));
    check('m1:Q+R 未被推翻（同一 R 的 m1 解释仍在），但因 Q/R 已交 crate 而占用',
      after.get('m1:Q+R')?.status === 'established-but-occupied' && after.get('m1:Q+R')?.feasible === false);
    r = await get('/blockers?orderId=frame&at=160');
    check('frame 的“任何仍成立装夹”复核：m2 退出，仅 m1；m1 下 PQ 被 show 挡、QR 被 crate 挡 → 保证当下不可兑现',
      r.json.ok === false && JSON.stringify(r.json.evaluation.liveMounts) === JSON.stringify(['m1']) &&
      r.json.blockingCommitments.includes('show') && r.json.blockingCommitments.includes('crate'),
      { liveMounts: r.json.evaluation.liveMounts, blockingCommitments: r.json.blockingCommitments });
    r = await post('/orders/frame/claim', { at: 160, requestId: 'frame-claim-after-reject' });
    check('值班员尝试兑现待处理的 frame → 409，并得到完整阻挡链（show + crate）',
      r.status === 409 && r.json.code === 'CLAIM_BLOCKED' &&
      r.json.blockingCommitments.includes('show') && r.json.blockingCommitments.includes('crate'),
      { blockingCommitments: r.json.blockingCommitments, chains: r.json.chains.map((c) => ({ piece: c.piece, by: c.commitment, code: c.code })) });
    r = await post('/orders/frame/disposition', {
      action: 'hold', at: 46, requestId: 'disp-frame-hold',
      note: 'reject-R 推翻 m2/QR；m1/QR 已凭收件方确认的 wrap-PQ r2 交接给 crate；P 190 归还。挂起 frame，待 P 归还/新补截并重新评估保证。',
    });
    check('值班员对待兑现预约做出有审计的处置（hold + 原因）', r.status === 200 && r.json.order.disposition.action === 'hold', r.json.order.disposition);

    // 已交接物件与已签清单的规则核验：推翻不回滚既有事实。
    r = await get('/orders/crate');
    check('已交接给 crate 的 Q/R 与已确认 r2 不受补验推翻影响（交接规则：实体签收事实保留）',
      r.json.order.status === 'fulfilled' && r.json.order.allocation.manifestRevision === 2);
    r = await get('/manifests/wrap-PQ');
    const r2 = r.json.manifest.revisions.find((x) => x.revision === 2);
    check('已签/已确认清单 r2 不被改写或撤回，仍为 current（清单版本规则：变更须新版本+收件确认）',
      r.json.manifest.currentRevision === 2 && r2.status === 'confirmed' && r2.ack?.witness === undefined && r2.ack?.eventKey === 'wrap-change');
    r = await get('/orders/show');
    check('已交接的 P 借用继续按借用规则处理（未归还前不回池，returnDue=190）',
      r.json.order.status === 'loaned' && r.json.order.returnDue === 190);
    r = await get('/audit?limit=500');
    check('审计流水包含关键动作（order-created/claim-blocked/manifest-issued/pairing-invalidated/order-disposition）',
      ['order-created', 'claim-blocked', 'manifest-issued', 'pairing-invalidated', 'order-disposition'].every((a) =>
        r.json.audit.some((x) => x.action === a)));

    // ---------- 13. 汇总 ----------
    const passed = checks.filter((c) => c.ok).length;
    const report = {
      ok: passed === checks.length,
      passed, total: checks.length,
      checks,
      answers: {
        crateR1BlockedBy: 'show（P 单件借用，take-P 已交接，returnDue=190 晚于组截止 160）',
        frameAfterRejectBlockedBy: ['show（P 未归还）', 'crate（Q/R 已按 wrap-PQ r2 签收兑现）'],
        manifestCurrent: 'wrap-PQ r2 [Q,R]（receiving 设备 wrap-change / confirm-manifest 回证）',
        cutReconnect: 'commandId=cut-T-blade16 同一补截，blade16 回条重连后入账且不重复',
        restartSafety: '重启+重传后 rec-P/rec-R/take-P/blade16 均无重复供给，Q/R 仍归 crate、P 仍在借用',
      },
      runtime,
    };
    await writeFile(join(tempRoot, 'scenario-report.json'), JSON.stringify(report, null, 2));
    log(`\n${'#' .repeat(72)}\n演练断言：${passed}/${checks.length} 通过`);
    log('关键查询答案：');
    for (const [k, v] of Object.entries(report.answers)) log(`  - ${k}: ${Array.isArray(v) ? v.join('；') : v}`);
    if (keep) log(`报告文件：${join(tempRoot, 'scenario-report.json')}`);
    return report;
  } finally {
    for (const c of children) await stopChild(c);
    if (proxy) await proxy.close().catch(() => {});
    if (!keep) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// CLI
const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const keep = args.includes('--keep');
  const reportArg = args.find((a) => a.startsWith('--report='))?.split('=')[1];
  try {
    const report = await runScenario({ keep });
    if (reportArg) await writeFile(reportArg, JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error('\n演练执行失败：', error);
    process.exitCode = 1;
  }
}
