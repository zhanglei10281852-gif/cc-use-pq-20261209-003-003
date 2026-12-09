import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { withBench } from '../src/bench/build.js';
import { captureRun, LIVE_SCENARIOS, observeLive, openLiveSession } from '../src/capture/session.js';
import {
  decodeObservation, encodeObservation, makeObservation, OBSERVATION_SCHEMA, ObservationBook,
} from '../src/cases/watchbook.js';
import { decodeCase, makeCase, Vault } from '../src/cases/vault.js';
import { assessObservation } from '../src/evidence/verdict.js';
import { validateInstant, WATCH_SIZE } from '../src/evidence/watch.js';

let bench;
let close;
let lifetime;
const fixtures = {};

before(async () => {
  const available = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  close = stopped.resolve;
  lifetime = withBench(async (workspace) => {
    bench = workspace;
    const started = new Date().toISOString();
    fixtures.normal = await observeLive(bench, 'normal', 300);
    fixtures.draft = await observeLive(bench, 'draft', 250);
    fixtures.switching = await observeLive(bench, 'switching', 200);
    const refused = await observeLive(bench, 'contended', 200).then(() => null, (error) => error);
    const ended = await observeLive(bench, 'exiting', 200).then(() => null, (error) => error);
    fixtures.refused = { error: refused, at: new Date().toISOString() };
    fixtures.ended = { error: ended, at: new Date().toISOString() };
    fixtures.capture = await captureRun(bench, 'normal');
    fixtures.trial = makeCase({ id: 'checkpoint', site: 'nursery', condition: 'normal', capture: fixtures.capture });
    fixtures.started = started;
    available.resolve();
    await stopped.promise;
  });
  lifetime.catch(available.reject);
  await available.promise;
});

after(async () => {
  close();
  await lifetime;
});

function record(id, result, site = 'nursery', condition = 'normal', scenario = 'normal') {
  return makeObservation({ id, site, condition, scenario, result });
}

test('a steady controller yields one complete instant, not a record spliced from two moments', async () => {
  const observation = fixtures.normal;
  assert.equal(observation.policy, 'vent-watch/1');
  assert.equal(observation.process.pid > 1, true);
  assert.equal(observation.instant.sequence % 2, 0);
  assert.equal(observation.instant.phase, 2);
  assert.equal(observation.instant.readings.ambient, 215);
  assert.equal(observation.instant.readings.inlet, 225);
  assert.equal(observation.instant.provider.symbol, 'quiet_profile');
  assert.equal(observation.elapsedMs <= observation.windowMs + 50, true);
  assert.equal(observation.attempts >= 1, true);
  const raw = Buffer.from(observation.instant.raw, 'hex');
  assert.equal(raw.length, WATCH_SIZE);
  assert.deepEqual(validateInstant(observation.instant, { phase: 2 }), observation.instant);
  const verdict = assessObservation(observation, 'nursery', 'normal');
  assert.equal(verdict.outcome, 'accepted');
  assert.equal(verdict.basis, 'single-complete-control-instant');
});

test('readings, actual policy and execution image all belong to the accepted instant', async () => {
  const observation = fixtures.draft;
  const { readings, provider, images, pointer, frame } = observation.instant;
  assert.equal(readings.ambient, 128);
  assert.equal(readings.inlet, 141);
  assert.equal(readings.duty, 61);
  assert.equal(provider.role, 'fresh');
  assert.equal(provider.symbol, 'fresh_profile');
  const image = images.find(({ role }) => role === 'fresh');
  assert.equal(provider.buildId, image.buildId);
  assert.equal(provider.relative, '0x1100');
  assert.equal(pointer, '0x' + (BigInt(image.bias) + BigInt(provider.relative)).toString(16));
  assert.equal(frame.relative, '0x4080');
  assert.equal(assessObservation(observation, 'nursery', 'draft').outcome, 'accepted');
});

