import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRaftClient } from '@botiverse/raft-sdk';
import { createRaftAgent } from '@botiverse/raft-sdk/agent';
import { runLark } from '../lark.js';

export const raftApiOrigin = 'https://api.raft.build';
const larkEvent = 'card.action.trigger';

function postedReceipt(reply) {
  return reply.ok && ['sent', 'committed'].includes(reply.data.state) ? reply.data.messageId : null;
}

export function makeThreadRaft(config, credential, fetcher = fetch) {
  const sdkOptions = {
    serverUrl: raftApiOrigin, credential, retry: { attempts: 1 },
    fetch: (input, options) => fetcher(input, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) }),
  };
  const api = createRaftClient(sdkOptions);
  const agent = createRaftAgent(sdkOptions);
  return {
    async verify() {
      const auth = await api.agent.context();
      const url = new URL(config.raftRootUrl);
      const [, , serverSlug, , channelId] = url.pathname.split('/');
      if (!auth.ok || auth.data.server.id !== config.serverId || auth.data.server.slug !== serverSlug ||
        auth.data.agent.id !== config.raftBotId || !['send', 'read', 'channels'].every((scope) => auth.data.capabilities.includes(scope))) {
        throw new Error('Raft 应用身份、服务器或权限与配置不符。');
      }
      const channel = await agent.channels.info({ target: config.raftChannel });
      if (!channel.ok || channel.data.channel.id !== channelId || !channel.data.channel.joined || channel.data.channel.archived) {
        throw new Error('Raft 应用尚未加入这个频道，或频道链接已变化。');
      }
      const original = await agent.messages.resolve({ messageId: config.rootId });
      if (!original.ok || original.data.id !== config.rootId || original.data.target !== config.raftChannel) {
        throw new Error('Raft 应用读不到该频道的原讨论。');
      }
    },
    async post({ target, idempotencyKey, content, beforeSend }) {
      if (target !== config.raftTarget) throw new Error('Raft 目标与试点配置不符。');
      const page = await agent.messages.read({ target, limit: 20 });
      if (!page.ok || page.data.target !== target || !beforeSend()) return null;
      const seen = page.data.modelSeenUpToSeq;
      const request = { target, idempotencyKey, content, mentions: [],
        ...(seen === null ? {} : { seenUpToSeq: seen }), freshnessContextMode: 'inline' };
      const reply = await api.messages.sendV2(request);
      const hold = reply.ok && reply.data.state === 'held' ? reply.data : null;
      if (hold?.subtype === 'freshness' && hold.available_actions?.includes('send_draft')
        && hold.available_actions.includes('send_anyway')) {
        // This receipt depends only on the bound card and saved choice. Raft
        // explicitly held it before delivery and allows the same draft to go.
        return postedReceipt(await api.messages.sendV2({ ...request, sendDraft: true, continueAnyway: true }));
      }
      return postedReceipt(reply);
    },
    async reconcile({ target, idempotencyKey }) {
      if (target !== config.raftTarget) throw new Error('Raft 目标与试点配置不符。');
      const reply = await api.messages.sendV2({ target, idempotencyKey, reconcileOnly: true });
      return postedReceipt(reply);
    },
  };
}

export function makeThreadLark(config, binary = 'lark-cli', call = runLark) {
  const profile = ['--profile', config.larkProfile];
  const invoke = (args, body) => call(binary, [...profile, ...args], body, 25_000);
  return {
    async verify() {
      const status = await invoke(['auth', 'status', '--json']);
      if (status.appId !== config.larkAppId || status.identities?.bot?.available !== true) {
        throw new Error('Lark CLI 配置中的应用与试点机器人不符，或机器人身份不可用。');
      }
    },
    async send(card, key) {
      const result = await invoke(['im', '+messages-send', '--as', 'bot', '--user-id', config.larkOpenId,
        '--msg-type', 'interactive', '--content', '-', '--idempotency-key', key], JSON.stringify(card));
      return { messageId: result.message_id, chatId: result.chat_id };
    },
    async showReceipt(messageId, card) {
      await invoke(['im', 'messages', 'patch', '--as', 'bot', '--message-id', messageId, '--data', '-'],
        JSON.stringify({ content: JSON.stringify(card) }));
    },
    listen() {
      const fields = '{type,event_id,operator_id,chat_id,message_id,action_tag,action_value}';
      const child = spawn(binary, [...profile, 'event', 'consume', larkEvent, '--as', 'bot', '--jq', fields],
        { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const stream = lines[Symbol.asyncIterator]();
      const diagnostics = createInterface({ input: child.stderr, crlfDelay: Infinity });
      // Closing stdin reaches the Lark CLI binary even when it runs through
      // the npm launcher. A signal sent to the launcher only may orphan it.
      child.stdin.on('error', () => {});
      const endListener = () => child.stdin.end();
      let isReady = false;
      let dropped = false;
      let markReady;
      const ready = new Promise((resolve) => { markReady = resolve; });
      const closed = new Promise((resolve) => {
        child.once('error', () => {});
        child.once('close', (code) => { markReady(false); resolve(code); });
      });
      const startupTimeout = setTimeout(() => markReady(false), 20_000);
      const listenTimeout = setTimeout(endListener, 180_000);
      diagnostics.on('line', (line) => {
        if (line.trim() === `[event] ready event_key=${larkEvent}`) {
          isReady = true;
          markReady(true);
        } else if (/WARN|drop/i.test(line)) {
          dropped = true;
        }
      });
      return {
        async ready() {
          const ok = await ready;
          clearTimeout(startupTimeout);
          if (!ok) throw new Error('Lark 回调监听未就绪，请核对同一应用的长连接与回调设置。');
        },
        async *events() {
          for await (const line of stream) {
            let event;
            try { event = JSON.parse(line); } catch { dropped = true; continue; }
            yield event;
          }
          if ((await closed) !== 0 || !isReady || dropped) {
            throw new Error('Lark 回调接收中断或有事件未完整处理，可用同一目录重开试点。');
          }
        },
        async stop() {
          clearTimeout(startupTimeout);
          clearTimeout(listenTimeout);
          endListener();
          await closed;
          lines.close();
          diagnostics.close();
        },
      };
    },
  };
}
