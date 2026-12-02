#!/usr/bin/env node
// 展陈工房工作台启动入口。
// 用法：node workbench.mjs [stateDir] [port]
// 环境：SAW_URL、RECEIVING_URL 指向两台 field-sim 设备；WORKBENCH_POLL_MS 轮询间隔。
import { createWorkbench } from './lib/server.mjs';

const stateDir = process.argv[2] ?? process.env.WORKBENCH_STATE_DIR ?? '.runtime/workbench';
const requestedPort = Number(process.argv[3] ?? process.env.WORKBENCH_PORT ?? 8787);

const wb = await createWorkbench({ stateDir });
const port = await wb.listen(requestedPort);
process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${port}`, stateDir, port }) + '\n');

const shutdown = async () => {
  try { await wb.close(); } catch {}
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
