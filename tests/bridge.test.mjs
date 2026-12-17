import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createBridge } from '../server.mjs';
import { createRuntime } from '../fvtt-ai-bridge/scripts/runtime.mjs';
import { inspectVersions } from '../fvtt-ai-bridge/scripts/versions.mjs';
import { BUILD } from '../fvtt-ai-bridge/scripts/build.mjs';

const token = 'test-token-not-production', origin = 'http://localhost:30000';
function environment() {
  const settings = { enabled: true, allowControl: false, token };
  const listeners = new Map();
  let clicks = 0, obstruction = false;
  const element = {
    tagName: 'BUTTON', id: 'roll', textContent: '掷骰',
    getBoundingClientRect: () => ({ x: 10, y: 10, left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 }),
    matches: () => false, getAttribute: () => null, closest: () => null,
    contains: () => false, click: () => clicks++, scrollIntoView() {}
  };
  const env = {
    game: { ready: true, world: { id: 'test-world' }, user: { id: 'gm', name: 'Test GM', isGM: true }, version: '13.351', system: { id: 'dnd5e', version: '5.2.5' }, modules: new Map([['fvtt-ai-bridge', { id: 'fvtt-ai-bridge', version: '0.1.0', active: true }]]), settings: { get: (_id, key) => settings[key] } },
    console: Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(k => [k, () => {}])),
    document: { querySelectorAll: selector => selector === '#roll' ? [element] : [], elementFromPoint: () => obstruction ? { tagName: 'DIV', id: 'overlay', className: 'overlay' } : element },
    innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name), Event,
    canvas: { scene: { id: 'test-scene' } }, ui: {}, Hooks: {}, foundry: {}
  };
  return { env, settings, listeners, clicks: () => clicks, obstruct: () => { obstruction = true; } };
}
async function setup(t, timeoutMs = 1000) {
  const bridge = createBridge({ token, origins: [origin], port: 0, timeoutMs });
  const port = await bridge.listen();
  t.after(() => bridge.close());
  const request = async (path, data, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: data ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...headers }, body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, value: await response.json() };
  };
  const connect = async (id = 'client-1', key = token) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', id, token: key, identity: { worldId: 'test-world', userId: 'gm' } }));
    return ws;
  };
  return { port, request, connect };
}
test('HTTP rejects wrong credentials and browser origins; WS rejects unapproved origins and wrong token', async t => {
  const { request, connect, port } = await setup(t);
  assert.equal((await request('/clients', null, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await request('/clients', null, { Origin: origin })).status, 401);
  const rejected = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin: 'https://evil.example' });
  const closed = once(rejected, 'close');
  const rejection = JSON.parse((await once(rejected, 'message'))[0]);
  assert.equal(rejection.code, 'origin');
  assert.equal((await closed)[0], 1008);
  const bad = await connect('bad', 'wrong');
  assert.equal((await once(bad, 'close'))[0], 1008);
  assert.deepEqual((await request('/clients')).value, []);
});

test('saved identity resolves the new client after reload and rejects duplicate or offline targets', async t => {
  const { request, connect } = await setup(t);
  const target = { worldId: 'test-world', userId: 'gm' };
  const old = await connect('old'); await once(old, 'message');
  const closed = once(old, 'close'); old.close(); await closed;
  const current = await connect('new'); await once(current, 'message');
  let received = 0;
  current.on('message', raw => { received++; current.send(JSON.stringify({ type: 'result', id: JSON.parse(raw).id, ok: true, result: 'new client' })); });
  const result = await request('/command', { id: 'target-command', target, method: 'status' });
  assert.equal(result.value.clientId, 'new'); assert.equal(result.value.result, 'new client');
  const duplicate = await connect('duplicate'); await once(duplicate, 'message');
  assert.equal((await request('/command', { target, method: 'status' })).status, 409);
  assert.equal(received, 1);
  assert.equal((await request('/command', { target: { ...target, userId: 'different' }, method: 'status' })).status, 409);
  // A retry with the same id returns the receipt, even after the live target becomes ambiguous.
  assert.equal((await request('/command', { id: 'target-command', target, method: 'status' })).value.result, 'new client');
});

