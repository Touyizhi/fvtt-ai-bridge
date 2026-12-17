import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// No shell, inherited terminal or MCP pipes. The host must survive short-lived CLI calls.
export function launchHost() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), detached: true, windowsHide: true, stdio: 'ignore'
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

const refused = error => (error.cause ?? error).code === 'ECONNREFUSED';

// Only the authenticated, read-only client list is polled. A command may have
// reached Foundry even when the caller never received its reply.
export function createHostCheck(launch = launchHost, wait = delay) {
  let starting;
  async function start(probe) {
    await launch();
    // Another CLI may win the bind race. Trust the responding host, not a PID.
    for (const ms of [60, 100, 200, 400, 800, 1000, 1500]) {
      await wait(ms);
      let clients;
      try { clients = await probe(); }
      catch (error) {
        if (refused(error)) continue;
        throw error;
      }
      // An opted-in Foundry client retries its WebSocket every three seconds.
      for (const pause of [400, 800, 1000, 1200, 1200]) {
        if (clients.length) break;
        await wait(pause);
        clients = await probe();
      }
      return clients;
    }
    throw new Error('Bridge did not start. Check Node.js, dependencies and the local port. Run node server.mjs to see startup errors.');
  }
  return async probe => {
    if (starting) return starting;
    try { return await probe(); }
    catch (error) {
      if (!refused(error)) throw error;
      return starting ??= start(probe).finally(() => { starting = undefined; });
    }
  };
}
