import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withBench } from './bench/build.js';
import { inspectInventory } from './binary/inventory.js';
import { compareCases } from './cases/compare.js';
import { coverage } from './cases/coverage.js';
import { makeCase, Vault } from './cases/vault.js';
import { captureRun, checkCondition, LIVE_SCENARIOS, observeLive } from './capture/session.js';
import { OBSERVATION_SCHEMA, makeObservation, ObservationBook } from './cases/watchbook.js';
import { attestCase } from './evidence/attest.js';
import { WATCH_POLICY } from './evidence/watch.js';
import { checkSite } from './evidence/verdict.js';
import { identifier, need, TraceError, whole } from './error.js';

const optionsByCommand = {
  run: ['store', 'id', 'site', 'condition'],
  observe: ['store', 'id', 'site', 'condition', 'window', 'scenario'],
  watch: ['store', 'id', 'limit'],
  show: ['store', 'id'],
  compare: ['store', 'baseline', 'candidate'],
  list: ['store', 'after', 'limit'],
  coverage: ['store', 'anchor', 'cap'],
  inventory: [],
  attest: ['store', 'id'],
};

const help = [
  'Usage: node src/cli.js <command> [options]',
  '  run     --store DIR --id ID --site nursery|residence --condition normal|draft|blocked',
  '  observe --store DIR --id ID --site nursery|residence --condition normal|draft|blocked',
  '          --window 100..1000 [--scenario normal|draft|blocked|switching|contended|exiting]',
  '  watch   --store DIR [--id ID] [--limit N]',
  '  show    --store DIR --id ID',
  '  compare --store DIR --baseline ID --candidate ID',
  '  list    --store DIR [--after ID] [--limit N]',
  '  coverage --store DIR --anchor ID [--cap N]',
  '  inventory',
  '  attest  --store DIR --id ID',
].join('\n');

export function parseCommand(args) {
  const [name, ...argv] = args;
  need(Object.hasOwn(optionsByCommand, name), 'INPUT', 'Unknown or missing command');
  const definitions = Object.fromEntries(optionsByCommand[name].map((option) => [option, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args: argv, strict: true, options: definitions, tokens: true });
  need(new Set(tokens.map(({ name }) => name)).size === tokens.length,
    'INPUT', 'Options must appear once at most');
  const optional = new Set(['after', 'limit', 'cap', 'scenario', 'window', 'id']);
  if (name === 'observe') optional.delete('id');
  const always = optionsByCommand[name].filter((option) => !optional.has(option));
  for (const option of always) {
    need(typeof values[option] === 'string' && values[option].trim(), 'INPUT', 'Missing --' + option);
  }
  if (name === 'observe') {
    need(typeof values.window === 'string' && values.window.trim(), 'INPUT', 'Missing --window');
  }
  return { name, values };
}

export async function execute(args) {
  const { name, values } = parseCommand(args);
  if (name === 'inventory') return withBench(inspectInventory);
  const vault = new Vault(values.store);
  if (name === 'attest') {
    const body = await vault.get(values.id);
    return withBench((bench) => attestCase(body, bench));
  }
  if (name === 'coverage') {
    need(values.cap === undefined || /^\d{1,3}$/.test(values.cap), 'INPUT', 'Invalid coverage scan limit');
    return coverage(vault, { anchor: values.anchor, maxTrials: values.cap === undefined ? undefined : Number(values.cap) });
  }
  if (name === 'show') return vault.get(values.id);
  if (name === 'watch') {
    need(values.limit === undefined || /^\d{1,3}$/.test(values.limit), 'INPUT', 'Invalid observation limit');
    const book = new ObservationBook(values.store);
    if (values.id !== undefined) {
      const body = await book.get(values.id);
      return { ...body, instant: body.observation?.instant ?? null, evidence: body.reliable ? 'reliable' : 'none' };
    }
    return { items: await book.list({ limit: values.limit === undefined ? 100 : Number(values.limit) }) };
  }
  if (name === 'observe') {
    const id = identifier(values.id, 'observation identifier');
    const site = checkSite(values.site);
    const condition = checkCondition(values.condition);
    const scenario = values.scenario ?? condition;
    need(LIVE_SCENARIOS.has(scenario), 'INPUT',
      'Scenario must be normal, draft, blocked, switching, contended or exiting');
    whole(values.window === undefined ? undefined : Number(values.window), WATCH_POLICY.minimumMs,
      WATCH_POLICY.maximumMs, 'observation window', 'INPUT');
    const book = new ObservationBook(values.store);
    let record;
    try {
      const result = await withBench((bench) => observeLive(bench, scenario, Number(values.window)));
      record = makeObservation({ id, site, condition, scenario, result });
    } catch (error) {
      if (error.code !== 'UNRELIABLE' && error.code !== 'ENDED') throw error;
      record = makeObservation({ id, site, condition, scenario, failure: error });
    }
    await book.put(record);
    // The returned record is the same evidence that was archived: reliable
    // results include the complete instant and its verdict, while retryable
    // or ended results include the reason no reliable evidence was kept.
    return { ...record, instant: record.observation?.instant ?? null };
  }
  if (name === 'compare') {
    const [baseline, candidate] = await Promise.all([vault.get(values.baseline), vault.get(values.candidate)]);
    return compareCases(baseline, candidate);
  }
  if (name === 'list') {
    need(values.limit === undefined || /^\d{1,3}$/.test(values.limit), 'INPUT', 'Invalid list limit');
    return vault.list({ after: values.after, limit: values.limit === undefined ? undefined : Number(values.limit) });
  }
  const id = identifier(values.id, 'trial identifier');
  const site = checkSite(values.site);
  const condition = checkCondition(values.condition);
  try {
    await vault.get(id);
    need(false, 'CONFLICT', 'Trial already archived: ' + id);
  } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error;
  }
  const capture = await withBench((bench) => captureRun(bench, condition));
  return vault.insert(makeCase({ id, site, condition, capture }));
}

function status(code) {
  if (code === 'INPUT' || code?.startsWith('ERR_PARSE_ARGS')) return 64;
  if (code === 'NOT_FOUND') return 66;
  if (code === 'CONFLICT') return 73;
  if (code === 'UNRELIABLE') return 75;
  if (code === 'ENDED') return 69;
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(help + '\n');
  } else {
    try {
      const result = await execute(args);
      process.stdout.write(JSON.stringify(result) + '\n');
      // An active observation always returns its archived record; a non-reliable
      // record still distinguishes a retryable window from an ended controller.
      if (args[0] === 'observe' && result?.schema === OBSERVATION_SCHEMA && result.reliable !== true) {
        process.exitCode = status(result.outcome === 'ended' ? 'ENDED' : 'UNRELIABLE');
      }
    } catch (error) {
      process.stderr.write(JSON.stringify({ error: error.code ?? 'ERROR', message: error.message }) + '\n');
      process.exitCode = status(error.code);
    }
  }
}
