import { createHash } from 'node:crypto';
import { need } from '../error.js';

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  }
  return value;
}

export function canonical(value) {
  return JSON.stringify(ordered(value));
}

export function checksum(body) {
  return createHash('sha256').update(canonical(body)).digest('hex');
}

export function validateTime(time) {
  need(typeof time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time),
    'EVIDENCE', 'Invalid archive timestamp');
  const parsed = new Date(time);
  need(Number.isFinite(parsed.getTime()) && parsed.toISOString() === time, 'EVIDENCE', 'Invalid archive timestamp');
}
