// Isolated ACP process used by the bridge and browser tests. Never starts an installed CLI.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = (obj) => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
const options = (currentValue) => [
  { id: 'model', currentValue, options: [{ value: 'first' }, { value: 'second' }, { value: 'unconfirmed' }] },
  { id: 'context_size', currentValue: '128k' },
];
const models = new Map();
const pending = new Map();
let seq = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (process.env.ACP_TEST_LOG) appendFileSync(process.env.ACP_TEST_LOG, line + '\n');
  const sid = params.sessionId;
  const respond = (result) => send({ id, result });
  if (method === 'initialize') return respond({ protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') {
    const sessionId = 's' + ++seq;
    models.set(sessionId, 'first');
    const delay = params._meta?.antigravity?.systemPrompt?.append === 'delay' ? 180 : 0;
    return setTimeout(() => respond({ sessionId, configOptions: options('first') }), delay);
  }
  if (method === 'session/set_config_option') {
    if (params.value === 'second') models.set(sid, 'second');
    return respond({ configOptions: options(models.get(sid)) });
  }
  if (method === 'session/close') {
    models.delete(sid);
    return respond({});
  }
  if (method === 'session/cancel') {
    if (pending.has(sid)) send({ id: pending.get(sid), result: { stopReason: 'cancelled' } });
    pending.delete(sid);
    return;
  }
  if (method !== 'session/prompt') return;
  const update = (update) => send({ method: 'session/update', params: { sessionId: sid, update } });
  update({ sessionUpdate: 'usage_update', size: 128000 });
  const text = [models.get(sid), sid, params.prompt.filter((p) => p.type === 'image').length].join('/');
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  if (params.prompt[0].text === 'wait') pending.set(sid, id);
  else respond({ stopReason: 'end_turn' });
});
