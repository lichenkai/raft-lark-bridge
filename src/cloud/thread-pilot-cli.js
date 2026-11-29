import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { loadCredential } from '../config.js';
import { acquireLock } from '../store.js';
import { ThreadPilot, UUID, validateThreadPilot } from './thread-pilot.js';
import { makeThreadLark, makeThreadRaft, raftApiOrigin } from './thread-pilot-platforms.js';

const usage = '用法 node src/cloud/thread-pilot-cli.js doctor|run|reconcile <试点目录>\n'
  + '生成应用凭证 node src/cloud/thread-pilot-cli.js mint <试点目录> <服务器 ID> <公开客户端 ID>';
process.umask(0o077);

async function localDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) {
    throw new Error('请为此试点使用独立的私有目录（chmod 700）。');
  }
}

async function mint(directory, credential, serverId, clientId) {
  if (!UUID.test(serverId ?? '') || !/^[\w.-]{1,128}$/u.test(clientId ?? '')) throw new Error(usage);
  const exists = await stat(credential).then(() => true, (error) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (exists) throw new Error('此目录已有应用凭证，请先用 doctor 核验。');

  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1024) throw new Error('Raft 应用客户端密钥格式有误。');
    chunks.push(chunk);
  }
  const secret = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^[\w.-]{8,256}$/u.test(secret)) throw new Error('请从终端标准输入提供 Raft 应用客户端密钥。');
  const authorization = `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;
  async function request(endpoint, body) {
    const response = await fetch(new URL(endpoint, raftApiOrigin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Raft 应用接口返回 ${response.status}。`);
    return response.json();
  }
  const { installation_id: installation } = await request('/api/oauth/installations/lookup', { server_id: serverId });
  if (!UUID.test(installation ?? '')) throw new Error('未找到该服务器的应用安装。');
  const result = await request(`/api/oauth/installations/${installation}/bot-token`, { rotate: false });
  if (!UUID.test(result.agentId ?? '') || !/^sk_agent_[\w-]+$/u.test(result.apiKey ?? '')) {
    throw new Error('Raft 应用凭证回执不完整。');
  }
  await writeFile(credential, JSON.stringify({ token: result.apiKey }), { mode: 0o600, flag: 'wx' });
  console.log(`凭证已保存。试点配置 raftBotId 填 ${result.agentId}。`);
}

async function show(view, lark) {
  if (view.state === 'confirmed') {
    console.log(`Raft 已回执 ${view.receiptId}。试点编号 ${view.deliveryId}。`);
    try { await lark.showReceipt(view.messageId, view.card); }
    catch { console.log('飞书卡面更新未确认。可用 reconcile 补卡面。'); }
  } else if (view.state === 'awaiting_send') {
    console.log('已保存首次选择，暂时无法读到 Raft 原讨论，尚未发送。恢复后在同一目录重新运行 run。');
  } else if (view.state === 'pending') {
    console.log(`已保存首次选择。Raft 未确认，试点编号 ${view.deliveryId}。可用 reconcile 查询。`);
  } else {
    console.log('当前没有已提交的试点回答。');
  }
}

async function main(args) {
  const [command, path, serverId, clientId] = args;
  if (command === '--help') return console.log(usage);
  if (!path || !['doctor', 'run', 'reconcile', 'mint'].includes(command)) throw new Error(usage);

  const directory = resolve(path);
  const credential = join(directory, 'raft-credential.json');
  await localDirectory(directory);
  const unlock = acquireLock(join(directory, 'pilot-lock.sqlite'));
  try {
    if (command === 'mint') return await mint(directory, credential, serverId, clientId);
    const config = validateThreadPilot(JSON.parse(await readFile(join(directory, 'config.json'), 'utf8')));
    const raft = makeThreadRaft(config, await loadCredential({ credential }));
    const lark = makeThreadLark(config);
    await raft.verify();
    await lark.verify();
    if (command === 'doctor') {
      return console.log('已核 Raft 应用、原讨论和 Lark 机器人配置。下一步运行 run 检查回调和真实收发。');
    }
    const pilot = new ThreadPilot({ path: join(directory, 'pilot.sqlite'), config, raft, lark });
    try {
      if (command === 'reconcile') return await show(await pilot.reconcile(), lark);
      const resumed = await pilot.resume();
      if (['awaiting_send', 'pending', 'confirmed'].includes(resumed.state)) return await show(resumed, lark);
      const listener = lark.listen();
      try {
        await listener.ready();
        const delivery = await pilot.deliver();
        if (delivery.state !== 'delivered') throw new Error('飞书投递未确认。请核原私聊，保留同一试点目录。');
        console.log('飞书卡已投递。请打开机器人私聊，点一个选项。');
        for await (const event of listener.events()) {
          const result = await pilot.click(event);
          if (['awaiting_send', 'pending', 'confirmed'].includes(result.state)) return await show(result, lark);
        }
        console.log('监听窗口结束。可用同一目录重开监听，同一张卡会保留。');
      } finally {
        await listener.stop();
      }
    } finally {
      pilot.close();
    }
  } finally {
    unlock();
  }
}

main(process.argv.slice(2)).catch((error) => {
  const safe = error instanceof SyntaxError ? '配置文件 JSON 格式有误。' :
    error.code === 'ENOENT' ? '试点目录缺少配置文件、凭证或 lark-cli。' :
    error.message?.startsWith('fetch failed') ? 'Raft 网络请求失败。' : error.message;
  console.error(safe);
  process.exitCode = 1;
});
