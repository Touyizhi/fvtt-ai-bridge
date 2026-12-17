import { createRuntime } from './runtime.mjs';
import { inspectVersions } from './versions.mjs';
import { createStatusWindow } from './status-window.mjs';
const ID = 'fvtt-ai-bridge';
let socket, retry, runtime, stopped = false, authenticated = false;
const clientId = crypto.randomUUID();
const settings = key => game.settings.get(ID, key);
let statusMenu;
const nativeCapture = /Electron\//.test(navigator.userAgent);
const observationRequests = new Map();
let nativeState = { phase: 'stopped', source: 'foundry-window', detail: '尚未开启 Foundry 窗口采集。' };
function observationRequest(method, params = {}) {
  if (!authenticated || socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('本机桥接未连接。'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { observationRequests.delete(id); reject(new Error('窗口采集请求超时，请检查状态。')); }, 15000);
    observationRequests.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ type: 'observation-request', id, method, params }));
  });
}
const windowObservation = {
  status: () => nativeState,
  start: async () => {
    const marker = `FVTT-OBS-${crypto.randomUUID()}`;
    document.title += ` ${marker}`;
    try { nativeState = await observationRequest('observation.start', { marker }); return nativeState; }
    finally { document.title = document.title.replace(` ${marker}`, ''); }
  },
  stop: () => observationRequest('observation.stop').catch(error => { ui.notifications.warn(error.message); }),
  dispose: () => {}
};
let connection = { phase: 'disabled', detail: '尚未启用客户端连接。' };
function setConnection(phase, detail) { connection = { phase, detail }; statusMenu?.refresh(); }
function showConnected() {
  setConnection('connected', game.ready ? '已与本机服务配对，世界已就绪。' : '已与本机服务配对，世界正在加载。');
}

Hooks.once('init', () => {
  statusMenu = createStatusWindow({ snapshot: () => connection, reconnect: restart, versions: () => inspectVersions(), observation: () => runtime?.observation.status() ?? { phase: 'stopped', detail: '请先启用并连接本机桥接。' }, startObservation, stopObservation: () => runtime?.observation.stop() });
  game.settings.registerMenu(ID, 'connectionStatus', { name: 'AI 开发桥接连接状态', label: '查看状态 / 重新连接', hint: '查看连接原因、操作模式与实际加载构建。', icon: 'fas fa-plug', type: statusMenu.type, restricted: false });
  for (const [key, definition] of Object.entries({
    enabled: { name: '启用本客户端开发连接', hint: '只连接本机服务；关闭后停止日志采集与远程操作。', type: Boolean, default: false },
    url: { name: '本机服务地址', hint: '默认 ws://127.0.0.1:32123/bridge。', type: String, default: 'ws://127.0.0.1:32123/bridge' },
    token: { name: '连接密钥', hint: '填写本机 .bridge/config.json 中的 token；仅保存在此客户端设置中，不要分享。', type: String, default: '' },
    allowControl: { name: '允许开发操作', hint: '允许点击、输入、刷新和执行诊断脚本，具有当前账号权限。关闭时仅提供状态、界面查询和日志。', type: Boolean, default: false }
  })) game.settings.register(ID, key, { scope: 'client', config: true, ...definition, onChange: () => { if (game.modules.get(ID)?.api) restart(); } });
});

