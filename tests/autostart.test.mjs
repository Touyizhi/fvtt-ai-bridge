import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHostCheck } from '../autostart.mjs';
import { createBridgeClient } from '../bridge-client.mjs';

const refused = () => new TypeError('unavailable', { cause: { code: 'ECONNREFUSED' } });
const instant = async () => {};

test('parallel cold calls share a launch and wait for the Foundry reconnect', async () => {
  let starts = 0, probes = 0;
  const check = createHostCheck(async () => { starts++; }, instant);
  const probe = async () => {
    probes++;
    if (probes <= 3) throw refused();
    return probes === 4 ? [] : [{ id: 'connected' }];
  };
  for (const list of await Promise.all([check(probe), check(probe)])) assert.equal(list[0].id, 'connected');
  assert.equal(starts, 1);
  assert.deepEqual(await check(async () => []), []);
  assert.equal(starts, 1);
});

test('authorization failures, resets and timeouts are not a reason to spawn', async () => {
  const check = createHostCheck(() => assert.fail('unexpected launch'), instant);
  for (const failure of [new Error('Unauthorized'), new Error('timeout'), Object.assign(new Error(), {code:'ECONNRESET'})])
    await assert.rejects(check(async () => { throw failure; }), failure);
});

test('bounded startup failure does not poison later calls', async () => {
  const check = createHostCheck(instant, instant);
  await assert.rejects(check(async () => { throw refused(); }), /did not start/);
  assert.deepEqual(await check(async () => ['up']), ['up']);
});

test('a lost command reply retains its receipt and is never replayed', async () => {
  let posts = 0, starts = 0;
  const client = createBridgeClient({
    getConfig: async () => ({port: 1, token: randomUUID()}),
    checkHost: createHostCheck(async () => { starts++; }, instant),
    fetchImpl: async (_, init) => {
      if (init.method === 'GET') return {ok: true, json: async () => []};
      posts++;
      throw refused();
    }
  });
  const result = await client.call('ui.action', {}, {clientId: 'a', requestId: 'once'});
  assert.deepEqual([result.id, result.state, posts, starts], ['once', 'unknown', 1, 0]);
});

test('CLI launches an isolated host from another cwd and the next CLI reuses it', async t => {
  const dir = await mkdtemp(join(fileURLToPath(new URL('.', import.meta.url)), 'bridge-smoke-'));
  t.after(() => rm(dir, {recursive: true, force: true, maxRetries: 3}));
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const settings = {port: listener.address().port, token: randomUUID(), origins: []};
  await new Promise(resolve => listener.close(resolve));
  for (const name of ['cli.mjs', 'bridge-client.mjs', 'config.mjs', 'target.mjs', 'autostart.mjs'])
    await copyFile(new URL('../' + name, import.meta.url), join(dir, name));
  await mkdir(join(dir, '.bridge'));
  await writeFile(join(dir, '.bridge', 'config.json'), JSON.stringify(settings));
  // Exercise the real HTTP server on an ephemeral port, never the user's host.
  await writeFile(join(dir, 'server.mjs'), `
    import {createBridge} from '../../server.mjs';
    import {config} from './config.mjs';
    import {appendFileSync, existsSync} from 'node:fs';
    const marker = new URL('./starts', import.meta.url);
    appendFileSync(marker, '1');
    process.chdir('..'); // Do not hold the temporary directory open on Windows.
    const server = createBridge(await config());
    await server.listen();
    const deadline = Date.now() + 20000;
    const timer = setInterval(async () => {
      if (existsSync(marker) && Date.now() < deadline) return;
      clearInterval(timer);
      await server.close();
    }, 100);
  `);
  const run = () => promisify(execFile)(process.execPath, [join(dir, 'cli.mjs'), 'clients'],
    {windowsHide: true, timeout: 15000});
  for (let i = 0; i < 2; i++) assert.deepEqual(JSON.parse((await run()).stdout), []);
  assert.equal(await readFile(join(dir, 'starts'), 'utf8'), '1');
});
