// 展陈工房工作台 HTTP 服务：对接两台独立模拟台，承载预约/保证/清单版本/签收/阻挡查询。
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Store, httpError } from './store.mjs';
import { DeviceClient, syncAll, syncDevice } from './device-client.mjs';
import { loadCaseData, loadConsumerData, defaultCaseFile, defaultConsumerFile } from './case-data.mjs';
import { availabilityBoard, blockingExplanation, buildPairings, evaluateOrder, pieceDelivery } from './domain.mjs';

const JSON_LIMIT = 64 * 1024;

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body, null, 2));
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > JSON_LIMIT) throw httpError(413, 'BODY_TOO_LARGE', '请求体超过上限');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('body must be object');
    return data;
  } catch (error) {
    throw httpError(400, 'BAD_JSON', '请求体不是合法 JSON 对象');
  }
}

function deriveRequestId(body, prefix) {
  if (body.requestId) return String(body.requestId);
  return prefix + createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 12);
}

export async function createWorkbench(options = {}) {
  const caseFile = options.caseFile ?? process.env.CASE_FILE ?? defaultCaseFile;
  const consumerFile = options.consumerFile ?? process.env.CONSUMER_FILE ?? defaultConsumerFile;
  const caseData = options.caseData ?? await loadCaseData(caseFile);
  const consumer = options.consumer ?? await loadConsumerData(consumerFile).catch(() => null);
  const stateDir = options.stateDir ?? process.env.WORKBENCH_STATE_DIR ?? '.runtime/workbench';
  const sawUrl = options.sawUrl ?? process.env.SAW_URL ?? null;
  const receivingUrl = options.receivingUrl ?? process.env.RECEIVING_URL ?? null;
  const pollIntervalMs = options.pollIntervalMs ?? Number(process.env.WORKBENCH_POLL_MS ?? 1000);

  const store = new Store(stateDir, caseData, consumer);
  await store.load();
  if (sawUrl) store.setDeviceUrl('saw', sawUrl);
  if (receivingUrl) store.setDeviceUrl('receiving', receivingUrl);

  const clients = {
    saw: sawUrl ? new DeviceClient('saw', sawUrl) : null,
    receiving: receivingUrl ? new DeviceClient('receiving', receivingUrl) : null,
  };

  async function syncNow(source = null) {
    if (source) {
      if (!clients[source]) throw httpError(400, 'DEVICE_NOT_CONFIGURED', `未配置设备 ${source} 的地址`);
      const report = await syncDevice(source, clients[source], store);
      await store.persist();
      return { [source]: report };
    }
    const active = Object.fromEntries(Object.entries(clients).filter(([, c]) => c));
    return syncAll(active, store);
  }

  const poller = pollIntervalMs > 0 ? setInterval(() => {
    syncNow().catch(() => {});
  }, pollIntervalMs) : null;
  poller?.unref?.();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const q = url.searchParams;
    try {
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(dashboardHtml());
        return;
      }
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { service: 'exhibition-workbench', ok: true, clock: store.state.clock,
          stateDir, devices: Object.fromEntries(Object.entries(store.state.devices).map(([k, d]) =>
            [k, { url: d.url, reachable: d.reachable, boot: d.boot, tail: d.tail, lastError: d.lastError }])) });
        return;
      }
      if (req.method === 'GET' && pathname === '/case') { sendJson(res, 200, { case: caseData, consumer }); return; }

      if (req.method === 'GET' && pathname === '/clock') { sendJson(res, 200, { clock: store.state.clock }); return; }
      if (req.method === 'POST' && pathname === '/clock') {
        const body = await readBody(req);
        if (!Number.isFinite(Number(body.minute))) throw httpError(400, 'CLOCK_INVALID', 'minute 必须是数字');
        const clock = await store.tx((s) => { store.setClock(Number(body.minute)); store.audit(s, 'clock-set', { minute: body.minute }); return s.clock; });
        sendJson(res, 200, { clock }); return;
      }

      if (req.method === 'POST' && pathname === '/sync') {
        const reports = await syncNow();
        sendJson(res, 200, { ok: true, reports }); return;
      }
      const syncOne = pathname.match(/^\/sync\/(saw|receiving)$/);
      if (req.method === 'POST' && syncOne) {
        sendJson(res, 200, { ok: true, reports: await syncNow(syncOne[1]) }); return;
      }

      if (req.method === 'GET' && pathname === '/devices') {
        sendJson(res, 200, { devices: Object.fromEntries(Object.entries(store.state.devices).map(([k, d]) => [k, {
          url: d.url, source: d.source, role: d.role, wire: d.wire, boot: d.boot, tail: d.tail,
          cursorBoot: d.cursorBoot, cursorAfter: d.cursorAfter, reachable: d.reachable,
          lastSyncAt: d.lastSyncAt, lastError: d.lastError,
          commands: Object.values(d.commands),
        }])) }); return;
      }

      if (req.method === 'GET' && pathname === '/ledger/events') {
        const source = q.get('source');
        const events = Object.entries(store.state.devices)
          .filter(([k]) => !source || k === source)
          .flatMap(([dev, d]) => d.rawEvents.map((e) => ({ device: dev, ...e })))
          .sort((a, b) => (a.ingestedAt < b.ingestedAt ? -1 : 1));
        sendJson(res, 200, { events }); return;
      }

      if (req.method === 'GET' && pathname === '/evidence') {
        sendJson(res, 200, { evidence: store.state.evidence, pairValidity: store.state.pairValidity, mountStatus: store.state.mountStatus }); return;
      }

      // ---------- 值班台总览 ----------
      if (req.method === 'GET' && pathname === '/availability') {
        const at = q.get('at') === null ? store.state.clock : Number(q.get('at'));
        const stock = q.get('stock');
        sendJson(res, 200, availabilityBoard(store.state, caseData, Number.isFinite(at) ? at : null, stock)); return;
      }
      if (req.method === 'GET' && pathname === '/pieces') {
        const at = q.get('at') === null ? store.state.clock : Number(q.get('at'));
        const views = Object.keys(store.state.pieces).map((key) =>
          pieceDelivery(key, store.state, Number.isFinite(at) ? at : null));
        sendJson(res, 200, { pieces: store.state.pieces, views }); return;
      }
      if (req.method === 'GET' && pathname === '/pairings') {
        const at = q.get('at') === null ? store.state.clock : Number(q.get('at'));
        sendJson(res, 200, { pairings: buildPairings(store.state, caseData, Number.isFinite(at) ? at : null) }); return;
      }
      if (req.method === 'GET' && pathname === '/blockers') {
        const at = q.get('at') === null ? store.state.clock : Number(q.get('at'));
        const atNum = Number.isFinite(at) ? at : null;
        const orderId = q.get('orderId');
        const piece = q.get('piece');
        if (orderId) {
          const order = store.state.orders[orderId];
          if (!order) throw httpError(404, 'ORDER_NOT_FOUND', `没有预约 ${orderId}`);
          sendJson(res, 200, blockingExplanation(order, store.state, caseData, atNum ?? order.due ?? null)); return;
        }
        if (piece) {
          const key = piece.includes(':') ? piece : `S:${piece}`;
          sendJson(res, 200, { piece: pieceDelivery(key, store.state, atNum) }); return;
        }
        sendJson(res, 200, availabilityBoard(store.state, caseData, atNum)); return;
      }
      if (req.method === 'GET' && pathname === '/attempts') { sendJson(res, 200, { attempts: store.state.attempts }); return; }
      if (req.method === 'GET' && pathname === '/audit') {
        const limit = Math.min(Number(q.get('limit') ?? 200), 2000);
        sendJson(res, 200, { audit: store.state.audit.slice(-limit).reverse() }); return;
      }

      // ---------- 预约 ----------
      if (req.method === 'GET' && pathname === '/orders') {
        sendJson(res, 200, { orders: Object.values(store.state.orders) }); return;
      }
      const orderGet = pathname.match(/^\/orders\/([^/]+)$/);
      if (req.method === 'GET' && orderGet) {
        const order = store.state.orders[orderGet[1]];
        if (!order) throw httpError(404, 'ORDER_NOT_FOUND', `没有预约 ${orderGet[1]}`);
        const at = q.get('at') === null ? (order.due ?? store.state.clock) : Number(q.get('at'));
        const evaluation = evaluateOrder(order, store.state, caseData, Number.isFinite(at) ? at : null);
        sendJson(res, 200, { order, evaluation }); return;
      }
      if (req.method === 'POST' && pathname === '/orders') {
        const body = await readBody(req);
        const requestId = deriveRequestId(body, 'order:');
        const result = await store.request(requestId, (s) => {
          const { order, replay } = store.createOrder(body, caseData);
          const at = body.evaluateAt ?? body.at ?? order.due ?? s.clock;
          const evaluation = evaluateOrder(order, s, caseData, at);
          store.saveGuarantee(order.id, evaluation, order.manifestRequired ? 'manifest-bound' : (evaluation.ok ? 'guaranteed' : 'cannot-guarantee'));
          // 具名清单单即使旧版本此刻被占用也允许建档（换版/领取闸门在 claim 处执行）；
          // 未具名保证单在给出保证时就必须在所有仍成立解释下可兑现，否则 409。
          const status = order.manifestRequired ? 201 : (evaluation.ok ? 201 : 409);
          return { status, body: { ok: evaluation.ok || order.manifestRequired, replay: !!replay, order: s.orders[order.id], guarantee: evaluation } };
        });
        sendJson(res, result.status, result.body); return;
      }

      const claimMatch = pathname.match(/^\/orders\/([^/]+)\/claim$/);
      if (req.method === 'POST' && claimMatch) {
        const orderId = claimMatch[1];
        const body = await readBody(req);
        const requestId = deriveRequestId(body, `claim:${orderId}:`);
        const result = await store.request(requestId, (s) => claimOrder(s, caseData, orderId, body, store));
        sendJson(res, result.status, result.body); return;
      }

      const handoutMatch = pathname.match(/^\/orders\/([^/]+)\/hand-out$/);
      if (req.method === 'POST' && handoutMatch) {
        const orderId = handoutMatch[1];
        const body = await readBody(req);
        const order = store.state.orders[orderId];
        if (!order) throw httpError(404, 'ORDER_NOT_FOUND', `没有预约 ${orderId}`);
        if (order.need !== 'single') throw httpError(422, 'NOT_SINGLE_LOAN', '只有单件借用单走交接动作');
        if (!clients.receiving) throw httpError(400, 'DEVICE_NOT_CONFIGURED', '未配置 receiving 设备');
        const commandId = body.commandId ?? `handout-${orderId}-${order.piece}`;
        const deviceResult = await clients.receiving.postCommand({ id: commandId, verb: 'hand-out', subject: order.piece });
        await store.tx((s) => {
          store.recordCommand('receiving', { id: commandId, verb: 'hand-out', subject: order.piece,
            phase: deviceResult.body.phase ?? (deviceResult.status === 202 ? 'accepted' : 'unknown'), receipt: deviceResult.body.receipt ?? null });
          store.recordHandoutCommand(orderId, order.piece, commandId);
        });
        sendJson(res, 202, { ok: true, commandId, deviceStatus: deviceResult.status, device: deviceResult.body,
          note: '设备动作已接受；物理交接回证由收件台面板报告后经 /sync 归一化' });
        return;
      }

      const dispMatch = pathname.match(/^\/orders\/([^/]+)\/disposition$/);
      if (req.method === 'POST' && dispMatch) {
        const orderId = dispMatch[1];
        const body = await readBody(req);
        const requestId = deriveRequestId(body, `disp:${orderId}:`);
        const result = await store.request(requestId, (s) => ({ status: 200, body: { ok: true, order: store.applyDisposition(orderId, body) } }));
        sendJson(res, result.status, result.body); return;
      }

      // ---------- 现场提交：签收 / 补验 / 事实 ----------
      if (req.method === 'POST' && pathname === '/receipts') {
        const body = await readBody(req);
        const requestId = body.requestId ?? `receipt:${body.stock ?? 'S'}:${body.piece}:${body.proof ?? ''}`;
        const result = await store.request(requestId, () => {
          const { receipt, replay } = store.registerReceipt(body);
          return { status: replay ? 200 : 201, body: { ok: true, replay, receipt } };
        });
        sendJson(res, result.status, result.body); return;
      }
      if (req.method === 'POST' && (pathname === '/field-facts' || pathname === '/inspections')) {
        const body = await readBody(req);
        const requestId = body.requestId ?? `fact:${body.kind ?? 'supplementaryInspection'}:${body.witness ?? body.pass ?? body.proof ?? JSON.stringify(body).length}`;
        const result = await store.request(requestId, () => {
          const out = store.submitFact(body);
          return { status: out.replay ? 200 : 201, body: { ok: true, ...out } };
        });
        sendJson(res, result.status, result.body); return;
      }

      // ---------- 截取 / 补验的设备动作（命令发给独立模拟台） ----------
      if (req.method === 'POST' && pathname === '/cuts') {
        const body = await readBody(req);
        if (!body.piece) throw httpError(400, 'PIECE_REQUIRED', '截取需要 piece');
        if (!clients.saw) throw httpError(400, 'DEVICE_NOT_CONFIGURED', '未配置 saw 设备');
        const stock = body.stock ?? 'S';
        const commandId = body.commandId ?? `cut-${stock}-${body.piece}`;
        const deviceResult = await clients.saw.postCommand({ id: commandId, verb: 'cut', subject: body.piece });
        if (deviceResult.status === 409) throw httpError(409, 'DEVICE_COMMAND_CONFLICT', deviceResult.body.error ?? '设备请求号冲突');
        await store.tx((s) => {
          store.recordCommand('saw', { id: commandId, verb: 'cut', subject: body.piece,
            phase: deviceResult.body.phase ?? 'accepted', receipt: deviceResult.body.receipt ?? null });
          store.recordCutCommand({ commandId, piece: body.piece, stock, span: body.span ?? caseData.pieces?.[body.piece]?.span ?? null, requestId: body.requestId ?? null });
        });
        sendJson(res, 202, { ok: true, commandId, deviceStatus: deviceResult.status, device: deviceResult.body,
          note: '刀台已接受截取；回条（cutFinished）送达并同步后才证实实体，未证实前不进入可选范围' });
        return;
      }
      if (req.method === 'POST' && pathname === '/inspection-actions') {
        const body = await readBody(req);
        if (!body.piece) throw httpError(400, 'PIECE_REQUIRED', '补验需要 piece');
        if (!clients.receiving) throw httpError(400, 'DEVICE_NOT_CONFIGURED', '未配置 receiving 设备');
        const commandId = body.commandId ?? `inspect-${body.piece}-${body.witness ?? 'face'}`;
        const deviceResult = await clients.receiving.postCommand({ id: commandId, verb: 'inspect-end', subject: body.piece });
        if (deviceResult.status === 409) throw httpError(409, 'DEVICE_COMMAND_CONFLICT', deviceResult.body.error ?? '设备请求号冲突');
        await store.tx((s) => {
          store.recordCommand('receiving', { id: commandId, verb: 'inspect-end', subject: body.piece,
            phase: deviceResult.body.phase ?? 'accepted', receipt: deviceResult.body.receipt ?? null });
          store.recordInspectionCommand(body.piece, commandId, body.pass ?? null);
        });
        sendJson(res, 202, { ok: true, commandId, deviceStatus: deviceResult.status, device: deviceResult.body });
        return;
      }

      // 通用设备命令代理（值班台/演练也可直接对某台设备发动作）。
      const devCmd = pathname.match(/^\/devices\/(saw|receiving)\/commands$/);
      if (req.method === 'POST' && devCmd) {
        const source = devCmd[1];
        const body = await readBody(req);
        if (!body.id || !body.verb || !body.subject) throw httpError(400, 'COMMAND_FIELDS_INVALID', '需要 id/verb/subject');
        if (!clients[source]) throw httpError(400, 'DEVICE_NOT_CONFIGURED', `未配置 ${source}`);
        const deviceResult = await clients[source].postCommand(body);
        await store.tx((s) => store.recordCommand(source, deviceResult.body ?? { id: body.id, verb: body.verb, subject: body.subject }));
        sendJson(res, deviceResult.status, deviceResult.body);
        return;
      }

      // ---------- 清单版本 ----------
      if (req.method === 'POST' && pathname === '/manifests') {
        const body = await readBody(req);
        const requestId = body.requestId ?? `manifest:${body.manifestId}:r${body.revision}`;
        const result = await store.request(requestId, () => {
          const out = store.registerManifest(body);
          return { status: out.replay ? 200 : 201, body: { ok: true, replay: out.replay, manifest: out.manifest, revision: out.revision } };
        });
        sendJson(res, result.status, result.body); return;
      }
      const ackReq = pathname.match(/^\/manifests\/([^/]+)\/request-ack$/);
      if (req.method === 'POST' && ackReq) {
        const id = decodeURIComponent(ackReq[1]);
        const body = await readBody(req);
        const manifest = store.state.manifests[id];
        if (!manifest) throw httpError(404, 'MANIFEST_NOT_FOUND', `没有清单 ${id}`);
        const revision = Number(body.revision ?? manifest.currentRevision);
        const rev = manifest.revisions.find((r) => r.revision === revision);
        if (!rev) throw httpError(404, 'REVISION_NOT_FOUND', `清单 ${id} 没有版本 ${revision}`);
        if (!clients.receiving) throw httpError(400, 'DEVICE_NOT_CONFIGURED', '未配置 receiving 设备');
        const commandId = body.commandId ?? `confirm-${id}-r${revision}`;
        const deviceResult = await clients.receiving.postCommand({ id: commandId, verb: 'confirm-manifest', subject: id });
        if (deviceResult.status === 409) throw httpError(409, 'DEVICE_COMMAND_CONFLICT', deviceResult.body.error ?? '设备请求号冲突');
        await store.tx((s) => {
          store.recordCommand('receiving', { id: commandId, verb: 'confirm-manifest', subject: id,
            phase: deviceResult.body.phase ?? 'accepted', receipt: deviceResult.body.receipt ?? null });
          store.recordManifestCommand(id, revision, commandId);
        });
        sendJson(res, 202, { ok: true, commandId, revision, deviceStatus: deviceResult.status, device: deviceResult.body });
        return;
      }
      if (req.method === 'GET' && pathname === '/manifests') {
        sendJson(res, 200, { manifests: Object.values(store.state.manifests) }); return;
      }
      const manifestGet = pathname.match(/^\/manifests\/([^/]+)(\/history)?$/);
      if (req.method === 'GET' && manifestGet) {
        const id = decodeURIComponent(manifestGet[1]);
        const manifest = store.state.manifests[id];
        if (!manifest) throw httpError(404, 'MANIFEST_NOT_FOUND', `没有清单 ${id}`);
        if (manifestGet[2]) {
          const linkedReceipts = store.state.evidence.receipts.filter((r) =>
            manifest.revisions.some((rev) => rev.pieceIds.includes(r.piece) && rev.stock === r.stock));
          const linkedAttempts = store.state.attempts.filter((a) => a.orderId && store.state.orders[a.orderId]?.manifestId === id);
          sendJson(res, 200, { manifest, history: manifest.revisions, linkedReceipts, linkedAttempts,
            ackEvents: store.state.evidence.manifestAcks.filter((a) => a.manifestId === id) });
          return;
        }
        sendJson(res, 200, { manifest }); return;
      }
      if (req.method === 'GET' && pathname === '/packing/current') {
        const id = q.get('manifestId') ?? Object.keys(store.state.manifests)[0];
        const manifest = store.state.manifests[id];
        if (!manifest) throw httpError(404, 'MANIFEST_NOT_FOUND', '暂无清单');
        const rev = manifest.revisions.find((r) => r.revision === manifest.currentRevision);
        // 沿用 consumer.readback 的原始字段。
        sendJson(res, 200, { manifestId: rev.manifestId, revision: rev.revision, stock: rev.stock, pieceIds: rev.pieceIds, status: rev.status });
        return;
      }
      if (req.method === 'GET' && pathname === '/packing/version-check') {
        const id = q.get('manifestId') ?? Object.keys(store.state.manifests)[0];
        const asked = Number(q.get('revision') ?? 1);
        const manifest = store.state.manifests[id];
        if (!manifest) throw httpError(404, 'MANIFEST_NOT_FOUND', '暂无清单');
        sendJson(res, 200, { manifestId: id, askedRevision: asked, currentRevision: manifest.currentRevision,
          changed: asked !== manifest.currentRevision,
          current: (() => { const r = manifest.revisions.find((x) => x.revision === manifest.currentRevision);
            return { manifestId: r.manifestId, revision: r.revision, stock: r.stock, pieceIds: r.pieceIds, status: r.status }; })() });
        return;
      }

      throw httpError(404, 'ROUTE_NOT_FOUND', `没有接口 ${req.method} ${pathname}`);
    } catch (error) {
      const status = error.status ?? 500;
      if (status >= 500) console.error('[workbench]', error);
      sendJson(res, status, { ok: false, error: error.message, code: error.code ?? 'INTERNAL' });
    }
  });

  return {
    server, store, caseData, consumer, clients, syncNow,
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      return server.address().port;
    },
    async close() {
      clearInterval(poller);
      await new Promise((r) => server.close(r));
    },
  };
}

