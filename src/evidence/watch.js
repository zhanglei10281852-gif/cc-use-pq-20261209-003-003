import { hex } from '../binary/elf.js';
import { locateProvider } from '../binary/maps.js';
import { validateTime } from '../cases/seal.js';
import { exactKeys, identifier, need, whole } from '../error.js';

/*
 * The watch frame is a seqlock.  Integer fields and the selected provider
 * pointer are published as one instant: the sequence is odd while an update is
 * in flight and even once that instant is complete.  The reader accepts a value
 * only when it is even, the same before and after a full reread of the frame,
 * and the frame is unchanged around it.  A transient that returns to the same
 * readings still advances the sequence, so an instant sampled in the middle of
 * such a change can never be mistaken for the observation the caller asked for.
 */
export const WATCH_SIZE = 48;
export const WATCH_MAGIC = 0x57415456;
const MAX_SEQUENCE = 0xffffffff;
const MAX_U64 = 0xffffffffffffffffn;
const ROLES = ['controller', 'quiet', 'fresh'];
const RAW_WIDTH = WATCH_SIZE * 2;

/*
 * One active observation accepts a wait window between 100 and 1000 ms and is
 * allowed a small fixed grace to finish its final probe and archive.
 */
export const WATCH_POLICY = Object.freeze({
  name: 'vent-watch/1',
  minimumMs: 100,
  maximumMs: 1000,
  graceMs: 50,
});

export function decodeWatch(bytes) {
  need(Buffer.isBuffer(bytes) && bytes.length === WATCH_SIZE, 'FRAME', 'Invalid observation frame width');
  need(bytes.readUInt32LE(0) === WATCH_MAGIC && bytes.readUInt16LE(4) === 2 &&
    bytes.readUInt16LE(6) === WATCH_SIZE, 'FRAME', 'Unknown observation frame envelope');
  const sequence = bytes.readUInt32LE(8);
  need(sequence >= 1 && sequence % 2 === 0, 'FRAME', 'Observation frame is mid-update');
  const phase = whole(bytes.readUInt32LE(12), 1, 2, 'observation phase', 'FRAME');
  const ambient = whole(bytes.readInt32LE(16), -500, 800, 'ambient reading', 'FRAME');
  const inlet = whole(bytes.readInt32LE(20), -500, 800, 'inlet reading', 'FRAME');
  const duty = whole(bytes.readInt32LE(24), 0, 100, 'blower duty', 'FRAME');
  const flags = bytes.readUInt32LE(28);
  need((flags & ~3) === 0 && bytes.readUInt32LE(32) === 0, 'FRAME', 'Unsupported observation flag bits');
  const pointer = bytes.readBigUInt64LE(40);
  need(pointer !== 0n, 'FRAME', 'Controller did not select a provider');
  return {
    sequence,
    phase,
    ambient,
    inlet,
    duty,
    warmup: (flags & 1) !== 0,
    obstructed: (flags & 2) !== 0,
    pointer,
  };
}

export function describeInstant({ bytes, images, frame, entry }) {
  const { pointer, ...decoded } = decodeWatch(bytes);
  const provider = locateProvider(images, pointer);
  return {
    phase: decoded.phase,
    sequence: decoded.sequence,
    instant: {
      sequence: decoded.sequence,
      phase: decoded.phase,
      raw: bytes.toString('hex'),
      frame: { address: hex(frame.address), relative: hex(frame.relative) },
      pointer: hex(pointer),
      provider: { ...provider, relative: hex(provider.relative), entry: entry.toString('hex') },
      readings: {
        ambient: decoded.ambient,
        inlet: decoded.inlet,
        duty: decoded.duty,
        warmup: decoded.warmup,
        obstructed: decoded.obstructed,
      },
      images: images.map((image) => ({
        role: image.role,
        sha256: image.sha256,
        buildId: image.elf.buildId,
        bias: hex(image.bias),
        mappings: image.mappings.map(({ start, end, offset, permissions }) => ({
          start: hex(start), end: hex(end), offset: hex(offset), permissions,
        })),
      })),
    },
    readings: decoded,
  };
}

function address(value, field) {
  need(typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(value),
    'EVIDENCE', 'Invalid ' + field);
  return BigInt(value);
}

function digest(value, field, shape) {
  need(typeof value === 'string' && shape.test(value), 'EVIDENCE', 'Invalid ' + field);
}

function checkImage(image) {
  exactKeys(image, ['role', 'sha256', 'buildId', 'bias', 'mappings'], 'image evidence', 'EVIDENCE');
  need(ROLES.includes(image.role), 'EVIDENCE', 'Unrecognized image role');
  digest(image.sha256, 'image SHA-256', /^[a-f0-9]{64}$/);
  digest(image.buildId, 'build ID', /^(?:[a-f0-9]{2}){8,64}$/);
  const bias = address(image.bias, 'image bias');
  need(bias % 4096n === 0n, 'EVIDENCE', 'Image bias is not page aligned');
  need(Array.isArray(image.mappings) && image.mappings.length > 0 && image.mappings.length <= 32,
    'EVIDENCE', 'Invalid stored mappings');
  let previousEnd = 0n;
  const mappings = image.mappings.map((map) => {
    exactKeys(map, ['start', 'end', 'offset', 'permissions'], 'mapping evidence', 'EVIDENCE');
    const start = address(map.start, 'mapping start');
    const end = address(map.end, 'mapping end');
    const offset = address(map.offset, 'mapping offset');
    need(start >= previousEnd && start >= bias && end > start && start % 4096n === 0n &&
      end % 4096n === 0n && offset % 4096n === 0n &&
      typeof map.permissions === 'string' && /^[r-][w-][x-][ps]$/.test(map.permissions),
    'EVIDENCE', 'Inconsistent stored address range');
    previousEnd = end;
    return { start, end, permissions: map.permissions };
  });
  need(mappings.some(({ permissions }) => permissions[2] === 'x'), 'EVIDENCE', 'No executable stored map');
  return { bias, mappings };
}

