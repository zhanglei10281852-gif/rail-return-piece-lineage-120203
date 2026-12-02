// 展陈工房工作台 —— 纯领域规则（无 IO、无依赖）。
//
// 坐标协议（见 field-link.md）：
//   原条坐标毫米，区间左闭右开。
//   F 行程：物理坐标 x = 装夹原点 lo + 读数 u
//   R 行程：物理坐标 x = 装夹右端 hi - 读数 u
//   同一趟扫描的全部读数共用同一个装夹解释。
// 业务凭据的语义以报告原始字段为准；证据只对真正测到的实体有效。

export const samePair = (a, b) => Array.isArray(a) && Array.isArray(b) &&
  a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

export function spanOf(piece, caseData) {
  const found = caseData?.pieces?.[piece];
  return found?.span ?? piece?.span ?? null;
}

// 两个区间 [l1,r1) / [l2,r2) 是否首尾相邻（共享一个边界且无重叠/间隙）。
export function spansAdjacent(spanA, spanB) {
  if (!spanA || !spanB) return false;
  const [a0, a1] = spanA;
  const [b0, b1] = spanB;
  return a1 === b0 || b1 === a0;
}

export function pairAdjacent(pair, caseData, stock = 'S') {
  if (!pair || pair.length !== 2) return false;
  const [a, b] = pair;
  const sa = caseData.pieces?.[a]?.span;
  const sb = caseData.pieces?.[b]?.span;
  // case.pieces 只描述默认 S 料；独立料 U 的件由 state.pieceSpans 补充。
  if (sa && sb) return spansAdjacent(sa, sb);
  return null; // 未知，交由调用方用登记的 span 判断
}

/**
 * 解码一趟滑轨扫描在每个候选装夹解释下的物理坐标。
 * scan: { pass, head:'hF'|'hR', ticks:number[], mountCandidates?:string[], inFixture?:[lo,hi] }
 */
export function decodeScan(scan, caseData) {
  const rail = caseData.rail;
  const interpretations = [];

  const mountIds = scan.mountCandidates?.length
    ? scan.mountCandidates
    : (scan.inFixture ? [`fixture:${scan.inFixture.join('-')}`] : rail.validMountIds);

  for (const mountId of mountIds) {
    let interval;
    let mountLabel = mountId;
    if (scan.inFixture && mountId.startsWith('fixture:')) {
      interval = scan.inFixture;
      mountLabel = `台上余条夹具 ${scan.inFixture[0]}–${scan.inFixture[1]}`;
    } else {
      interval = rail.mounts?.[mountId];
      if (!interval) continue;
    }
    const [origin, right] = interval;
    const stroke = rail.heads?.[scan.head] ?? (scan.head === 'hF' ? 'F' : 'R');
    const mapped = scan.ticks.map((u) =>
      stroke === 'F' ? origin + u : right - u);
    interpretations.push({
      mount: mountId,
      mountLabel,
      interval,
      stroke,
      head: scan.head,
      ticks: [...scan.ticks],
      mapped,
    });
  }

  // 与已知端面边界的贴合度（最近边界偏差，毫米；合成数据为整数）。
  const boundaries = new Map(); // stock -> Set<number>
  for (const [name, p] of Object.entries(caseData.pieces ?? {})) {
    if (!boundaries.has('S')) boundaries.set('S', new Set());
    boundaries.get('S').add(p.span[0]);
    boundaries.get('S').add(p.span[1]);
  }
  for (const interp of interpretations) {
    interp.faceChecks = interp.mapped.map((x) => {
      const known = [...(boundaries.get('S') ?? [])];
      let nearest = null;
      for (const b of known) {
        const dev = Math.abs(x - b);
        if (nearest === null || dev < nearest.dev) nearest = { boundary: b, dev };
      }
      return { reading: null, coordinate: x, nearestBoundary: nearest?.boundary ?? null, deviation: nearest?.dev ?? null, exact: nearest?.dev === 0 };
    });
    interp.exactHits = interp.faceChecks.filter((c) => c.exact).length;
  }
  return interpretations;
}

/**
 * 计算某件短件在营业时刻 at 的可交状态与阻挡链。
 * state 为 store 的持久化状态（pieces/orders/evidence）。
 */
