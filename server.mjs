import { createWindowObservation } from './window-observation.mjs';
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config.mjs';
import { resolveTarget } from './target.mjs';

const LIMIT = 1024 * 1024;
const same = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function createBridge({ token, port = 32123, origins = [], timeoutMs = 30000 }) {
  const clients = new Map(), receipts = new Map(), pending = new Map();
  let captureDisconnectTimer;
  const capture = createWindowObservation({ onState: (state, owner) => {
    for (const client of clients.values()) if (owner && client.identity.worldId === owner.worldId && client.identity.userId === owner.userId && client.ws.readyState === WebSocket.OPEN)
      client.ws.send(JSON.stringify({ type: 'observation-state', state }));
  } });
  const captureCall = async (method, params, identity) => {
    if (method === 'observation.start') return capture.start(identity, params.marker);
    if (!capture.owns(identity)) {
      if (method === 'observation.status') return { phase: 'stopped', source: 'foundry-window', detail: '尚未开启当前 Foundry 窗口采集。' };
      throw new Error('This client does not own an active window capture');
    }
    if (method === 'observation.status') return capture.status();
    if (method === 'observation.frame') return capture.frame();
    if (method === 'observation.wait') return capture.wait(params);
    if (method === 'observation.stop') return capture.stop();
    throw new Error('Unknown observation method');
  };
  const send = (response, status, value) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(value));
  };
  // Preserve receipt metadata, but bound observation image retention to eight frames (<6 MB base64).
  function trimObservationImages() {
    const images = [...receipts.values()].filter(r => r.method?.startsWith('observation.') && (r.result?.image || r.result?.frame?.image));
    for (const receipt of images.slice(0, -8)) {
      const frame = receipt.result.frame ?? receipt.result;
      delete frame.image; frame.imageEvicted = true;
    }
  }
  function finish(id, state, detail = {}) {
    const job = pending.get(id);
    if (!job) return;
    clearTimeout(job.timer); pending.delete(id);
    const receipt = { ...receipts.get(id), state, completedAt: new Date().toISOString(), ...detail };
    receipts.set(id, receipt); trimObservationImages(); job.resolve(receipt);
  }
  const server = http.createServer(async (request, response) => {
    // CLI only: browser-origin HTTP requests are never accepted.
    if (request.headers.origin || !same(request.headers.authorization, `Bearer ${token}`)) return send(response, 401, { error: 'Unauthorized' });
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/clients') return send(response, 200, [...clients].map(([id, c]) => ({ id, ...c.identity })));
      if (request.method === 'GET' && url.pathname.startsWith('/receipts/')) {
        const receipt = receipts.get(url.pathname.slice(10));
        return send(response, receipt ? 200 : 404, receipt ?? { error: 'Unknown receipt' });
      }
      if (request.method !== 'POST' || url.pathname !== '/command') return send(response, 404, { error: 'Not found' });
      let body = '', bytes = 0;
      for await (const chunk of request) { bytes += chunk.length; if (bytes > LIMIT) throw new Error('Request too large'); body += chunk; }
      const data = JSON.parse(body);
      if (typeof data.method !== 'string' || (typeof data.clientId !== 'string' && !data.target) || (data.clientId && data.target)) return send(response, 400, { error: 'Specify method and exactly one clientId or target' });
      const id = data.id ?? randomUUID();
      if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) return send(response, 400, { error: 'Invalid command id' });
      const fingerprint = JSON.stringify([data.clientId ?? data.target, data.method, data.params ?? {}]);
      if (receipts.has(id)) {
        const receipt = receipts.get(id);
        return send(response, receipt.fingerprint === fingerprint ? 200 : 409, receipt.fingerprint === fingerprint ? receipt : { error: 'Command id already used with different arguments' });
      }
      if (data.target) {
        try { data.clientId = resolveTarget([...clients].map(([id, c]) => ({ ...c.identity, id })), data.target).id; }
        catch (error) { return send(response, 409, { error: error.message }); }
      }
      const client = clients.get(data.clientId);
      if (!client || client.ws.readyState !== WebSocket.OPEN) return send(response, 409, { error: 'Client offline; command not sent' });
      if (pending.size >= 20) return send(response, 429, { error: 'Too many pending commands' });
      if (receipts.size >= 500) {
        const old = [...receipts].find(([, r]) => r.state !== 'pending');
        if (old) receipts.delete(old[0]);
      }
      receipts.set(id, { id, clientId: data.clientId, method: data.method, fingerprint, state: 'pending', startedAt: new Date().toISOString() });
      if (client.identity.observationBackend === 'foundry-window' && data.method.startsWith('observation.')) {
        let result;
        try {
          if (data.method === 'observation.start') throw new Error('Start capture using the Foundry bridge window');
          result = { ...receipts.get(id), state: 'succeeded', result: await captureCall(data.method, data.params ?? {}, client.identity) };
        } catch (error) { result = { ...receipts.get(id), state: 'failed', error: error.message }; }
        result.completedAt = new Date().toISOString(); receipts.set(id, result); trimObservationImages();
        return send(response, 200, result);
      }
      const result = await new Promise(resolve => {
        pending.set(id, { clientId: data.clientId, resolve, timer: setTimeout(() => finish(id, 'unknown', { error: 'Timed out; execution may still finish. Do not automatically retry.' }), timeoutMs) });
        client.ws.send(JSON.stringify({ type: 'command', id, method: data.method, params: data.params ?? {} }), error => {
          if (error) finish(id, 'unknown', { error: 'Connection failed while sending; inspect state before retrying.' });
        });
      });
      return send(response, 200, result);
    } catch (error) { send(response, 400, { error: error.message }); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMIT });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/bridge') {
      console.warn('Bridge connection rejected: invalid path');
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
    }
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
  });
  wss.on('connection', (ws, request) => {
    const reject = (code, message) => { ws.send(JSON.stringify({ type: 'error', code, message })); ws.close(1008, code); };
    if (!origins.includes(request.headers.origin)) {
      console.warn('Bridge connection rejected:', JSON.stringify({ reason: 'origin', origin: request.headers.origin ?? '(missing)' }));
      reject('origin', '页面来源未被允许。请将当前 Foundry 的准确地址来源加入本机服务 origins 后重启服务。'); return;
    }
    let clientId;
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    const authTimer = setTimeout(() => reject('auth-timeout', '认证超时，请重新连接。'), 5000);
    ws.on('error', () => {});
    ws.on('message', raw => {
      try {
        const message = JSON.parse(raw);
        if (!clientId) {
          if (message.type !== 'hello' || !same(message.token, token) || typeof message.id !== 'string' || message.id.length > 100 || !message.identity?.worldId || !message.identity?.userId) {
            console.warn('Bridge connection rejected: invalid authentication or identity');
            return reject('authentication', '连接密钥或身份无效，请核对密钥。');
          }
          if (clients.has(message.id)) { console.warn('Bridge connection rejected: duplicate client id'); return reject('duplicate', '旧连接尚未关闭，请稍后重新连接。'); }
          clientId = message.id; clearTimeout(authTimer);
          clients.set(clientId, { ws, identity: message.identity });
          console.log('Bridge client connected:', JSON.stringify({ clientId, worldId: message.identity.worldId, userId: message.identity.userId }));
          ws.send(JSON.stringify({ type: 'welcome', id: clientId }));
          if (capture.owns(message.identity)) { clearTimeout(captureDisconnectTimer); ws.send(JSON.stringify({ type: 'observation-state', state: capture.status() })); }
          return;
        }
        if (message.type === 'observation-request') {
          const identity = clients.get(clientId).identity;
          if (identity.observationBackend !== 'foundry-window' || !['observation.start', 'observation.stop', 'observation.status'].includes(message.method)) return;
          void captureCall(message.method, message.params ?? {}, identity).then(
            result => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'observation-response', id: message.id, result })); },
            error => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'observation-response', id: message.id, error: error.message })); }
          ); return;
        }
        if (message.type === 'result' && pending.get(message.id)?.clientId === clientId) {
          finish(message.id, message.ok ? 'succeeded' : 'failed', message.ok ? { result: message.result } : { error: message.error });
        } else if (message.type === 'result' && receipts.get(message.id)?.clientId === clientId && receipts.get(message.id)?.state === 'unknown') {
          receipts.set(message.id, { ...receipts.get(message.id), state: message.ok ? 'succeeded' : 'failed', result: message.result, error: message.error, completedAt: new Date().toISOString() });
          trimObservationImages();
        }
      } catch { ws.close(1008, 'Invalid message'); }
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      if (clients.get(clientId)?.ws !== ws) return;
      const identity = clients.get(clientId).identity;
      clients.delete(clientId);
      if (capture.owns(identity) && ![...clients.values()].some(c => capture.owns(c.identity))) {
        clearTimeout(captureDisconnectTimer);
        captureDisconnectTimer = setTimeout(() => capture.stop('桥接离线超过60秒，窗口采集已停止。'), 60000);
      }
      console.log('Bridge client disconnected:', clientId);
      for (const [id, job] of pending) if (job.clientId === clientId) finish(id, 'unknown', { error: 'Client disconnected; execution outcome unknown. Do not automatically retry.' });
    });
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } }
  }, 10000);
  return {
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server.address().port)); }),
    close: async () => { clearTimeout(captureDisconnectTimer); capture.stop(); clearInterval(heartbeat); for (const ws of wss.clients) ws.terminate(); for (const id of [...pending.keys()]) finish(id, 'unknown', { error: 'Bridge stopped' }); await new Promise(resolve => server.close(resolve)); wss.close(); }
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bridge = createBridge(await config(true));
  const port = await bridge.listen();
  console.log(`FVTT AI Bridge listening on 127.0.0.1:${port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await bridge.close(); process.exit(0); });
}