test('a request that lands in a short switch never mixes moments and remains internally consistent', async () => {
  const observation = fixtures.switching;
  const { readings, provider } = observation.instant;
  // Either complete quiet instant or complete cold-air instant is acceptable;
  // a mix (cold ambient with quiet duty) never is.
  const complete = (readings.ambient === 215 && readings.inlet === 225 && readings.duty === 35 &&
    provider.symbol === 'quiet_profile') ||
    (readings.ambient === 128 && readings.inlet === 141 && readings.duty === 61 &&
      provider.symbol === 'fresh_profile');
  assert.equal(complete, true);
  assert.equal(observation.instant.phase, 2);
  assert.equal(observation.instant.sequence % 2, 0);
  assert.equal(validateInstant(observation.instant, { phase: 2 }), observation.instant);
});

test('a controller that keeps running past a busy window returns retryable evidence and later settles', async () => {
  const session = await openLiveSession(bench, 'contended', { windowMs: 200 });
  try {
    const refused = await session.observe(200).then(() => null, (error) => error);
    assert.equal(refused.code, 'UNRELIABLE');
    assert.equal(refused.failure.process.pid, session.pid);
    assert.equal(refused.failure.attempts >= 1, true);
    assert.equal(refused.failure.elapsedMs <= 250, true);
    // The controller is still running; after its in-flight update completes,
    // a later request on the same process sees one settled instant.
    await new Promise((resolve) => setTimeout(resolve, 900));
    const settled = await session.observe(1000);
    assert.equal(settled.instant.phase, 2);
    assert.equal(settled.instant.provider.symbol, 'fresh_profile');
    assert.equal(settled.process.pid, session.pid);
    assert.equal(settled.instant.sequence % 2, 0);
  } finally {
    await session.close();
  }
});

test('a controller that stops during a request is reported as ended, not as a slow window', async () => {
  const ended = fixtures.ended.error;
  assert.equal(ended.code, 'ENDED');
  assert.equal(ended.failure.windowMs, 200);
  assert.equal(ended.failure.process.pid > 1, true);
});

test('only the 100 to 1000 ms window is accepted and invalid requests change nothing', async () => {
  for (const window of [99, 1001]) {
    await assert.rejects(observeLive(bench, 'normal', window), { code: 'INPUT' });
    await assert.rejects(openLiveSession(bench, 'normal', { windowMs: window }), { code: 'INPUT' });
  }
  await assert.rejects(observeLive(bench, 'remote', 200), { code: 'INPUT' });
  assert.deepEqual([...LIVE_SCENARIOS].sort(),
    ['blocked', 'contended', 'draft', 'exiting', 'normal', 'switching']);
  assert.deepEqual((await readdir(bench.directory)).sort(), ['controller', 'fresh.so', 'quiet.so']);
});

function documentSequence(body) {
  return body.observation.instant.sequence % 2;
}

