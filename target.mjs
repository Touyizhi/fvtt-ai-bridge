import { readFile, writeFile } from 'node:fs/promises';
export const targetURL = new URL('./.bridge/target.json', import.meta.url);
export function resolveTarget(clients, target) {
  if (!target || typeof target.worldId !== 'string' || !target.worldId || typeof target.userId !== 'string' || !target.userId) throw new Error('Target requires worldId and userId');
  const matches = clients.filter(c => c.worldId === target.worldId && c.userId === target.userId);
  if (!matches.length) throw new Error('Target is offline; command not sent');
  if (matches.length !== 1) throw new Error('Multiple clients match this world and user; command not sent. Close the duplicate or use an explicit client ID.');
  return matches[0];
}
export async function readTarget() {
  try { return JSON.parse(await readFile(targetURL, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('No target saved. Use: node cli.mjs target <clientId>'); throw error; }
}
export async function saveTarget(client) {
  const target = { worldId: client.worldId, userId: client.userId };
  resolveTarget([client], target);
  await writeFile(targetURL, JSON.stringify(target, null, 2));
  return target;
}
