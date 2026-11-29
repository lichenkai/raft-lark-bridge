import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CHAT_ID, HANDLE, MESSAGE_ID, USER_ID } from '../config.js';
import { hash } from '../store.js';
import { LARK_SEND_DEDUP_MS } from './lark-bot.js';
import { renderQuestionCard, showAnsweredCard } from './question-card.js';

export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const raftOrigin = 'https://app.raft.build';
const pilotLifetimeMs = 24 * 60 * 60 * 1000;

function label(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim() === value && value.length > 0
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

export function validateThreadPilot(input) {
  const { serverId, raftBotId, raftRootUrl, raftTarget, larkProfile, larkAppId, larkOpenId, larkChatId,
    respondentName, title, question, options } = input ?? {};
  const url = typeof raftRootUrl === 'string' ? URL.parse(raftRootUrl) : null;
  const rootId = url?.searchParams.get('msg');
  const thread = typeof raftTarget === 'string' ? /^#([\p{L}\p{N}_.-]+):([a-f0-9]{8})$/u.exec(raftTarget) : null;
  if (!url || url.origin !== raftOrigin || url.username || url.password || url.hash ||
    !/^\/s\/[\w-]+\/channel\/[a-f0-9-]+$/u.test(url.pathname) ||
    url.searchParams.size !== 1 || !UUID.test(rootId ?? '') || thread?.[2] !== rootId.slice(0, 8)) {
    throw new Error('请使用 Raft 频道原讨论的完整链接和对应的线程目标。');
  }
  if (!UUID.test(serverId ?? '') || !UUID.test(raftBotId ?? '') ||
    !label(larkProfile, 80) || !HANDLE.test(larkProfile) || !/^cli_[\w-]+$/u.test(larkAppId ?? '') ||
    !USER_ID.test(larkOpenId ?? '') || !CHAT_ID.test(larkChatId ?? '')) {
    throw new Error('请填写试点服务器、Raft 应用身份、Lark 应用配置和机器人私聊。');
  }
  if (!label(respondentName, 60) || !label(title, 120) || !label(question, 500) || !Array.isArray(options) ||
    options.length < 1 || options.length > 4 || !options.every((item) => label(item, 100)) ||
    new Set(options).size !== options.length) {
    throw new Error('请填写试点使用人显示名、标题、问题和一至四个不同的单行选项。');
  }
  return { serverId, raftBotId, raftRootUrl: url.href, raftTarget, larkProfile, larkAppId, larkOpenId, larkChatId,
    respondentName, title, question, options: [...options], rootId, raftChannel: `#${thread[1]}` };
}

export class ThreadPilot {
  #db;
  #config;
  #lark;
  #raft;
  #clock;

  constructor({ path, config, lark, raft, clock = Date.now }) {
    this.#db = new DatabaseSync(path);
    this.#config = config;
    this.#lark = lark;
    this.#raft = raft;
    this.#clock = clock;
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS thread_pilot (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          binding_hash TEXT NOT NULL,
          delivery_id TEXT NOT NULL,
          delivery_started INTEGER,
          message_id TEXT,
          choice INTEGER,
          send_started INTEGER NOT NULL DEFAULT 0 CHECK (send_started IN (0, 1)),
          receipt_id TEXT
        ) STRICT;
      `);
      const columns = this.#db.prepare('PRAGMA table_info(thread_pilot)').all();
      if (!columns.some(({ name }) => name === 'send_started')) {
        // An older pilot couldn't tell us whether a saved choice was sent.
        // Preserve the original read-only recovery behavior for those rows.
        this.#db.exec(`
          ALTER TABLE thread_pilot ADD COLUMN send_started INTEGER NOT NULL DEFAULT 0 CHECK (send_started IN (0, 1));
          UPDATE thread_pilot SET send_started = 1 WHERE choice IS NOT NULL;
        `);
      }
      const binding = hash(config);
      this.#db.prepare('INSERT OR IGNORE INTO thread_pilot(slot, binding_hash, delivery_id) VALUES (1, ?, ?)')
        .run(binding, randomUUID());
      if (this.#get().binding_hash !== binding) throw new Error('这个目录已绑定另一张试点卡或身份。');
      this.#db.exec('COMMIT');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  #get() {
    return this.#db.prepare('SELECT * FROM thread_pilot WHERE slot = 1').get();
  }

  #card(row) {
    const { larkOpenId, title, raftRootUrl, question, options } = this.#config;
    return renderQuestionCard({
      type: 'thread:poll', version: 'bridge-preview-1', status: 'open', recipientId: larkOpenId,
      title, originalUrl: raftRootUrl, sourceLabel: '在飞书选择，结果由桥接应用发到 Raft 原讨论',
      questions: [{ id: 'choice', kind: 'single', text: question, required: true, allowOther: false,
        options: options.map((option, index) => ({ label: option, value: String(index) })) }],
    }, { mode: 'answer', raftOrigin, deliveryId: row.delivery_id, threadPoll: true }).card;
  }

  #view(row) {
    const common = { deliveryId: row.delivery_id, messageId: row.message_id };
    if (row.receipt_id) return {
      ...common, state: 'confirmed', option: row.choice, receiptId: row.receipt_id,
      card: showAnsweredCard(this.#card(row), row.choice, '已回到 Raft 讨论'),
    };
    if (row.choice !== null) return { ...common, state: row.send_started ? 'pending' : 'awaiting_send' };
    return { ...common, state: row.message_id ? 'delivered' : 'not_delivered' };
  }

  async deliver() {
    const now = this.#clock();
    this.#db.prepare('UPDATE thread_pilot SET delivery_started = COALESCE(delivery_started, ?) WHERE slot = 1').run(now);
    const row = this.#get();
    if (row.message_id) return this.#view(row);
    if (now - row.delivery_started >= LARK_SEND_DEDUP_MS) return { ...this.#view(row), state: 'needs_review' };
    try {
      const receipt = await this.#lark.send(this.#card(row), row.delivery_id);
      if (!MESSAGE_ID.test(receipt?.messageId ?? '') || receipt?.chatId !== this.#config.larkChatId) {
        return { ...this.#view(row), state: 'needs_review' };
      }
      this.#db.prepare('UPDATE thread_pilot SET message_id = COALESCE(message_id, ?) WHERE slot = 1')
        .run(receipt.messageId);
      return this.#view(this.#get());
    } catch {
      return { ...this.#view(row), state: 'delivery_pending' };
    }
  }

  async click(event) {
    const row = this.#get();
    if (!row.message_id || event?.type !== 'card.action.trigger' || event.action_tag !== 'button' ||
      !label(event.event_id, 200) || event.message_id !== row.message_id || event.chat_id !== this.#config.larkChatId ||
      event.operator_id !== this.#config.larkOpenId) return { state: 'ignored' };

    let action;
    try { action = JSON.parse(event.action_value); } catch { return { state: 'ignored' }; }
    const option = action?.option;
    if (action?.deliveryId !== row.delivery_id || !Number.isSafeInteger(option) ||
      !Object.hasOwn(this.#config.options, option)) return { state: 'ignored' };
    if (row.choice === null) {
      if (this.#clock() - row.delivery_started >= pilotLifetimeMs) return { state: 'expired' };
      this.#db.prepare('UPDATE thread_pilot SET choice = ? WHERE slot = 1 AND choice IS NULL').run(option);
    }
    return this.resume();
  }

  async resume() {
    const row = this.#get();
    if (row.choice === null || row.receipt_id) return this.#view(row);
    if (row.send_started) return this.reconcile();

    const safeLabel = (text) => text.replaceAll('@', '＠').replaceAll('#', '＃');
    const content = `飞书作答 · ${safeLabel(this.#config.respondentName)}选择 ${safeLabel(this.#config.options[row.choice])}\n`
      + `试点问题 · ${safeLabel(this.#config.question)}\n`
      + `试点编号 · ${row.delivery_id}`;
    // Claim the outbound request only after the preflight read succeeds.
    const beforeSend = () => this.#db.prepare(
      'UPDATE thread_pilot SET send_started = 1 WHERE slot = 1 AND send_started = 0',
    ).run().changes === 1;
    const result = await this.#receipt(() => this.#raft.post({ ...this.#request(row), content, beforeSend }));
    return result.state === 'pending' ? this.reconcile() : result;
  }

  async reconcile() {
    const row = this.#get();
    if (!row.send_started || row.receipt_id) return this.#view(row);
    return this.#receipt(() => this.#raft.reconcile(this.#request(row)));
  }

  #request(row) {
    return { target: this.#config.raftTarget, idempotencyKey: row.delivery_id };
  }

  async #receipt(call) {
    let id;
    try { id = await call(); } catch { return this.#view(this.#get()); }
    if (typeof id === 'string' && UUID.test(id)) {
      this.#db.prepare('UPDATE thread_pilot SET receipt_id = COALESCE(receipt_id, ?) WHERE slot = 1').run(id);
    }
    return this.#view(this.#get());
  }
}
