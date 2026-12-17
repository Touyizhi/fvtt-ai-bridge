// Local sampling never calls an AI or sends frames until observation.frame/wait is requested.
export function pixelChange(previous, current, delta = 24) {
  if (!previous || previous.length !== current.length) return 1;
  let changed = 0;
  for (let i = 0; i < current.length; i += 4) {
    if (Math.max(Math.abs(current[i] - previous[i]), Math.abs(current[i + 1] - previous[i + 1]), Math.abs(current[i + 2] - previous[i + 2])) >= delta) changed++;
  }
  return changed / (current.length / 4);
}

export function createObservation(env = globalThis, onState = () => {}) {
  const options = { intervalMs: 500, settleMs: 500, maxDelayMs: 2000, changeRatio: 0.005, maxWidth: 1600, maxHeight: 1000 };
  const waiters = new Set();
  let stream, video, probe, output, timer, generation = 0, disposed = false;
  let phase = 'stopped', detail = '尚未共享 FVTT 标签页。', sessionId = null, sequence = 0;
  let latest = null, baseline = null, previous = null, changedAt = null, stableSince = 0, lastSampleAt = null, lastChange = 0;
  let sourceWidth = 0, sourceHeight = 0;
  const status = () => ({ phase, detail, sessionId, sequence, cursor: latest?.cursor ?? null,
    capturedAt: latest?.capturedAt ?? null, lastSampleAt, source: 'browser-tab', includesUI: true,
    sourceWidth, sourceHeight, pageVisibility: env.document?.visibilityState ?? 'unknown',
    options: { ...options }, waiters: waiters.size });
  const notify = () => { for (const wake of [...waiters]) wake(); };
  function stop(reason = '画面观察已停止。') {
    generation++; clearTimeout(timer); timer = null;
    const old = stream; stream = null;
    for (const track of old?.getTracks() ?? []) track.stop();
    if (video) { video.pause(); video.srcObject = null; }
    video = probe = output = null;
    latest = baseline = previous = null; changedAt = null; lastSampleAt = null;
    phase = 'stopped'; detail = reason; notify(); onState();
    return status();
  }
  function fail(error) {
    stop(error.message); phase = 'error'; detail = error.message; onState();
  }
  async function start() {
    if (disposed) throw new Error('Observation has been disposed');
    if (phase === 'starting' || phase === 'running') throw new Error('Observation is already active');
    if (!env.navigator?.mediaDevices?.getDisplayMedia) throw new Error('当前浏览器不支持标签页共享；请使用 HTTPS 或 localhost 的 Chrome/Edge。');
    if (!env.navigator.userActivation?.isActive) throw new Error('请亲自点击“开始画面观察”，浏览器要求真实用户操作。');
    stop();
    const current = generation;
    phase = 'starting'; detail = '请在浏览器共享窗口中选择当前 FVTT 标签页。'; onState();
    try {
      // Invoke before the first await so browser user activation is retained.
      const acquired = await env.navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'browser', frameRate: { ideal: 5, max: 5 } }, audio: false,
        preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude'
      });
      if (generation !== current) { for (const track of acquired.getTracks()) track.stop(); return status(); }
      stream = acquired;
      const track = stream.getVideoTracks()[0];
      if (!track || track.getSettings().displaySurface !== 'browser') throw new Error('请选择 FVTT 浏览器标签页；不采集整个桌面或其他窗口。');
      track.addEventListener('ended', () => { if (generation === current) stop('浏览器已结束画面共享。'); }, { once: true });
      video = env.document.createElement('video'); video.muted = true; video.playsInline = true; video.srcObject = stream;
      let startupTimeout;
      try {
        await Promise.race([video.play(), new Promise((_, reject) => {
          startupTimeout = setTimeout(() => reject(new Error('共享视频在 10 秒内未就绪，请重新选择 FVTT 标签页。')), 10000);
        })]);
      } finally { clearTimeout(startupTimeout); }
      if (generation !== current) return status();
      probe = env.document.createElement('canvas'); probe.width = 256; probe.height = 144;
      output = env.document.createElement('canvas');
      sessionId = env.crypto.randomUUID(); sequence = 0; sourceWidth = sourceHeight = 0;
      stableSince = Date.now(); phase = 'running'; detail = '本机检测中；仅在 AI 请求时传回关键帧。'; onState();
      sample(current);
      return status();
    } catch (error) { if (generation === current) fail(error); throw error; }
  }
  function sample(current) {
    if (generation !== current || phase !== 'running') return;
    try {
      const track = stream.getVideoTracks()[0];
      if (track.readyState === 'ended') { stop('浏览器已结束画面共享。'); return; }
      if (track.muted || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        timer = setTimeout(() => sample(current), options.intervalMs); return;
      }
      const now = Date.now(), width = video.videoWidth, height = video.videoHeight;
      const resized = width !== sourceWidth || height !== sourceHeight;
      sourceWidth = width; sourceHeight = height;
      const ctx = probe.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, probe.width, probe.height);
      const pixels = ctx.getImageData(0, 0, probe.width, probe.height).data;
      const change = pixelChange(baseline, pixels);
      if (pixelChange(previous, pixels) >= options.changeRatio) stableSince = now;
      lastSampleAt = new Date(now).toISOString(); previous = pixels;
      if (resized || !baseline || change >= options.changeRatio) changedAt ??= now;
      else changedAt = null;
      if (!latest || resized || (changedAt !== null && (now - stableSince >= options.settleMs || now - changedAt >= options.maxDelayMs))) {
        const scale = Math.min(1, options.maxWidth / width, options.maxHeight / height);
        output.width = Math.max(1, Math.round(width * scale)); output.height = Math.max(1, Math.round(height * scale));
        output.getContext('2d').drawImage(video, 0, 0, output.width, output.height);
        let data;
        for (const quality of [0.8, 0.6, 0.4]) {
          data = output.toDataURL('image/jpeg', quality);
          if (data.length <= 700000) break;
        }
        if (!data.startsWith('data:image/jpeg;base64,') || data.length > 700000) throw new Error('截图编码失败或过大；请缩小 FVTT 标签页后重新共享。');
        lastChange = change;
        latest = { cursor: `${sessionId}:${++sequence}`, sequence, sessionId, capturedAt: lastSampleAt,
          source: 'browser-tab', includesUI: true, sourceWidth: width, sourceHeight: height,
          width: output.width, height: output.height, changeRatio: lastChange,
          worldId: env.game.world.id, userId: env.game.user.id, sceneId: env.canvas?.scene?.id ?? null,
          image: { mimeType: 'image/jpeg', data: data.slice('data:image/jpeg;base64,'.length) } };
        baseline = pixels; changedAt = null; notify();
      }
      timer = setTimeout(() => sample(current), options.intervalMs);
    } catch (error) { fail(error); }
  }
  function frame() {
    if (phase !== 'running' || !latest) throw new Error('No observation frame available; start sharing the FVTT tab locally first');
    return { ...latest, lastSampleAt, ageMs: Date.now() - Date.parse(latest.capturedAt) };
  }
  function wait({ after, timeoutMs = 20000 } = {}) {
    if (after !== undefined && (typeof after !== 'string' || after.length > 100)) throw new Error('after must be an observation cursor');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000) throw new Error('timeoutMs must be 1..20000');
    if (phase !== 'running') throw new Error('Observation is not running; start sharing the FVTT tab locally first');
    if (waiters.size >= 4) throw new Error('Too many observation waits on this client');
    const current = generation;
    return new Promise(resolve => {
      let timeout;
      const finish = value => { clearTimeout(timeout); waiters.delete(wake); resolve(value); };
      const wake = () => {
        if (current !== generation || phase !== 'running') finish({ changed: false, reason: 'stopped', observation: status() });
        else if (latest && latest.cursor !== after) finish({ changed: true, frame: frame() });
      };
      timeout = setTimeout(() => finish({ changed: false, reason: 'timeout', observation: status() }), timeoutMs);
      waiters.add(wake); wake();
    });
  }
  return { start, stop, status, frame, wait, dispose: () => { disposed = true; stop('桥接已关闭，画面共享已释放。'); } };
}
