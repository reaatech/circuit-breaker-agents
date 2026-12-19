import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = process.env.RUNNER_TEMP ?? path.resolve(root, '..', '.work');
await mkdir(scratch, { recursive: true });
const temporary = await mkdtemp(path.join(scratch, 'circuit-breaker-packed-'));
const packages = [
  '@reaatech/circuit-breaker-core',
  '@reaatech/circuit-breaker-persistence',
  '@reaatech/circuit-breaker-agents',
];

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', ...options });

try {
  for (const name of packages) {
    run('pnpm', ['--filter', name, 'pack', '--pack-destination', temporary], {
      cwd: root,
      stdio: 'inherit',
    });
  }
  const archives = (await readdir(temporary))
    .filter((file) => file.endsWith('.tgz'))
    .map((file) => path.join(temporary, file));
  assert.equal(archives.length, packages.length);

  const persistenceArchive = archives.find((file) => file.includes('circuit-breaker-persistence'));
  const persistenceFiles = run('tar', ['-tf', persistenceArchive]).split('\n');
  for (const file of [
    'package/dist/index.js',
    'package/dist/index.cjs',
    'package/dist/index.d.ts',
    'package/dist/adapters/dynamodb.js',
    'package/dist/adapters/dynamodb.cjs',
    'package/dist/adapters/dynamodb.d.ts',
  ]) {
    assert(persistenceFiles.includes(file), `${file} missing from persistence tarball`);
  }

  const consumer = path.join(temporary, 'consumer');
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({ private: true, type: 'module' }),
  );
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...archives], {
    cwd: consumer,
    stdio: 'inherit',
  });

  await writeFile(
    path.join(consumer, 'esm.mjs'),
    `import assert from 'node:assert/strict';
import { CircuitBreaker, DynamoDBAdapter, InMemoryAdapter } from '@reaatech/circuit-breaker-agents';
assert.equal(typeof DynamoDBAdapter, 'function');
const breaker = new CircuitBreaker({ name: 'packed', failureThreshold: 1 });
assert.equal(await breaker.execute(() => Promise.resolve('ok')), 'ok');
await assert.rejects(breaker.execute(() => Promise.reject(new Error('failure'))));
assert.equal(breaker.getState(), 'OPEN');
const persistence = new InMemoryAdapter();
await persistence.saveState({ circuit_id: 'packed', state: 'CLOSED', failure_count: 0, success_count: 0, last_state_change: Date.now(), half_open_expected_calls: 0, half_open_completed_calls: 0, backoff_multiplier: 1, version: 1 });
assert.equal((await persistence.loadState('packed'))?.circuit_id, 'packed');
console.log('esm ok');
`,
  );
  run('node', ['esm.mjs'], { cwd: consumer, stdio: 'inherit' });

  await writeFile(
    path.join(consumer, 'cjs.cjs'),
    `const assert = require('node:assert/strict');
const core = require('@reaatech/circuit-breaker-core');
const persistence = require('@reaatech/circuit-breaker-persistence');
const meta = require('@reaatech/circuit-breaker-agents');
const dynamo = require('@reaatech/circuit-breaker-persistence/adapters/dynamodb');
assert.equal(typeof core.CircuitBreaker, 'function');
assert.equal(typeof persistence.InMemoryAdapter, 'function');
assert.equal(typeof meta.DynamoDBAdapter, 'function');
assert.equal(typeof dynamo.DynamoDBAdapter, 'function');
console.log('cjs ok');
`,
  );
  run('node', ['cjs.cjs'], { cwd: consumer, stdio: 'inherit' });

  const typesFile = path.join(consumer, 'types.ts');
  await writeFile(
    typesFile,
    `import { CircuitBreaker, DynamoDBAdapter, type CircuitBreakerOptions } from '@reaatech/circuit-breaker-agents';
const options: CircuitBreakerOptions = { name: 'typed', failureThreshold: 2 };
const breaker: CircuitBreaker = new CircuitBreaker(options);
const Adapter: typeof DynamoDBAdapter = DynamoDBAdapter;
void breaker;
void Adapter;
`,
  );
  run(
    'pnpm',
    [
      'exec',
      'tsc',
      '--ignoreConfig',
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      '--target',
      'es2022',
      typesFile,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  console.log('types ok');
  console.log('Packed packages verified.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
