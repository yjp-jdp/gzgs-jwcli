// MCP stdio 冒烟测试：模拟客户端握手 + 列工具 + 调工具
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const child = spawn(process.execPath, ['mcp-server.mjs'], {
  cwd: import.meta.dirname,
  stdio: ['pipe', 'pipe', 'pipe'],
});

const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
let idc = 0;

rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    console.log('!! stdout 出现了非 JSON 内容:', text.slice(0, 120));
    return;
  }
  const p = pending.get(msg.id);
  if (p) {
    pending.delete(msg.id);
    p(msg);
  }
});

child.stderr.on('data', (d) => process.stderr.write(`   [server stderr] ${d}`));

function call(method, params) {
  const id = ++idc;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => reject(new Error(`超时: ${method}`)), 120000);
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

const t0 = Date.now();
const init = await call('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'smoke', version: '1' },
});
console.log('① initialize →', init.result.serverInfo.name, init.result.serverInfo.version, '| proto', init.result.protocolVersion);
notify('notifications/initialized');

const list = await call('tools/list', {});
console.log('② tools/list →', list.result.tools.length, '个工具');
for (const t of list.result.tools) console.log(`   · ${t.name.padEnd(22)} ${t.description.slice(0, 40)}`);

const which = process.argv[2] || 'jw_status';
console.log(`③ tools/call ${which} …`);
const r = await call('tools/call', { name: which, arguments: JSON.parse(process.argv[3] || '{}') });
if (r.error) {
  console.log('   ✗ JSON-RPC 错误', r.error.code, r.error.message);
  child.stdin.end(); process.exit(0);
}
if (r.result.isError) {
  console.log('   ✗', r.result.content[0].text.slice(0, 300));
} else {
  const txt = r.result.content[0].text;
  console.log('   ✓ 返回', txt.length, '字符，前 400 字：');
  console.log(
    txt
      .slice(0, 400)
      .split('\n')
      .map((l) => '     ' + l)
      .join('\n')
  );
}

const ping = await call('ping', {});
console.log('④ ping →', JSON.stringify(ping.result));
console.log(`\n全部完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
child.stdin.end();
process.exit(0);
