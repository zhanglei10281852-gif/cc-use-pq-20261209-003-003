import { open, readlink, stat } from 'node:fs/promises';
import { codeAt } from '../binary/inventory.js';
import { coveringMapping, locateFrame, locateImages, locateProvider, parseMaps } from '../binary/maps.js';
import { contextualError, need, TraceError } from '../error.js';
import { decodeFrame, FRAME_SIZE, interpretSample } from '../evidence/frame.js';

const MAP_BUDGET = 524_288;

async function readBounded(path, limit) {
  const file = await open(path, 'r');
  try {
    const chunks = [];
    let size = 0;
    while (size <= limit) {
      const buffer = Buffer.allocUnsafe(Math.min(8192, limit - size + 1));
      const { bytesRead } = await file.read(buffer, 0, buffer.length);
      if (bytesRead === 0) return Buffer.concat(chunks, size).toString('utf8');
      chunks.push(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    need(false, 'CAPTURE', 'Kernel evidence exceeded the read budget');
  } finally {
    await file.close();
  }
}

async function readMemory(handle, address, width) {
  need(address >= 0n && address <= BigInt(Number.MAX_SAFE_INTEGER - width), 'CAPTURE',
    'Address is outside exact Node file positioning range');
  const bytes = Buffer.alloc(width);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, Number(address) + offset);
    need(bytesRead > 0, 'CAPTURE', 'Short read from controller memory');
    offset += bytesRead;
  }
  return bytes;
}

async function verifyProvider(memory, pointer, maps, images) {
  const provider = locateProvider(images, pointer);
  const image = images.find(({ role }) => role === provider.role);
  const expected = codeAt(image, provider.relative);
  const mapping = coveringMapping(image.mappings, pointer, expected.width, 'x');
  coveringMapping(maps, pointer, expected.width, 'r');
  const mappedOffset = mapping.offset + pointer - mapping.start;
  need(mappedOffset === expected.offset, 'CAPTURE', 'Provider entry disagrees with loaded file offset');
  const observed = await readMemory(memory, pointer, Number(expected.width));
  need(observed.equals(expected.bytes), 'CAPTURE', 'Provider entry bytes differ between ELF and memory');
  return observed;
}

function startTime(text, pid) {
  const close = text.lastIndexOf(')');
  need(text.startsWith(String(pid) + ' (') && close > 0, 'CAPTURE', 'Invalid controller process identity');
  const fields = text.slice(close + 2).trim().split(/\s+/);
  need(/^\d+$/.test(fields[19] ?? ''), 'CAPTURE', 'Missing controller start time');
  return fields[19];
}

function sameFile(current, expected) {
  return current.dev === expected.dev && current.ino === expected.ino &&
    current.size === expected.size && current.mtimeNs === expected.mtimeNs &&
    current.ctimeNs === expected.ctimeNs;
}

export function childObserver(child, bench, artifacts) {
  const pid = child.pid;
  need(Number.isSafeInteger(pid) && pid > 1, 'CAPTURE', 'Child process identity unavailable');
  const proc = '/proc/' + pid;
  let birth;
  async function examineIdentity() {
    need(child.exitCode === null && child.signalCode === null, 'CAPTURE', 'The controller has already exited');
    const [raw, path, identity] = await Promise.all([
      readBounded(proc + '/stat', 8192),
      readlink(proc + '/exe'),
      stat(proc + '/exe', { bigint: true }),
    ]);
    need(path === bench.controller.path && sameFile(identity, bench.controller.stat),
      'CAPTURE', 'Controller executable identity changed');
    const currentBirth = startTime(raw, pid);
    need(birth === undefined || birth === currentBirth, 'CAPTURE', 'Controller process identity changed');
    birth = currentBirth;
  }

  async function probe(phase, { signal = 'HOLD ' + phase, live = false, frameSize = FRAME_SIZE,
    frameSymbol = 'live_state', decode = decodeFrame, describe = interpretSample }) {
    await examineIdentity();
    const firstMaps = await readBounded(proc + '/maps', MAP_BUDGET);
    const maps = parseMaps(firstMaps);
    const images = locateImages(maps, artifacts);
    const controller = images.find(({ role }) => role === 'controller');
    const frame = locateFrame(controller, maps, frameSize, frameSymbol);
    const memory = await open(proc + '/mem', 'r');
    let bytes;
    let entry;
    try {
      bytes = await readMemory(memory, frame.address, frameSize);
      const { pointer } = decode(bytes);
      entry = await verifyProvider(memory, pointer, maps, images);
      const repeat = await readMemory(memory, frame.address, frameSize);
      // A live control loop republishes on every tick, so the frame is only
      // reliable when the same complete bytes are seen twice around the
      // provider check.  A held checkpoint must always satisfy this.
      need(bytes.equals(repeat), live ? 'FRAME' : 'CAPTURE',
        'Controller changed between two reads of the frame');
    } finally {
      await memory.close();
    }
    const lastMaps = await readBounded(proc + '/maps', MAP_BUDGET);
    need(firstMaps === lastMaps, 'CAPTURE', 'Process mappings changed during the checkpoint');
    await examineIdentity();
    return describe({ bytes, phase, images, frame, entry, signal });
  }

  return async (phase, options = {}) => {
    try {
      return await probe(phase, options);
    } catch (error) {
      if (child.exitCode !== null || child.signalCode !== null ||
          error.cause?.code === 'ENOENT' || error.code === 'ENOENT') {
        throw new TraceError('ENDED', 'Controller ended during the observation', { cause: error });
      }
      throw contextualError('CAPTURE', 'Could not observe controller phase ' + phase, error);
    }
  };
}