function startObservation() {
  if (!authenticated || !runtime) throw new Error('请先连接本机桥接。');
  return runtime.observation.start();
}
function stop(preserveCapture = false) {
  if (!preserveCapture && nativeCapture && authenticated) void windowObservation.stop();
  stopped = true; authenticated = false; clearTimeout(retry);
  if (socket) { socket.onclose = null; socket.onmessage = null; socket.onopen = null; socket.close(); socket = null; }
  runtime?.dispose(); runtime = null;
  setConnection('disabled', '客户端连接已关闭。');
}
function restart() {
  stop(Boolean(settings('enabled')));
  if (!settings('enabled')) return;
  let url;
  try { url = new URL(settings('url')); }
  catch { setConnection('error', '本机服务地址格式无效，请检查模组设置。'); return; }
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/bridge' || url.search || url.username || url.password) {
    setConnection('error', '仅支持本机 ws:// 地址及 /bridge 路径。'); return;
  }
  if (!settings('token')) { setConnection('error', '尚未填写连接密钥，请检查模组设置。'); return; }
  stopped = false;
  runtime = createRuntime(globalThis, { onObservationState: () => statusMenu?.refresh(), ...(nativeCapture ? { observation: windowObservation } : {}) });
  if (game.ready) runtime.capture();
  connect(url.href);
}
function connect(url) {
  if (stopped) return;
  setConnection('connecting', '正在连接本机服务并等待认证。');
  let current;
  try { current = new WebSocket(url); }
  catch (error) { setConnection('error', `无法建立连接：${error.message}`); return; }
  socket = current;
  let rejection;
  current.onopen = () => current.send(JSON.stringify({ type: 'hello', id: clientId, token: settings('token'), identity: runtime.identity() }));
  current.onmessage = async event => {
    const message = JSON.parse(event.data);
    if (message.type === 'observation-state') { nativeState = message.state; statusMenu?.refresh(); return; }
    if (message.type === 'observation-response') {
      const request = observationRequests.get(message.id);
      if (request) { clearTimeout(request.timer); observationRequests.delete(message.id); message.error ? request.reject(new Error(message.error)) : request.resolve(message.result); }
      return;
    }
    if (message.type === 'error') { rejection = message; return; }
    if (message.type === 'welcome') { authenticated = true; showConnected(); runtime.record('bridge', 'Connected'); return; }
    if (message.type !== 'command') return;
    const activeRuntime = runtime;
    activeRuntime.record('command', { id: message.id, method: message.method, state: 'started' });
    let result;
    try { result = { type: 'result', id: message.id, ok: true, result: await activeRuntime.dispatch(message.method, message.params) }; }
    catch (error) { result = { type: 'result', id: message.id, ok: false, error: { message: error.message, stack: error.stack } }; }
    activeRuntime.record('command', { id: message.id, method: message.method, state: result.ok ? 'completed' : 'failed' });
    if (current.readyState === WebSocket.OPEN) {
      try { current.send(JSON.stringify(result)); }
      catch { current.send(JSON.stringify({ type: 'result', id: message.id, ok: false, error: { message: 'Result serialization failed; operation may have completed.' } })); }
    }
  };
  current.onerror = () => {}; // close supplies reconnection state; browser may also log network errors.
  current.onclose = event => {
    authenticated = false;
    if (stopped) return;
    if (!nativeCapture) runtime.observation.stop('桥接连接已中断，画面共享已释放；重连后需手动重新开启。');
    else { nativeState = { ...nativeState, detail: '桥接断线，窗口采集保留60秒，重连后继续。' }; statusMenu?.refresh(); }
    const reason = rejection?.code || event.reason;
    runtime.record('bridge', { disconnected: true, code: event.code, reason });
    const temporary = reason === 'auth-timeout' || reason === 'duplicate';
    if (event.code === 1008 && !temporary) {
      setConnection('error', rejection?.message ?? '认证或来源检查未通过，请检查服务日志。');
      return;
    }
    let detail = '连接已中断，3 秒后自动重试。若持续失败，请确认本机服务已启动。';
    if (reason === 'auth-timeout') detail = '本次握手超时，3 秒后自动重试。';
    if (reason === 'duplicate') detail = '上一条连接尚未释放，3 秒后自动重试。';
    setConnection('reconnecting', detail);
    retry = setTimeout(() => connect(url), 3000);
  };
}
Hooks.once('setup', () => {
  game.modules.get(ID).api = { startObservation, stopObservation: () => runtime?.observation.stop(), observationStatus: () => runtime?.observation.status(), reconnect: restart, disconnect: () => stop(), openStatus: () => new statusMenu.type().render({ force: true }), versions: () => inspectVersions(), status: () => ({ connected: authenticated, ready: Boolean(game.ready), clientId, ...connection, ...runtime?.identity() }) };
  restart();
});
Hooks.once('ready', () => {
  runtime?.capture();
  runtime?.record('bridge', 'World ready');
  if (authenticated) showConnected();
});
let resumeOnRestore = false;
globalThis.addEventListener('pagehide', event => {
  if (!['connected', 'connecting', 'reconnecting'].includes(connection.phase)) return;
  resumeOnRestore = event.persisted;
  stop(true);
});
globalThis.addEventListener('pageshow', event => {
  if (!event.persisted || !resumeOnRestore) return;
  resumeOnRestore = false;
  restart();
});
