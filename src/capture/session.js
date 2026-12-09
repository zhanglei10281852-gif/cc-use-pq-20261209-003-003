import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { parseInventory } from '../binary/inventory.js';
import { decodeWatch, describeInstant, WATCH_POLICY, WATCH_SIZE } from '../evidence/watch.js';
import { contextualError, need, TraceError, whole } from '../error.js';
import { childObserver } from './linux.js';

const EXPECTED_PHASES = [1, 2];
const CONDITIONS = new Set(['normal', 'draft', 'blocked']);
const MAX_TRANSCRIPT = 4096;
const MAX_DIAGNOSTICS = 16384;

/*
 * Live scenarios that the self-built bench can run for an active observation.
 * normal, draft and blocked mirror the commissioning conditions; switching
 * flips between two complete control instants; contended keeps one update in
 * flight for longer than the longest permitted window; exiting closes the
 * controller without publishing a settled instant.
 */
export const LIVE_SCENARIOS = new Set(['normal', 'draft', 'blocked', 'switching', 'contended', 'exiting']);

/*
 * A busy observation means the controller is between two control instants or
 * the image is briefly unresolvable.  These are retried inside the window.
 */
const BUSY_ERRORS = new Set(['FRAME', 'MAPS', 'SYMBOL', 'ELF', 'EVIDENCE']);

export function checkCondition(condition) {
  need(CONDITIONS.has(condition), 'INPUT', 'Condition must be normal, draft or blocked');
  return condition;
}

function checkpointChannel(child, timeoutMs) {
  let carry = '';
  let seen = 0;
  let pending;
  let failure;
  let closed;
  let transcriptBytes = 0;
  let diagnostics = Buffer.alloc(0);

  function fail(error) {
    failure ??= error;
    pending?.settle(failure);
  }

  function consume(line) {
    const expected = EXPECTED_PHASES[seen];
    if (expected === undefined || line !== 'HOLD ' + expected || !pending) {
      fail(new TraceError('PROTOCOL', 'Unexpected controller checkpoint announcement'));
      return;
    }
    seen++;
    pending.settle(undefined, expected);
  }

  child.stdout.on('data', (chunk) => {
    transcriptBytes += chunk.length;
    if (transcriptBytes > MAX_TRANSCRIPT) {
      fail(new TraceError('PROTOCOL', 'Checkpoint transcript exceeded its budget'));
      return;
    }
    carry += chunk.toString('latin1');
    let newline = carry.indexOf('\n');
    while (newline !== -1 && !failure) {
      const line = carry.slice(0, newline);
      carry = carry.slice(newline + 1);
      consume(line);
      newline = carry.indexOf('\n');
    }
  });

  child.stderr.on('data', (chunk) => {
    const remaining = MAX_DIAGNOSTICS - diagnostics.length;
    if (remaining > 0) diagnostics = Buffer.concat([diagnostics, chunk.subarray(0, remaining)]);
  });
  child.on('error', (error) => fail(contextualError('CAPTURE', 'Could not launch controller', error)));
  child.stdin.on('error', (error) => fail(contextualError('PROTOCOL', 'Could not release controller', error)));

  const closedPromise = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      closed = { code, signal };
      if (pending || seen !== EXPECTED_PHASES.length || carry.length) {
        const detail = diagnostics.toString('utf8').trim();
        fail(new TraceError('PROTOCOL', 'Controller ended before completing its checkpoint protocol' +
          (detail ? ': ' + detail : '')));
      }
      resolve(closed);
    });
  });

  function next() {
    if (failure) return Promise.reject(failure);
    if (closed) return Promise.reject(new TraceError('PROTOCOL', 'Controller already closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new TraceError('TIMEOUT', 'Timed out waiting for next checkpoint')), timeoutMs);
      pending = {
        settle(error, result) {
          clearTimeout(timer);
          pending = undefined;
          if (error) reject(error);
          else resolve(result);
        },
      };
    });
  }

  async function finish() {
    child.stdin.end('continue\n');
    let timer;
    try {
      const result = await Promise.race([
        closedPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new TraceError('TIMEOUT', 'Controller did not close on release')), timeoutMs);
        }),
      ]);
      if (failure) throw failure;
      need(result.code === 0 && !result.signal, 'PROTOCOL', 'Controller exited unsuccessfully');
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function stop() {
    if (!closed) {
      child.stdin.destroy();
      child.kill('SIGKILL');
      await closedPromise;
    }
  }

  return { next, finish, stop, release: () => child.stdin.write('continue\n') };
}

function elapsed(start) {
  return Math.round((performance.now() - start) * 1000) / 1000;
}

