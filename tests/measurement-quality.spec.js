import { readFile, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { appendValidMeasurement, csvHeader, measureExperiment } from './measure-experiment.js';

const settings = {
  apiPath: '/api/static-info',
  strategy: 'freshness-aware',
  condition: 'unstable',
  initialCacheState: 'cold',
  seed: '101',
  trialId: '1002',
};

test('A #121 settings stay consistent and produce a valid CSV row', async ({ page }, testInfo) => {
  const observed = {};
  const log = await measureExperiment(page, settings, testInfo.outputPath('download.csv'), observed);
  expect(observed.checkpoints.map(({ phase }) => phase)).toEqual([
    'before-initialize', 'after-initialize', 'before-fetch',
  ]);
  expect(observed.checkpoints.every(({ values }) => Object.keys(settings)
    .every((field) => values[field] === settings[field]))).toBe(true);
  expect(observed.logDifferences).toEqual({});
  expect(log).toMatchObject({ ...settings, outcome: 'success', responseStatus: 200 });
  const aggregate = testInfo.outputPath('valid-measurements.csv');
  await writeFile(aggregate, csvHeader);
  await appendValidMeasurement(aggregate, observed, null);
  expect(await readFile(aggregate, 'utf8')).toBe(csvHeader + observed.csvRow);
});

const faults = [
  {
    phase: 'before-initialize',
    field: 'trialId',
    actual: '1003',
    inject: (page) => page.locator('#trial-id').fill('1003'),
  },
  {
    phase: 'after-initialize',
    field: 'condition',
    actual: 'severe',
    inject: (page) => page.locator('#condition').selectOption('severe'),
  },
  {
    phase: 'before-fetch',
    field: 'seed',
    actual: '1',
    inject: (page) => page.reload(),
  },
];

for (const { phase, field, actual, inject } of faults) {
  test(`A #121 rejects a condition change at ${phase} before fetching news`, async ({ page }, testInfo) => {
    const observed = {};
    const measurement = measureExperiment(page, settings, testInfo.outputPath('download.csv'), observed, {
      async beforeCheckpoint(checkpoint) {
        if (checkpoint === phase) await inject(page);
      },
    });
    await expect(measurement).rejects.toThrow(`Condition mismatch at ${phase}`);
    expect(observed.phase).toBe(phase);
    expect(observed.checkpoints.at(-1).differences[field]).toEqual({ expected: settings[field], actual });
    if (phase === 'before-fetch') {
      expect(observed.navigations.map((navigation) => navigation.phase)).toEqual(['prepare', 'before-fetch']);
    }
    const logs = await page.evaluate(async () => {
      const { getLogs } = await import('/src/metrics/logger.js');
      return getLogs();
    });
    expect(logs).toEqual([]);
  });
}

test('A #121 detects drift during the fetch click and excludes the row from the aggregate', async ({ page }, testInfo) => {
  const observed = {};
  const download = testInfo.outputPath('mismatched-download.csv');
  const measurement = measureExperiment(page, settings, download, observed, {
    async beforeCheckpoint(phase) {
      if (phase !== 'before-fetch') return;
      // The capture listener changes the seed after the final check, before the app reads it.
      await page.locator('#fetch-news').evaluate((button) => {
        button.addEventListener('click', () => {
          document.getElementById('seed').value = '1';
        }, { capture: true, once: true });
      });
    },
  });
  await expect(measurement).rejects.toThrow('Condition mismatch in measurement log');
  expect(observed.phase).toBe('verify-log');
  expect(observed.checkpoints.at(-1).differences).toEqual({});
  expect(observed.logDifferences.seed).toEqual({ expected: '101', actual: '1' });
  expect(observed.downloadSaved).toBe(true);
  expect(await readFile(download, 'utf8')).toBe(csvHeader + observed.csvRow);
  const aggregate = testInfo.outputPath('valid-measurements.csv');
  await writeFile(aggregate, csvHeader);
  await appendValidMeasurement(aggregate, observed, { phase: observed.phase });
  expect(await readFile(aggregate, 'utf8')).toBe(csvHeader);
});
