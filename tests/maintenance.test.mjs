import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readMaintenance, inspectAutomation } from '../maintenance.mjs';

test('knowledge searches authoritative records, pages evidence and rejects traversal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fvtt-knowledge-'));
  try {
    await mkdir(path.join(root, 'fixture'));
    await writeFile(path.join(root, 'fixture', 'damage.md'), ['HP snapshot unresolved', ...Array.from({ length: 90 }, (_, i) => `line ${i}`)].join('\n'));
    const found = await readMaintenance({ moduleId: 'fixture', query: 'snapshot' }, root);
    assert.equal(found.matches[0].hits[0].line, 1);
    const first = await readMaintenance({ moduleId: 'fixture', document: 'damage.md' }, root);
    assert.equal(first.nextOffset, 80);
    const last = await readMaintenance({ moduleId: 'fixture', document: 'damage.md', offset: 80 }, root);
    assert.equal(last.nextOffset, null);
    assert.match(last.text, /^81:/);
    await assert.rejects(readMaintenance({ moduleId: '../fixture' }, root));
    await assert.rejects(readMaintenance({ moduleId: 'fixture', document: '../secret.md' }, root));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('inspection pins client, reports mismatches without claiming loaded code or functional success', async () => {
  const calls = [];
  const bridge = {
    target: async () => ({ client: { id: 'one' } }),
    call: async (method, params, options) => {
      calls.push({ method, options });
      return { id: method, state: 'succeeded', result: method === 'status'
        ? { worldId: 'fixture', userId: 'gm', modules: [{ id: 'longyi-island', version: '1' }] }
        : { registryVersion: '1', installed: { version: '2' }, state: 'unverified' } };
    }
  };
  const result = await inspectAutomation(bridge, { moduleId: 'longyi-island' });
  assert.equal(result.active, true);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(calls.map(call => call.method), ['status', 'versions']);
  assert.ok(calls.every(call => call.options.clientId === 'one'));
  bridge.call = async () => ({ state: 'unknown', id: 'timeout' });
  assert.equal((await inspectAutomation(bridge, { moduleId: 'longyi-island' })).state, 'unknown');
});
