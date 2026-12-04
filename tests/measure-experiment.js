import { appendFile, readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';

const columns = [
  'timestamp', 'apiPath', 'requestType', 'strategy', 'condition', 'durationMs',
  'outcome', 'responseStatus', 'responseSource', 'cacheAgeSec', 'maxStalenessSec',
  'stalenessViolation', 'error', 'initialCacheState', 'configuredAgeSec', 'seed', 'trialId',
];

export const csvHeader = '\uFEFF' + columns.join(',') + '\r\n';

const controlIds = {
  apiPath: 'api-type',
  strategy: 'strategy',
  condition: 'condition',
  initialCacheState: 'cache-state',
  seed: 'seed',
  trialId: 'trial-id',
};

function conditionDifferences(expected, actual) {
  return Object.fromEntries(Object.entries(expected)
    .filter(([key, value]) => actual[key] !== value)
    .map(([key, value]) => [key, { expected: value, actual: actual[key] ?? null }]));
}

async function checkControls(page, settings, observed, phase, beforeCheckpoint, preparedStatus) {
  observed.phase = phase;
  if (beforeCheckpoint) await beforeCheckpoint(phase);
  const snapshot = await page.evaluate((ids) => {
    const values = Object.fromEntries(Object.entries(ids)
      .map(([key, id]) => [key, document.getElementById(id)?.value ?? null]));
    return {
      values,
      cacheStatus: document.getElementById('cache-status')?.textContent ?? null,
      serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller),
    };
  }, controlIds);
  const differences = conditionDifferences(settings, snapshot.values);
  observed.checkpoints.push({ phase, ...snapshot, differences });
  if (Object.keys(differences).length) {
    throw new Error(`Condition mismatch at ${phase}: ${JSON.stringify(differences)}`);
  }
  expect(snapshot.serviceWorkerControlled, phase).toBe(true);
  if (preparedStatus !== undefined) expect(snapshot.cacheStatus, phase).toBe(preparedStatus);
  return snapshot;
}

export async function appendValidMeasurement(path, observed, automationError) {
  if (automationError === null && observed.phase === 'complete' && observed.csvRow) {
    await appendFile(path, observed.csvRow);
  }
}

export function readMeasurementLogs(page) {
  return page.evaluate(async () => {
    const { getLogs } = await import('/src/metrics/logger.js');
    return getLogs();
  });
}

export async function saveAndCheckCsv(page, csvPath, logs, observed) {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15_000 }),
    page.getByRole('button', { name: '実験ログをCSVで保存' }).click(),
  ]);
  await download.saveAs(csvPath);
  observed.downloadSaved = true;
  const csv = await readFile(csvPath, 'utf8');
  const rows = logs.map((log) => columns.map((column) => {
    const cell = String(log[column] ?? '');
    return /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell;
  }).join(',') + '\r\n');
  expect(csv).toBe(csvHeader + rows.join(''));
  return csv.slice(csvHeader.length);
}

export async function measureExperiment(page, settings, csvPath, observed, { beforeCheckpoint } = {}) {
  const { apiPath, strategy, condition, initialCacheState, seed, trialId } = settings;
  observed.phase = 'prepare';
  observed.checkpoints = [];
  observed.navigations = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      observed.navigations.push({ phase: observed.phase, url: frame.url(), timestamp: new Date().toISOString() });
    }
  });
  await page.goto('/');
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.locator('#api-type').selectOption(apiPath);
  await page.locator('#strategy').selectOption(strategy);
  await page.locator('#condition').selectOption(condition);
  await page.locator('#cache-state').selectOption(initialCacheState);
  await page.locator('#seed').fill(seed);
  await page.locator('#trial-id').fill(trialId);
  await checkControls(page, settings, observed, 'before-initialize', beforeCheckpoint);
  observed.phase = 'initialize';
  await page.getByRole('button', { name: 'キャッシュを初期化' }).click();
  const cacheStatus = page.locator('#cache-status');
  await expect(cacheStatus).toHaveText(/^初期化(?:完了|に失敗しました)/);
  const prepared = await checkControls(page, settings, observed, 'after-initialize', beforeCheckpoint);
  expect(prepared.cacheStatus).toMatch(/^初期化完了/);

  observed.upstreamStatuses = [];
  const matchesApi = (response) => new URL(response.url()).pathname === apiPath;
  page.context().on('response', (response) => {
    if (response.request().serviceWorker() && matchesApi(response)) {
      observed.upstreamStatuses.push(response.status());
    }
  });
  page.on('response', (response) => {
    if (matchesApi(response)) {
      observed.fromServiceWorker = response.fromServiceWorker();
      observed.pageStatus = response.status();
    }
  });
  const fetchButton = page.getByRole('button', { name: 'ニュースを取得' });
  await checkControls(page, settings, observed, 'before-fetch', beforeCheckpoint, prepared.cacheStatus);
  observed.phase = 'fetch';
  await fetchButton.click();
  await expect(fetchButton).toBeEnabled({ timeout: 15_000 });

  observed.phase = 'log';
  observed.logs = await readMeasurementLogs(page);
  expect(observed.logs).toHaveLength(1);
  const [log] = observed.logs;
  observed.logDifferences = conditionDifferences({ ...settings, requestType: 'list' }, log);

  observed.phase = 'csv';
  observed.csvRow = await saveAndCheckCsv(page, csvPath, observed.logs, observed);

  observed.phase = 'verify-log';
  if (Object.keys(observed.logDifferences).length) {
    throw new Error(`Condition mismatch in measurement log: ${JSON.stringify(observed.logDifferences)}`);
  }
  observed.phase = 'verify-response';
  expect(observed.fromServiceWorker).toBe(true);
  expect(log.responseStatus).toBe(observed.pageStatus);
  expect(Number.isFinite(log.durationMs)).toBe(true);
  expect(log.durationMs).toBeGreaterThanOrEqual(0);
  const newsList = page.locator('#news-list');
  if (log.outcome === 'success') {
    await expect(newsList.getByRole('listitem').first()).toBeVisible();
  } else {
    expect(log.outcome).toBe('failure');
    await expect(newsList).toHaveText(/^ニュースを取得できませんでした/);
  }
  observed.phase = 'complete';
  return log;
}
