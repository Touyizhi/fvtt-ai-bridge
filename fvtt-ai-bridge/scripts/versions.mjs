import { BUILD } from './build.mjs';
export async function inspectVersions(env = globalThis, moduleId = 'fvtt-ai-bridge') {
  if (typeof moduleId !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(moduleId)) throw new Error('Invalid moduleId');
  const loaded = moduleId === 'fvtt-ai-bridge' ? { ...BUILD } : null;
  const result = { moduleId, registryVersion: env.game.modules.get(moduleId)?.version ?? null, loaded, installed: null, state: 'unknown' };
  try {
    const root = env.foundry?.utils?.getRoute?.(`modules/${moduleId}`) ?? `modules/${moduleId}`;
    const manifestResponse = await env.fetch(`${root}/module.json`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!manifestResponse.ok) throw new Error(`Manifest HTTP ${manifestResponse.status}`);
    const manifest = await manifestResponse.json();
    if (manifest.id !== moduleId || typeof manifest.version !== 'string') throw new Error('Invalid module manifest');
    result.installed = { version: manifest.version };
    if (!loaded) { result.state = 'unverified'; result.note = '此模组未提供运行时构建标识；注册清单版本不能证明已加载脚本版本。'; return result; }
    const buildResponse = await env.fetch(`${root}/scripts/build.mjs`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!buildResponse.ok) throw new Error(`Build HTTP ${buildResponse.status}`);
    const source = await buildResponse.text();
    const match = source.match(/^export const BUILD = (\{[^\r\n]+\});\s*$/m);
    if (!match) throw new Error('Invalid build marker');
    const installedBuild = JSON.parse(match[1]);
    if (typeof installedBuild.build !== 'string' || installedBuild.version !== manifest.version) throw new Error('Installed manifest/build mismatch');
    result.installed.build = installedBuild.build;
    result.state = loaded.version === result.installed.version && loaded.build === result.installed.build ? 'current' : 'stale';
    return result;
  } catch (error) { result.error = error.message; return result; }
}
