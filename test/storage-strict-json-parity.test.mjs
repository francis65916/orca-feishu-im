import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { OrcaFeishuBridge } from '../src/feishu/bridge.mjs';
import {
  OrcaStorageConfigStore,
  OrcaStorageSessionStore,
  sanitizeJsonValue,
} from '../src/worker/persistence.mjs';
import { assertStrictOrcaStorageSet } from './helpers/strict-orca-storage.mjs';

function createStrictMockOrca(initialStorage = {}) {
  const storageMap = new Map(Object.entries(initialStorage).map(([k, v]) => [k, structuredClone(v)]));
  return {
    storageMap,
    storage: {
      get: async (k) => (storageMap.has(k) ? structuredClone(storageMap.get(k)) : null),
      set: async (k, v) => {
        assertStrictOrcaStorageSet(k, v);
        storageMap.set(k, structuredClone(v));
      },
      delete: async (k) => { storageMap.delete(k); },
      keys: async () => [...storageMap.keys()],
    },
  };
}

function createFakeClient() {
  const sentTexts = [];
  return {
    sentTexts,
    im: {
      v1: {
        message: {
          async reply({ path, data }) {
            sentTexts.push({ mode: 'reply', replyTo: path?.message_id, msgType: data?.msg_type, text: JSON.parse(data?.content || '{}').text ?? data?.content });
            return { code: 0, data: { message_id: `om_reply_${sentTexts.length}` } };
          },
          async create({ params, data }) {
            sentTexts.push({ mode: 'create', chatId: params?.receive_id, msgType: data?.msg_type, text: JSON.parse(data?.content || '{}').text ?? data?.content });
            return { code: 0, data: { message_id: `om_create_${sentTexts.length}` } };
          },
        },
      },
    },
  };
}

function createFakeChannel({ onStream } = {}) {
  const sentTexts = [];
  const sentCards = [];
  const streamed = [];
  const reactionsAdded = [];
  const reactionsRemoved = [];
  return {
    sentTexts,
    sentCards,
    streamed,
    reactionsAdded,
    reactionsRemoved,
    async addReaction(messageId, emoji) {
      reactionsAdded.push({ messageId, emoji });
      return `react_${reactionsAdded.length}`;
    },
    async removeReaction(messageId, reactionId) {
      reactionsRemoved.push({ messageId, reactionId });
    },
    async sendText(chatId, text, opts = {}) {
      sentTexts.push({ chatId, text, opts });
      return `om_text_${sentTexts.length}`;
    },
    async sendCard(chatId, card, opts = {}) {
      sentCards.push({ chatId, card, opts });
      return `om_card_${sentCards.length}`;
    },
    async patchCard() {},
    async recallMessage() {},
    async stream(chatId, handlers, opts = {}) {
      const updates = [];
      let rotated = false;
      const controller = {
        get rotated() { return rotated; },
        async setContent(text, meta = {}) {
          updates.push({ text, meta });
        },
        async rotate() { rotated = true; },
        interactionPresented() {},
        skipFinalCard() {},
      };
      await opts.onCardCreated?.({ messageId: `om_stream_${streamed.length + 1}` });
      if (onStream) {
        await onStream(controller, handlers);
      } else {
        await handlers.markdown(controller);
      }
      streamed.push({ chatId, updates, opts });
    },
  };
}