export function pieceDelivery(pieceKey, state, at) {
  const piece = state.pieces?.[pieceKey] ?? null;
  const [stock, id] = pieceKey.includes(':') ? pieceKey.split(':') : ['S', pieceKey];
  const blockers = [];
  const evidence = [];

  const cuts = (state.evidence?.cuts ?? []).filter((c) => c.stock === stock && c.piece === id);
  const receipts = (state.evidence?.receipts ?? []).filter((r) => r.stock === stock && r.piece === id);
  const inspections = (state.evidence?.inspections ?? []).filter((i) => i.stock === stock && i.piece === id);
  const handouts = (state.evidence?.handouts ?? []).filter((h) => h.stock === stock && h.piece === id);

  const cutConfirmed = cuts.some((c) => c.status === 'confirmed');
  const received = receipts.length > 0;
  for (const c of cuts) evidence.push({ kind: 'cut', proof: c.proof, status: c.status, at: c.minute ?? null });
  for (const r of receipts) evidence.push({ kind: 'receipt', proof: r.proof, via: r.via, at: r.minute ?? null });
  for (const i of inspections) evidence.push({ kind: 'inspection', witness: i.witness, verdict: i.verdict, at: i.minute ?? null });

  if (!cutConfirmed && (piece?.origin === 'cut' || cuts.length)) {
    blockers.push({ code: 'CUT_NOT_CONFIRMED', reason: '截取回条尚未证实（刀台接受后回条未送达或未同步）' });
  }
  if (!received) {
    blockers.push({ code: 'NOT_RECEIVED', reason: '尚未在后站签收/验收入库，不能进入可选范围' });
  }

  // 已被某个订单的领取分配消耗（单调，不因重传/重启恢复）。
  for (const order of Object.values(state.orders ?? {})) {
    const alloc = order.allocation;
    if (alloc && (alloc.pieceKeys ?? alloc.pieceIds?.map((p) => `${stock}:${p}`) ?? []).includes(pieceKey)
        || (alloc && alloc.pieceIds?.includes(id) && order.stock === stock)) {
      blockers.push({
        code: 'ALLOCATED',
        orderId: order.id,
        commitment: order.title ?? order.id,
        reason: `已兑现给承诺 ${order.id}（${alloc.requestId ?? 'claim'}）`,
        at: alloc.at ?? null,
        manifestRevision: alloc.manifestRevision ?? null,
      });
    }
    // 单件借用：物理交接已发生且归还时刻晚于评估时刻。
    if (order.need === 'single' && order.piece === id && order.stock === stock) {
      const ho = handouts.find((h) => h.orderId === order.id) ?? order.handout ?? null;
      const since = ho?.minute ?? order.handoutMinute ?? order.at ?? null;
      const returnDue = order.returnDue ?? null;
      const active = at == null ? true : (returnDue == null ? true : at < returnDue);
      if (ho || order.status === 'loaned' || order.status === 'handed') {
        if (active) {
          blockers.push({
            code: 'LOAN_OUT',
            orderId: order.id,
            commitment: order.title ?? order.id,
            kind: 'single-loan',
            proof: ho?.proof ?? order.loanProof ?? null,
            handedAt: since,
            due: order.due ?? null,
            returnDue,
            blocksUntil: returnDue,
            reason: `单件借用 ${order.id} 已交接（${ho?.proof ?? '交接凭据'}），最迟归还 ${returnDue}，评估时刻 ${at} 仍在外`,
          });
        }
      }
    }
  }

  // 显式登记的占用（尚未证实的占用保守处理：store 只在证据证实后登记，
  // 但 command-accepted 未 observed 的截取件会以 CUT_NOT_CONFIRMED 挡住）。
  for (const hold of state.holds ?? []) {
    if (hold.pieceKey === pieceKey && hold.active !== false) {
      blockers.push({ code: 'HELD', orderId: hold.orderId ?? null, reason: hold.reason, holdId: hold.id });
    }
  }

  const deliverable = blockers.length === 0 && received && (cutConfirmed || piece?.origin === 'downstream' || piece?.known === true);
  return { pieceKey, stock, id, span: piece?.span ?? null, cutConfirmed, received, inspections, evidence, deliverable, blockers };
}

/**
 * 构造全部（装夹解释 × 人工核对端面候选）配法及其证据/占用状态。
 */
