import { strategies } from './pilot-plan.js';

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify(keyOf(row));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function statistics(values) {
  const count = values.length;
  if (!count) return { mean: null, median: null, sampleSd: null, iqr: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / count;
  const squared = values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  function percentile(fraction) {
    const index = (count - 1) * fraction;
    const lower = Math.floor(index);
    return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
  }
  return {
    mean,
    median: percentile(0.5),
    sampleSd: count > 1 ? Math.sqrt(squared / (count - 1)) : null,
    iqr: count > 1 ? percentile(0.75) - percentile(0.25) : null,
  };
}

function conditionOf({ settings: { apiPath, condition, initialCacheState } }) {
  return { apiPath, condition, initialCacheState };
}

function summarizeGroup(rows) {
  const measurements = rows.filter((row) => row.automationError === null);
  const successes = measurements.filter(({ log }) => log.outcome === 'success');
  const violations = successes.filter(({ log }) => log.stalenessViolation === true).length;
  const assessable = successes.filter(({ log }) => typeof log.stalenessViolation === 'boolean').length;
  return {
    trialCount: rows.length,
    validCount: measurements.length,
    automationFailures: rows.length - measurements.length,
    successes: successes.length,
    failures: measurements.length - successes.length,
    successRate: measurements.length ? successes.length / measurements.length : null,
    violations,
    assessable,
    freshnessUnknown: successes.length - assessable,
    violationRate: assessable ? violations / assessable : null,
    durationMs: statistics(successes.map(({ log }) => log.durationMs)),
  };
}

function pairedComparisons(rows) {
  const output = [];
  for (const [key, conditionRows] of groupBy(rows, conditionOf)) {
    const successes = new Map(conditionRows
      .filter((row) => row.automationError === null && row.log.outcome === 'success')
      .map(({ settings, log }) => [`${settings.strategy}/${settings.trialId}`, log.durationMs]));
    for (const [index, left] of strategies.entries()) {
      for (const right of strategies.slice(index + 1)) {
        const pairs = [];
        for (let trialId = 1; trialId <= 10; trialId++) {
          const a = successes.get(`${left}/${trialId}`);
          const b = successes.get(`${right}/${trialId}`);
          if (a !== undefined && b !== undefined) pairs.push({ trialId, differenceMs: a - b });
        }
        output.push({
          ...JSON.parse(key), left, right, comparableSuccesses: pairs.length, pairs,
          differenceMs: statistics(pairs.map((pair) => pair.differenceMs)),
        });
      }
    }
  }
  return output;
}

export function buildSummary(experiment, rows, elapsedMs) {
  const groups = groupBy(rows, (row) => ({
    ...conditionOf(row),
    strategy: row.settings.strategy,
    ...(experiment === 'A' ? { simulatedStatus: row.simulatedStatus } : {}),
  }));
  return {
    experiment, elapsedMs,
    notes: {
      duration: 'Successful displays only. Sample SD (n-1), linearly interpolated quartiles.',
      singleton: 'SD and IQR are unavailable for fewer than two successful displays.',
      freshness: 'Violations divided by successes with a known freshness judgment.',
      ...(experiment === 'A'
        ? { sampling: 'Deliberately selected 200 and 503 trials. Rates are not estimates under 30% network failure.' }
        : { differences: 'Left duration minus right duration for the same successful trial ID.' }),
    },
    overall: summarizeGroup(rows),
    conditions: Array.from(groups, ([key, group]) => ({ ...JSON.parse(key), ...summarizeGroup(group) })),
    ...(experiment === 'B' ? { pairedComparisons: pairedComparisons(rows) } : {}),
  };
}

// Summary columns are separate from the application's fixed 17-column CSV.
export function summaryCsv(conditions) {
  const rows = conditions.map(({ durationMs, ...row }) => ({
    ...row, meanMs: durationMs.mean, medianMs: durationMs.median,
    sampleSdMs: durationMs.sampleSd, iqrMs: durationMs.iqr,
  }));
  if (rows.length === 0) return '';
  const columns = Object.keys(rows[0]);
  return '\uFEFF' + [columns, ...rows.map((row) => columns.map((column) => row[column] ?? ''))]
    .map((cells) => cells.join(',')).join('\r\n') + '\r\n';
}
