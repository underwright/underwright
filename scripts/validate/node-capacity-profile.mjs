#!/usr/bin/env node
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const { capacityDecision, hostProfileFromStats, recommendedConcurrency } = await import(pathToFileURL(join(root, 'dist/node-capacity.js')).href);

const GiB = 1024 ** 3;
let failed = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failed++;
}
const profile = (overrides = {}) => hostProfileFromStats({
  cores: 8,
  totalmemBytes: 32 * GiB,
  freememBytes: 24 * GiB,
  loadavg1: 1,
  cgroupMemoryMaxBytes: null,
  cgroupMemoryCurrentBytes: null,
  ...overrides,
});

// Positive: the old hardcoded single-slot behavior is gone when the host and
// harness inventory support more parallelism.
const ample = profile();
check('positive: ample host recommends resource-based concurrency', recommendedConcurrency(ample, 3) === 4, `got ${recommendedConcurrency(ample, 3)}`);

// Positive: a cgroup ceiling lower than host memory is authoritative.
const cgroup = profile({ cgroupMemoryMaxBytes: 6 * GiB, cgroupMemoryCurrentBytes: GiB });
check('positive: cgroup v2 ceiling constrains recommendation', recommendedConcurrency(cgroup, 8) === 2, `got ${recommendedConcurrency(cgroup, 8)}`);

// Positive: explicit operator pin wins over the host recommendation.
const pinned = capacityDecision(ample, 8, 2);
check('positive: operator concurrency pin wins', pinned.concurrency === 2 && pinned.source === 'config-pin', JSON.stringify(pinned));

// Negative: pressure must not recommend the old/high capacity.
const pressured = profile({ freememBytes: 2 * GiB, loadavg1: 24 });
check('negative: memory/cpu pressure fails closed', recommendedConcurrency(pressured, 8) === 1, `got ${recommendedConcurrency(pressured, 8)}`);

// Negative: malformed/zero measurements fail closed rather than producing zero
// or nonsensical slot counts.
const malformed = profile({ cores: 0, totalmemBytes: 0, freememBytes: 0, loadavg1: Number.NaN });
check('negative: malformed host readings fail closed to one slot', recommendedConcurrency(malformed, 0) === 1, `got ${recommendedConcurrency(malformed, 0)}`);

// Negative: an out-of-range pin cannot exceed the protocol cap.
const overPinned = capacityDecision(ample, 8, 99);
check('negative: oversized operator pin clamped to protocol cap', overPinned.concurrency === 8, `got ${overPinned.concurrency}`);

if (failed) {
  console.error(`${failed} case(s) failed`);
  process.exit(1);
}
console.log('All cases passed');