function pauseUntil(deadline, pollMs) {
  const pause = Math.min(pollMs, Math.max(0, deadline - performance.now()));
  if (pause <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, pause));
}

/*
 * A live controller runs its control loop while requests arrive.  It announces
 * READY once and never blocks on stdin; closing stdin asks it to stop.  The
 * transcript and diagnostics stay within fixed budgets.
 */
function liveChannel(child, timeoutMs) {
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let carry = '';
  let announced = false;
  let transcriptBytes = 0;
  let diagnostics = Buffer.alloc(0);
  let failure;

  function fail(error) {
    failure ??= error;
    ready.reject(failure);
  }

  child.stdout.on('data', (chunk) => {
    transcriptBytes += chunk.length;
    if (transcriptBytes > MAX_TRANSCRIPT) {
      fail(new TraceError('PROTOCOL', 'Observation transcript exceeded its budget'));
      return;
    }
    if (announced) return;
    carry += chunk.toString('latin1');
    let newline = carry.indexOf('\n');
    while (newline !== -1 && !announced) {
      ready.resolve(carry.slice(0, newline));
      announced = true;
    }
  });

  child.stderr.on('data', (chunk) => {
    const remaining = MAX_DIAGNOSTICS - diagnostics.length;
    if (remaining > 0) diagnostics = Buffer.concat([diagnostics, chunk.subarray(0, remaining)]);
  });
  child.on('error', (error) => fail(contextualError('CAPTURE', 'Could not launch controller', error)));
  child.stdin.on('error', (error) => {
    if (child.stdin.destroyed && error.code === 'EPIPE') return;
    fail(contextualError('PROTOCOL', 'Could not signal controller to stop', error));
  });
  child.on('close', (code, signal) => {
    if (!announced) fail(new TraceError('PROTOCOL', 'Controller ended before accepting observation requests'));
    closed.resolve({ code, signal });
  });

  async function wait() {
    let timer;
    try {
      const line = await Promise.race([
        ready.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new TraceError('TIMEOUT', 'Controller did not start its control loop')),
            timeoutMs);
        }),
      ]);
      if (line !== 'READY') throw new TraceError('PROTOCOL', 'Unexpected controller readiness announcement');
      return line;
    } finally {
      clearTimeout(timer);
    }
  }

  async function stop() {
    if (failure) throw failure;
    if (!closed.settled) child.stdin.end();
    let timer;
    try {
      const result = await Promise.race([
        closed.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new TraceError('TIMEOUT', 'Controller did not stop after release'));
          }, timeoutMs);
        }),
      ]);
      const detail = diagnostics.toString('utf8').trim();
      need(result.code === 0 && !result.signal, 'PROTOCOL',
        'Controller exited unsuccessfully' + (detail ? ': ' + detail.slice(0, 512) : ''));
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  return { wait, stop, exited: () => child.exitCode !== null || child.signalCode !== null };
}

async function controllerStartTime(child) {
  let timer;
  try {
    const text = await Promise.race([
      readFile('/proc/' + child.pid + '/stat', 'utf8'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TraceError('CAPTURE', 'Controller identity is unavailable')), 1000);
      }),
    ]);
    const close = text.lastIndexOf(')');
    const fields = text.slice(close + 2).trim().split(/\s+/);
    need(close > 0 && /^\d+$/.test(fields[19] ?? ''), 'CAPTURE', 'Missing controller start time');
    return fields[19];
  } finally {
    clearTimeout(timer);
  }
}

function ended(message, cause) {
  return new TraceError('ENDED', message, cause ? { cause } : undefined);
}

function endedDuringObservation(error) {
  // A vanished or unreachable /proc entry means the controller is going away.
  return error.code === 'ENDED' ||
    (error.code === 'CAPTURE' && /E(ACCES|NOENT)/.test(error.cause?.message ?? ''));
}

function observationEnded(windowMs, startedAt, started, attempts, process, cause) {
  const error = ended('Controller ended during the observation window', cause);
  error.failure = { windowMs, attempts, startedAt, elapsedMs: elapsed(started), process };
  if (cause) error.cause = cause;
  return error;
}

/*
 * Start a controller that keeps running and return a handle for repeated
 * observations.  Each observe() call has its own start, deadline and result.
 */
