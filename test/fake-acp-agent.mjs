#!/usr/bin/env node
// A tiny stand-in for an ACP agent adapter (JSON-RPC over stdio), for testing the runner without Claude or Codex.
//   a prompt containing "NEEDPERM:<command>" makes it ask permission first and report the answer
//   a prompt containing "CRASH" makes it exit
import { createInterface } from 'node:readline';

let n = 0, nextId = 1000;
const pending = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const chunk = (sessionId, text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const ask = (method, params) => new Promise((ok) => { const id = nextId++; pending.set(id, ok); send({ id, method, params }); });

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp', version: '0' }, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } }, authMethods: [] } });
  if (method === 'session/new') return send({ id, result: { sessionId: `fake-${process.pid}-${++n}`, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } });
  if (method === 'session/resume') return send({ id, result: {} });
  if (method === 'session/set_mode' || method === 'session/close') return send({ id, result: {} });
  if (method === 'session/prompt') {
    const sid = params.sessionId, text = params.prompt.map((p) => p.text || '').join('');
    if (text.includes('CRASH')) process.exit(3);
    chunk(sid, 'looking around. ');      // narration before a tool call is not the final message
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Reading notes', kind: 'read', status: 'pending', rawInput: { file_path: '/tmp/notes.txt' } } } });
    const m = /NEEDPERM:(.+)$/m.exec(text);
    if (m) {
      const cmd = m[1].trim();
      chunk(sid, `About to run ${cmd}. `);
      const r = await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 't2', title: cmd, kind: 'execute', status: 'pending', rawInput: { command: cmd } },
        options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] });
      chunk(sid, `permission was ${r.outcome?.optionId || r.outcome?.outcome}`);
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    chunk(sid, `did: ${text.replace(/^\[Started by[^\]]*\]\s*/, '')}`);
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: `no ${method}` } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) { pending.get(msg.id)(msg.result || {}); pending.delete(msg.id); return; }
  handle(msg).catch((e) => process.stderr.write(String(e) + '\n'));
});