test('the duty log keeps reliable evidence and shows when no reliable evidence was obtained', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vent-watch-'));
  try {
    const book = new ObservationBook(root);
    const reliable = record('steady', fixtures.normal);
    const retry = makeObservation({ id: 'busy', site: 'nursery', condition: 'draft', scenario: 'contended',
      failure: fixtures.refused.error });
    const ended = makeObservation({ id: 'gone', site: 'nursery', condition: 'normal', scenario: 'exiting',
      failure: fixtures.ended.error });
    assert.equal(retry.outcome, 'retry');
    assert.equal(ended.outcome, 'ended');
    await book.put(reliable);
    await book.put(retry);
    await book.put(ended);

    const reopened = new ObservationBook(root);
    const retrieved = await reopened.get('steady');
    assert.equal(retrieved.reliable, true);
    const listed = await reopened.list();
    assert.deepEqual(listed.map(({ id, outcome }) => [id, outcome]),
      [['busy', 'retry'], ['gone', 'ended'], ['steady', 'reliable']]);
    assert.equal(listed[0].reason, 'No complete control instant was observed within 200 ms');
    assert.equal(documentSequence(await reopened.get('steady')), 0);
    // Reliable evidence is final; a retryable record can be replaced by proof.
    await assert.rejects(reopened.put(record('steady', fixtures.draft)), { code: 'CONFLICT' });
    const replaced = await reopened.put(record('busy', fixtures.draft, 'nursery', 'draft', 'draft'));
    assert.equal(replaced.outcome, 'reliable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('observation records are sealed, validated against their instant and leave trial archives untouched', async () => {
  const text = encodeObservation(record('sample', fixtures.draft, 'nursery', 'draft', 'draft'));
  assert.equal(decodeObservation(text, 'sample').outcome, 'reliable');
  assert.throws(() => decodeObservation(text, 'other'), { code: 'EVIDENCE' });

  const spliced = structuredClone(record('sample', fixtures.draft, 'nursery', 'draft', 'draft'));
  spliced.observation.instant.readings.duty++;
  assert.throws(() => encodeObservation(spliced), { code: 'EVIDENCE', message: /raw/ });

  const unsigned = structuredClone(record('sample', fixtures.draft, 'nursery', 'draft', 'draft'));
  unsigned.observation.instant.sequence++;
  assert.throws(() => encodeObservation(unsigned), { code: 'EVIDENCE', message: /instant/ });

  const forgedVerdict = structuredClone(record('sample', fixtures.draft, 'nursery', 'draft', 'draft'));
  forgedVerdict.verdict.outcome = 'review';
  assert.throws(() => encodeObservation(forgedVerdict), { code: 'EVIDENCE', message: /verdict/ });

  const relabel = structuredClone(record('sample', fixtures.draft, 'nursery', 'draft', 'draft'));
  relabel.condition = 'normal';
  assert.throws(() => encodeObservation(relabel), { code: 'EVIDENCE', message: /verdict/ });

  const root = await mkdtemp(join(tmpdir(), 'vent-watch-archive-'));
  try {
    const vault = new Vault(root);
    const before = JSON.stringify(fixtures.trial);
    await vault.insert(fixtures.trial);
    const onDisk = await readFile(vault.path('checkpoint'), 'utf8');
    const book = new ObservationBook(root);
    await book.put(record('steady', fixtures.normal));
    assert.equal(await readFile(vault.path('checkpoint'), 'utf8'), onDisk);
    assert.deepEqual(decodeCase(onDisk, 'checkpoint'), JSON.parse(before));
    assert.deepEqual((await readdir(book.directory)).sort(), ['steady.json']);
    assert.notEqual(OBSERVATION_SCHEMA, fixtures.trial.schema);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an observation is evidence for a switching event but not a substitute for a complete trial', async () => {
  const observation = fixtures.draft;
  assert.equal(assessObservation(observation, 'nursery', 'draft').outcome, 'accepted');
  // The same instant judged under a different condition is a review finding.
  const asNormal = assessObservation(observation, 'nursery', 'normal');
  assert.equal(asNormal.outcome, 'review');
  assert.deepEqual(asNormal.concerns.map(({ code }) => code), ['SETTLED_PROVIDER', 'SETTLED_DUTY']);
  assert.equal(fixtures.trial.verdict.policy, 'vent-commissioning/1');
  assert.equal(fixtures.trial.capture.samples.length, 2);
});

test('malformed stored observations stay visible but unreadable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vent-watch-broken-'));
  try {
    const book = new ObservationBook(root);
    await book.put(record('good', fixtures.normal));
    const path = book.path('good');
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    parsed.body.attempts = parsed.body.attempts + 1;
    await writeFile(path, JSON.stringify(parsed));
    await assert.rejects(book.get('good'), { code: 'EVIDENCE', message: /seal/ });
    assert.deepEqual(await book.list(), [{ id: 'good', unreadable: 'EVIDENCE' }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
