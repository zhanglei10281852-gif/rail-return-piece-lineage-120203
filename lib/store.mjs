// 工作台持久化账本：原子落盘、请求幂等、设备事件归一化与业务状态机。
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadCaseData } from './case-data.mjs';

const STATE_FILE = 'workbench-state.json';

function initialState(caseData, consumer) {
  const pieces = {};
  for (const [id, p] of Object.entries(caseData.pieces ?? {})) {
    pieces[`S:${id}`] = { stock: 'S', id, span: p.span ?? null, known: true, origin: p.at ?? 'case' };
  }
  // controls.independentPair：另一块独立料 U 的完整配法，证据/占用按 stock 隔离。
  const independentPairs = {};
  const ip = caseData.controls?.independentPair;
  if (ip?.stock && Array.isArray(ip.pieces)) {
    const spans = {};
    ip.pieces.forEach((pid, i) => { spans[pid] = ip.spans?.[i] ?? null; });
    for (const [pid, span] of Object.entries(spans)) {
      pieces[`${ip.stock}:${pid}`] = { stock: ip.stock, id: pid, span, known: true, origin: 'independent-control' };
    }
    independentPairs[ip.stock] = { stock: ip.stock, pieces: [...ip.pieces], spans, pairs: [[...ip.pieces]] };
  }
  // 沿用的下游旧清单（consumer.json 的 prior）是启动时已存在的合同事实。
  const manifests = {};
  if (consumer?.prior?.manifestId) {
    const p = consumer.prior;
    manifests[p.manifestId] = {
      id: p.manifestId,
      stock: p.stock ?? 'S',
      currentRevision: p.revision,
      revisions: [{
        revision: p.revision,
        manifestId: p.manifestId,
        stock: p.stock ?? 'S',
        pieceIds: [...p.pieceIds],
        status: 'effective',
        origin: 'consumer-prior',
        reason: '后站已在用的旧件号清单（沿用 consumer 合同字段）',
        basedOn: null,
        orderId: null,
        requestId: 'consumer-prior',
        at: null,
        ack: null,
      }],
    };
  }
  return {
    version: 1,
    clock: null,
    seq: 0,
    createdAt: new Date().toISOString(),
    stateDigest: createHash('sha256').update(JSON.stringify(caseData)).digest('hex').slice(0, 12),
    devices: {
      saw: { url: null, source: 'saw', role: '刀台与反向测头', wire: 'object', boot: 0, tail: 0,
        cursorBoot: null, cursorAfter: 0, lastSyncAt: null, reachable: null, lastError: null,
        rawEvents: [], rawSeen: {}, commands: {} },
      receiving: { url: null, source: 'receiving', role: '收件与包装台', wire: 'lines', boot: 0, tail: 0,
        cursorBoot: null, cursorAfter: 0, lastSyncAt: null, reachable: null, lastError: null,
        rawEvents: [], rawSeen: {}, commands: {} },
    },
    pieces,
    evidence: { scans: [], cuts: [], receipts: [], inspections: [], handouts: [], manifestAcks: [] },
    orders: {},
    manifests,
    independentPairs,
    pairValidity: [],
    mountStatus: {},
    holds: [],
    attempts: [],
    orphanAcks: [],
    idempotency: {},
    audit: [],
  };
}

export class Store {
  constructor(stateDir, caseData, consumer) {
    this.stateDir = stateDir;
    this.file = join(stateDir, STATE_FILE);
    this.caseData = caseData;
    this.consumer = consumer;
    this.state = null;
    this.chain = Promise.resolve();
  }

  async load() {
    await mkdir(this.stateDir, { recursive: true });
    try {
      const raw = await readFile(this.file, 'utf8');
      this.state = JSON.parse(raw);
      // 轻量前向兼容：补齐缺失容器。
      const init = initialState(this.caseData, this.consumer);
      for (const [k, v] of Object.entries(init)) if (this.state[k] === undefined) this.state[k] = v;
      for (const dev of ['saw', 'receiving']) {
        this.state.devices[dev] = { ...init.devices[dev], ...(this.state.devices[dev] ?? {}) };
        this.state.devices[dev].commands ??= {};
        this.state.devices[dev].rawEvents ??= [];
        this.state.devices[dev].rawSeen ??= {};
      }
      this.state.evidence ??= init.evidence;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.state = initialState(this.caseData, this.consumer);
      await this.persist();
    }
    return this.state;
  }

