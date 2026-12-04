import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { appendValidMeasurement, csvHeader, measureExperiment } from './measure-experiment.js';
import { createPlan, seed } from './pilot-plan.js';
import { buildSummary, summaryCsv } from './pilot-report.js';

const runName = new Date().toISOString().replaceAll(':', '-');
const runDirectory = resolve('pilot-results', runName);
const recovery = process.env.PILOT_RECOVER;
if (recovery && !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\/[AB]$/.test(recovery)) {
  throw new Error('PILOT_RECOVER must be a pilot-results timestamp followed by /A or /B.');
}

for (const experiment of recovery ? [recovery.at(-1)] : ['A', 'B']) {
  test(`Experiment ${experiment}`, async ({ browser, baseURL }) => {
    test.setTimeout(0);
    const startedAt = performance.now();
    const folder = resolve(runDirectory, experiment);
    const downloads = resolve(folder, 'downloads');
    await mkdir(downloads, { recursive: true });

    const originalFolder = recovery ? resolve('pilot-results', recovery) : null;
    const fullPlan = createPlan(experiment);
    const originalRows = originalFolder
      ? (await readFile(resolve(originalFolder, 'attempts.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
      : [];
    if (originalFolder) {
      expect(originalRows.map(({ order, settings, simulatedStatus }) => ({
        order, settings, simulatedStatus,
      }))).toEqual(fullPlan);
    }
    const failedOrders = new Set(originalRows.filter((row) => row.automationError).map((row) => row.order));
    const plan = originalFolder ? fullPlan.filter(({ order }) => failedOrders.has(order)) : fullPlan;
    expect(plan.length).toBeGreaterThan(0);
    const rawPath = resolve(folder, 'measurements.csv');
    const attemptsPath = resolve(folder, 'attempts.jsonl');
    await writeFile(resolve(folder, 'plan.json'), JSON.stringify({
      experiment, seed, shuffle: 'SHA-256 Fisher–Yates', chromium: browser.version(),
      recoverySource: recovery ?? null, cases: plan,
    }, null, 2) + '\n');
    await writeFile(rawPath, csvHeader);
    await writeFile(attemptsPath, '');
    console.log(`Experiment ${experiment}: ${plan.length} trials in ${folder}`);

    const rows = [];
    for (const entry of plan) {
      const caseStartedAt = performance.now();
      const observed = { phase: 'browser' };
      const file = `downloads/${String(entry.order).padStart(3, '0')}.csv`;
      let context;
      let automationError = null;
      try {
        context = await browser.newContext({ baseURL, serviceWorkers: 'allow' });
        context.setDefaultTimeout(15_000);
        const page = await context.newPage();
        await measureExperiment(page, entry.settings, resolve(folder, file), observed);
      } catch (error) {
        automationError = { phase: observed.phase, message: String(error) };
      } finally {
        if (context) {
          try {
            await context.close();
          } catch (error) {
            automationError ??= { phase: 'browser-close', message: String(error) };
          }
        }
      }

      await appendValidMeasurement(rawPath, observed, automationError);
      const row = {
        ...entry,
        observedUpstreamStatuses: observed.upstreamStatuses ?? null,
        pageStatus: observed.pageStatus ?? null,
        log: observed.logs?.[0] ?? null,
        csvFile: observed.downloadSaved ? file : null,
        checkpoints: observed.checkpoints ?? [],
        navigations: observed.navigations ?? [],
        logDifferences: observed.logDifferences ?? null,
        automationError,
        elapsedMs: performance.now() - caseStartedAt,
      };
      rows.push(row);
      await appendFile(attemptsPath, JSON.stringify(row) + '\n');
      if (automationError) {
        console.error(`${experiment} #${entry.order}: automation error (${automationError.phase})`);
      }
      if (rows.length % 20 === 0 || rows.length === plan.length) {
        console.log(`${experiment}: ${rows.length}/${plan.length}`);
      }
    }

    const summary = buildSummary(experiment, rows, performance.now() - startedAt);
    await writeFile(resolve(folder, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    await writeFile(resolve(folder, 'summary.csv'), summaryCsv(summary.conditions));
    console.log(`Experiment ${experiment}: ${summary.overall.validCount} valid, ${(summary.elapsedMs / 1000).toFixed(2)} s`);
    if (originalFolder) {
      const originalSummary = JSON.parse(await readFile(resolve(originalFolder, 'summary.json'), 'utf8'));
      const replacements = new Map(rows.map((row) => [row.order, row]));
      const combined = originalRows.map((row) => replacements.get(row.order) ?? row);
      const reconciled = buildSummary(experiment, combined, originalSummary.elapsedMs + summary.elapsedMs);
      reconciled.recovery = {
        source: recovery, originalAttempts: originalRows.length, recoveryAttempts: rows.length,
        originalAutomationFailures: failedOrders.size,
        originalElapsedMs: originalSummary.elapsedMs, recoveryElapsedMs: summary.elapsedMs,
      };
      const validCsvRows = [];
      for (const row of combined) {
        if (row.automationError) continue;
        const sourceFolder = replacements.has(row.order) ? folder : originalFolder;
        validCsvRows.push((await readFile(resolve(sourceFolder, row.csvFile), 'utf8')).slice(csvHeader.length));
      }
      await writeFile(resolve(folder, 'reconciled-measurements.csv'), csvHeader + validCsvRows.join(''));
      await writeFile(resolve(folder, 'reconciled-summary.csv'), summaryCsv(reconciled.conditions));
      await writeFile(resolve(folder, 'reconciled-summary.json'), JSON.stringify(reconciled, null, 2) + '\n');
    }
    expect(summary.overall.automationFailures).toBe(0);
  });
}
