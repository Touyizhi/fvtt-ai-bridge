import { randomUUID } from 'node:crypto';
import { config } from './config.mjs';
import { createHostCheck } from './autostart.mjs';
import { readTarget, saveTarget, resolveTarget } from './target.mjs';

class BridgeHttpError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
export function createBridgeClient({ getConfig = config, getTarget = readTarget, setTarget = saveTarget, fetchImpl = fetch,
  checkHost = getConfig === config ? createHostCheck() : null } = {}) {
  async function send(settings, path, body) {
    const response = await fetchImpl(`http://127.0.0.1:${settings.port}${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${settings.token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(40000)
    });
    const result = await response.json();
    if (!response.ok) throw new BridgeHttpError(result.error ?? `HTTP ${response.status}`, response.status);
    if (result && !Array.isArray(result)) delete result.fingerprint;
    return result;
  }
  async function list(settings) {
    const probe = async () => {
      const clients = await send(settings, '/clients');
      if (!Array.isArray(clients)) throw new Error('Unexpected response on the Bridge port.');
      return clients;
    };
    return checkHost ? checkHost(probe) : probe();
  }
  const clients = async () => list(await getConfig(true));
  async function ready() {
    const settings = await getConfig(true);
    if (checkHost) await list(settings);
    return settings;
  }
  return {
    clients,
    async target() { const target = await getTarget(); return { target, client: resolveTarget(await clients(), target) }; },
    async selectTarget(clientId) {
      const client = (await clients()).find(c => c.id === clientId);
      if (!client) throw new Error('Client not connected; target was not changed');
      return { target: await setTarget(client), client };
    },
    receipt: async id => send(await ready(), `/receipts/${encodeURIComponent(id)}`),
    async call(method, params = {}, { clientId, requestId = randomUUID() } = {}) {
      const destination = clientId ? { clientId } : { target: await getTarget() };
      const settings = await ready();
      try { return await send(settings, '/command', { id: requestId, ...destination, method, params }); }
      catch (error) {
        return { id: requestId, method, state: error instanceof BridgeHttpError ? 'rejected' : 'unknown',
          error: error instanceof BridgeHttpError ? error.message : 'Bridge transport interrupted; execution outcome unknown. Query this receipt and inspect state before retrying.' };
      }
    }
  };
}
