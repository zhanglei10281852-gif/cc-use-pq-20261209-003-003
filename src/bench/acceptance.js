import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execute } from '../cli.js';

const cli = promisify(execFile);

const directory = await mkdtemp(join(tmpdir(), 'vent-acceptance-'));

async function trial(id, condition, site = 'nursery') {
  return execute(['run', '--store', directory, '--id', id, '--site', site, '--condition', condition]);
}

async function watch(id, condition, scenario, windowMs, site = 'nursery') {
  return execute(['observe', '--store', directory, '--id', id, '--site', site,
    '--condition', condition, '--scenario', scenario, '--window', String(windowMs)]);
}

function observation(body) {
  return {
    id: body.id,
    outcome: body.outcome,
    reliable: body.reliable,
    windowMs: body.windowMs,
    attempts: body.attempts,
    instant: body.reliable ? {
      sequence: body.instant.sequence,
      phase: body.instant.phase,
      readings: body.instant.readings,
      provider: body.instant.provider,
    } : null,
    reason: body.reason,
  };
}

function snapshot(body) {
  return {
    condition: body.condition,
    site: body.site,
    outcome: body.verdict.outcome,
    concerns: body.verdict.concerns,
    elapsedMs: body.capture.elapsedMs,
    phases: body.capture.samples.map(({ phase, provider, readings, images, frame, pointer }) => ({
      phase, provider, readings, frame, pointer,
      builds: images.map(({ role, buildId }) => ({ role, buildId })),
    })),
  };
}

try {
  const normal = await trial('normal', 'normal');
  const draft = await trial('draft', 'draft');
  const reserve = await trial('blocked', 'blocked');
  const review = await trial('review', 'normal', 'residence');
  await trial('repeat', 'normal');
  assert.equal(normal.verdict.outcome, 'accepted');
  assert.equal(draft.verdict.outcome, 'accepted');
  assert.equal(reserve.verdict.outcome, 'expected-reserve');
  assert.equal(review.verdict.outcome, 'review');
  assert.equal(draft.capture.samples[1].provider.role, 'fresh');
  assert.equal(reserve.capture.samples[1].provider.role, 'controller');
  assert.equal(normal.capture.samples[1].images[0].sha256, draft.capture.samples[1].images[0].sha256);
  const recover = await execute(['show', '--store', directory, '--id', 'draft']);
  assert.deepEqual(recover, draft);
  const comparisons = [];
  for (const candidate of ['repeat', 'draft', 'review']) {
    comparisons.push(await execute(['compare', '--store', directory, '--baseline', 'normal', '--candidate', candidate]));
  }
  assert.deepEqual(comparisons.map(({ result }) => result), ['equivalent', 'incomparable', 'incomparable']);
  const attestation = await execute(['attest', '--store', directory, '--id', 'draft']);
  assert.equal(attestation.result, 'confirmed');
  const coverage = await execute(['coverage', '--store', directory, '--anchor', 'normal']);
  assert.equal(coverage.disposition, 'incomplete');
  assert.equal(coverage.obligations.filter(({ disposition }) => disposition === 'covered').length, 3);
  const index = await execute(['list', '--store', directory, '--limit', '2']);
  assert.equal(index.items.length, 2);
  assert.equal(index.next, 'draft');
  await assert.rejects(trial('normal', 'blocked'), { code: 'CONFLICT' });

  // Field observations: a steady condition, a request during a short switch,
  // a retryable busy window and an ended controller.  These never enter the
  // trial archive or the acceptance-coverage calculation.
  const steady = await watch('steady', 'normal', 'normal', 300);
  const switching = await watch('switching', 'draft', 'switching', 200);
  async function failingWatch(id, condition, scenario, windowMs) {
    return cli(process.execPath, ['src/cli.js', 'observe', '--store', directory, '--id', id,
      '--site', 'nursery', '--condition', condition, '--scenario', scenario, '--window', String(windowMs)],
    { cwd: new URL('../..', import.meta.url).pathname, encoding: 'utf8', timeout: 10_000 })
      .then(({ stdout }) => JSON.parse(stdout), (error) => {
        assert.equal(error.stdout.trim().length > 0, true);
        return { body: JSON.parse(error.stdout), status: error.code };
      });
  }
  const busy = await failingWatch('busy', 'draft', 'contended', 150);
  const ended = await failingWatch('ended', 'normal', 'exiting', 200);
  assert.equal(steady.outcome, 'reliable');
  assert.equal(steady.instant.phase, 2);
  assert.equal(steady.instant.provider.symbol, 'quiet_profile');
  assert.equal(switching.outcome, 'reliable');
  assert.equal(switching.instant.sequence % 2, 0);
  assert.equal(busy.body?.outcome, 'retry');
  assert.equal(busy.status, 75);
  assert.equal(ended.body?.outcome, 'ended');
  assert.equal(ended.status, 69);
  const watchbook = await execute(['watch', '--store', directory]);
  assert.deepEqual(watchbook.items.map(({ id, outcome }) => [id, outcome]),
    [['busy', 'retry'], ['ended', 'ended'], ['steady', 'reliable'], ['switching', 'reliable']]);
  const steadyAgain = await execute(['watch', '--store', directory, '--id', 'steady']);
  assert.equal(steadyAgain.reliable, true);
  assert.equal(steadyAgain.instant.phase, 2);
  const busyAgain = await execute(['watch', '--store', directory, '--id', 'busy']);
  assert.equal(busyAgain.evidence, 'none');
  const coverageAfter = await execute(['coverage', '--store', directory, '--anchor', 'normal']);
  assert.deepEqual(coverageAfter.obligations.map(({ disposition }) => disposition),
    coverage.obligations.map(({ disposition }) => disposition));
  assert.equal(coverageAfter.scanned, coverage.scanned);

  console.log(JSON.stringify({
    trials: [normal, draft, reserve, review].map(snapshot),
    comparisons, attestation, coverage, index,
    observations: [observation(steady), observation(switching), observation(busy.body), observation(ended.body)],
    watch: watchbook.items,
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
