import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import { createBridge } from '../server.mjs';
import { createBridgeClient } from '../bridge-client.mjs';
import { maintenanceAvailable } from '../maintenance.mjs';
import { createMcpServer, presentResult } from '../mcp.mjs';

test('compact output reduces duplicate payload while full mode preserves evidence', () => {
  const receipt = { id: 'evidence', method: 'status', state: 'succeeded', result: {
    worldId: 'world', userId: 'gm', isGM: true,
    modules: [{ id: 'module', version: '1', api: Array.from({ length: 100 }, (_, i) => `method${i}`) }],
    windows: [{ id: 'window', text: '界面内容'.repeat(100), disabled: true, unobstructed: false }]
  } };
  const before = JSON.stringify(receipt);
  const compact = presentResult(receipt);
  const full = presentResult(receipt, 'full');
  assert.equal(JSON.stringify(receipt), before);
  assert.deepEqual(full.structuredContent, receipt);
  assert.deepEqual(JSON.parse(full.content[0].text), receipt);
  assert.equal(compact.structuredContent.result.worldId, 'world');
  assert.equal(compact.structuredContent.result.windows[0].unobstructed, false);
  assert.equal(compact.structuredContent.result.windows[0].text.length, 120);
  assert.equal(compact.structuredContent.output.fullReceiptAvailable, true);
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 2);
  for (const state of ['failed', 'unknown', 'pending', 'rejected']) {
    const failure = { id: 'keep-id', state, error: { message: 'reason', stack: 'evidence' } };
    assert.deepEqual(presentResult(failure).structuredContent, failure);
    assert.equal(presentResult(failure).isError, true);
  }
  const diagnostic = { id: 'eval', method: 'evaluate', state: 'succeeded', result: { value: '{"total":8}' } };
  assert.deepEqual(presentResult(diagnostic).structuredContent, diagnostic);
});
import { createRuntime } from '../fvtt-ai-bridge/scripts/runtime.mjs';

test('stdio discovery works outside project directory without non-protocol stdout', async t => {
  const client = new Client({ name: 'stdio-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../mcp.mjs', import.meta.url))], cwd: tmpdir(), stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, maintenanceAvailable ? 18 : 17);
  assert.equal(tools.some(t => t.name === 'fvtt_maintenance_lookup'), maintenanceAvailable);
  assert.equal(tools.find(t => t.name === 'fvtt_evaluate').annotations.readOnlyHint, false);
  assert.equal(tools.find(t => t.name === 'fvtt_versions').annotations.readOnlyHint, true);
});

