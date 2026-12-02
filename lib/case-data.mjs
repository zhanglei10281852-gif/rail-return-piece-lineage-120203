// 定位并加载内置资料（inputs/）。允许用环境变量覆盖，便于演练与测试。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const packageRoot = resolve(here, '..');
export const defaultCaseFile = join(packageRoot, 'inputs', 'case.json');
export const defaultConsumerFile = join(packageRoot, 'inputs', 'consumer.json');
export const defaultStationA = join(packageRoot, 'inputs', 'station-a.json');
export const defaultStationB = join(packageRoot, 'inputs', 'station-b.json');

export async function loadCaseData(file = process.env.CASE_FILE ?? defaultCaseFile) {
  const text = await readFile(file, 'utf8');
  return JSON.parse(text);
}

export async function loadConsumerData(file = process.env.CONSUMER_FILE ?? defaultConsumerFile) {
  return JSON.parse(await readFile(file, 'utf8'));
}