describe('Strict Orca 1.4.297 storage.set JSON parity & regression suite', () => {
  test('assertStrictOrcaStorageSet rejects undefined, NaN, Infinity, Date, Map, Set, Function, Symbol, sparse arrays', () => {
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: 1, isHomeChat: undefined }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { nested: { threadId: undefined } }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', [1, undefined, 2]), /value: Invalid input/);
    const sparse = [];
    sparse[2] = 'x';
    assert.throws(() => assertStrictOrcaStorageSet('k', sparse), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: Number.NaN }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: Number.POSITIVE_INFINITY }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: new Date() }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: new Map() }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: new Set() }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: () => {} }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', { a: Symbol('s') }), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('k', undefined), /value: Invalid input/);
    assert.throws(() => assertStrictOrcaStorageSet('', { ok: true }), /Too small/);
  });

  test('sanitizeJsonValue strips/normalizes all non-JSON types, handles cycles, and preserves shared DAG refs', () => {
    const shared = { chatId: 'oc_1', threadId: undefined };
    const circular = { name: 'root' };
    circular.self = circular;
    const sparse = [];
    sparse[1] = 'ok';
    const symKey = Symbol('hidden');

    const input = {
      ok: 'yes',
      zero: -0,
      undef: undefined,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      big: 9007199254740993n,
      fn: () => 42,
      sym: Symbol('v'),
      [symKey]: 'ignored',
      date: new Date('2026-12-08T13:48:20.000Z'),
      badDate: new Date(Number.NaN),
      regex: /abc/gi,
      err: new Error('boom'),
      bytes: new Uint8Array([1, 2, 3]),
      map: new Map([['k1', 'v1'], ['k2', undefined], ['k3', 3]]),
      set: new Set(['a', undefined, Number.NaN]),
      sparse,
      sharedA: shared,
      sharedB: shared,
      circular,
    };

    const clean = sanitizeJsonValue(input);
    assert.doesNotThrow(() => assertStrictOrcaStorageSet('test', clean));

    assert.equal(clean.ok, 'yes');
    assert.ok(Object.is(clean.zero, 0));
    assert.equal('undef' in clean, false);
    assert.equal('fn' in clean, false);
    assert.equal('sym' in clean, false);
    assert.equal(clean.nan, null);
    assert.equal(clean.inf, null);
    assert.equal(clean.negInf, null);
    assert.equal(clean.big, '9007199254740993');
    assert.equal(clean.date, '2026-12-08T13:48:20.000Z');
    assert.equal(clean.badDate, null);
    assert.equal(clean.regex, '/abc/gi');
    assert.deepEqual(clean.err, { name: 'Error', message: 'boom' });
    assert.equal(clean.bytes, null);
    assert.deepEqual(clean.map, { k1: 'v1', k3: 3 });
    assert.deepEqual(clean.set, ['a', null, null]);
    assert.deepEqual(clean.sparse, [null, 'ok']);
    assert.deepEqual(clean.sharedA, { chatId: 'oc_1' });
    assert.deepEqual(clean.sharedB, { chatId: 'oc_1' });
    assert.deepEqual(clean.circular, { name: 'root', self: null });
    assert.equal(sanitizeJsonValue(undefined), null);
  });

  test('every OrcaStorageSessionStore and OrcaStorageConfigStore write passes strict Orca storage.set even with poisoned inputs', async () => {
    const orca = createStrictMockOrca();
    const configStore = new OrcaStorageConfigStore(orca);
    const sessionStore = new OrcaStorageSessionStore(orca, 'bot_strict_1');

    const upsertedBot = await configStore.upsert({
      id: 'bot_strict_1',
      appId: 'cli_strict',
      botOpenId: undefined,
      appSecret: 'should-be-stripped',
      extraNaN: Number.NaN,
      meta: { nestedUndef: undefined, tags: new Set(['a', 'b']) },
    });
    assert.doesNotThrow(() => assertStrictOrcaStorageSet('feishu.bots.v1', upsertedBot));
    assert.equal(upsertedBot.appSecret, undefined);
    assert.equal('botOpenId' in upsertedBot, false);
    assert.equal(upsertedBot.extraNaN, null);
    assert.deepEqual(upsertedBot.meta, { tags: ['a', 'b'] });
    const storedBot = await configStore.get('bot_strict_1');
    assert.deepEqual(upsertedBot, storedBot);
    assert.equal(storedBot.appSecret, undefined);
    assert.equal('botOpenId' in storedBot, false);
    assert.deepEqual(storedBot.meta, { tags: ['a', 'b'] });

    await sessionStore.setBinding('p2p:ou_1', {
      botName: '小狐妹',
      chatId: 'chat-1',
      isHomeChat: undefined,
      extraFn: () => {},
    });
    const casRes = await sessionStore.setBindingIfRevision('p2p:ou_1', {
      botName: '小狐妹',
      chatId: 'chat-1',
      title: 'Home',
      isHomeChat: undefined,
      pendingNewChat: null,
    }, 1);
    assert.equal(casRes.updated, true);
    assert.equal('isHomeChat' in casRes.binding, false);

    await sessionStore.rememberTarget('p2p:ou_1', {
      chatId: 'oc_dm_1',
      chatType: undefined,
      threadId: undefined,
      senderOpenId: 'ou_1',
    });
    const lastTarget = await sessionStore.getLastTarget();
    assert.equal(lastTarget.chatId, 'oc_dm_1');
    assert.equal(lastTarget.threadId, null);
    assert.equal(lastTarget.chatType, null);

    await sessionStore.rememberCardContext('om_card_1', {
      convKey: 'p2p:ou_1',
      chatId: 'oc_dm_1',
      chatType: undefined,
      threadId: undefined,
    });

    await sessionStore.saveSyncState({
      watches: {
        'p2p:ou_1': {
          convKey: 'p2p:ou_1',
          botName: '小狐妹',
          chatId: 'chat-1',
          isHomeChat: undefined,
          target: { chatId: 'oc_dm_1', chatType: 'p2p', threadId: undefined, senderOpenId: undefined },
          enabled: true,
        },
      },
      deferred: [{
        id: 'def_1',
        convKey: 'p2p:ou_1',
        botName: '小狐妹',
        chatId: 'chat-1',
        target: { chatId: 'oc_dm_1', chatType: 'p2p', threadId: undefined },
        replyToMessageId: undefined,
        threadId: undefined,
      }],
    });

    await sessionStore.upsertWatch('p2p:ou_2', {
      botName: '胖巴',
      chatId: 'chat-2',
      target: { chatId: 'oc_dm_2', threadId: undefined },
      enabled: true,
    });

    await sessionStore.putDeferred({
      id: 'def_2',
      convKey: 'p2p:ou_2',
      botName: '胖巴',
      chatId: 'chat-2',
      target: { chatId: 'oc_dm_2', threadId: undefined },
    });

    await sessionStore.saveSeenMessageIds([['om_1', Date.now()], ['om_2', Number.NaN]]);

    const sparseAnswers = [];
    sparseAnswers[1] = 'Option B';
    await sessionStore.saveInteraction({
      id: 'ny_1_abcd',
      convKey: 'p2p:ou_1',
      chatId: 'oc_dm_1',
      convContext: { convKey: 'p2p:ou_1', chatId: 'oc_dm_1', threadId: undefined },
      itemNumber: 1,
      title: 'Confirm',
      answers: sparseAnswers,
      messageIds: new Map([[0, 'om_q1'], [1, undefined]]),
      extraUndef: undefined,
    });

    await sessionStore.savePendingCustomAnswer('p2p:ou_1', {
      interactionId: 'ny_1_abcd',
      questionIndex: 0,
    });
  });

  test('REGRESSION (live local.feishu-im): legacy binding without isHomeChat completes streaming turn cleanly with strict storage.set', async () => {
    const botId = 'bot_live_repro';
    const orca = createStrictMockOrca({
      [`feishu.sessions.${botId}.v1`]: {
        bindings: {
          // Exact legacy binding shape persisted before `isHomeChat` existed
          'p2p:ou_owner_1': {
            botName: '小狐妹',
            chatId: 'chat-home-legacy',
            title: 'Home',
            pendingNewChat: null,
            source: 'default',
            revision: 1,
          },
        },
        targets: {},
        cardContexts: {},
        lastTarget: null,
      },
    });
    const state = new OrcaStorageSessionStore(orca, botId);
    const client = createFakeClient();
    const channel = createFakeChannel();
    const status = { messagesReceived: 0, messagesReplied: 0, streamResponses: 0, reactionsAdded: 0, reactionsRemoved: 0, lastReplyAt: null };
    const diagnostics = [];
    const errors = [];

    const bridge = new OrcaFeishuBridge({
      botId,
      client,
      channel,
      status,
      harness: {
        async ask(chatId, prompt, opts) {
          await opts.onProgressBatch?.({ assistantText: '正在整理…' });
          await opts.onProgressBatch?.({ assistantText: '这是小狐妹的最终回复。' });
          return {
            chatId,
            text: '这是小狐妹的最终回复。',
            finalSnapshotEntries: [],
          };
        },
      },
      state,
      defaultOrcaBot: '小狐妹',
      useHomeChat: true,
      allowedSenderOpenIds: ['ou_owner_1'],
      inboundDebounceMs: 0,
      watcherIntervalMs: 0,
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: (...args) => errors.push(args),
      },
      onDiagnostic: (entry) => diagnostics.push(entry),
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_live_1',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '你好' }),
        create_time: String(Date.now()),
      },
    });

    assert.equal(errors.length, 0, `Expected zero inbound errors, got: ${JSON.stringify(errors)}`);
    assert.equal(diagnostics.filter((d) => d.level === 'error').length, 0);
    assert.equal(channel.streamed.length, 1);
    assert.equal(client.sentTexts.length, 0, 'Must not send error text after successful streaming reply');
    assert.equal(status.messagesReceived, 1);
    assert.equal(status.messagesReplied, 1);
    assert.equal(status.streamResponses, 1);
    assert.equal(status.reactionsAdded, 1);
    assert.equal(status.reactionsRemoved, 1);
    assert.ok(typeof status.lastReplyAt === 'string');

    // Verify legacy fail-closed semantics preserved (isHomeChat was NOT flipped to false or undefined)
    const updatedBinding = await state.getBinding('p2p:ou_owner_1');
    assert.equal(updatedBinding.chatId, 'chat-home-legacy');
    assert.equal(updatedBinding.revision, 2);
    assert.equal('isHomeChat' in updatedBinding, false);

    bridge.dispose();
  });

  test('post-reply error isolation: binding persistence failure after delivered card logs warning without sending error message to user', async () => {
    const client = createFakeClient();
    const channel = createFakeChannel();
    const status = { messagesReceived: 0, messagesReplied: 0, lastReplyAt: null };
    const diagnostics = [];
    const warnings = [];
    const errors = [];

    const failingPostReplyState = {
      async getBinding() {
        return { botName: '小狐妹', chatId: 'chat-1', title: 'Home', isHomeChat: true, revision: 1 };
      },
      async setBindingIfRevision() {
        throw Object.assign(new Error('Simulated post-reply storage failure'), { code: 'action_failed' });
      },
      async rememberTarget() {},
      async rememberCardContext() {},
      async listBindings() { return []; },
    };

    const bridge = new OrcaFeishuBridge({
      botId: 'bot_iso_1',
      client,
      channel,
      status,
      harness: {
        async ask(chatId) {
          return { chatId, text: '回复已成功送达！', finalSnapshotEntries: [] };
        },
      },
      state: failingPostReplyState,
      defaultOrcaBot: '小狐妹',
      allowedSenderOpenIds: ['ou_owner_1'],
      inboundDebounceMs: 0,
      watcherIntervalMs: 0,
      logger: {
        debug: () => {},
        info: () => {},
        warn: (...args) => warnings.push(args.join(' ')),
        error: (...args) => errors.push(args.join(' ')),
      },
      onDiagnostic: (entry) => diagnostics.push(entry),
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_iso_1',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '测试隔离' }),
        create_time: String(Date.now()),
      },
    });

    assert.equal(channel.streamed.length, 1);
    assert.equal(client.sentTexts.length, 0, 'Must NOT tell user "处理消息时发生错误" after reply card succeeded');
    assert.equal(errors.length, 0);
    assert.equal(status.messagesReplied, 1);
    assert.ok(typeof status.lastReplyAt === 'string');
    assert.ok(warnings.some((w) => w.includes('post-reply binding persistence failed')));
    assert.ok(diagnostics.some((d) => d.level === 'warn' && d.message.includes('Post-reply binding persistence failed')));

    bridge.dispose();
  });

  test('real delivery failure STILL surfaces error message to user', async () => {
    const client = createFakeClient();
    const channel = createFakeChannel();
    const status = { messagesReceived: 0, messagesReplied: 0, lastReplyAt: null };
    const errors = [];

    const bridge = new OrcaFeishuBridge({
      botId: 'bot_err_1',
      client,
      channel,
      status,
      harness: {
        async ask() {
          throw new Error('Orca CLI unreachable');
        },
      },
      state: {
        async getBinding() {
          return { botName: '小狐妹', chatId: 'chat-1', title: 'Home', isHomeChat: true, revision: 1 };
        },
        async rememberTarget() {},
      },
      defaultOrcaBot: '小狐妹',
      allowedSenderOpenIds: ['ou_owner_1'],
      inboundDebounceMs: 0,
      watcherIntervalMs: 0,
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: (...args) => errors.push(args.join(' ')),
      },
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
      message: {
        message_id: 'om_err_1',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '触发真实失败' }),
        create_time: String(Date.now()),
      },
    });

    assert.equal(status.messagesReplied, 0);
    assert.equal(client.sentTexts.length, 1);
    assert.match(client.sentTexts[0].text, /处理消息时发生错误：Orca CLI unreachable/);
    assert.equal(errors.length, 1);

    bridge.dispose();
  });
});
