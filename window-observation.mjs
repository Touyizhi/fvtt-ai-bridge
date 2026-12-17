import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function createWindowObservation({ onState = () => {}, spawnImpl = spawn } = {}) {
  let worker, owner, sessionId, latest, sequence = 0, phase = 'stopped', detail = '尚未开启 Foundry 窗口采集。', window;
  const waiters = new Set();
  const owns = identity => owner && identity.worldId === owner.worldId && identity.userId === owner.userId;
  const status = () => ({ phase, detail, source: 'foundry-window', includesUI: true, sessionId, sequence, cursor: latest?.cursor ?? null,
    capturedAt: latest?.capturedAt ?? null, window, options: { sampleIntervalMs: 250, minFrameIntervalMs: 750, changeRatio: .003, maxWidth: 1600, maxHeight: 1000 } });
  const wake = () => { for (const fn of [...waiters]) fn(); };
  const publish = () => { wake(); onState(status(), owner); };
  function stop(reason = 'Foundry 窗口采集已停止。') {
    const child = worker; worker = null;
    if (child) {
      child.stdin.end('stop\n');
      const timer = setTimeout(() => child.kill(), 2000); timer.unref(); child.once('exit', () => clearTimeout(timer));
    }
    latest = null; phase = 'stopped'; detail = reason; publish(); return status();
  }
  async function start(identity, marker) {
    if (worker) { if (owns(identity)) return status(); throw new Error('Another client owns window capture'); }
    if (typeof marker !== 'string' || !/^FVTT-OBS-[a-f0-9-]{36}$/.test(marker)) throw new Error('Invalid window marker');
    owner = { worldId: identity.worldId, userId: identity.userId };
    sessionId = randomUUID(); sequence = 0; latest = null; window = null; phase = 'starting'; detail = '正在连接 Windows 窗口采集。'; publish();
    const python = fileURLToPath(new URL('./.bridge/capture-env/Scripts/python.exe', import.meta.url));
    const script = fileURLToPath(new URL('./capture/window_capture.py', import.meta.url));
    const child = worker = spawnImpl(python, ['-u', script, marker], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    return new Promise((resolve, reject) => {
      let settled = false, stderr = '';
      const finish = error => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(status()); };
      const failure = message => { if (worker !== child) return; stop(message); phase = 'error'; detail = message; publish(); finish(new Error(message)); };
      const timer = setTimeout(() => failure('窗口采集启动超时；请确认 Foundry 窗口未最小化。'), 12000);
      child.stderr.on('data', data => { stderr = (stderr + data).slice(-2000); });
      child.on('error', error => failure(`窗口采集组件不可用：${error.message}。请运行 setup-capture.ps1。`));
      child.on('exit', code => {
        if (worker !== child) { finish(new Error('Capture stopped during startup')); return; }
        if (code) failure(`窗口采集组件退出 (${code}) ${stderr}`);
        else { worker = null; latest = null; phase = 'stopped'; detail = '目标窗口已关闭或采集结束。'; publish(); finish(new Error(detail)); }
      });
      createInterface({ input: child.stdout }).on('line', line => {
        if (worker !== child) return;
        try {
          const message = JSON.parse(line);
          if (message.type === 'error') { failure(message.error); return; }
          if (message.type === 'started') { window = message.window; return; }
          if (message.type === 'paused') { phase = 'paused'; detail = 'Foundry 窗口已最小化，恢复窗口后自动继续。'; publish(); return; }
          if (message.type === 'resumed') { phase = 'running'; detail = '正在采集 Foundry 窗口。'; publish(); return; }
          if (message.type === 'frame') {
            const { type, ...frame } = message;
            sequence = frame.sequence;
            latest = { ...frame, capturedAt: new Date(frame.capturedAt * 1000).toISOString(), cursor: `${sessionId}:${sequence}`, sessionId,
              source: 'foundry-window', includesUI: true, ...owner };
            const changed = phase !== 'running'; phase = 'running'; detail = '正在采集 Foundry 窗口；本机检测变化，不调用 AI。';
            wake(); if (changed) onState(status(), owner); finish();
          }
        } catch (error) { failure(`Invalid capture output: ${error.message}`); }
      });
    });
  }
  function frame() {
    if (!latest || phase !== 'running') throw new Error('窗口采集没有可用画面；请开启观察并恢复 Foundry 窗口。');
    return { ...latest, ageMs: Date.now() - Date.parse(latest.capturedAt) };
  }
  function wait({ after, timeoutMs = 20000 } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000) throw new Error('timeoutMs must be 1..20000');
    if (after !== undefined && (typeof after !== 'string' || after.length > 100)) throw new Error('Invalid cursor');
    if (!['running', 'paused'].includes(phase)) throw new Error('Window observation is not running');
    if (waiters.size >= 4) throw new Error('Too many observation waits');
    const session = sessionId;
    return new Promise(resolve => {
      const finish = result => { clearTimeout(timer); waiters.delete(check); resolve(result); };
      const check = () => {
        if (session !== sessionId || !['running', 'paused'].includes(phase)) finish({ changed: false, reason: 'stopped', observation: status() });
        else if (phase === 'running' && latest && after !== latest.cursor) finish({ changed: true, frame: frame() });
      };
      const timer = setTimeout(() => finish({ changed: false, reason: 'timeout', observation: status() }), timeoutMs);
      waiters.add(check); check();
    });
  }
  return { owns, status, start, stop, frame, wait };
}