function checkImages(images) {
  need(Array.isArray(images) && images.length === ROLES.length, 'EVIDENCE', 'Missing image evidence');
  const checked = new Map();
  for (const image of images) {
    const details = checkImage(image);
    need(!checked.has(image.role), 'EVIDENCE', 'Duplicate image role');
    checked.set(image.role, { ...details, buildId: image.buildId });
  }
  return checked;
}

export function validateInstant(instant, expected) {
  exactKeys(instant, ['sequence', 'phase', 'raw', 'frame', 'pointer', 'provider', 'readings', 'images'],
    'observation instant', 'EVIDENCE');
  whole(instant.sequence, 1, MAX_SEQUENCE, 'observation sequence', 'EVIDENCE');
  need(instant.sequence % 2 === 0, 'EVIDENCE', 'Observation sequence must identify a complete instant');
  need(instant.phase === expected.phase, 'EVIDENCE', 'Observation instant is outside the accepted interval');
  digest(instant.raw, 'raw observation frame', new RegExp('^[a-f0-9]{' + RAW_WIDTH + '}$'));
  const { pointer, ...decoded } = decodeWatch(Buffer.from(instant.raw, 'hex'));
  need(decoded.sequence === instant.sequence && decoded.phase === instant.phase &&
    pointer === address(instant.pointer, 'provider pointer'), 'EVIDENCE',
  'Instant identity disagrees with raw frame');
  exactKeys(instant.readings, ['ambient', 'inlet', 'duty', 'warmup', 'obstructed'],
    'observation readings', 'EVIDENCE');
  need(Object.keys(instant.readings).every((field) => instant.readings[field] === decoded[field]),
    'EVIDENCE', 'Readings disagree with raw observation frame');
  exactKeys(instant.frame, ['address', 'relative'], 'frame address', 'EVIDENCE');
  const frameAddress = address(instant.frame.address, 'frame address');
  const frameOffset = address(instant.frame.relative, 'frame image address');
  exactKeys(instant.provider, ['role', 'symbol', 'relative', 'buildId', 'entry'], 'provider identity', 'EVIDENCE');
  identifier(instant.provider.symbol, 'provider symbol', 'EVIDENCE');
  const providerOffset = address(instant.provider.relative, 'provider image address');
  digest(instant.provider.entry, 'provider entry bytes', /^(?:[a-f0-9]{2}){1,16}$/);
  const extent = BigInt(instant.provider.entry.length / 2);
  const images = checkImages(instant.images);
  const executable = instant.images.flatMap(({ role }) =>
    images.get(role).mappings.filter(({ start, end, permissions }) =>
      start <= pointer && pointer + extent <= end && permissions[2] === 'x').map(() => role));
  const selected = images.get(instant.provider.role);
  need(executable.length === 1 && executable[0] === instant.provider.role &&
    selected && pointer === selected.bias + providerOffset &&
    instant.provider.buildId === selected.buildId, 'EVIDENCE', 'Provider attribution disagrees with maps');
  const controller = images.get('controller');
  need(frameAddress === controller.bias + frameOffset && frameAddress + BigInt(WATCH_SIZE) <= MAX_U64,
    'EVIDENCE', 'Frame does not agree with controller load address');
  need(controller.mappings.some(({ start, end, permissions }) =>
    start <= frameAddress && frameAddress + BigInt(WATCH_SIZE) <= end && permissions[1] === 'w'),
  'EVIDENCE', 'Frame has no writable controller-backed mapping in stored evidence');
  return instant;
}

/*
 * A stored observation names the controller run that produced it: process id
 * and kernel start time.  The accepted instant is a complete settled control
 * instant (phase 2) whose start and end are the window of the request.
 */
export function validateObservation(observation, policy) {
  exactKeys(observation, ['policy', 'startedAt', 'windowMs', 'elapsedMs', 'attempts', 'process', 'instant'],
    'observation', 'EVIDENCE');
  need(observation.policy === policy.name, 'EVIDENCE', 'Observation policy disagrees with the archived trial');
  validateTime(observation.startedAt);
  whole(observation.windowMs, policy.minimumMs, policy.maximumMs, 'observation window', 'EVIDENCE');
  need(Number.isFinite(observation.elapsedMs) && observation.elapsedMs >= 0 &&
    observation.elapsedMs <= observation.windowMs + policy.graceMs, 'EVIDENCE',
  'Observation outlasted the requested window');
  whole(observation.attempts, 1, MAX_SEQUENCE, 'observation attempts', 'EVIDENCE');
  validateInstant(observation.instant, { phase: 2 });
  exactKeys(observation.process, ['pid', 'startTime'], 'controller process identity', 'EVIDENCE');
  whole(observation.process.pid, 2, Number.MAX_SAFE_INTEGER, 'controller pid', 'EVIDENCE');
  need(typeof observation.process.startTime === 'string' && /^\d{1,20}$/.test(observation.process.startTime),
    'EVIDENCE', 'Invalid controller start time');
  return observation;
}
