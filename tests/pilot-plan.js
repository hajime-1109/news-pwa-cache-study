import { createHash } from 'node:crypto';

export const seed = '101';
export const strategies = ['cache-first', 'network-first', 'freshness-aware'];
const apiPaths = ['/api/emergency', '/api/important', '/api/articles', '/api/static-info'];
const conditions = ['severe', 'unstable'];

function simulatedStatus(apiPath, condition, trialId) {
  // Match the existing mock's SHA-256 failure sample for severe and unstable.
  const digest = createHash('sha256')
    .update(JSON.stringify([seed, trialId, apiPath, condition])).digest();
  return digest.readUInt32BE(4) / 2 ** 32 < 0.3 ? 503 : 200;
}

function firstTrialIds(apiPath, condition) {
  const trials = new Map();
  for (let id = 1001; trials.size < 2; id++) {
    const trialId = String(id);
    const status = simulatedStatus(apiPath, condition, trialId);
    if (!trials.has(status)) trials.set(status, trialId);
  }
  return [trials.get(200), trials.get(503)];
}

export function createPlan(experiment) {
  const cases = [];
  const apis = experiment === 'A' ? apiPaths : ['/api/emergency', '/api/static-info'];
  for (const apiPath of apis) {
    for (const condition of conditions) {
      const trialIds = experiment === 'A'
        ? firstTrialIds(apiPath, condition)
        : Array.from({ length: 10 }, (_, index) => String(index + 1));
      const states = experiment === 'A' ? ['cold', 'age-300', 'expired']
        : [apiPath === '/api/emergency' ? 'age-30' : 'expired'];
      for (const initialCacheState of states) {
        for (const strategy of strategies) {
          for (const trialId of trialIds) {
            const settings = { apiPath, strategy, condition, initialCacheState, seed, trialId };
            cases.push({ settings, simulatedStatus: simulatedStatus(apiPath, condition, trialId) });
          }
        }
      }
    }
  }
  // Fisher–Yates with an independent, repeatable hash stream for each experiment.
  for (let index = cases.length - 1; index > 0; index--) {
    const hash = createHash('sha256').update(JSON.stringify([seed, experiment, index])).digest();
    const other = Math.floor(hash.readUInt32BE(0) / 2 ** 32 * (index + 1));
    [cases[index], cases[other]] = [cases[other], cases[index]];
  }
  return cases.map((entry, index) => ({ order: index + 1, ...entry }));
}
