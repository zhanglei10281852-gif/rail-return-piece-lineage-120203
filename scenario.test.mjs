import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runScenario } from './scenario.mjs';

// 端到端演练本身就是一套带断言的剧本；这里把它纳入 npm test，
// 确保两站真实进程、故障代理、工作台重启与全部业务规则持续可用。
test('scenario.mjs 完整剧本：80 项断言全部通过（真实模拟台 + 工作台）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-scenario-test-'));
  try {
    const report = await runScenario({ tempRoot: dir, keep: true, log: () => {} });
    const failed = report.checks.filter((c) => !c.ok);
    assert.equal(report.ok, true, '失败断言:\n' + failed.map((c) => `- ${c.name}: ${c.detail}`).join('\n'));
    assert.equal(report.passed, report.total);
    assert.ok(report.total >= 75, `断言数量异常: ${report.total}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
