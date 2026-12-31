import { pathToFileURL } from 'node:url';
import { baseline } from './compat.mjs';

// Only compare independently verified samples of the same workload.
export function compare(before, after) {
  return Object.fromEntries(['bytes', 'units', 'lamports'].map(field => {
    const valid = x => typeof before?.workload === 'string' && before.workload.length > 0 &&
      before.workload === after?.workload && x?.status === 'verified' && Number.isSafeInteger(x[field]) && x[field] >= 0;
    return [field, valid(before) && valid(after) ? after[field] - before[field] : 'unavailable'];
  }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await baseline();
  for (const [kind, sample] of Object.entries(report.samples)) {
    sample.workload = kind + '-' + sample.signature;
    sample.nativeDelta = compare(sample, report.nativePQ);
  }
  console.log(JSON.stringify(report, null, 2));
}
