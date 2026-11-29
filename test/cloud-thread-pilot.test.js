import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ThreadPilot, validateThreadPilot } from '../src/cloud/thread-pilot.js';
import { makeThreadLark, makeThreadRaft } from '../src/cloud/thread-pilot-platforms.js';

const settings = {
  serverId: '11111111-1111-4111-8111-111111111111',
  raftBotId: '22222222-2222-4222-8222-222222222222',
  raftRootUrl: 'https://app.raft.build/s/example/channel/33333333-3333-4333-8333-333333333333?msg=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  raftTarget: '#example:aaaaaaaa',
  larkProfile: 'bridge-test', larkAppId: 'cli_example', larkOpenId: 'ou_user', larkChatId: 'oc_private',
  respondentName: '试点用户', title: 'Synthetic bridge test', question: 'Which option?', options: ['A', 'B'],
};
const receiptId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function fixture(t, options) {
  const folder = mkdtempSync(join(tmpdir(), 'thread-pilot-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const sends = [];
  const reads = [];
  const larkSends = [];
  let result = null;
  let threadReadable = !options?.historyUnavailable;
  let pilot;
  const adapters = {
    lark: {
      async send(card, key) {
        larkSends.push({ card, key });
        return { messageId: 'om_card', chatId: 'oc_private' };
      },
    },
    raft: {
      async post({ beforeSend, ...request }) {
        if (!threadReadable) return null;
        await Promise.resolve();
        if (!beforeSend?.()) return null;
        sends.push(request);
        if (options?.responseLost) throw Error('response lost');
        return receiptId;
      },
      async reconcile(request) {
        reads.push(request);
        return result;
      },
    },
  };
  const path = join(folder, 'pilot.sqlite');
  function open(config = settings) {
    pilot?.close();
    pilot = null;
    pilot = new ThreadPilot({ path, config: validateThreadPilot(config), ...adapters });
    return pilot;
  }
  t.after(() => pilot?.close());
  function callback(deliveryId, option = 0, overrides = {}) {
    return {
      type: 'card.action.trigger', event_id: 'evt_example', operator_id: 'ou_user',
      chat_id: 'oc_private', message_id: 'om_card', action_tag: 'button',
      action_value: JSON.stringify({ deliveryId, option }),
      ...overrides,
    };
  }
  return { open, path, callback, sends, reads, larkSends, adapters,
    restoreThread() { threadReadable = true; }, setResult(value) { result = value; } };
}

test('renders a pilot card and confirms one app-signed response in the bound original thread', async (t) => {
  const f = fixture(t);
  const pilot = f.open();
  assert.equal((await pilot.click(f.callback('bogus'))).state, 'ignored');
  const sent = await pilot.deliver();
  assert.equal(sent.state, 'delivered');
  assert.deepEqual(await pilot.deliver(), sent);
  assert.equal(f.larkSends.length, 1);
  const elements = f.larkSends[0].card.body.elements;
  const selected = elements.find((e) => e.behaviors?.[0]?.type === 'callback').behaviors[0].value;
  assert.deepEqual(selected, { deliveryId: sent.deliveryId, option: 0 });
  assert.equal(elements.at(-1).behaviors[0].default_url, settings.raftRootUrl);
  assert.equal(elements.at(-1).text.content, '查看 Raft 原讨论');
  for (const mismatch of [{ operator_id: 'ou_other' }, { chat_id: 'oc_other' }, { message_id: 'om_other' },
    { type: 'im.message.receive_v1' }, { action_tag: 'select_static' }, { action_value: '{oops' }]) {
    assert.equal((await pilot.click(f.callback(sent.deliveryId, 0, mismatch))).state, 'ignored');
  }
  assert.equal((await pilot.click(f.callback(sent.deliveryId, 9))).state, 'ignored');
  assert.equal((await pilot.click(f.callback('other_delivery'))).state, 'ignored');
  assert.equal(f.sends.length, 0);
  await Promise.all([pilot.click(f.callback(sent.deliveryId)), pilot.click(f.callback(sent.deliveryId, 1))]);
  const view = await f.open().click(f.callback(sent.deliveryId, 1));
  assert.equal(view.state, 'confirmed');
  assert.equal(view.receiptId, receiptId);
  assert.equal(view.option, 0);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].target, settings.raftTarget);
  assert.equal(f.sends[0].idempotencyKey, sent.deliveryId);
  assert.match(f.sends[0].content, /飞书作答 · 试点用户选择 A/);
  assert.doesNotMatch(f.sends[0].content, /ou_user|原生/);
  assert.match(view.card.body.elements.at(-2).text.content, /已回到 Raft 讨论 · A/);
});

