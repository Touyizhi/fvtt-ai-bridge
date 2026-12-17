export function createStatusWindow({ snapshot, reconnect, versions, observation, startObservation, stopObservation }) {
  const windows = new Set();
  const api = foundry.applications.api;
  class BridgeStatus extends api.HandlebarsApplicationMixin(api.ApplicationV2) {
    static DEFAULT_OPTIONS = {
      id: 'fvtt-ai-bridge-status',
      window: { title: 'AI 开发桥接 · 连接状态', resizable: false },
      position: { width: 540, height: 'auto' },
      actions: {
        async startObservation() {
          try { await startObservation(); } catch (error) { ui.notifications.error(error.message); }
          void this.render({ force: true });
        },
        stopObservation() { stopObservation(); void this.render({ force: true }); },
        reconnect() { reconnect(); void this.render({ force: true }); },
        check() { void this.render({ force: true }); }
      }
    };
    static PARTS = { main: { template: 'modules/fvtt-ai-bridge/templates/status.hbs' } };
    async _prepareContext() {
      const state = snapshot();
      const view = observation();
      const version = await versions();
      const labels = { disabled: '未启用', connecting: '正在连接', connected: '已连接', reconnecting: '等待自动重连', error: '连接失败' };
      return { nativeObservation: view.source === 'foundry-window', observationDetail: view.detail, observationActive: ['starting', 'running', 'paused'].includes(view.phase), observationPhase: { paused: '窗口最小化，已暂停', running: '正在观察', starting: '等待选择标签页', stopped: '已停止', error: '采集失败' }[view.phase], phase: labels[state.phase] ?? state.phase, detail: state.detail, world: game.world?.id ?? '尚未进入世界', user: game.user?.name ?? '未知', mode: game.settings.get('fvtt-ai-bridge', 'allowControl') ? '允许开发操作' : '只读诊断',
        loaded: `${version.loaded?.version ?? '未知'} / ${version.loaded?.build ?? '未知'}`,
        installed: `${version.installed?.version ?? '未知'} / ${version.installed?.build ?? '未知'}`,
        versionState: { current: '当前加载构建与安装构建一致', stale: '已安装新构建，当前客户端仍是旧代码；请刷新客户端', unknown: '无法核对版本', unverified: '无法确认运行时版本' }[version.state], versionError: version.error ?? '' };
    }
    _onRender(context, options) { super._onRender(context, options); windows.add(this); }
    _onClose(options) { windows.delete(this); super._onClose(options); }
  }
  return { type: BridgeStatus, refresh: () => { for (const window of windows) if (window.rendered) void window.render({ force: false }); } };
}