test('build checks distinguish loaded, installed, registry and unavailable evidence', async () => {
  const { env, settings } = environment();
  let build = { ...BUILD }, manifest = { id: 'fvtt-ai-bridge', version: BUILD.version };
  env.fetch = async url => ({ ok: true, json: async () => manifest, text: async () => `export const BUILD = ${JSON.stringify(build)};` });
  const runtime = createRuntime(env);
  assert.equal(settings.allowControl, false);
  assert.equal((await runtime.dispatch('versions')).state, 'current');
  assert.equal((await runtime.dispatch('versions')).registryVersion, '0.1.0');
  build.build = 'new-build';
  assert.equal((await runtime.dispatch('versions')).state, 'stale');
  manifest = { id: 'other-module', version: '9.0' };
  assert.equal((await inspectVersions(env, 'other-module')).state, 'unverified');
  await assert.rejects(inspectVersions(env, '../secret'), /Invalid/);
  env.fetch = async () => { throw new Error('offline'); };
  const unknown = await runtime.dispatch('versions');
  assert.equal(unknown.state, 'unknown'); assert.equal(unknown.error, 'offline');
});
test('real HTTP/WS transport dispatches runtime commands, enforces read-only and deduplicates receipts', async t => {
  const { request, connect } = await setup(t);
  const { env, settings } = environment();
  const runtime = createRuntime(env);
  const ws = await connect(); await once(ws, 'message');
  let executions = 0;
  ws.on('message', async raw => {
    const message = JSON.parse(raw); executions++;
    try { ws.send(JSON.stringify({ type: 'result', id: message.id, ok: true, result: await runtime.dispatch(message.method, message.params) })); }
    catch (e) { ws.send(JSON.stringify({ type: 'result', id: message.id, ok: false, error: e.message })); }
  });
  const command = { id: 'status-1', clientId: 'client-1', method: 'status' };
  const result = await request('/command', command);
  assert.equal(result.value.result.worldId, 'test-world');
  assert.equal(result.value.state, 'succeeded');
  await request('/command', command); assert.equal(executions, 1);
  assert.equal((await request('/command', { ...command, method: 'reload' })).status, 409);
  assert.equal((await request('/command', { clientId: 'client-1', method: 'evaluate', params: { code: 'return game.world.id' } })).value.state, 'failed');
  settings.allowControl = true;
  assert.equal((await request('/command', { clientId: 'client-1', method: 'evaluate', params: { code: 'return game.world.id' } })).value.result.value, '"test-world"');
  assert.equal((await request('/command', { clientId: 'missing', method: 'status' })).status, 409);
});
test('disconnect makes in-flight outcome unknown; reconnect never replays commands', async t => {
  const { request, connect } = await setup(t);
  const ws = await connect(); await once(ws, 'message');
  ws.on('message', () => ws.close());
  const result = await request('/command', { id: 'disconnect-1', clientId: 'client-1', method: 'evaluate' });
  assert.equal(result.value.state, 'unknown');
  const next = await connect(); await once(next, 'message');
  let replayed = 0; next.on('message', () => replayed++);
  assert.equal((await request('/receipts/disconnect-1')).value.state, 'unknown');
  assert.equal(replayed, 0);
});
test('timeout remains unknown until a late result; another client cannot complete receipt', async t => {
  const { request, connect } = await setup(t, 50);
  const ws = await connect(); await once(ws, 'message');
  const other = await connect('other'); await once(other, 'message');
  ws.on('message', raw => other.send(JSON.stringify({ type: 'result', id: JSON.parse(raw).id, ok: true, result: 'forged' })));
  const result = await request('/command', { id: 'late-1', clientId: 'client-1', method: 'evaluate' });
  assert.equal(result.value.state, 'unknown');
  ws.send(JSON.stringify({ type: 'result', id: 'late-1', ok: true, result: 'actual' }));
  // Ping/pong orders this check after the result frame has reached the server.
  const pong = once(ws, 'pong'); ws.ping(); await pong;
  assert.equal((await request('/receipts/late-1')).value.result, 'actual');
});
test('DOM click refuses obstruction and reports dispatch only; wait checks actual condition', async () => {
  const fixture = environment(), runtime = createRuntime(fixture.env);
  fixture.settings.allowControl = true;
  assert.equal((await runtime.dispatch('ui.click', { selector: '#roll' })).trustedInput, false);
  assert.equal(fixture.clicks(), 1);
  fixture.obstruct();
  await assert.rejects(runtime.dispatch('ui.click', { selector: '#roll' }), /cannot be clicked/);
  assert.equal(fixture.clicks(), 1);
  await assert.rejects(runtime.dispatch('ui.wait', { selector: '#missing', timeoutMs: 1 }), /Condition not met/);
  assert.equal((await runtime.dispatch('ui.wait', { selector: '#missing', state: 'absent' })).state, 'absent');
});
test('capture keeps console behavior, circular errors, redaction and bounded log pages; dispose restores', async () => {
  const fixture = environment(), runtime = createRuntime(fixture.env);
  const old = fixture.env.console.error; runtime.capture();
  const circle = {}; circle.self = circle;
  fixture.env.console.error(new Error('broken'), circle, token);
  fixture.listeners.get('unhandledrejection')({ reason: new Error('rejected') });
  const result = await runtime.dispatch('logs');
  assert.match(result.entries[0].text, /broken/);
  assert.match(result.entries[0].text, /Circular/);
  assert.ok(!JSON.stringify(result).includes(token));
  for (let i = 0; i < 350; i++) runtime.record('info', i);
  const page = await runtime.dispatch('logs');
  assert.equal(page.entries.length, 50); assert.ok(page.earliest > 1);
  assert.equal((await runtime.dispatch('logs', { after: page.next })).entries.length, 50);
  runtime.dispose(); assert.equal(fixture.env.console.error, old); assert.equal(fixture.listeners.size, 0);
});
test('long control operation holds the lock; disabling prevents further commands', async () => {
  const { env, settings } = environment(), runtime = createRuntime(env);
  settings.allowControl = true;
  let release;
  env.game.wait = new Promise(resolve => { release = resolve; });
  const active = runtime.dispatch('evaluate', { code: 'await game.wait; return 3;' });
  await assert.rejects(runtime.dispatch('ui.click', { selector: '#roll' }), /Another control command/);
  assert.equal((await runtime.dispatch('status')).worldId, 'test-world');
  release(); await active;
  settings.enabled = false;
  await assert.rejects(runtime.dispatch('status'), /Bridge disabled/);
});


test('observation remains readable with control disabled and screenshot receipts have bounded retention', async t => {
  const { request, connect } = await setup(t);
  const { env } = environment(); const runtime = createRuntime(env);
  assert.equal((await runtime.dispatch('observation.status')).phase, 'stopped');
  assert.equal((await runtime.dispatch('observation.stop')).phase, 'stopped');
  await assert.rejects(runtime.dispatch('observation.wait'), /not running/);
  const ws = await connect(); await once(ws, 'message');
  ws.on('message', raw => { const message = JSON.parse(raw); ws.send(JSON.stringify({ type: 'result', id: message.id, ok: true, result: { cursor: message.id, image: { mimeType: 'image/jpeg', data: 'x'.repeat(600000) } } })); });
  for (let i=0;i<10;i++) {
    const r = await request('/command', { id: `frame-${i}`, clientId: 'client-1', method: 'observation.frame' });
    assert.equal(r.value.result.image.data.length, 600000);
  }
  const old = (await request('/receipts/frame-0')).value;
  assert.equal(old.result.image, undefined); assert.equal(old.result.imageEvicted, true);
  assert.equal((await request('/receipts/frame-9')).value.result.image.data.length, 600000);
  runtime.dispose();
});
