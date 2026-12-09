import { randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonical, checksum, validateTime } from './seal.js';
import { assessObservation } from '../evidence/verdict.js';
import { WATCH_POLICY, validateObservation } from '../evidence/watch.js';
import { exactKeys, identifier, need, TraceError, whole } from '../error.js';

export const OBSERVATION_SCHEMA = 'vent-trace/observation-1';
const MAX_BYTES = 131_072;
const SUFFIX = '.json';

function validateRecord(body, expectedId) {
  exactKeys(body, ['schema', 'id', 'site', 'condition', 'scenario', 'recordedAt', 'windowMs',
    'outcome', 'reliable', 'startedAt', 'elapsedMs', 'attempts', 'process', 'reason', 'observation', 'verdict'],
  'observation record', 'EVIDENCE');
  need(body.schema === OBSERVATION_SCHEMA && body.id === expectedId, 'EVIDENCE',
    'Observation schema or identity mismatch');
  identifier(body.id, 'observation identifier', 'EVIDENCE');
  validateTime(body.recordedAt);
  validateTime(body.startedAt);
  whole(body.windowMs, WATCH_POLICY.minimumMs, WATCH_POLICY.maximumMs, 'observation window', 'EVIDENCE');
  need(typeof body.reliable === 'boolean' && typeof body.outcome === 'string', 'EVIDENCE',
    'Invalid observation outcome');
  need(!body.reliable || body.outcome === 'reliable', 'EVIDENCE',
    'Observation outcome disagrees with its reliability');
  if (body.reliable) {
    need(body.outcome === 'reliable' && body.reason === null && body.observation !== null &&
      body.verdict !== null && body.process !== null, 'EVIDENCE',
    'Reliable observation is missing its evidence');
    validateObservation(body.observation, WATCH_POLICY);
    need(canonical(assessObservation(body.observation, body.site, body.condition)) === canonical(body.verdict),
      'EVIDENCE', 'Stored observation verdict disagrees with its instant');
  } else {
    need(body.outcome === 'retry' || body.outcome === 'ended', 'EVIDENCE',
      'Unreliable observation must be retryable or ended');
    need(typeof body.reason === 'string' && body.reason.trim().length > 0 && body.observation === null &&
      body.verdict === null, 'EVIDENCE', 'Unreliable observation must say why no evidence was kept');
    need(body.reason === body.reason.trim() && body.reason.length <= 512, 'EVIDENCE', 'Invalid observation reason');
    need(Number.isFinite(body.elapsedMs) && body.elapsedMs >= 0 &&
      body.elapsedMs <= body.windowMs + WATCH_POLICY.graceMs, 'EVIDENCE',
    'Observation outlasted the requested window');
    whole(body.attempts, 0, 0xffffffff, 'observation attempts', 'EVIDENCE');
    if (body.outcome === 'retry') {
      need(body.attempts >= 1, 'EVIDENCE', 'A retryable observation must record its attempts');
    }
    exactKeys(body.process, ['pid', 'startTime'], 'controller process identity', 'EVIDENCE');
    need(Number.isSafeInteger(body.process.pid) || body.process.pid === null, 'EVIDENCE',
      'Invalid controller pid');
    if (body.process.pid !== null) {
      whole(body.process.pid, 2, Number.MAX_SAFE_INTEGER, 'controller pid', 'EVIDENCE');
      need(typeof body.process.startTime === 'string' && /^\d{1,20}$/.test(body.process.startTime),
        'EVIDENCE', 'Invalid controller start time');
    }
  }
  return body;
}

function summarize(body) {
  const summary = {
    // Summaries deliberately omit the accepted instant and verdict: the
    // duty log only needs the identifier, the window and whether reliable
    // evidence was obtained.  Full evidence is read back with get().
    id: body.id,
    schema: body.schema,
    site: body.site,
    condition: body.condition,
    scenario: body.scenario,
    recordedAt: body.recordedAt,
    startedAt: body.startedAt,
    windowMs: body.windowMs,
    outcome: body.outcome,
    reliable: body.reliable,
    reason: body.reason,
    attempts: body.attempts,
  };
  return summary;
}

/*
 * One returned observation produces exactly one archived record.  A reliable
 * result keeps the complete instant and its verdict; a retryable or ended
 * result keeps the request's start, window and reason so the duty log can
 * show that no reliable evidence was obtained at that time.  Either way the
 * record is filed under the request identifier and can be replaced only while
 * it holds no reliable evidence.
 */
