import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createWindowObservation } from '../window-observation.mjs';
const owner = { worldId: 'test', userId: 'gm' };
function fixture() {
  let child;
  const capture = createWindowObservation({ spawnImpl: () => {
    child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.stdin.on('finish', () => child.emit('exit', 0)); child.kill = () => child.emit('exit', 0); return child;
  } });
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const frame = sequence => send({ type: 'frame', sequence, capturedAt: Date.now()/1000, image: { mimeType: 'image/jpeg', data: 'test' } });
  return { capture, send, frame };
}
test('native observation keeps a session across waits, pauses without stale images, stops waiters and isolates owners', async () => {
  const { capture, send, frame } = fixture();
  const starting = capture.start(owner, 'FVTT-OBS-11111111-1111-1111-1111-111111111111');
  send({ type: 'started', window: { hwnd: 1 } }); frame(1); await starting;
  assert.equal(capture.owns({ worldId: 'other', userId: 'gm' }), false);
  await assert.rejects(capture.start({ worldId: 'other', userId: 'gm' }, 'ignored'), /Another client/);
  const first = capture.frame();
  assert.equal((await capture.wait({ after: first.cursor, timeoutMs: 1 })).reason, 'timeout');
  assert.equal(capture.status().phase, 'running');
  send({ type: 'paused' }); assert.throws(capture.frame, /没有可用画面/);
  assert.equal((await capture.wait({ timeoutMs: 1 })).reason, 'timeout');
  send({ type: 'resumed' });
  const waiting = capture.wait({ after: first.cursor }); frame(2);
  assert.equal((await waiting).frame.sequence, 2);
  const stopped = capture.wait({ after: capture.frame().cursor }); capture.stop();
  assert.equal((await stopped).reason, 'stopped'); assert.throws(capture.frame, /没有可用画面/);
});
test('native startup failure is explicit and clears capture', async () => {
  const { capture, send } = fixture();
  const starting = capture.start(owner, 'FVTT-OBS-11111111-1111-1111-1111-111111111111');
  send({ type: 'error', error: 'unsupported platform' });
  await assert.rejects(starting, /unsupported platform/);
  assert.equal(capture.status().phase, 'error');
});
