import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { measureExperiment, readMeasurementLogs, saveAndCheckCsv } from './measure-experiment.js';

const seed = '101';
const condition = 'severe';
const apis = {
  emergency: { strategy: 'network-first', age: 60, article: 'news-001' },
  important: { strategy: 'freshness-aware', age: 600, article: 'news-002' },
  articles: { strategy: 'freshness-aware', age: 1800, article: 'news-004' },
  'static-info': { strategy: 'cache-first', age: 86400, article: 'news-003' },
};

function simulatedStatus(path, trialId) {
  const digest = createHash('sha256')
    .update(JSON.stringify([seed, trialId, path, condition])).digest();
  return digest.readUInt32BE(4) / 2 ** 32 < 0.3 ? 503 : 200;
}

function selectTrial(paths, status) {
  for (let index = 1001; index < 2000; index++) {
    const trialId = String(index);
    if (paths.every((path) => simulatedStatus(path, trialId) === status)) return trialId;
  }
  throw new Error(`No deterministic ${status} trial for ${paths.join(', ')}`);
}

function dispatchLog(context) {
  const messages = [];
  context.on('console', (message) => {
    if (message.worker()) messages.push(message.text());
  });
  return (path, strategy) => expect.poll(() => messages.some((message) =>
    message.startsWith(`cache strategy: api-custom -> ${strategy} `)
      && new URL(message.split(' ').at(-1)).pathname === path,
  )).toBe(true);
}

async function checkWarning(container, expected) {
  const warning = container.getByRole('status').filter({ hasText: 'この情報は保存から許容時間を超えています。' });
  await expect(warning).toHaveCount(expected ? 1 : 0);
}

// API, initial state, potential upstream status, actual source, violation, also check detail.
const cases = [
  ['emergency', 'fresh', 200, 'network', false, true],
  ['emergency', 'fresh', 503, 'cache-fallback', false],
  ['important', 'fresh', 503, 'cache', false, true],
  ['important', 'expired', 200, 'network', false],
  ['articles', 'fresh', 503, 'cache', false],
  ['articles', 'expired', 503, 'cache-fallback', true, true],
  ['static-info', 'fresh', 503, 'cache', false],
  ['static-info', 'expired', 503, 'cache', true, true],
  ...Object.keys(apis).flatMap((api) => [
    [api, 'cold', 200, 'network', false],
    [api, 'cold', 503, 'network', null],
  ]),
];

for (const [api, initialCacheState, upstreamStatus, responseSource, stalenessViolation, checkDetail] of cases) {
  const { strategy, age, article } = apis[api];
  const apiPath = `/api/${api}`;
  const detailPath = `${apiPath}/${article}`;
  const trialId = selectTrial(checkDetail ? [apiPath, detailPath] : [apiPath], upstreamStatus);
  const settings = { apiPath, strategy: 'api-custom', condition, initialCacheState, seed, trialId };
  const responseStatus = initialCacheState === 'cold' ? upstreamStatus : 200;
  const outcome = responseStatus === 200 ? 'success' : 'failure';
  const expected = { responseSource, responseStatus, outcome, stalenessViolation, maxStalenessSec: age };
  const upstream = responseSource === 'cache' ? [] : [upstreamStatus];

  test(`api-custom ${api} ${initialCacheState} modeled=${upstreamStatus} trial=${trialId}`, async ({ page, context }, testInfo) => {
    const verifyDispatch = dispatchLog(context);
    const observed = {};
    const listLog = await measureExperiment(page, settings, testInfo.outputPath('list.csv'), observed);
    expect(listLog).toMatchObject(expected);
    expect(observed.upstreamStatuses).toEqual(upstream);
    await verifyDispatch(apiPath, strategy);
    const list = page.locator('#news-list');
    await checkWarning(list, stalenessViolation === true);
    if (!checkDetail) return;

    const detailUpstream = [];
    context.on('response', (response) => {
      if (response.request().serviceWorker() && new URL(response.url()).pathname === detailPath) {
        detailUpstream.push(response.status());
      }
    });
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => new URL(candidate.url()).pathname === detailPath),
      list.getByRole('button').click(),
    ]);
    expect(response.fromServiceWorker()).toBe(true);
    expect(response.status()).toBe(responseStatus);
    const detail = page.locator('#article-detail');
    await expect(detail.getByRole('heading')).toBeVisible();
    await checkWarning(detail, stalenessViolation === true);
    expect(detailUpstream).toEqual(upstream);
    await verifyDispatch(detailPath, strategy);
    const logs = await readMeasurementLogs(page);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toEqual(listLog);
    expect(logs[1]).toMatchObject({ ...settings, ...expected, apiPath: detailPath, requestType: 'detail' });
    expect(Number.isFinite(logs[1].durationMs)).toBe(true);
    await saveAndCheckCsv(page, testInfo.outputPath('list-and-detail.csv'), logs, {});
  });
}

test('api-custom rejects paths outside the four list and detail shapes', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const upstream = [];
  context.on('request', (request) => {
    if (request.serviceWorker() && new URL(request.url()).pathname.startsWith('/api')) {
      upstream.push(request.url());
    }
  });
  for (const path of ['/api', '/api/constructor', '/api/articles-extra', '/api/static-info/', '/api/emergency/news-001/extra']) {
    const [body, response] = await Promise.all([
      page.evaluate(async (pathname) => {
        const response = await fetch(pathname, { headers: { 'X-Cache-Strategy': 'api-custom' } });
        return response.text();
      }, path),
      page.waitForResponse((candidate) => new URL(candidate.url()).pathname === path),
    ]);
    expect(response.fromServiceWorker()).toBe(true);
    expect(response.status()).toBe(404);
    expect(body).toBe('Unknown API path');
  }
  expect(upstream).toEqual([]);
});
