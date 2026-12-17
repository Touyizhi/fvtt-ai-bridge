import { createObservation } from './observation.mjs';
import { BUILD } from './build.mjs';
import { inspectVersions } from './versions.mjs';
export function createRuntime(env = globalThis, { onObservationState, observation: suppliedObservation } = {}) {
  const logs = [], cleanup = [];
  const observation = suppliedObservation ?? createObservation(env, onObservationState);
  let sequence = 0, busy = false;
  const setting = key => env.game.settings.get('fvtt-ai-bridge', key);
  function clean(value) {
    const seen = new WeakSet();
    try {
      let text = JSON.stringify(value, (_key, item) => {
        if (typeof item === 'bigint') return String(item);
        if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack };
        if (item && typeof item === 'object') { if (seen.has(item)) return '[Circular]'; seen.add(item); }
        return item;
      }) ?? String(value);
      const token = setting('token');
      if (token) text = text.replaceAll(token, '[bridge token]');
      return text.length > 16000 ? `${text.slice(0, 16000)}…` : text;
    } catch { return '[Unserializable value]'; }
  }
  function record(level, value) {
    logs.push({ sequence: ++sequence, time: new Date().toISOString(), level, text: clean(value) });
    if (logs.length > 300) logs.shift();
  }
  function capture() {
    if (cleanup.length) return;
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = env.console[level];
      const wrapper = function (...args) { record(level, args); return original.apply(this, args); };
      env.console[level] = wrapper;
      cleanup.push(() => { if (env.console[level] === wrapper) env.console[level] = original; });
    }
    for (const [name, fn] of [
      ['error', event => record('error', event.error ?? { message: event.message, filename: event.filename, line: event.lineno })],
      ['unhandledrejection', event => record('unhandledrejection', event.reason)]
    ]) { env.addEventListener(name, fn); cleanup.push(() => env.removeEventListener(name, fn)); }
  }
  function identity() {
    const game = env.game;
    return { worldId: game.world.id, userId: game.user.id, userName: game.user.name, isGM: game.user.isGM, coreVersion: game.version, system: { id: game.system.id, version: game.system.version }, bridgeVersion: BUILD.version, bridgeBuild: BUILD.build, observationBackend: /Electron\//.test(env.navigator?.userAgent ?? '') ? 'foundry-window' : 'browser-tab', controlEnabled: Boolean(setting('allowControl')) };
  }
  function elements(selector) {
    if (typeof selector !== 'string' || !selector || selector.length > 2000) throw new Error('A CSS selector is required');
    return [...env.document.querySelectorAll(selector)];
  }
  function describe(element) {
    const rect = element.getBoundingClientRect(), style = env.getComputedStyle(element);
    const x = Math.max(0, rect.left) + Math.max(0, Math.min(rect.right, env.innerWidth) - Math.max(0, rect.left)) / 2;
    const y = Math.max(0, rect.top) + Math.max(0, Math.min(rect.bottom, env.innerHeight) - Math.max(0, rect.top)) / 2;
    const top = env.document.elementFromPoint(x, y);
    const visible = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && !element.closest('[hidden]');
    return { tag: element.tagName, id: element.id, text: element.textContent?.trim().slice(0, 400), visible, disabled: element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true' || Boolean(element.closest('[inert]')), inViewport: rect.right > 0 && rect.bottom > 0 && rect.left < env.innerWidth && rect.top < env.innerHeight, unobstructed: Boolean(top && (top === element || element.contains(top))), blocker: top && top !== element && !element.contains(top) ? { tag: top.tagName, id: top.id, className: String(top.className).slice(0, 200) } : null, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, focused: env.document.activeElement === element };
  }
  function one(selector) {
    const found = elements(selector);
    if (found.length !== 1) throw new Error(`Expected one element, found ${found.length}`);
    return found[0];
  }
  const readMethods = new Set(['status', 'logs', 'versions', 'ui.query', 'ui.wait', 'observation.status', 'observation.frame', 'observation.wait', 'observation.stop']);
  async function dispatch(method, params = {}) {
    if (!setting('enabled')) throw new Error('Bridge disabled');
    const control = !readMethods.has(method);
    if (control && !setting('allowControl')) throw new Error('Control disabled on this client');
    if (control && !env.game.ready) throw new Error('世界正在加载，请在就绪后执行开发操作。');
    if (control && busy) throw new Error('Another control command is running; not executed');
    if (control) busy = true;
    try {
      if (method === 'observation.status') return observation.status();
      if (method === 'observation.frame') return observation.frame();
      if (method === 'observation.wait') return observation.wait(params);
      if (method === 'observation.stop') return observation.stop();
      if (method === 'versions') return inspectVersions(env, params.moduleId);
      if (method === 'status') return { ...identity(), ready: Boolean(env.game.ready), sceneId: env.canvas?.scene?.id ?? null, modules: [...env.game.modules.values()].filter(m => m.active).map(m => ({ id: m.id, version: m.version, api: Object.keys(m.api ?? {}) })), windows: [...env.document.querySelectorAll('.application')].slice(0, 50).map(describe) };
      if (method === 'logs') {
        const entries = logs.filter(row => row.sequence > (Number(params.after) || 0) && (!params.level || row.level === params.level)).slice(0, 50);
        return { earliest: logs[0]?.sequence ?? null, latest: sequence, next: entries.at(-1)?.sequence ?? (Number(params.after) || 0), entries };
      }
      if (method === 'ui.query') return elements(params.selector).slice(0, 50).map(describe);
      if (method === 'ui.wait') {
        const timeout = Math.min(20000, Math.max(0, Number(params.timeoutMs) || 5000));
        const state = params.state ?? 'visible';
        if (!['visible', 'absent', 'enabled'].includes(state)) throw new Error('state must be visible, absent or enabled');
        const start = Date.now();
        do {
          if (!setting('enabled')) throw new Error('Bridge disabled while waiting');
          const found = elements(params.selector).map(describe);
          if ((state === 'absent' && !found.length) || (state === 'visible' && found.some(e => e.visible && e.inViewport)) || (state === 'enabled' && found.some(e => e.visible && !e.disabled && e.inViewport && e.unobstructed))) return { state, matches: found };
          await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() - start < timeout);
        throw new Error(`Condition not met: ${state}`);
      }
      if (method === 'ui.click') {
        const element = one(params.selector), info = describe(element);
        if (!info.visible || info.disabled || !info.inViewport || !info.unobstructed) throw new Error(`Element cannot be clicked: ${JSON.stringify(info)}`);
        element.click(); return { dispatched: true, trustedInput: false, note: 'Click dispatched. Use ui.wait/status/logs to verify the business result.' };
      }
      if (method === 'ui.scroll') { one(params.selector).scrollIntoView({ block: 'center', inline: 'nearest' }); return { scrolled: true }; }
      if (method === 'ui.input') {
        const element = one(params.selector), info = describe(element);
        if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) || element.type === 'file' || element.type === 'password' || element.readOnly || info.disabled || !info.visible) throw new Error('Element is not an editable supported field');
        if (['checkbox', 'radio'].includes(element.type)) { if (typeof params.value !== 'boolean') throw new Error('Checkbox/radio value must be boolean'); element.checked = params.value; }
        else element.value = String(params.value ?? '');
        element.dispatchEvent(new env.Event('input', { bubbles: true })); element.dispatchEvent(new env.Event('change', { bubbles: true }));
        return { dispatched: true };
      }
      if (method === 'evaluate') {
        if (typeof params.code !== 'string' || params.code.length > 64000) throw new Error('code must be a JavaScript function body, at most 64000 characters');
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const result = await new AsyncFunction('game', 'canvas', 'ui', 'Hooks', 'foundry', 'args', `"use strict";\n${params.code}`)(env.game, env.canvas, env.ui, env.Hooks, env.foundry, params.args ?? {});
        return { value: clean(result), note: 'Serialized diagnostic result; arbitrary code has this client’s privileges.' };
      }
      if (method === 'reload') { env.setTimeout(() => env.location.reload(), 300); return { scheduled: true, note: 'Reload scheduled; completion requires a new client connection.' }; }
      throw new Error(`Unknown method: ${method}`);
    } finally { if (control) busy = false; }
  }
  return { identity, dispatch, capture, record, observation, dispose: () => { observation.dispose(); for (const fn of cleanup.splice(0)) fn(); } };
}