test('response loss keeps first answer and recovers by the same id without another send', async (t) => {
  const f = fixture(t, { responseLost: true });
  const pilot = f.open();
  const sent = await pilot.deliver();
  assert.equal((await pilot.click(f.callback(sent.deliveryId))).state, 'pending');
  const restarted = f.open();
  assert.equal((await restarted.click(f.callback(sent.deliveryId, 1))).state, 'pending');
  assert.deepEqual(f.reads, Array(2).fill({ target: settings.raftTarget, idempotencyKey: sent.deliveryId }));
  f.setResult(receiptId);
  assert.equal((await restarted.reconcile()).receiptId, receiptId);
  assert.equal((await restarted.reconcile()).option, 0);
  assert.equal(f.sends.length, 1);
  assert.throws(() => f.open({ ...settings, larkOpenId: 'ou_other' }), /已绑定/);
});


test('an unavailable original thread preserves the first answer and resumes the unsent post', async (t) => {
  const f = fixture(t, { historyUnavailable: true });
  const pilot = f.open();
  const sent = await pilot.deliver();
  assert.equal((await pilot.click(f.callback(sent.deliveryId, 0))).state, 'awaiting_send');
  assert.equal(f.sends.length, 0);
  assert.equal(f.reads.length, 0);
  const restarted = f.open();
  assert.equal((await restarted.reconcile()).state, 'awaiting_send');
  assert.equal(f.reads.length, 0);
  f.restoreThread();
  const [result] = await Promise.all([restarted.resume(), restarted.click(f.callback(sent.deliveryId, 1))]);
  assert.equal(result.receiptId, receiptId);
  assert.equal(result.option, 0);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].idempotencyKey, sent.deliveryId);
  assert.equal((await restarted.click(f.callback(sent.deliveryId, 1))).option, 0);
  assert.equal(f.sends.length, 1);
});

test('pilot databases from the old version mark previously selected answers as uncertain', async (t) => {
  const f = fixture(t);
  const pilot = f.open();
  const sent = await pilot.deliver();
  const old = new DatabaseSync(f.path);
  old.prepare('UPDATE thread_pilot SET choice = 0 WHERE slot = 1').run();
  const columns = old.prepare('PRAGMA table_info(thread_pilot)').all();
  if (columns.some(({ name }) => name === 'send_started')) {
    old.exec('ALTER TABLE thread_pilot DROP COLUMN send_started');
  }
  old.close();
  const result = await f.open().resume();
  assert.equal(result.state, 'pending');
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.reads, [{ target: settings.raftTarget, idempotencyKey: sent.deliveryId }]);
});

test('invalid targets cannot be configured and mismatched Lark send receipt cannot be attributed', async (t) => {
  assert.throws(() => validateThreadPilot({ ...settings, raftTarget: '#example:#31' }), /讨论/);
  assert.throws(() => validateThreadPilot({ ...settings, raftTarget: '#example:bbbbbbbb' }), /讨论/);
  assert.throws(() => validateThreadPilot({ ...settings, raftRootUrl: 'https://example.com/?msg=aaaaaaaa' }), /讨论/);
  const f = fixture(t);
  f.adapters.lark.send = async () => ({ messageId: 'om_card', chatId: 'oc_elsewhere' });
  const pilot = f.open();
  const sent = await pilot.deliver();
  assert.equal(sent.state, 'needs_review');
  assert.equal((await pilot.click(f.callback(sent.deliveryId))).state, 'ignored');
  assert.equal(f.sends.length, 0);
});

