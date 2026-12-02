// 仓库里的两台独立模拟台客户端：
//  - saw（刀台与反向测头）：wire=object
//  - receiving（收件与包装台）：wire=lines（NDJSON）
// 各自的序号、回证键、请求号只在本设备有意义；这里按 (device, boot, seq) 去重原始行，
// 业务去重在 Store 的证据归一化里按稳定凭据（proof/pass/manifest revision）完成。

export class DeviceClient {
  constructor(source, url, { fetchImpl = globalThis.fetch } = {}) {
    this.source = source;
    this.url = url.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async getDevice() {
    const res = await this.fetch(`${this.url}/device`);
    if (!res.ok) throw new Error(`GET /device -> ${res.status}`);
    return res.json();
  }

  async postCommand({ id, verb, subject }) {
    const res = await this.fetch(`${this.url}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, verb, subject }),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  async getCommands() {
    const res = await this.fetch(`${this.url}/commands`);
    if (!res.ok) throw new Error(`GET /commands -> ${res.status}`);
    return res.json();
  }

  // 拉取一页事件；boot 换代时返回 conflict。
  async pullPage(boot, after, limit = 16) {
    const res = await this.fetch(`${this.url}/events?boot=${boot}&after=${after}&limit=${limit}`);
    if (res.status === 409) {
      const j = await res.json().catch(() => ({}));
      return { conflict: true, boot: Number(j.boot) || boot + 1, rows: [] };
    }
    if (!res.ok) throw new Error(`GET /events -> ${res.status}`);
    const contentType = res.headers.get('content-type') ?? '';
    // 注意：application/x-ndjson 里也含 "json" 子串，必须按 application/json 精确判断。
    if (contentType.includes('application/json')) {
      const j = await res.json();
      return { conflict: false, boot: j.boot, rows: (j.records ?? []).map((r) => ({
        seq: r.seq, key: r.key, minute: r.minute, kind: r.kind, payload: r.payload,
      })) };
    }
    const text = await res.text();
    const rows = text.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
      const [seq, kind, key, minute, payload] = JSON.parse(line);
      return { seq, kind, key, minute, payload };
    });
    return { conflict: false, boot, rows };
  }
}

// 同步一台设备的全部新事件（处理重启换代与分页），把归一化结果写入 Store。
export async function syncDevice(source, client, store) {
  const dev = store.state.devices[source];
  const report = { source, url: client.url, info: null, pages: 0, rows: 0, normalized: [], error: null, rebooted: false };
  try {
    const info = await client.getDevice();
    report.info = info;
    store.mergeDeviceInfo(source, info);
    if (!dev.url) store.setDeviceUrl(source, client.url);

    let boot = dev.cursorBoot ?? info.boot ?? 1;
    let after = dev.cursorAfter ?? 0;
    let guard = 0;
    while (guard++ < 200) {
      const page = await client.pullPage(boot, after, 16);
      if (page.conflict) {
        boot = page.boot;
        after = 0;
        dev.cursorBoot = boot;
        dev.cursorAfter = 0;
        dev.boot = boot;
        report.rebooted = true;
        continue;
      }
      if (page.boot) { boot = page.boot; dev.boot = boot; dev.cursorBoot = boot; }
      if (!page.rows.length) break;
      for (const row of page.rows) {
        const out = store.ingestEvent(source, { ...row, boot });
        report.rows += 1;
        if (out.normalized) report.normalized.push(out.normalized);
      }
      after = page.rows[page.rows.length - 1].seq;
      dev.cursorAfter = after;
      report.pages += 1;
      if (page.rows.length < 16) break;
    }

    const commands = await client.getCommands();
    store.mergeCommands(source, commands.records ?? []);
    dev.reachable = true;
    dev.lastError = null;
    dev.lastSyncAt = new Date().toISOString();
    return report;
  } catch (error) {
    dev.reachable = false;
    dev.lastError = error.message;
    dev.lastSyncAt = new Date().toISOString();
    report.error = error.message;
    return report;
  }
}

export async function syncAll(clients, store) {
  const reports = {};
  for (const [source, client] of Object.entries(clients)) {
    reports[source] = await syncDevice(source, client, store);
  }
  await store.persist();
  return reports;
}
