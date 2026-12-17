import { readdir, readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const archiveRoot = fileURLToPath(new URL('./.bridge/repairs/', import.meta.url));
export const maintenanceAvailable = existsSync(archiveRoot);

// Read existing repair records directly: no second knowledge database to keep in sync.
export async function readMaintenance({ moduleId, query = '', document, offset = 0 }, root = archiveRoot) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(moduleId)) throw new Error('Invalid moduleId');
  const base = await realpath(root);
  const directory = await realpath(path.join(base, moduleId));
  const inside = candidate => {
    const relative = path.relative(base, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Outside repair archive');
  };
  inside(directory);
  if (document) {
    if (path.basename(document) !== document || !document.endsWith('.md')) throw new Error('Use a Markdown filename from search results');
    const source = await realpath(path.join(directory, document));
    inside(source);
    const lines = (await readFile(source, 'utf8')).split(/\r?\n/);
    return { source, evidence: 'historical record, not current validation', offset, totalLines: lines.length,
      nextOffset: offset + 80 < lines.length ? offset + 80 : null,
      text: lines.slice(offset, offset + 80).map((line, index) => `${offset + index + 1}: ${line}`).join('\n') };
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [];
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.md')).sort()) {
    const source = await realpath(path.join(directory, name));
    inside(source);
    const lines = (await readFile(source, 'utf8')).split(/\r?\n/);
    const hits = lines.flatMap((line, index) => (!terms.length ? index === 0 : terms.some(term => line.toLowerCase().includes(term)))
      ? [{ line: index + 1, text: line.slice(0, 500) }] : []);
    if (hits.length) matches.push({ document: name, source, hits: hits.slice(0, 5) });
  }
  return { moduleId, evidence: 'historical records; follow source version and verification limits', matches: matches.slice(0, 20), totalDocuments: matches.length };
}

export async function inspectAutomation(bridge, { clientId, moduleId }) {
  // Pin all reads to one resolved client. Never mix results from different users.
  const target = clientId ? null : await bridge.target();
  const destination = clientId ?? target.client?.id ?? target.clientId;
  if (!destination) throw new Error('Cannot resolve a unique client for inspection');
  const status = await bridge.call('status', {}, { clientId: destination });
  if (status.state !== 'succeeded') return status;
  const versions = await bridge.call('versions', { moduleId }, { clientId: destination });
  if (versions.state !== 'succeeded') return versions;
  const active = status.result.modules.some(module => module.id === moduleId);
  return { scope: 'read-only environment preflight; not an automation execution test',
    identity: { worldId: status.result.worldId, userId: status.result.userId, coreVersion: status.result.coreVersion, system: status.result.system },
    moduleId, active, versions: versions.result,
    dependencies: status.result.modules.filter(module => ['midi-qol', 'dae', 'socketlib', 'dnd5e'].includes(module.id)).map(({ id, version }) => ({ id, version })),
    findings: [...(!active ? ['Module is not active in this client.'] : []),
      ...(versions.result.registryVersion && versions.result.installed?.version && versions.result.registryVersion !== versions.result.installed.version ? ['Registry and installed manifest versions differ; loaded code must be checked separately.'] : []),
      ...(versions.result.state === 'stale' ? ['Loaded Bridge build differs from installed build.'] : []),
      ...(['unknown', 'unverified'].includes(versions.result.state) ? ['Loaded code is not verified by this version check.'] : [])],
    receipts: [status.id, versions.id], next: `Use fvtt_maintenance_lookup with moduleId=${moduleId} for symptom-specific checks and existing regression entrypoints.` };
}