test('Raft SDK uses exact thread and same v2 endpoint for submit and read-only reconciliation', async () => {
  const config = validateThreadPilot(settings);
  const calls = [];
  let joined = true;
  let sendAccepted = true;
  let historyAvailable = true;
  let freshnessHold = null;
  const adapter = makeThreadRaft(config, 'sk_agent_synthetic', async (input, request) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.raft.build');
    assert.equal(request.redirect, 'error');
    const route = url.pathname;
    const context = { agent: { id: config.raftBotId, name: 'bridge-test', displayName: null, description: null,
      runtime: 'app-bot', external: false }, server: { id: config.serverId, slug: 'example', name: 'Example' },
    credential: { capabilities: ['send', 'read', 'channels'] }, prompt: null };
    switch (route) {
      case '/internal/agent-api/context': return Response.json(context);
      case '/internal/agent-api/server':
        return Response.json({ runtimeContext: { serverId: config.serverId, agentId: config.raftBotId },
          channels: [{ id: '33333333-3333-4333-8333-333333333333', name: 'example', joined, type: 'joint' }], agents: [], humans: [] });
      case '/internal/agent-api/channels/members':
        return Response.json({ channel: { ref: '#example', type: 'joint' }, agents: [], humans: [] });
      case `/internal/agent-api/messages/${config.rootId}/resolve`:
        return Response.json({ message: { id: config.rootId, channel_type: 'joint', channel_name: 'example' } });
      case '/internal/agent-api/history':
        assert.equal(url.searchParams.get('channel'), config.raftTarget);
        if (!historyAvailable) return Response.json({ error: 'history unavailable' }, { status: 503 });
        return Response.json({ target: config.raftTarget, messages: [], has_more: false, has_older: false, has_newer: false, model_seen_up_to_seq: 30 });
      case '/internal/agent-api/v2/send': {
        const body = JSON.parse(request.body);
        calls.push(body);
        if (body.reconcileOnly) return Response.json({ ok: true, state: 'committed', messageId: receiptId,
          reconciliation: true, receiptComplete: false });
        if (freshnessHold && !body.sendDraft) return Response.json({ ok: true, state: 'held', ...freshnessHold });
        return sendAccepted
          ? Response.json({ ok: true, state: 'sent', messageId: receiptId })
          : Response.json({ error: 'unavailable' }, { status: 503 });
      }
      default: return Response.json({ error: 'unknown fixture route' }, { status: 404 });
    }
  });

  await adapter.verify();
  joined = false;
  await assert.rejects(adapter.verify(), /尚未加入/);
  assert.equal(calls.length, 0);
  const request = { target: config.raftTarget, idempotencyKey: 'same-id' };
  let beforeSendCalls = 0;
  const beforeSend = () => ++beforeSendCalls > 0;
  historyAvailable = false;
  assert.equal(await adapter.post({ ...request, content: 'synthetic choice', beforeSend }), null);
  assert.equal(beforeSendCalls, 0);
  historyAvailable = true;
  assert.equal(await adapter.post({ ...request, content: 'synthetic choice', beforeSend }), receiptId);
  assert.equal(beforeSendCalls, 1);
  sendAccepted = false;
  assert.equal(await adapter.post({ ...request, content: 'synthetic choice', beforeSend }), null);
  assert.equal(beforeSendCalls, 2);
  assert.equal(await adapter.reconcile(request), receiptId);
  assert.deepEqual(calls[0], { ...request, content: 'synthetic choice', mentions: [], seenUpToSeq: 30,
    freshnessContextMode: 'inline' });
  assert.deepEqual(calls[2], { ...request, reconcileOnly: true });
  await assert.rejects(adapter.post({ ...request, target: '#elsewhere:12345678' }), /目标/);
  assert.equal(calls.length, 3);
  sendAccepted = true;
  freshnessHold = { subtype: 'freshness', available_actions: ['check_messages', 'send_draft', 'send_anyway'] };
  assert.equal(await adapter.post({ ...request, content: 'synthetic choice', beforeSend }), receiptId);
  assert.equal(beforeSendCalls, 3);
  assert.deepEqual(calls[4], { ...calls[3], sendDraft: true, continueAnyway: true });
  freshnessHold = { subtype: 'freshness', available_actions: ['check_messages', 'send_draft'] };
  assert.equal(await adapter.post({ ...request, content: 'synthetic choice', beforeSend }), null);
  assert.equal(calls.length, 6);
});

test('Lark bot calls pin the chosen profile, and a fast event is buffered from the readiness marker', async (t) => {
  if (process.platform === 'win32') return t.skip('synthetic executable requires a POSIX shebang');
  const config = validateThreadPilot(settings);
  const calls = [];
  const folder = mkdtempSync(join(tmpdir(), 'thread-listener-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const binary = join(folder, 'synthetic-lark');
  writeFileSync(binary, `#!/bin/sh
printf '%s\n' '[event] ready event_key=card.action.trigger' >&2
printf '%s\n' '{"event_id":"arrival-before-send"}'
cat >/dev/null
`, { mode: 0o700 });
  const lark = makeThreadLark(config, binary, async (executable, args, body) => {
    assert.equal(executable, binary);
    assert.deepEqual(args.slice(0, 2), ['--profile', config.larkProfile]);
    calls.push({ args, body });
    return args.includes('status') ? { appId: config.larkAppId, identities: { bot: { available: true } } }
      : { message_id: 'om_card', chat_id: config.larkChatId };
  });
  await lark.verify();
  const listener = lark.listen();
  t.after(() => listener.stop());
  await listener.ready();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const card = { schema: '2.0' };
  assert.deepEqual(await lark.send(card, 'single-key'), { messageId: 'om_card', chatId: config.larkChatId });
  assert.deepEqual(calls[1].args.slice(-6), ['--msg-type', 'interactive', '--content', '-', '--idempotency-key', 'single-key']);
  assert.equal(JSON.parse(calls[1].body).schema, '2.0');
  const events = listener.events();
  assert.equal((await events.next()).value.event_id, 'arrival-before-send');
  await listener.stop();
  assert.equal((await events.next()).done, true);
  await lark.showReceipt('om_card', card);
  assert.deepEqual(JSON.parse(calls[2].body), { content: JSON.stringify(card) });
});
