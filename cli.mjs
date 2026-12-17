import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createBridgeClient } from './bridge-client.mjs';
const [action, clientId, method, input] = process.argv.slice(2);
const bridge = createBridgeClient();
try {
  let result;
  if (action === 'clients') result = await bridge.clients();
  else if (action === 'target') result = clientId ? await bridge.selectTarget(clientId) : await bridge.target();
  else if (action === 'receipt' && clientId) result = await bridge.receipt(clientId);
  else if (action === 'call' && clientId && method) {
    const params = input ? JSON.parse(input.startsWith('@') ? await readFile(input.slice(1), 'utf8') : input) : {};
    const requestId = randomUUID();
    console.error(`Command receipt: ${requestId}`);
    result = await bridge.call(method, params, { clientId: clientId === 'target' ? undefined : clientId, requestId });
    if (result.state !== 'succeeded') process.exitCode = 1;
  } else throw new Error('Usage: node cli.mjs clients | target [clientId] | receipt <id> | call <clientId|target> <method> [JSON or @params.json]');
  console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
