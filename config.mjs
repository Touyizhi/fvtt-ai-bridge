import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
export const configURL = new URL('./.bridge/config.json', import.meta.url);
export async function config(create = false) {
  try { return JSON.parse(await readFile(configURL, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT' || !create) throw error;
    await mkdir(new URL('./.bridge/', import.meta.url), { recursive: true });
    const value = { port: 32123, token: randomBytes(32).toString('hex'), origins: ['http://localhost:30000', 'http://127.0.0.1:30000'] };
    try { await writeFile(configURL, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    return config();
  }
}