  async persist() {
    const tmp = this.file + '.writing';
    await writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    await rename(tmp, this.file);
  }

  // 串行化变更 + 落盘；mutator 同步修改 state 并返回结果。
  tx(mutator) {
    const run = this.chain.then(async () => {
      const result = mutator(this.state);
      await this.persist();
      return result;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  // 客户端请求幂等：同一 requestId 只生效一次，重放返回首次结果（并显式标记 replay）。
  request(requestId, mutator) {
    return this.tx((s) => {
      if (requestId && s.idempotency[requestId]) {
        const record = s.idempotency[requestId];
        const body = record.body && typeof record.body === 'object' && !Array.isArray(record.body)
          ? { ...record.body, replay: true } : record.body;
        return { replay: true, status: record.status ?? 200, body };
      }
      const out = mutator(s) ?? {};
      const record = { status: out.status ?? 200, body: out.body ?? out };
      if (requestId) s.idempotency[requestId] = record;
      return { replay: false, ...record };
    });
  }

  audit(s, action, detail = {}, actor = 'workbench') {
    s.seq += 1;
    s.audit.push({ seq: s.seq, ts: new Date().toISOString(), minute: s.clock, actor, action, detail });
    if (s.audit.length > 3000) s.audit = s.audit.slice(-3000);
  }

  setDeviceUrl(source, url) {
    this.state.devices[source].url = url;
  }

  mergeDeviceInfo(source, info) {
    const d = this.state.devices[source];
    if (info.source) d.source = info.source;
    if (info.role) d.role = info.role;
    if (info.wire) d.wire = info.wire;
    if (Number.isInteger(info.boot)) {
      if (d.cursorBoot == null) d.cursorBoot = info.boot;
      d.boot = info.boot;
    }
    if (Number.isInteger(info.tail)) d.tail = info.tail;
  }

  mergeCommands(source, records) {
    const d = this.state.devices[source];
    for (const entry of records ?? []) {
      if (!entry?.id) continue;
      const prev = d.commands[entry.id];
      d.commands[entry.id] = { ...(prev ?? {}), ...entry };
    }
  }

  // ---------- 设备事件归一化 ----------
  ingestEvent(source, row) {
    const s = this.state;
    const d = s.devices[source];
    const identity = `${row.boot}:${row.seq}`;
    if (d.rawSeen[identity]) return { duplicateRaw: true };
    d.rawSeen[identity] = true;
    d.rawEvents.push({ identity, boot: row.boot, seq: row.seq, key: row.key, minute: row.minute,
      kind: row.kind, payload: row.payload, ingestedAt: new Date().toISOString() });
    if (d.rawEvents.length > 1000) d.rawEvents = d.rawEvents.slice(-1000);

    const p = row.payload ?? {};
    let normalized = null;
    try {
      switch (row.kind) {
        case 'railReading': normalized = this.ingestScan(s, source, row, p); break;
        case 'cutFinished': normalized = this.ingestCutFinished(s, source, row, p); break;
        case 'pieceAccepted': normalized = this.ingestPieceAccepted(s, source, row, p); break;
        case 'endInspection': normalized = this.ingestEndInspection(s, source, row, p); break;
        case 'packingAcceptedChange': normalized = this.ingestManifestAck(s, source, row, p); break;
        case 'pickupAtCounter': normalized = this.ingestPickup(s, source, row, p); break;
        default:
          this.audit(s, 'device-event-unknown', { source, kind: row.kind, key: row.key });
      }
    } catch (error) {
      this.audit(s, 'device-event-normalize-error', { source, key: row.key, error: error.message });
      normalized = { error: error.message };
    }
    if (p.command && d.commands[p.command]) {
      const cmd = d.commands[p.command];
      if (cmd.phase !== 'observed') {
        cmd.phase = 'observed';
        cmd.receipt = row.key;
      }
    }
    return { normalized };
  }

  upsertPiece(s, stock, id, span = null, patch = {}) {
    const key = `${stock}:${id}`;
    const prev = s.pieces[key] ?? { stock, id, span, known: false };
    s.pieces[key] = { ...prev, ...patch, span: span ?? prev.span ?? null };
    return s.pieces[key];
  }

  ingestScan(s, source, row, p) {
    const stock = p.stock ?? 'S';
    const id = `scan:${p.pass ?? row.key}`;
    const existing = s.evidence.scans.find((x) => x.id === id);
    const provenance = { device: source, boot: row.boot, seq: row.seq, key: row.key };
    if (existing) {
      existing.retransmissions += 1;
      existing.provenanceRuns ??= [];
      existing.provenanceRuns.push(provenance);
      this.audit(s, 'scan-retransmit-dedup', { pass: p.pass, source, key: row.key, seq: row.seq });
      return { id, dedup: true };
    }
    const rec = {
      id, pass: p.pass ?? row.key, stock, head: p.head ?? null,
      ticks: p.ticks ?? [], mountCandidates: p.mountCandidates ?? null,
      inFixture: p.inFixture ?? null, minute: row.minute, kind: row.kind,
      source: 'device', device: source, provenance, retransmissions: 0,
      receivedAt: new Date().toISOString(),
    };
    s.evidence.scans.push(rec);
    this.audit(s, 'scan-ingested', { pass: rec.pass, head: rec.head, ticks: rec.ticks, mountCandidates: rec.mountCandidates, inFixture: rec.inFixture, source });
    return rec;
  }

  ingestCutFinished(s, source, row, p) {
    const stock = p.stock ?? 'S';
    const piece = p.piece;
    this.upsertPiece(s, stock, piece, p.span ?? null, { origin: 'cut' });
    // 优先按回证 proof 去重（旧回条重传/重复确认不恢复供给）。
    const byProof = p.proof ? s.evidence.cuts.find((c) => c.proof === p.proof && c.stock === stock && c.piece === piece) : null;
    const byCommand = p.command ? s.evidence.cuts.find((c) => c.commandId === p.command) : null;
    const existing = byProof ?? byCommand;
    if (existing) {
      existing.retransmissions += 1;
      existing.status = 'confirmed';
      existing.proof = existing.proof ?? p.proof ?? null;
      existing.span = existing.span ?? p.span ?? null;
      existing.confirmedAt = new Date().toISOString();
      if (p.command) existing.commandId = p.command;
      this.audit(s, 'cut-receipt-replay-dedup', { piece, proof: p.proof, source, key: row.key });
      return { id: existing.id, dedup: true };
    }
    const rec = {
      id: `cut:${p.proof ?? p.command ?? row.key}`, stock, piece, span: p.span ?? null,
      proof: p.proof ?? null, commandId: p.command ?? null, minute: row.minute,
      status: 'confirmed', source: 'device', device: source, eventKey: row.key,
      retransmissions: 0, confirmedAt: new Date().toISOString(),
    };
    s.evidence.cuts.push(rec);
    this.audit(s, 'cut-confirmed', { piece, span: p.span, proof: p.proof, command: p.command, source });
    return rec;
  }

  ingestPieceAccepted(s, source, row, p) {
    const stock = p.stock ?? 'S';
    const piece = p.piece;
    this.upsertPiece(s, stock, piece, null);
    const proof = p.proof ?? row.key;
    const existing = s.evidence.receipts.find((r) => r.proof === proof && r.stock === stock && r.piece === piece);
    if (existing) { existing.retransmissions += 1; this.audit(s, 'receipt-replay-dedup', { proof, source }); return { id: existing.id, dedup: true }; }
    const rec = { id: `receipt:${proof}`, stock, piece, proof, minute: row.minute, via: 'device',
      device: source, eventKey: row.key, commandId: p.command ?? null, retransmissions: 0, at: new Date().toISOString() };
    s.evidence.receipts.push(rec);
    this.audit(s, 'piece-received-device', { piece, proof, source });
    return rec;
  }

  ingestEndInspection(s, source, row, p) {
    const proof = p.proof ?? row.key;
    const existing = s.evidence.inspections.find((i) => i.witness === proof);
    if (existing) { existing.retransmissions += 1; return { id: existing.id, dedup: true }; }
    const rec = { id: `inspection:${proof}`, stock: 'S', piece: p.piece, witness: proof,
      pass: p.pass ?? null, face: p.face ?? null, grain: p.grain ?? null,
      verdict: 'verified', minute: row.minute, via: 'device', device: source,
      eventKey: row.key, commandId: p.command ?? null, retransmissions: 0, at: new Date().toISOString() };
    s.evidence.inspections.push(rec);
    this.audit(s, 'supplementary-inspection-device', { piece: p.piece, pass: p.pass, face: p.face, grain: p.grain, witness: proof, source });
    return rec;
  }

  ingestManifestAck(s, source, row, p) {
    const manifest = s.manifests[p.manifestId];
    const ackRec = { manifestId: p.manifestId, revision: p.revision, department: 'downstream',
      device: source, boot: row.boot, seq: row.seq, eventKey: row.key, commandId: p.command ?? null,
      minute: row.minute, at: new Date().toISOString() };
    if (s.evidence.manifestAcks.some((a) => a.manifestId === p.manifestId && a.revision === p.revision)) {
      this.audit(s, 'manifest-ack-replay-dedup', { ...ackRec });
      return { dedup: true };
    }
    s.evidence.manifestAcks.push(ackRec);
    if (!manifest) { s.orphanAcks.push(ackRec); this.audit(s, 'manifest-ack-orphan', ackRec); return { orphan: true }; }
    const rev = manifest.revisions.find((r) => r.revision === p.revision);
    if (rev) {
      rev.status = 'confirmed';
      rev.ack = ackRec;
      manifest.currentRevision = p.revision;
      this.audit(s, 'manifest-revision-confirmed', { manifestId: p.manifestId, revision: p.revision, source });
    } else {
      s.orphanAcks.push(ackRec);
    }
    return ackRec;
  }

  ingestPickup(s, source, row, p) {
    const proof = p.proof ?? row.key;
    const existing = s.evidence.handouts.find((h) => h.proof === proof);
    if (existing) { existing.retransmissions += 1; this.audit(s, 'handout-replay-dedup', { proof, source }); return { id: existing.id, dedup: true }; }
    const rec = { id: `handout:${proof}`, stock: p.stock ?? 'S', piece: p.piece, orderId: p.order ?? null,
      proof, minute: row.minute, via: 'device', device: source, eventKey: row.key,
      commandId: p.command ?? null, retransmissions: 0, at: new Date().toISOString() };
    s.evidence.handouts.push(rec);
    const order = p.order ? s.orders[p.order] : null;
    if (order) {
      order.status = 'loaned';
      order.handout = { proof, minute: row.minute, device: source, commandId: p.command ?? null };
      this.audit(s, 'order-handout-confirmed', { orderId: p.order, piece: p.piece, proof });
    }
    this.audit(s, 'piece-handout-device', { piece: p.piece, order: p.order, proof, source });
    return rec;
  }

  // ---------- 业务操作 ----------
  setClock(minute) { this.state.clock = minute; return this.state.clock; }

  createOrder(body, caseData) {
    const s = this.state;
    const template = caseData.orders?.[body.id] ?? {};
    const id = body.id;
    if (!id) throw httpError(400, 'ORDER_ID_REQUIRED', '缺少订单 id');
    if (s.orders[id] && body.requestId && s.idempotency[body.requestId]?.body?.orderId === id) {
      return { order: s.orders[id], replay: true };
    }
    if (s.orders[id]) throw httpError(409, 'ORDER_EXISTS', `预约 ${id} 已存在`);
    const order = {
      id,
      title: body.title ?? template.title ?? id,
      stock: body.stock ?? 'S',
      need: body.need ?? template.need,
      piece: body.piece ?? template.piece ?? null,
      due: body.due ?? template.due ?? null,
      returnDue: body.returnDue ?? template.returnDue ?? null,
      manifestRequired: body.manifestRequired ?? template.manifestRequired ?? false,
      manifestId: body.manifestId ?? (body.manifestRequired ? id : null) ?? null,
      status: 'requested',
      at: body.at ?? s.clock,
      requestId: body.requestId ?? null,
      allocation: null,
      disposition: null,
      guarantee: null,
      history: [],
    };
    if (order.manifestRequired && order.manifestId && s.manifests[order.manifestId]) {
      order.manifestRevision = s.manifests[order.manifestId].currentRevision;
    }
    s.orders[id] = order;
    this.audit(s, 'order-created', { id, need: order.need, piece: order.piece, due: order.due, manifestRequired: order.manifestRequired, manifestId: order.manifestId });
    return { order };
  }

  saveGuarantee(orderId, evaluation, status) {
    const s = this.state;
    const order = s.orders[orderId];
    if (!order) return;
    order.guarantee = {
      at: evaluation.at, ok: evaluation.ok,
      liveMounts: evaluation.liveMounts ?? (evaluation.manifestRevision ? [evaluation.manifestId] : []),
      feasiblePairs: Object.fromEntries(Object.entries(evaluation.byMount ?? {})
        .map(([m, v]) => [m, v.feasiblePairs])),
      blockingCommitments: [...new Set((evaluation.blockers ?? []).flatMap((b) =>
        Array.isArray(b.blockers) ? b.blockers.map((x) => x.orderId).filter(Boolean)
          : [b.orderId].filter(Boolean)))],
    };
    if (order.status === 'requested') order.status = status ?? (evaluation.ok ? 'guaranteed' : 'cannot-guarantee');
    order.history.push({ at: s.clock, kind: 'guarantee-evaluation', ok: evaluation.ok, at2: evaluation.at });
  }

  registerReceipt(body) {
    const s = this.state;
    const stock = body.stock ?? 'S';
    const piece = body.piece;
    const proof = body.proof ?? `site-${stock}-${piece}-${s.seq + 1}`;
    if (!piece) throw httpError(400, 'PIECE_REQUIRED', '签收缺少件号');
    const dup = s.evidence.receipts.find((r) => r.stock === stock && r.piece === piece && r.proof === proof);
    if (dup) return { receipt: dup, replay: true };
    this.upsertPiece(s, stock, piece, body.span ?? null);
    const rec = { id: `receipt:${proof}`, stock, piece, proof, minute: body.minute ?? s.clock,
      via: 'site', device: null, eventKey: null, commandId: null, retransmissions: 0, at: new Date().toISOString(),
      orderId: body.orderId ?? null };
    s.evidence.receipts.push(rec);
    this.audit(s, 'receipt-site', { stock, piece, proof, orderId: body.orderId ?? null });
    return { receipt: rec };
  }

  submitFact(body) {
    const s = this.state;
    const kind = body.kind ?? 'supplementaryInspection';
    if (kind === 'receipt') return this.registerReceipt(body);
    if (kind === 'scan') {
      const rec = this.ingestScan(s, 'site', { boot: 0, seq: s.seq + 1, key: body.pass ?? `site-scan-${s.seq + 1}`,
        minute: body.minute ?? s.clock, kind: 'railReading', payload: {
          pass: body.pass, head: body.head ?? 'hF', ticks: body.ticks ?? [],
          mountCandidates: body.mountCandidates ?? null, inFixture: body.inFixture ?? null, stock: body.stock ?? 'U' } });
      // 现场提交的独立料扫描：登记件跨距，保证实体边界可查。
      for (const [pid, span] of Object.entries(body.spans ?? {})) this.upsertPiece(s, body.stock ?? 'U', pid, span);
      this.audit(s, 'field-fact-scan', { stock: body.stock, pass: body.pass });
      return { fact: rec };
    }
    if (kind === 'cutFinished') {
      this.upsertPiece(s, body.stock ?? 'U', body.piece, body.span ?? null, { origin: 'cut' });
      const rec = { id: `cut:${body.proof ?? `site-${body.piece}`}`, stock: body.stock ?? 'U', piece: body.piece,
        span: body.span ?? null, proof: body.proof ?? null, commandId: body.commandId ?? null,
        minute: body.minute ?? s.clock, status: 'confirmed', source: 'site', device: null,
        eventKey: null, retransmissions: 0, confirmedAt: new Date().toISOString() };
      if (!s.evidence.cuts.some((c) => c.id === rec.id)) s.evidence.cuts.push(rec);
      this.audit(s, 'field-fact-cut', { stock: rec.stock, piece: rec.piece, proof: rec.proof });
      return { fact: rec };
    }
    // supplementaryInspection（含推翻配法的 reject 补验）
    const witness = body.witness ?? `inspect-${body.piece}-${s.seq + 1}`;
    const dup = s.evidence.inspections.find((i) => i.witness === witness);
    if (dup) return { fact: dup, replay: true };
    const rec = { id: `inspection:${witness}`, stock: body.stock ?? 'S', piece: body.piece, witness,
      pass: body.pass ?? null, face: body.face ?? null, grain: body.grain ?? null,
      verdict: body.verdict ?? 'verified', minute: body.minute ?? s.clock, via: 'site', device: null,
      eventKey: null, commandId: null, retransmissions: 0, at: new Date().toISOString(), note: body.note ?? null };
    s.evidence.inspections.push(rec);
    if (body.verdict === 'reject' || body.invalidates) {
      const inv = body.invalidates ?? {};
      const mount = inv.mount ?? body.mount;
      let pair = inv.pair ?? body.pair ?? null;
      if (!pair && body.piece && mount && this.caseData.pairs?.[mount]) {
        pair = (this.caseData.pairs[mount].find((p) => p.includes(body.piece)) ?? null);
      }
      if (mount) {
        s.pairValidity.push({ mount, pair: pair ? [...pair] : null, piece: body.piece ?? null,
          witness, reason: body.reason ?? '补验推翻该装夹解释下的端面配法', at: body.minute ?? s.clock,
          inspectionId: rec.id, ts: new Date().toISOString() });
        // 同一趟扫描的全部读数共用一个装夹解释：该解释被补验推翻后不再作为“仍成立解释”。
        s.mountStatus[mount] = 'rejected';
        this.audit(s, 'pairing-invalidated', { mount, pair, piece: body.piece, witness });
      }
    } else {
      this.audit(s, 'field-fact-inspection', { piece: body.piece, witness, verdict: rec.verdict });
    }
    return { fact: rec };
  }

  registerManifest(body) {
    const s = this.state;
    const id = body.manifestId;
    const revision = Number(body.revision);
    if (!id || !Number.isInteger(revision) || revision < 1) throw httpError(400, 'MANIFEST_FIELDS_INVALID', '清单需要 manifestId 与整数 revision');
    if (!Array.isArray(body.pieceIds) || !body.pieceIds.length) throw httpError(400, 'MANIFEST_FIELDS_INVALID', 'pieceIds 必须是非空数组');
    const stock = body.stock ?? 'S';
    let manifest = s.manifests[id];
    if (!manifest) {
      manifest = { id, stock, currentRevision: revision, revisions: [] };
      s.manifests[id] = manifest;
    }
    const existing = manifest.revisions.find((r) => r.revision === revision);
    if (existing) {
      const same = JSON.stringify(existing.pieceIds) === JSON.stringify(body.pieceIds) && existing.stock === stock;
      if (!same) throw httpError(409, 'REVISION_IMMUTABLE', `清单 ${id} 版本 ${revision} 已存在且件号列表不可改`);
      return { manifest, revision: existing, replay: true };
    }
    const maxRev = manifest.revisions.reduce((m, r) => Math.max(m, r.revision), 0);
    if (revision <= maxRev) throw httpError(409, 'REVISION_ORDER', `新版本号必须大于已签发的 ${maxRev}`);
    const needsAck = revision > 1;
    const rev = {
      revision, manifestId: id, stock, pieceIds: [...body.pieceIds],
      status: needsAck ? 'pending-ack' : 'effective',
      origin: body.origin ?? 'workbench', reason: body.reason ?? null,
      basedOn: body.revises ?? maxRev ?? null, orderId: body.orderId ?? null,
      requestId: body.requestId ?? null, at: body.at ?? s.clock, ack: null,
      deviceAckRequested: false,
    };
    manifest.revisions.push(rev);
    if (!needsAck) manifest.currentRevision = revision;
    // 早到的收件确认（理论上不会，因为先签发后确认）。
    const orphan = s.orphanAcks.find((a) => a.manifestId === id && a.revision === revision);
    if (orphan) { rev.status = 'confirmed'; rev.ack = orphan; manifest.currentRevision = revision; s.orphanAcks = s.orphanAcks.filter((a) => a !== orphan); }
    this.audit(s, 'manifest-issued', { manifestId: id, revision, pieceIds: rev.pieceIds, basedOn: rev.basedOn, needsAck, orderId: rev.orderId });
    return { manifest, revision: rev, replay: false };
  }

  markManifestAckRequested(id, revision, commandId) {
    const rev = this.state.manifests[id]?.revisions.find((r) => r.revision === revision);
    if (rev) { rev.deviceAckRequested = true; rev.ackCommandId = commandId; }
  }

  recordCommand(source, entry) {
    const d = this.state.devices[source];
    d.commands[entry.id] = { ...(d.commands[entry.id] ?? {}), ...entry };
  }

  recordCutCommand({ commandId, piece, stock, span, requestId }) {
    const s = this.state;
    if (s.evidence.cuts.some((c) => c.commandId === commandId)) return s.evidence.cuts.find((c) => c.commandId === commandId);
    const rec = { id: `cut:cmd:${commandId}`, stock: stock ?? 'S', piece, span: span ?? null,
      proof: null, commandId, minute: null, status: 'command-accepted', source: 'device-command',
      device: 'saw', eventKey: null, retransmissions: 0, requestId: requestId ?? null, createdAt: new Date().toISOString() };
    s.evidence.cuts.push(rec);
    this.upsertPiece(s, stock ?? 'S', piece, span ?? null, { origin: 'cut-planned' });
    this.audit(s, 'cut-command-accepted', { commandId, piece, span });
    return rec;
  }

  recordHandoutCommand(orderId, piece, commandId) {
    const order = this.state.orders[orderId];
    if (order) order.handoutCommandId = commandId;
    this.audit(this.state, 'handout-command-issued', { orderId, piece, commandId });
  }

  recordInspectionCommand(piece, commandId, pass) {
    this.audit(this.state, 'inspection-command-issued', { piece, commandId, pass });
  }

  recordManifestCommand(id, revision, commandId) {
    this.markManifestAckRequested(id, revision, commandId);
    this.audit(this.state, 'manifest-ack-command-issued', { manifestId: id, revision, commandId });
  }

  recordAttempt(attempt) {
    this.state.attempts.push(attempt);
    if (this.state.attempts.length > 1000) this.state.attempts = this.state.attempts.slice(-1000);
  }

  applyDisposition(orderId, body) {
    const s = this.state;
    const order = s.orders[orderId];
    if (!order) throw httpError(404, 'ORDER_NOT_FOUND', `没有预约 ${orderId}`);
    const d = { action: body.action, note: body.note ?? null, newDue: body.newDue ?? null,
      at: body.at ?? s.clock, requestId: body.requestId ?? null, ts: new Date().toISOString() };
    order.disposition = d;
    if (body.action === 'cancel') order.status = 'cancelled';
    if (body.action === 'replan' && body.newDue != null) order.due = body.newDue;
    this.audit(s, 'order-disposition', { orderId, ...d });
    return order;
  }
}

export function httpError(status, code, message, details) {
  return Object.assign(new Error(message), { status, code, details });
}

export async function loadConsumer(consumerFile) {
  try {
    return JSON.parse(await readFile(consumerFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// 供 store 内部使用的轻量 case 加载（避免循环依赖时也可直接 import）。
export { loadCaseData };