test('MCP uses real HTTP/WS, enforces client permission and exposes receipts without replay', async t => {
  const token = 'mcp-test-only', origin = 'http://localhost:30000';
  const bridgeServer = createBridge({ token, origins: [origin], port: 0 });
  const port = await bridgeServer.listen();
  let target = { worldId: 'fixture', userId: 'gm' };
  const bridge = createBridgeClient({ getConfig: async () => ({ port, token }), getTarget: async () => target, setTarget: async c => (target = { worldId: c.worldId, userId: c.userId }) });
  const mcp = createMcpServer(bridge);
  const client = new Client({ name: 'integration-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await mcp.close(); await bridgeServer.close(); });
  await mcp.connect(a); await client.connect(b);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', id: 'fixture-client', token, identity: { worldId: 'fixture', userId: 'gm' } }));
  await once(ws, 'message');
  let control = false, executions = 0, closeOnCommand = false;
  const env = { game: { ready: true, world: { id: 'fixture' }, user: { id: 'gm', name: 'GM', isGM: true }, version: '13.351', system: { id: 'test', version: '1' }, modules: new Map(), settings: { get: (_id, key) => key === 'enabled' ? true : key === 'allowControl' ? control : token } }, document: { querySelectorAll: () => [] } };
  const runtime = createRuntime(env);
  ws.on('message', async raw => {
    const message = JSON.parse(raw); executions++;
    if (closeOnCommand) { ws.close(); return; }
    try { ws.send(JSON.stringify({ type: 'result', id: message.id, ok: true, result: await runtime.dispatch(message.method, message.params) })); }
    catch (error) { ws.send(JSON.stringify({ type: 'result', id: message.id, ok: false, error: error.message })); }
  });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  assert.equal((await call('fvtt_clients')).structuredContent.clients[0].id, 'fixture-client');
  assert.equal((await call('fvtt_target_get')).structuredContent.target.worldId, 'fixture');
  const status = await call('fvtt_status');
  assert.equal(status.structuredContent.result.worldId, 'fixture');
  assert.equal(Object.hasOwn(status.structuredContent, 'fingerprint'), false);
  const denied = await call('fvtt_evaluate', { code: 'game.counter=1; return 1;', requestId: 'denied' });
  assert.equal(denied.isError, true); assert.equal(denied.structuredContent.state, 'failed');
  assert.equal(env.game.counter, undefined);
  control = true;
  const args = { code: 'game.counter=(game.counter??0)+1; return game.counter;', requestId: 'once' };
  assert.equal((await call('fvtt_evaluate', args)).structuredContent.result.value, '1');
  await call('fvtt_evaluate', args); assert.equal(env.game.counter, 1);
  const full = await call('fvtt_evaluate', { ...args, responseMode: 'full' });
  assert.equal(env.game.counter, 1, 'output mode must not change command identity or replay execution');
  assert.equal(JSON.parse(full.content[0].text).result.value, '1');
  const before = executions;
  assert.equal((await call('fvtt_ui_action', { action: 'input', selector: '#field' })).isError, true);
  assert.equal((await call('fvtt_ui_wait', { selector: '#field', timeoutMs: 60000 })).isError, true);
  assert.equal((await call('fvtt_status', { invented: true })).isError, true);
  assert.equal(executions, before);
  closeOnCommand = true;
  const unknown = await call('fvtt_evaluate', { code: 'return 2;', requestId: 'lost' });
  assert.equal(unknown.isError, true); assert.equal(unknown.structuredContent.state, 'unknown');
  assert.equal((await call('fvtt_receipt', { id: 'lost' })).structuredContent.state, 'unknown');
  assert.equal(executions, before + 1);
  assert.equal((await call('fvtt_status')).structuredContent.state, 'rejected');
});

test('transport failure preserves request id and never retries a command', async () => {
  let sends = 0;
  const bridge = createBridgeClient({ getConfig: async () => ({ port: 1, token: 'unused' }), getTarget: async () => ({ worldId: 'w', userId: 'u' }), fetchImpl: async () => { sends++; throw new Error('lost'); } });
  const result = await bridge.call('evaluate', { code: 'return 1;' }, { requestId: 'receipt-needed' });
  assert.equal(result.id, 'receipt-needed'); assert.equal(result.state, 'unknown'); assert.equal(sends, 1);
});


test('observation images are native MCP content without duplicate base64 in metadata or full text', async t => {
  const frame = { cursor: 'session:1', capturedAt: '2026-10-08T00:00:00Z', image: { mimeType: 'image/jpeg', data: '/9j/fixture' } };
  const receipt = { id: 'visual', method: 'observation.wait', state: 'succeeded', result: { changed: true, frame } };
  const mcp = createMcpServer({ call: async () => receipt });
  const client = new Client({ name: 'observation-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await mcp.close(); });
  await mcp.connect(a); await client.connect(b);
  for (const mode of ['compact', 'full']) {
    const result = await client.callTool({ name: 'fvtt_observation_wait', arguments: { after: 'session:0', responseMode: mode } });
    assert.equal(result.isError, undefined);
    assert.equal(result.content[1].type, 'image');
    assert.equal(result.content[1].data, '/9j/fixture');
    assert.equal(result.structuredContent.result.frame.image, undefined);
    assert.ok(!result.content[0].text.includes('/9j/fixture'));
  }
  assert.equal(receipt.result.frame.image.data, '/9j/fixture');
  assert.equal((await client.callTool({ name: 'fvtt_observation_wait', arguments: { timeoutMs: 30000 } })).isError, true);
  const timeout = presentResult({ id: 'timeout', method: 'observation.wait', state: 'succeeded', result: { changed: false, reason: 'timeout' } });
  assert.equal(timeout.content.length, 1);
});