export function makeObservation({ id, site, condition, scenario, result = null, failure = null,
  recordedAt = new Date().toISOString() }) {
  need((result === null) !== (failure === null), 'INPUT', 'Observation record needs evidence or a failure');
  const base = { schema: OBSERVATION_SCHEMA, id, site, condition, scenario, recordedAt };
  if (result) {
    return validateRecord({
      ...base,
      windowMs: result.windowMs,
      outcome: 'reliable',
      reliable: true,
      startedAt: result.startedAt,
      elapsedMs: result.elapsedMs,
      attempts: result.attempts,
      process: result.process,
      reason: null,
      observation: result,
      verdict: assessObservation(result, site, condition),
    }, id);
  }
  const outcome = failure.code === 'ENDED' ? 'ended' : 'retry';
  const detail = failure.failure;
  return validateRecord({
    ...base,
    windowMs: detail.windowMs ?? WATCH_POLICY.minimumMs,
    outcome,
    reliable: false,
    startedAt: detail.startedAt ?? new Date().toISOString(),
    elapsedMs: detail.elapsedMs ?? 0,
    attempts: detail.attempts ?? 0,
    process: detail.process ?? { pid: null, startTime: 0 },
    reason: failure.message.trim().slice(0, 512),
    observation: null,
    verdict: null,
  }, id);
}

/*
 * Observations live beside the trial archive, never inside it: acceptance
 * coverage is still computed from complete stopped trials only, and existing
 * trial files are untouched.  An identifier may be retried while its record
 * holds no reliable evidence; once reliable evidence is filed under an
 * identifier, it is final.
 */
export class ObservationBook {
  constructor(root) {
    need(typeof root === 'string' && root.trim().length > 0, 'INPUT', 'Case directory is required');
    this.root = resolve(root);
    this.directory = join(this.root, 'observations');
  }

  path(id) {
    return join(this.directory, identifier(id, 'observation identifier') + SUFFIX);
  }

  async checkDirectory(create = false) {
    if (create) {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
    }
    const info = await lstat(this.directory);
    need(info.isDirectory() && !info.isSymbolicLink(), 'STORAGE', 'Observation path must be a directory');
  }

  async put(body) {
    const destination = this.path(body.id);
    const text = encodeObservation(body);
    let existing = null;
    try {
      existing = await this.get(body.id);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
    }
    if (existing?.reliable) throw new TraceError('CONFLICT', 'Reliable observation already archived: ' + body.id);
    const temp = join(this.directory, '.pending-' + randomUUID());
    let handle;
    let created = false;
    try {
      await this.checkDirectory(true);
      handle = await open(temp, 'wx', 0o600);
      created = true;
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      if (existing) {
        // A retryable record may be replaced, but only by a fully sealed file.
        await rename(temp, destination);
        created = false;
      } else {
        try {
          await link(temp, destination);
        } catch (error) {
          if (error.code === 'EEXIST') throw new TraceError('CONFLICT', 'Observation already archived: ' + body.id);
          throw error;
        }
      }
      const directory = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return summarize(body);
    } catch (error) {
      if (error.code === 'CONFLICT') throw error;
      throw new TraceError('STORAGE', 'Could not archive observation ' + body.id + ': ' + error.message, { cause: error });
    } finally {
      try {
        if (handle) await handle.close();
      } finally {
        if (created) await unlink(temp).catch(() => {});
      }
    }
  }

  async get(id) {
    const path = this.path(id);
    try {
      await this.checkDirectory();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        need(info.isFile() && info.size <= MAX_BYTES, 'EVIDENCE', 'Observation is not a bounded regular file');
        const data = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        need(offset === info.size, 'EVIDENCE', 'Observation length changed during read');
        return decodeObservation(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset)), id);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new TraceError('NOT_FOUND', 'Observation not found: ' + id, { cause: error });
      }
      throw new TraceError('EVIDENCE', 'Could not read observation ' + id + ': ' + error.message, { cause: error });
    }
  }

  async list({ limit = 100 } = {}) {
    whole(limit, 1, 100, 'observation limit');
    try {
      await this.checkDirectory();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const entries = await readdir(this.directory, { withFileTypes: true });
    const ids = entries
      .filter(({ name }) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/.test(name))
      .map(({ name }) => name.slice(0, -SUFFIX.length))
      .sort()
      .slice(0, limit);
    const items = [];
    for (const id of ids) {
      try {
        items.push(summarize(await this.get(id)));
      } catch (error) {
        items.push({ id, unreadable: error.code ?? 'STORAGE' });
      }
    }
    return items;
  }
}

export function encodeObservation(body) {
  validateRecord(body, body.id);
  const envelope = { body, sha256: checksum(body) };
  const text = JSON.stringify(envelope, null, 2) + '\n';
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Observation exceeds archive size budget');
  return text;
}

export function decodeObservation(text, expectedId) {
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Stored observation exceeds archive size budget');
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (error) {
    throw new TraceError('EVIDENCE', 'Stored observation is not valid JSON', { cause: error });
  }
  exactKeys(envelope, ['body', 'sha256'], 'observation envelope', 'EVIDENCE');
  need(typeof envelope.sha256 === 'string' && /^[a-f0-9]{64}$/.test(envelope.sha256),
    'EVIDENCE', 'Invalid observation seal');
  const body = validateRecord(envelope.body, expectedId);
  need(timingSafeEqual(Buffer.from(envelope.sha256, 'hex'), Buffer.from(checksum(body), 'hex')),
    'EVIDENCE', 'Observation seal did not match its contents');
  return body;
}