export function buildPairings(state, caseData, at) {
  const out = [];
  const overrides = state.pairValidity ?? [];
  const mountRejected = new Set(
    Object.entries(state.mountStatus ?? {}).filter(([, s]) => s === 'rejected').map(([m]) => m));

  const scans = state.evidence?.scans ?? [];
  const pass1 = scans.find((s) => s.pass === 'pass-1' && s.stock === 'S') ?? scans.find((s) => s.pass === 'pass-1') ?? null;
  const decoded = pass1 ? decodeScan(pass1, caseData) : [];
  const decodeByMount = new Map(decoded.map((d) => [d.mount, d]));

  const pushArrangement = ({ id, mount, pair, stock, rejected = false, rejectedBy = null,
    scanFit = null, evidence = [], extra = {} }) => {
    const [pa, pb] = pair;
    const keyA = `${stock}:${pa}`;
    const keyB = `${stock}:${pb}`;
    const viewA = pieceDelivery(keyA, state, at);
    const viewB = pieceDelivery(keyB, state, at);
    const witnessInspections = (state.evidence?.inspections ?? []).filter((i) =>
      i.stock === stock && pair.includes(i.piece) && (!i.pass || i.pass === 'pass-1'));
    const ev = [...evidence];
    for (const ins of witnessInspections) ev.push(`inspection:${ins.witness}`);
    const occupancyBlockers = [...viewA.blockers, ...viewB.blockers];
    const feasible = !rejected && viewA.deliverable && viewB.deliverable;
    out.push({
      id, mount, pair: [...pair], stock,
      status: rejected ? 'rejected' : (feasible ? 'feasible' : 'established-but-occupied'),
      rejectedBy, scanFit, evidence: [...new Set(ev)],
      pieces: {
        [pa]: { deliverable: viewA.deliverable, blockers: viewA.blockers },
        [pb]: { deliverable: viewB.deliverable, blockers: viewB.blockers },
      },
      feasible,
      ...extra,
    });
  };

  // 主料 S：装夹解释 × 人工核对端面候选。
  for (const [mount, pairs] of Object.entries(caseData.pairs ?? {})) {
    const interp = decodeByMount.get(mount);
    for (const pair of pairs) {
      const key = `${mount}:${pair.join('+')}`;
      const override = overrides.find((o) => o.mount === mount && samePair(o.pair, pair));
      const rejectedByMount = mountRejected.has(mount);
      const rejected = !!override || rejectedByMount;

      let scanFit = null;
      if (interp) {
        const outer = [
          Math.min(caseData.pieces[pair[0]].span[0], caseData.pieces[pair[1]].span[0]),
          Math.max(caseData.pieces[pair[0]].span[1], caseData.pieces[pair[1]].span[1]),
        ];
        const [x, y] = interp.mapped;
        const dev1 = Math.abs(x - outer[0]) + Math.abs(y - outer[1]);
        const dev2 = Math.abs(x - outer[1]) + Math.abs(y - outer[0]);
        scanFit = { outerFaces: outer, mapped: interp.mapped, sumDeviation: Math.min(dev1, dev2),
          exactFaceHits: interp.exactHits, faceChecks: interp.faceChecks };
      }

      const evidence = [];
      if (scanFit && scanFit.sumDeviation <= 2) evidence.push('railReading:pass-1');
      evidence.push('manualFaceCandidate');
      pushArrangement({
        id: key, mount, pair, stock: 'S', rejected,
        rejectedBy: override ? { witness: override.witness, at: override.at, reason: override.reason }
          : (rejectedByMount ? { reason: `装夹解释 ${mount} 已被补验推翻` } : null),
        scanFit, evidence,
      });
    }
  }

  // 独立料（如 controls.independentPair 的 U）：证据与占用严格按 stock 隔离，
  // 不与 S 的装夹/读数混用。
  for (const [stock, spec] of Object.entries(state.independentPairs ?? {})) {
    const pairList = spec.pairs ?? (spec.pieces ? [spec.pieces] : []);
    for (const pair of pairList) {
      const mount = `independent:${stock}`;
      const override = overrides.find((o) => o.mount === mount && samePair(o.pair, pair));
      pushArrangement({
        id: `${stock}:${mount}:${pair.join('+')}`, mount, pair, stock,
        rejected: !!override,
        rejectedBy: override ? { witness: override.witness, at: override.at, reason: override.reason } : null,
        evidence: ['independentPairControl'],
      });
    }
  }
  return out;
}

/**
 * 承诺兑现评估：
 *  - 未具名配组（frame）：从给出保证起，必须在“任何仍成立的装夹解释”下都有可交的一对。
 *  - 具名清单（crate）：按当时生效清单的整份件号核对占用。
 *  - 单件借用（show）：核对该件在领取时刻的状态。
 * at 为评估营业时刻（通常用订单 due 核对供件截止）。
 */