export async function openLiveSession(bench, scenario, { timeoutMs = 3000, pollMs = 4, windowMs = null } = {}) {
  need(LIVE_SCENARIOS.has(scenario), 'INPUT',
    'Live scenario must be normal, draft, blocked, switching, contended or exiting');
  whole(timeoutMs, 100, 30_000, 'startup timeout');
  whole(pollMs, 1, 32, 'observation poll interval');
  need(windowMs !== null, 'INPUT', 'Observation window is required');
  whole(windowMs, WATCH_POLICY.minimumMs, WATCH_POLICY.maximumMs, 'observation window');
  const requestedAt = new Date().toISOString();
  const artifacts = parseInventory(bench);
  const child = spawn(bench.controller.path, ['live', scenario], {
    cwd: bench.directory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const channel = liveChannel(child, timeoutMs);
  const observe = childObserver(child, bench, artifacts);
  const options = {
    live: true,
    signal: 'READY',
    frameSize: WATCH_SIZE,
    frameSymbol: 'watch_state',
    decode: decodeWatch,
    describe: describeInstant,
  };
  let subject;
  let closed = false;

  async function close() {
    if (closed) return;
    closed = true;
    await channel.stop();
  }

  try {
    await channel.wait();
    subject = { pid: child.pid, startTime: await controllerStartTime(child) };
  } catch (error) {
    await close().catch(() => {});
    if (channel.exited()) {
      const refused = ended('Controller ended before the observation began', error);
      refused.failure = { windowMs, attempts: 0, startedAt: requestedAt, elapsedMs: 0,
        process: { pid: child.pid ?? null, startTime: 0 } };
      throw refused;
    }
    throw error;
  }

  async function observeOnce(windowSize = windowMs) {
    whole(windowSize, WATCH_POLICY.minimumMs, WATCH_POLICY.maximumMs, 'observation window');
    windowMs = windowSize;
    need(!closed, 'CAPTURE', 'Observation session is closed');
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const deadline = started + windowMs;
    let attempts = 0;
    let baseline;
    let lastBusy;
    let accepted;

    // The first complete instant proves the request has begun and that the
    // process and its mapped artifacts are the commissioned ones.  It is also
    // the reference the accepted instant must be newer than: a transient that
    // returns to the same numbers still advances the sequence, so unchanged
    // content is never accepted as "the same observation".
    while (performance.now() < deadline) {
      if (channel.exited()) throw observationEnded(windowMs, startedAt, started, attempts, subject);
      try {
        const { instant } = await observe('READY', options);
        if (baseline === undefined) {
          baseline = instant.sequence;
        } else if (instant.sequence > baseline && instant.phase === 2) {
          accepted = instant;
          break;
        } else {
          lastBusy = new TraceError('FRAME', instant.sequence <= baseline
            ? 'No newer control instant has been published'
            : 'Controller has not reached its settled stage');
        }
      } catch (error) {
        if (channel.exited() || endedDuringObservation(error)) {
          throw observationEnded(windowMs, startedAt, started, attempts, subject, error);
        }
        if (!BUSY_ERRORS.has(error.code)) throw error;
        lastBusy = error;
      }
      attempts++;
      await pauseUntil(deadline, pollMs);
    }
    if (!accepted) {
      const error = new TraceError('UNRELIABLE',
        'No complete control instant was observed within ' + windowMs + ' ms',
        lastBusy ? { cause: lastBusy } : undefined);
      error.failure = { windowMs, attempts, startedAt, elapsedMs: elapsed(started), process: subject };
      throw error;
    }
    const elapsedMs = elapsed(started);
    need(elapsedMs <= windowMs + WATCH_POLICY.graceMs, 'UNRELIABLE',
      'Observation did not complete within ' + windowMs + ' ms');
    return {
      policy: WATCH_POLICY.name,
      startedAt,
      windowMs,
      elapsedMs,
      attempts,
      process: subject,
      instant: accepted,
    };
  }

  return { pid: child.pid, observe: observeOnce, close };
}

export async function observeLive(bench, scenario, windowMs, options = {}) {
  const session = await openLiveSession(bench, scenario, { ...options, windowMs });
  try {
    return await session.observe(windowMs);
  } finally {
    await session.close().catch(() => {});
  }
}

export async function captureRun(bench, condition, { timeoutMs = 3000 } = {}) {
  checkCondition(condition);
  whole(timeoutMs, 100, 30_000, 'checkpoint timeout');
  const artifacts = parseInventory(bench);
  const started = performance.now();
  const child = spawn(bench.controller.path, [condition], {
    cwd: bench.directory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const channel = checkpointChannel(child, timeoutMs);
  try {
    const first = await channel.next();
    const observe = childObserver(child, bench, artifacts);
    const opening = await observe(first);
    const waiting = channel.next();
    channel.release();
    const second = await waiting;
    const settled = await observe(second);
    const termination = await channel.finish();
    return { termination, elapsedMs: elapsed(started), samples: [opening, settled] };
  } finally {
    await channel.stop();
  }
}
