import test from 'node:test';
import assert from 'node:assert/strict';
import { pixelChange, createObservation } from '../fvtt-ai-bridge/scripts/observation.mjs';

test('pixel detection compares changed area and rejects small color noise', () => {
  const a = new Uint8ClampedArray(400), b = a.slice();
  assert.equal(pixelChange(null, a), 1);
  assert.equal(pixelChange(a, b), 0);
  b[0] = 10; assert.equal(pixelChange(a, b), 0);
  b[0] = 30; assert.equal(pixelChange(a, b), 0.01);
});

test('sharing requires a local browser gesture and releases a late stream after disposal', async () => {
  let release, stopped = 0;
  const env = { document: {}, navigator: { userActivation: { isActive: false }, mediaDevices: { getDisplayMedia: () => new Promise(r => { release = r; }) } } };
  const observation = createObservation(env);
  await assert.rejects(observation.start(), /真实用户操作/);
  env.navigator.userActivation.isActive = true;
  const start = observation.start();
  assert.equal(observation.status().phase, 'starting');
  observation.dispose();
  release({ getTracks: () => [{ stop: () => stopped++ }] });
  await start;
  assert.equal(stopped, 1); assert.equal(observation.status().phase, 'stopped');
  await assert.rejects(observation.start(), /disposed/);
});


test('non-tab capture is rejected and acquired tracks are released', async () => {
  let stopped = 0;
  const track = { stop: () => stopped++, getSettings: () => ({ displaySurface: 'monitor' }) };
  const env = { document: {}, navigator: { userActivation: { isActive: true }, mediaDevices: { getDisplayMedia: async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) } } };
  const observation = createObservation(env);
  await assert.rejects(observation.start(), /请选择 FVTT/);
  assert.equal(stopped, 1); assert.equal(observation.status().phase, 'error');
  assert.throws(observation.frame, /No observation frame/);
});