export function evaluateOrder(order, state, caseData, at = state.clock ?? null) {
  const base = { orderId: order.id, at, due: order.due ?? null };

  if (order.need === 'single') {
    const key = `${order.stock ?? 'S'}:${order.piece}`;
    const view = pieceDelivery(key, state, at ?? order.due ?? null);
    return { ...base, kind: 'single', piece: order.piece, deliverable: view.deliverable, blockers: view.blockers, ok: view.deliverable };
  }

  if (order.manifestRequired) {
    const manifest = state.manifests?.[order.manifestId ?? order.id] ?? null;
    const rev = manifest?.revisions?.find((r) => r.revision === (order.manifestRevision ?? manifest?.currentRevision))
      ?? manifest?.revisions?.[manifest.revisions.length - 1] ?? null;
    const pieceIds = order.pieceIds ?? rev?.pieceIds ?? null;
    const views = (pieceIds ?? []).map((p) => pieceDelivery(`${order.stock ?? rev?.stock ?? 'S'}:${p}`, state, at ?? order.due ?? null));
    const blockers = views.flatMap((v) => v.blockers.map((b) => ({ ...b, piece: v.id })));
    return {
      ...base, kind: 'manifest-pair', manifestId: manifest?.id ?? order.manifestId ?? null,
      manifestRevision: rev?.revision ?? order.manifestRevision ?? null, pieceIds,
      ok: !!pieceIds && views.every((v) => v.deliverable), blockers,
    };
  }

  // 未具名整组保证：逐装夹解释核对（严格限定订单所属料批）。
  const stock = order.stock ?? 'S';
  const pairings = buildPairings(state, caseData, at ?? order.due ?? null)
    .filter((p) => p.stock === stock);
  const liveMounts = [...new Set(pairings.map((p) => p.mount))]
    .filter((m) => (state.mountStatus?.[m] ?? 'candidate') !== 'rejected');
  const byMount = {};
  const allBlockers = [];
  for (const m of liveMounts) {
    const options = pairings.filter((p) => p.mount === m && p.status !== 'rejected');
    const feasibleOptions = options.filter((p) => p.feasible);
    byMount[m] = {
      options: options.map((p) => ({ id: p.id, pair: p.pair, status: p.status, feasible: p.feasible,
        rejectedBy: p.rejectedBy ?? null })),
      feasiblePairs: feasibleOptions.map((p) => p.pair),
      ok: feasibleOptions.length > 0,
    };
    if (!byMount[m].ok) {
      for (const p of options) allBlockers.push({ mount: m, pair: p.pair, blockers: [
        ...p.pieces[p.pair[0]].blockers, ...p.pieces[p.pair[1]].blockers ] });
    }
  }
  const ok = liveMounts.length > 0 && Object.values(byMount).every((m) => m.ok);
  return { ...base, kind: 'unnamed-pair-guarantee', liveMounts, byMount, ok, blockers: allBlockers };
}

/** 值班台总览：当下哪些短件能交、被谁挡住。 */
export function availabilityBoard(state, caseData, at = state.clock ?? null, stockFilter = null) {
  const keys = new Set([
    ...Object.keys(caseData.pieces ?? {}).map((p) => `S:${p}`),
    ...Object.keys(state.pieces ?? {}),
  ]);
  const pieces = [];
  for (const key of [...keys].sort()) {
    const [stock] = key.split(':');
    if (stockFilter && stock !== stockFilter) continue;
    const view = pieceDelivery(key, state, at);
    pieces.push(view);
  }
  const pairings = buildPairings(state, caseData, at);
  return {
    at,
    deliverable: pieces.filter((p) => p.deliverable).map((p) => ({ pieceKey: p.pieceKey, stock: p.stock, id: p.id, span: p.span })),
    blocked: pieces.filter((p) => !p.deliverable).map((p) => ({ pieceKey: p.pieceKey, stock: p.stock, id: p.id, blockers: p.blockers })),
    pairings,
  };
}

/** 把阻挡链整理成可回答“是哪项承诺挡住了领取”的结构。 */
export function blockingExplanation(order, state, caseData, at) {
  const evaluation = evaluateOrder(order, state, caseData, at);
  const chains = [];
  for (const b of evaluation.blockers ?? []) {
    if (Array.isArray(b.blockers)) {
      for (const x of b.blockers) {
        chains.push({ mount: b.mount ?? null, pair: b.pair ?? null,
          piece: x.piece ?? x.pieceKey ?? null, code: x.code, commitment: x.orderId ?? null,
          reason: x.reason, proof: x.proof ?? null, returnDue: x.returnDue ?? null, blocksUntil: x.blocksUntil ?? null });
      }
    } else {
      chains.push({ piece: b.piece ?? order.piece ?? null, code: b.code, commitment: b.orderId ?? null,
        reason: b.reason, proof: b.proof ?? null, returnDue: b.returnDue ?? null, blocksUntil: b.blocksUntil ?? null });
    }
  }
  const commitmentIds = [...new Set(chains.map((c) => c.commitment).filter(Boolean))];
  return {
    orderId: order.id,
    at,
    ok: evaluation.ok,
    evaluation,
    blockingCommitments: commitmentIds,
    chains,
  };
}
