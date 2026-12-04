import { expect, test } from '@playwright/test';
import { measureExperiment } from './measure-experiment.js';

const seed = '7';

// API, strategy, condition, initial state, trial, displayed source, freshness violation.
const cases = [
  ['emergency', 'cache-first', 'severe', 'cold', '1', 'network', false],
  ['emergency', 'network-first', 'severe', 'cold', '9', 'network', null],
  ['emergency', 'freshness-aware', 'severe', 'age-30', '9', 'cache', false],
  ['emergency', 'cache-first', 'unstable', 'expired', '4', 'cache', true],
  ['emergency', 'network-first', 'unstable', 'expired', '4', 'cache-fallback', true],
  ['emergency', 'freshness-aware', 'unstable', 'expired', '4', 'cache-fallback', true],
  ['important', 'freshness-aware', 'severe', 'expired', '1', 'network', false],
  ['articles', 'cache-first', 'severe', 'age-3600', '1', 'cache', true],
  ['static-info', 'cache-first', 'severe', 'expired', '1', 'cache', true],
  ['static-info', 'freshness-aware', 'severe', 'expired', '1', 'network', false],
];

for (const [index, scenario] of cases.entries()) {
  const [api, strategy, condition, initialCacheState, trialId, responseSource, stalenessViolation] = scenario;
  const number = String(index + 1).padStart(2, '0');
  const apiPath = `/api/${api}`;
  const responseStatus = number === '02' ? 503 : 200;
  const outcome = responseStatus === 200 ? 'success' : 'failure';

  // Playwright's page and context fixtures are fresh for each test.
  test(`${number} ${api} ${strategy} ${condition} ${initialCacheState} trial=${trialId}`, async ({ page }, testInfo) => {
    const csvPath = testInfo.outputPath(`case-${number}.csv`);
    const observed = {};
    const log = await measureExperiment(page, {
      apiPath, strategy, condition, initialCacheState, seed, trialId,
    }, csvPath, observed);
    await testInfo.attach('csv', { path: csvPath, contentType: 'text/csv' });
    await testInfo.attach('logs', { body: JSON.stringify(observed.logs, null, 2), contentType: 'application/json' });

    expect(observed.upstreamStatuses).toEqual(
      responseSource === 'cache' ? [] : [responseSource === 'cache-fallback' ? 503 : responseStatus],
    );
    expect(log).toMatchObject({
      outcome, responseStatus, responseSource, stalenessViolation,
      error: outcome === 'failure' ? 'HTTP 503' : null,
    });
    console.log(`Case ${number}: durationMs=${log.durationMs.toFixed(2)} ms; CSV matched`);
  });
}