// 领取/兑现核心闸门：所有供给消耗都经过这里，且只增不减。
function claimOrder(s, caseData, orderId, body, store) {
  const order = s.orders[orderId];
  if (!order) throw httpError(404, 'ORDER_NOT_FOUND', `没有预约 ${orderId}`);
  const at = body.at ?? s.clock ?? order.due ?? null;

  if (order.allocation) {
    return { status: 200, body: { ok: true, replay: true, orderId, allocation: order.allocation, order } };
  }

  let pieceIds;
  let mount = null;
  let manifestRevision = null;
  let requiredStock = order.stock ?? 'S';

  if (order.need === 'single') {
    pieceIds = [order.piece];
  } else if (order.manifestRequired) {
    const manifest = s.manifests[order.manifestId ?? orderId];
    if (!manifest) throw httpError(409, 'MANIFEST_MISSING', `具名清单 ${order.manifestId} 尚未签发`);
    // 实际包装使用“当时有效且未确认撤回”的整份列表：默认取当前已确认版本；
    // 显式 body.revision 可核对历史版本（旧清单回查）。
    const rev = manifest.revisions.find((r) => r.revision === (body.revision ?? manifest.currentRevision))
      ?? manifest.revisions[manifest.revisions.length - 1];
    manifestRevision = rev.revision;
    pieceIds = rev.pieceIds;
    requiredStock = rev.stock ?? requiredStock;
  } else if (Array.isArray(body.pieceIds) && body.pieceIds.length === 2) {
    pieceIds = body.pieceIds;
    mount = body.mount ?? null;
  } else {
    // 未具名保证：在任何仍成立解释下挑当前可交的一对（确定性排序）。
    const pairings = buildPairings(s, caseData, at ?? order.due ?? null)
      .filter((p) => p.feasible)
      .sort((a, b) => a.id < b.id ? -1 : 1);
    if (pairings.length) {
      const chosen = pairings[0];
      pieceIds = chosen.pair;
      mount = chosen.mount;
    }
  }

  if (!pieceIds) {
    const explanation = blockingExplanation(order, s, caseData, at ?? order.due ?? null);
    const attempt = { id: `attempt-${s.seq + 1}`, orderId, requestId: body.requestId ?? null, at,
      kind: 'claim', result: 'blocked', reason: 'no-feasible-pair', blockers: explanation.chains, ts: new Date().toISOString() };
    store.recordAttempt(attempt);
    store.audit(s, 'claim-blocked', { orderId, at, blockingCommitments: explanation.blockingCommitments });
    return { status: 409, body: { ok: false, code: 'CLAIM_BLOCKED', orderId, at, ...explanation, attempt } };
  }

  // 逐件核对可交状态与阻挡。
  const views = pieceIds.map((p) => pieceDelivery(`${requiredStock}:${p}`, s, at));
  const blockedViews = views.filter((v) => !v.deliverable);
  if (blockedViews.length) {
    const chains = blockedViews.flatMap((v) => v.blockers.map((b) => ({ piece: v.id, ...b })));
    const blockingCommitments = [...new Set(chains.map((c) => c.orderId).filter(Boolean))];
    const attempt = { id: `attempt-${s.seq + 1}`, orderId, requestId: body.requestId ?? null, at,
      kind: 'claim', result: 'blocked', pieceIds, blockers: chains, ts: new Date().toISOString() };
    store.recordAttempt(attempt);
    store.audit(s, 'claim-blocked', { orderId, at, pieceIds, blockingCommitments });
    return { status: 409, body: { ok: false, code: 'CLAIM_BLOCKED', orderId, at, pieceIds,
      blockingCommitments, chains, attempt } };
  }

  // 成功兑现：消耗供给（单调），记录分配与签收。
  const pieceKeys = pieceIds.map((p) => `${requiredStock}:${p}`);
  const allocation = {
    at, requestId: body.requestId ?? null, pieceIds: [...pieceIds], pieceKeys, mount,
    manifestRevision, ts: new Date().toISOString(),
  };
  order.allocation = allocation;
  order.status = 'fulfilled';
  order.fulfilledAt = at;
  const attempt = { id: `attempt-${s.seq + 1}`, orderId, requestId: body.requestId ?? null, at,
    kind: 'claim', result: 'fulfilled', pieceIds, allocation, ts: new Date().toISOString() };
  store.recordAttempt(attempt);

  // 随兑现提交的现场签领凭据（可选），写入签收账本。
  const signoffs = body.signoffs ?? (body.signoffProofs ? Object.entries(body.signoffProofs).map(([piece, proof]) => ({ piece, proof })) : []);
  for (const so of signoffs) {
    store.registerReceipt({ stock: requiredStock, piece: so.piece, proof: so.proof, minute: at, orderId });
  }
  store.audit(s, 'order-fulfilled', { orderId, pieceIds, mount, manifestRevision, requestId: allocation.requestId });
  return { status: 200, body: { ok: true, orderId, allocation, order, signoffs } };
}

function dashboardHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>展陈工房工作台</title>
<style>
body{font:14px/1.5 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f5f6f8;color:#1f2430}
header{background:#1f2a44;color:#fff;padding:14px 22px;display:flex;gap:18px;align-items:baseline;flex-wrap:wrap}
header h1{font-size:18px;margin:0}.muted{color:#9fb0d0;font-size:12px}
main{padding:18px 22px;display:grid;grid-template-columns:1fr 1fr;gap:16px}
section{background:#fff;border:1px solid #e3e6ee;border-radius:10px;padding:14px 16px;overflow:auto}
section h2{font-size:15px;margin:0 0 10px;border-left:4px solid #3b6ef5;padding-left:8px}
table{border-collapse:collapse;width:100%;font-size:12.5px}td,th{border-bottom:1px solid #eef0f5;padding:5px 7px;text-align:left;vertical-align:top}
th{color:#5a6478;font-weight:600}
.tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;margin:1px 2px}
.ok{background:#e3f6ea;color:#157f3d}.bad{background:#fde8e8;color:#b42318}.warn{background:#fff3e0;color:#b25e09}.gray{background:#eceff5;color:#5a6478}
button{border:0;border-radius:6px;background:#3b6ef5;color:#fff;padding:6px 12px;cursor:pointer;font-size:12px}
button.sec{background:#e8ecf6;color:#243b80}
.full{grid-column:1/-1}
code{background:#f0f2f7;padding:1px 5px;border-radius:4px}
</style></head><body>
<header><h1>展陈工房 · Node 工作台</h1><span class="muted" id="clock"></span><span class="muted" id="health"></span>
<button onclick="load()">刷新</button><button class="sec" onclick="syncNow()">同步两台设备</button></header>
<main>
<section><h2>当下可交短件（availability）</h2><div id="pieces">加载中…</div></section>
<section><h2>承诺与阻挡（orders / blockers）</h2><div id="orders">加载中…</div></section>
<section><h2>配法与装夹解释（pairings）</h2><div id="pairings">加载中…</div></section>
<section><h2>清单版本（manifests）</h2><div id="manifests">加载中…</div></section>
<section class="full"><h2>设备链路（independent sim benches）</h2><div id="devices">加载中…</div></section>
<section class="full"><h2>最近审计</h2><div id="audit">加载中…</div></section>
</main>
<script>
async function get(p){const r=await fetch(p);return r.json();}
function tag(cls,t){return '<span class="tag '+cls+'">'+t+'</span>';}
function esc(x){return String(x??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
async function syncNow(){await fetch('/sync',{method:'POST'});load();}
async function load(){
  try{
    const av=await get('/availability');
    document.getElementById('clock').textContent='营业时刻 at='+(av.at??'—');
    document.getElementById('pieces').innerHTML='<table><tr><th>件</th><th>跨距</th><th>状态</th><th>阻挡承诺</th></tr>'+
      av.deliverable.map(p=>'<tr><td><code>'+esc(p.pieceKey)+'</code></td><td>'+esc(p.span?.join('–'))+'</td><td>'+tag('ok','可交')+'</td><td>—</td></tr>').join('')+
      av.blocked.map(p=>'<tr><td><code>'+esc(p.pieceKey)+'</code></td><td>'+esc(p.span?.join('–'))+'</td><td>'+tag('bad','不可交')+'</td><td>'+p.blockers.map(b=>esc(b.orderId??b.code)+'：'+esc(b.reason)).join('<br>')+'</td></tr>').join('')+'</table>';
    const od=await get('/orders');
    document.getElementById('orders').innerHTML='<table><tr><th>预约</th><th>需求</th><th>截止/归还</th><th>状态</th><th>分配</th></tr>'+
      od.orders.map(o=>'<tr><td><b>'+esc(o.id)+'</b><br><span class="muted">'+esc(o.title)+'</span></td>'+
        '<td>'+esc(o.need)+(o.piece?' / '+esc(o.piece):'')+(o.manifestRequired?' / 清单 '+esc(o.manifestId)+'@'+(o.manifestRevision??'?'):'')+'</td>'+
        '<td>due '+esc(o.due)+(o.returnDue?'<br>return '+esc(o.returnDue):'')+'</td>'+
        '<td>'+tag(o.status==='fulfilled'?'ok':o.status==='cancelled'?'gray':o.status==='cannot-guarantee'?'bad':'warn',esc(o.status))+
          (o.disposition?'<br><span class="muted">处置:'+esc(o.disposition.action)+'</span>':'')+'</td>'+
        '<td>'+(o.allocation?esc(o.allocation.pieceIds?.join('+'))+' @'+esc(o.allocation.mount??'清单')+(o.allocation.manifestRevision?' r'+o.allocation.manifestRevision:''):'—')+'</td></tr>').join('')+'</table>';
    const pa=await get('/pairings');
    document.getElementById('pairings').innerHTML='<table><tr><th>配法</th><th>装夹</th><th>状态</th><th>证据</th></tr>'+
      pa.pairings.map(p=>'<tr><td><code>'+p.pair.join('+')+'</code></td><td>'+esc(p.mount)+'</td>'+
        '<td>'+(p.status==='rejected'?tag('bad','已推翻 '+esc(p.rejectedBy?.witness??'')):p.feasible?tag('ok','当下可兑现'):tag('warn','候选/占用中'))+'</td>'+
        '<td class="muted">'+esc(p.evidence.join(', '))+(p.scanFit?'<br>读数偏差合计 '+p.scanFit.sumDeviation+' mm，精确命中 '+p.scanFit.exactFaceHits:'')+'</td></tr>').join('')+'</table>';
    const mf=await get('/manifests');
    document.getElementById('manifests').innerHTML=Object.values(mf.manifests).map(m=>'<b>'+esc(m.id)+'</b> 当前 r'+m.currentRevision+'<table><tr><th>版本</th><th>件号</th><th>状态</th><th>收件确认</th></tr>'+
      m.revisions.map(r=>'<tr><td>r'+r.revision+(r.basedOn?' ←r'+r.basedOn:'')+'</td><td><code>'+r.pieceIds.join(', ')+'</code></td><td>'+tag(r.status==='confirmed'||r.status==='effective'?'ok':r.status==='pending-ack'?'warn':'gray',esc(r.status))+'</td><td>'+(r.ack?esc(r.ack.device)+' seq'+r.ack.seq+' ('+esc(r.ack.eventKey)+')':'—')+'</td></tr>').join('')+'</table>').join('');
    const dv=await get('/devices');
    document.getElementById('devices').innerHTML='<table><tr><th>设备</th><th>source/role</th><th>wire</th><th>地址</th><th>boot/游标</th><th>链路</th><th>动作</th></tr>'+
      Object.entries(dv.devices).map(([k,d])=>'<tr><td><b>'+k+'</b></td><td>'+esc(d.source)+'<br><span class="muted">'+esc(d.role)+'</span></td><td>'+esc(d.wire)+'</td><td class="muted">'+esc(d.url??'未配置')+'</td><td>boot '+esc(d.boot)+' / after '+esc(d.cursorAfter)+'</td>'+
        '<td>'+(d.reachable===true?tag('ok','在线'):d.reachable===false?tag('bad','不可达 '+esc(d.lastError??'')):tag('gray','未同步'))+'</td>'+
        '<td>'+d.commands.map(c=>esc(c.id)+':'+esc(c.phase)).join('<br>')+'</td></tr>').join('')+'</table>';
    const au=await get('/audit?limit=40');
    document.getElementById('audit').innerHTML='<table>'+au.audit.map(a=>'<tr><td class="muted">#'+a.seq+' t='+esc(a.minute)+'</td><td>'+esc(a.action)+'</td><td class="muted">'+esc(JSON.stringify(a.detail).slice(0,160))+'</td></tr>').join('')+'</table>';
    const h=await get('/health');document.getElementById('health').textContent='state '+h.stateDir;
  }catch(e){document.getElementById('health').textContent='查询失败: '+e.message;}
}
load();setInterval(load,2500);
</script></body></html>`;
}
