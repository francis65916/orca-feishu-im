import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { OrcaFeishuBridge } from '../src/feishu/bridge.mjs';
import { isReplyInThreadUnsupportedError, orcaStatusCard } from '../src/feishu/feishu-cards.mjs';
import { VerifiedFeishuChannel } from '../src/feishu/feishu-channel.mjs';
import {
  FEISHU_GROUP_REPLY_IN_THREAD,
  isFeishuGroupReplyInThread,
  normalizeFeishuGroupReplyInThread,
} from '../src/feishu/group-response-mode.mjs';
import { conversationKey } from '../src/feishu/message-utils.mjs';
import { MultiBotOrcaFeishuController } from '../src/feishu/multi-bot-controller.mjs';
import { OrcaStorageConfigStore, OrcaStorageSessionStore } from '../src/worker/persistence.mjs';
import { assertStrictOrcaStorageSet } from './helpers/strict-orca-storage.mjs';

function createStrictMockOrca(initialStorage = {}) {
  const storageMap = new Map(Object.entries(initialStorage).map(([k, v]) => [k, structuredClone(v)]));
  const secretsMap = new Map();
  return {
    storageMap,
    secretsMap,
    storage: {
      get: async (k) => (storageMap.has(k) ? structuredClone(storageMap.get(k)) : null),
      set: async (k, v) => {
        assertStrictOrcaStorageSet(k, v);
        storageMap.set(k, structuredClone(v));
      },
      delete: async (k) => { storageMap.delete(k); },
      keys: async () => [...storageMap.keys()],
    },
    secrets: {
      get: async (k) => secretsMap.get(k) ?? null,
      set: async (k, v) => { secretsMap.set(k, v); },
      delete: async (k) => { secretsMap.delete(k); },
    },
    host: {
      call: async (name) => (name === 'secrets.protection' ? { status: 'os-keyring' } : { ok: true }),
    },
  };
}

function createFakeFeishuClient({
  chatModeByChatId = {},
  threadIdByReplyTo = {},
  messageGetItemsById = {},
  replyErrorOnce = null,
} = {}) {
  const sent = [];
  const patched = [];
  const deleted = [];
  const cardsCreated = [];
  const cardUpdates = [];
  const cardSettings = [];
  const uploadedFiles = [];
  const cotRequests = [];
  let seq = 0;
  let replySeq = 0;
  let cardSeq = 0;
  let errorConsumed = false;

  return {
    sent,
    patched,
    deleted,
    cardsCreated,
    cardUpdates,
    cardSettings,
    uploadedFiles,
    cotRequests,
    async request(opts) {
      cotRequests.push(opts);
      if (opts.method === 'POST' && String(opts.url).includes('/message_cot')) {
        return { code: 0, data: { cot_id: `cot_${cotRequests.length}`, message_id: `om_cot_${cotRequests.length}` } };
      }
      return { code: 0, data: {} };
    },
    cardkit: {
      v1: {
        card: {
          create: async (req) => {
            const cardId = `card_${++cardSeq}`;
            cardsCreated.push({ cardId, req });
            return { code: 0, data: { card_id: cardId } };
          },
          settings: async (req) => {
            cardSettings.push(req);
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          content: async (req) => {
            cardUpdates.push(req);
            return { code: 0, data: {} };
          },
          delete: async () => ({ code: 0, data: {} }),
        },
      },
    },
    im: {
      v1: {
        chat: {
          get: async ({ path }) => {
            const mode = chatModeByChatId[path?.chat_id] ?? 'group';
            return { code: 0, data: { chat_mode: mode } };
          },
        },
        file: {
          create: async (req) => {
            uploadedFiles.push(req);
            return { code: 0, data: { file_key: `file_key_${uploadedFiles.length}` } };
          },
        },
        image: {
          create: async () => ({ code: 0, data: { image_key: `img_key_${++seq}` } }),
        },
        message: {
          get: async ({ path }) => {
            const item = messageGetItemsById[path?.message_id];
            return { code: 0, data: { items: item ? [item] : [] } };
          },
          create: async (req) => {
            const id = `om_create_${++seq}`;
            sent.push({ kind: 'create', id, ...req });
            return { code: 0, data: { message_id: id } };
          },
          reply: async (req) => {
            if (replyErrorOnce && !errorConsumed && req?.data?.reply_in_thread === true) {
              errorConsumed = true;
              const err = typeof replyErrorOnce === 'function' ? replyErrorOnce(req) : replyErrorOnce;
              if (err instanceof Error) throw err;
              return err;
            }
            const id = `om_reply_${++replySeq}`;
            const replyTo = req?.path?.message_id;
            const resolvedThread = req?.data?.reply_in_thread === true
              ? (typeof threadIdByReplyTo === 'function'
                ? threadIdByReplyTo(replyTo, req)
                : (replyTo in threadIdByReplyTo ? threadIdByReplyTo[replyTo] : `omt_${replyTo}`))
              : undefined;
            sent.push({ kind: 'reply', id, threadId: resolvedThread, ...req });
            return {
              code: 0,
              data: {
                message_id: id,
                ...(resolvedThread ? { thread_id: resolvedThread } : {}),
              },
            };
          },
          patch: async (req) => {
            patched.push(req);
            return { code: 0, data: {} };
          },
          delete: async (req) => {
            deleted.push(req);
            return { code: 0, data: {} };
          },
        },
        messageReaction: {
          create: async () => ({ code: 0, data: { reaction_id: `react_${++seq}` } }),
          delete: async () => ({ code: 0, data: {} }),
        },
      },
    },
  };
}

function groupMentionEvent(messageId, text, {
  chatId = 'oc_grp_1',
  senderOpenId = 'ou_owner_1',
  botOpenId = 'ou_bot_1',
  threadId = null,
  rootId = null,
} = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      ...(threadId ? { thread_id: threadId } : {}),
      ...(rootId ? { root_id: rootId } : {}),
      mentions: [{ key: '@_user_1', id: { open_id: botOpenId }, name: 'OrcaBot' }],
      content: JSON.stringify({ text: `@_user_1 ${text}` }),
      create_time: String(Date.now()),
    },
  };
}

function p2pEvent(messageId, text, { chatId = 'oc_dm_1', senderOpenId = 'ou_owner_1' } = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

describe('Item 12: Default Auto-Thread Replies in Regular Group Chats + Panel Toggle', () => {
  test('1. groupReplyInThread normalization, strict JSON config persistence, controller snapshot & live runtime update', async () => {
    assert.equal(normalizeFeishuGroupReplyInThread(undefined), 'always');
    assert.equal(normalizeFeishuGroupReplyInThread(null), 'always');
    assert.equal(normalizeFeishuGroupReplyInThread(''), 'always');
    assert.equal(normalizeFeishuGroupReplyInThread(true), 'always');
    assert.equal(normalizeFeishuGroupReplyInThread('always'), 'always');
    assert.equal(normalizeFeishuGroupReplyInThread(false), 'topic_only');
    assert.equal(normalizeFeishuGroupReplyInThread('topic_only'), 'topic_only');
    assert.equal(normalizeFeishuGroupReplyInThread('TOPIC_ONLY'), 'topic_only');
    assert.equal(normalizeFeishuGroupReplyInThread('unknown_val'), 'always');
    assert.equal(isFeishuGroupReplyInThread('always'), true);
    assert.equal(isFeishuGroupReplyInThread('topic_only'), true);
    assert.equal(isFeishuGroupReplyInThread('other'), false);

    // Status card renders both labels accurately
    const statusAlways = orcaStatusCard({ connected: true, botName: '小狐妹', groupReplyInThread: 'always' });
    const statusTopicOnly = orcaStatusCard({ connected: true, botName: '小狐妹', groupReplyInThread: 'topic_only' });
    assert.ok(statusAlways.includes('全部群聊自动开 Thread'));
    assert.ok(statusTopicOnly.includes('仅话题群使用 Thread'));

    // conversationKey isolates provisional root only when replyInThread === true
    assert.equal(
      conversationKey({ message: { chat_type: 'group', chat_id: 'oc_1', message_id: 'om_1' } }, { chatMode: 'group' }),
      'group:oc_1',
    );
    assert.equal(
      conversationKey({ message: { chat_type: 'group', chat_id: 'oc_1', message_id: 'om_1' } }, { chatMode: 'group', replyInThread: true }),
      'group:oc_1:root:om_1',
    );
    assert.equal(
      conversationKey({ message: { chat_type: 'group', chat_id: 'oc_1', message_id: 'om_2', root_id: 'om_root' } }, { chatMode: 'group', replyInThread: true }),
      'group:oc_1:root:om_root',
    );
    assert.equal(
      conversationKey({ message: { chat_type: 'group', chat_id: 'oc_1', message_id: 'om_2', thread_id: 'omt_1' } }, { chatMode: 'group', replyInThread: true }),
      'group:oc_1:thread:omt_1',
    );

    // MultiBotOrcaFeishuController normalizes legacy stored configs missing groupReplyInThread -> 'always'
    const orca = createStrictMockOrca({
      'feishu.bots.v1': [{
        id: 'bot_legacy_1',
        appId: 'cli_legacy_1234',
        secretRef: 'feishu_app_secret_bot_legacy_1',
        domain: 'feishu',
        botName: 'Legacy Bot',
        enabled: true,
        // intentionally missing groupReplyInThread!
      }],
    });
    orca.secretsMap.set('feishu_app_secret_bot_legacy_1', 'sec_test_1');

    const runtimeConfigs = [];
    const runtimeUpdates = [];
    const controller = new MultiBotOrcaFeishuController({
      registerApp: async () => ({}),
      verifyApp: async () => ({ name: 'Legacy Bot', openId: 'ou_bot_legacy' }),
      credentials: {
        protection: async () => 'os-keyring',
        get: async (k) => orca.secretsMap.get(k) ?? null,
        set: async (k, v) => { orca.secretsMap.set(k, v); },
        delete: async (k) => { orca.secretsMap.delete(k); },
      },
      configStore: new OrcaStorageConfigStore(orca),
      sessionStoreFactory: (id) => new OrcaStorageSessionStore(orca, id),
      createRuntime: ({ config }) => {
        runtimeConfigs.push(config);
        return {
          status: { ready: true, feishuLongConnectionState: 'connected' },
          start: async () => ({ ready: true, feishuLongConnectionState: 'connected' }),
          stop: async () => {},
          updateConfig: (patch) => { runtimeUpdates.push(patch); },
        };
      },
    });

    await controller.initialize();
    const snap1 = await controller.snapshot();
    assert.equal(snap1.bots[0].groupReplyInThread, FEISHU_GROUP_REPLY_IN_THREAD.ALWAYS);

    // Toggle to topic_only via updateBotConfig -> persisted cleanly & pushed to live runtime!
    await controller.updateBotConfig('bot_legacy_1', { groupReplyInThread: 'topic_only' });
    const snap2 = await controller.snapshot();
    assert.equal(snap2.bots[0].groupReplyInThread, 'topic_only');
    assert.equal(runtimeUpdates.at(-1)?.groupReplyInThread, 'topic_only');

    // Legacy boolean normalization via updateBotConfig
    await controller.updateBotConfig('bot_legacy_1', { groupReplyInThread: true });
    const snap3 = await controller.snapshot();
    assert.equal(snap3.bots[0].groupReplyInThread, 'always');

    await controller.shutdown();
  });

  test('2. Default always opens thread (reply_in_thread: true) in regular group across streaming_card, step_push, live_cot, post, and slash commands', async () => {
    for (const mode of ['streaming_card', 'step_push', 'live_cot', 'post']) {
      const orca = createStrictMockOrca();
      const state = new OrcaStorageSessionStore(orca, `bot_mode_${mode}`);
      const client = createFakeFeishuClient({
        chatModeByChatId: { oc_grp_mode: 'group' },
        threadIdByReplyTo: { [`om_${mode}_1`]: `omt_${mode}_1` },
      });
      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });
      let createdChatCount = 0;
      const askCalls = [];

      const bridge = new OrcaFeishuBridge({
        botId: `bot_mode_${mode}`,
        client,
        channel,
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        useHomeChat: false,
        presentationMode: mode,
        watcherIntervalMs: 0,
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          listBotChats: async () => [],
          getHomeChat: async () => null,
          ask: async (chatId, prompt, opts) => {
            const resolvedChat = chatId || `chat_${mode}_${++createdChatCount}`;
            askCalls.push({ chatId, resolvedChat, prompt });
            await opts.onChatResolved?.(resolvedChat);
            await opts.onProgress?.({ type: 'tool', callId: 'tc_1', name: 'read', state: 'completed' });
            return {
              chatId: resolvedChat,
              text: `Reply (${mode}): ${prompt}`,
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
              finalSnapshotEntries: [],
            };
          },
        },
      });

      // Turn 1: top-level regular group @Bot message (no thread_id)
      await bridge.accept(groupMentionEvent(`om_${mode}_1`, `hello ${mode}`, { chatId: 'oc_grp_mode' }));

      const threadReplies = client.sent.filter((m) => m.kind === 'reply' && m.path?.message_id === `om_${mode}_1` && m.data?.reply_in_thread === true);
      assert.ok(threadReplies.length >= 1, `${mode}: Turn 1 must reply with reply_in_thread: true`);

      // Binding MUST be migrated to canonical threadConvKey, and provisional :root: binding MUST be deleted!
      const threadBinding = await state.getBinding(`group:oc_grp_mode:thread:omt_${mode}_1`);
      const rootBinding = await state.getBinding(`group:oc_grp_mode:root:om_${mode}_1`);
      assert.ok(threadBinding, `${mode}: canonical thread binding must exist`);
      assert.equal(threadBinding.chatId, `chat_${mode}_1`);
      assert.equal(rootBinding, null, `${mode}: provisional root binding must be cleaned up`);

      // Turn 2: reply inside omt_<mode>_1 MUST reuse chat_<mode>_1!
      await bridge.accept(groupMentionEvent(`om_${mode}_2`, `follow up ${mode}`, {
        chatId: 'oc_grp_mode',
        threadId: `omt_${mode}_1`,
      }));
      assert.equal(askCalls.length, 2);
      assert.equal(askCalls[1].chatId, `chat_${mode}_1`, `${mode}: Turn 2 inside thread must reuse Turn 1 chatId`);

      await bridge.dispose();
    }

    // Slash commands in regular group also auto-open threads!
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_slash');
    const client = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_slash: 'group' },
    });
    const bridge = new OrcaFeishuBridge({
      botId: 'bot_slash',
      client,
      channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        listBotChats: async () => [{ id: 'home-1', title: 'Home', home: true }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
      },
    });

    for (const [idx, cmdText] of ['/menu', '/bots', '/chats', '/new', '/status', '/mode', '/watch', '/help'].entries()) {
      const msgId = `om_cmd_${idx}`;
      await bridge.accept(groupMentionEvent(msgId, cmdText, { chatId: 'oc_grp_slash' }));
      const replied = client.sent.find((m) => m.kind === 'reply' && m.path?.message_id === msgId);
      assert.ok(replied, `Slash command ${cmdText} must reply`);
      assert.equal(replied.data?.reply_in_thread, true, `Slash command ${cmdText} must set reply_in_thread: true`);
    }
    const statusReply = client.sent.find((m) => m.path?.message_id === 'om_cmd_4');
    assert.ok(String(statusReply.data.content).includes('全部群聊自动开 Thread'));
    await bridge.dispose();
  });

  test('3. Turn 1 -> Turn 2 continuity for /new, /bots, /chats, /menu card click, Needs you, Deferred Delivery, outbound files, /stop & group bot inheritance', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'orca-feishu-thread-'));
    const artifactPath = join(tmpDir, 'report.txt');
    await writeFile(artifactPath, 'thread artifact payload', 'utf8');

    try {
      const orca = createStrictMockOrca();
      const state = new OrcaStorageSessionStore(orca, 'bot_continuity');
      const client = createFakeFeishuClient({
        chatModeByChatId: { oc_grp_c: 'group' },
        threadIdByReplyTo: (replyTo) => `omt_${replyTo}`,
      });
      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });

      const askCalls = [];
      const answeredItems = [];
      let sessionEntries = [{ kind: 'message', role: 'user', text: 'seed' }];
      let askMode = 'normal';

      const bridge = new OrcaFeishuBridge({
        botId: 'bot_continuity',
        client,
        channel,
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        allowedOutboundDirs: [tmpDir],
        presentationMode: 'streaming_card',
        watcherIntervalMs: 0,
        harness: {
          listBots: async () => [
            { id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false },
            { id: 'b2', name: '胖巴', agent: 'codex', paused: false },
          ],
          listBotChats: async (botName) => [
            { id: `${botName}-home`, title: 'Home', home: true },
            { id: `${botName}-feat-42`, title: 'Feature 42', home: false },
          ],
          getHomeChat: async (botName) => ({ id: `${botName}-home`, title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries: sessionEntries }),
          answerNeedsYouItem: async (num, comment, meta) => {
            answeredItems.push({ num, comment, meta });
          },
          ask: async (chatId, prompt, opts) => {
            const resolvedChat = chatId || `new_chat_${askCalls.length + 1}`;
            askCalls.push({ chatId, resolvedChat, botName: opts.botName, createNewChat: opts.createNewChat, newChatTitle: opts.newChatTitle, prompt });
            await opts.onChatResolved?.(resolvedChat);

            if (askMode === 'needs_you') {
              await opts.onNeedsYou?.({
                itemNumber: 77,
                eventId: 'ev_ny_77',
                chatId: resolvedChat,
                botName: opts.botName,
                title: '部署确认',
                questions: [{
                  prompt: '确认发布到生产环境吗？',
                  options: [{ label: '确认发布' }, { label: '暂缓' }],
                  multi: false,
                }],
              });
              return { chatId: resolvedChat, text: '', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [{ itemNumber: 77, eventId: 'ev_ny_77' }] };
            }

            if (askMode === 'timeout') {
              const base = [...sessionEntries];
              sessionEntries = [...sessionEntries, { kind: 'message', role: 'user', text: prompt }];
              return {
                chatId: resolvedChat,
                text: '',
                noReply: false,
                timedOut: true,
                outcome: 'timed_out',
                waitStatus: 'timed_out',
                needsYouItems: [],
                baselineEntries: base,
                finalSnapshotEntries: sessionEntries,
              };
            }

            if (askMode === 'with_file') {
              return {
                chatId: resolvedChat,
                text: `报告已生成：\n[feishu-file:${artifactPath}]`,
                noReply: false,
                timedOut: false,
                outcome: 'success',
                waitStatus: 'done',
                needsYouItems: [],
                finalSnapshotEntries: [],
              };
            }

            return {
              chatId: resolvedChat,
              text: `OK(${opts.botName}/${resolvedChat})`,
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
              finalSnapshotEntries: [],
            };
          },
        },
      });
      await bridge.init();

      // (a) `/new PR 审查` opens thread omt_om_new_1 -> Turn 2 inside omt_om_new_1 creates chat titled "PR 审查"!
      await bridge.accept(groupMentionEvent('om_new_1', '/new PR 审查', { chatId: 'oc_grp_c' }));
      assert.equal(await state.getBinding('group:oc_grp_c:root:om_new_1'), null);
      assert.ok((await state.getBinding('group:oc_grp_c:thread:omt_om_new_1'))?.pendingNewChat);
      await bridge.accept(groupMentionEvent('om_new_2', '开始审查', { chatId: 'oc_grp_c', threadId: 'omt_om_new_1' }));
      assert.equal(askCalls.at(-1).createNewChat, true);
      assert.equal(askCalls.at(-1).newChatTitle, 'PR 审查');

      // (b) `/bots 胖巴` opens thread omt_om_bots_1 -> Turn 2 inside omt_om_bots_1 routes to 胖巴!
      await bridge.accept(groupMentionEvent('om_bots_1', '/bots 胖巴', { chatId: 'oc_grp_c' }));
      await bridge.accept(groupMentionEvent('om_bots_2', '查一下状态', { chatId: 'oc_grp_c', threadId: 'omt_om_bots_1' }));
      assert.equal(askCalls.at(-1).botName, '胖巴');
      assert.equal(askCalls.at(-1).chatId, '胖巴-home');

      // (c) `/chats 小狐妹-feat-42` opens thread omt_om_chats_1 -> Turn 2 inside omt_om_chats_1 routes to 小狐妹-feat-42!
      await bridge.accept(groupMentionEvent('om_chats_1', '/chats 小狐妹-feat-42', { chatId: 'oc_grp_c' }));
      await bridge.accept(groupMentionEvent('om_chats_2', '继续 feature 42', { chatId: 'oc_grp_c', threadId: 'omt_om_chats_1' }));
      assert.equal(askCalls.at(-1).chatId, '小狐妹-feat-42');

      // (d) `/menu` card opens thread omt_om_menu_1 -> clicking chat_pick on Turn 1's card binds `group:oc_grp_c:thread:omt_om_menu_1` AND replies in thread!
      await bridge.accept(groupMentionEvent('om_menu_1', '/menu', { chatId: 'oc_grp_c' }));
      const menuMsg = client.sent.find((m) => m.path?.message_id === 'om_menu_1');
      assert.ok(menuMsg);
      const sentBeforeClick = client.sent.length;
      await bridge.onCardAction({
        event_id: 'ev_click_menu_chat',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_grp_c', open_message_id: menuMsg.id },
        action: { value: { action: 'chat_pick' }, option: '小狐妹-feat-42' },
      });
      const menuThreadBinding = await state.getBinding('group:oc_grp_c:thread:omt_om_menu_1');
      assert.equal(menuThreadBinding?.chatId, '小狐妹-feat-42');
      const clickAck = client.sent.slice(sentBeforeClick).find((m) => String(m.data?.content).includes('Feature 42'));
      assert.equal(clickAck?.kind, 'reply');
      assert.equal(clickAck?.data?.reply_in_thread, true);

      // (e) `Needs you` card in Turn 1 (regular group) -> card button click answers cleanly on threadConvKey!
      askMode = 'needs_you';
      await bridge.accept(groupMentionEvent('om_ny_1', '准备发布', { chatId: 'oc_grp_c' }));
      const nyCard = client.sent.find((m) => m.path?.message_id === 'om_ny_1' && String(m.data?.content).includes('确认发布到生产环境'));
      assert.ok(nyCard, 'Needs you card must be sent in thread');
      assert.equal(nyCard.data?.reply_in_thread, true);
      const nyAction = String(nyCard.data.content).match(/answer:(ny_77_[a-z0-9]+):0:确认发布/)?.[0];
      assert.ok(nyAction);
      const persistedInteractions = await state.loadInteractions();
      const nyId = nyAction.split(':')[1];
      assert.equal(persistedInteractions.interactions[nyId]?.convKey, 'group:oc_grp_c:thread:omt_om_ny_1');
      assert.equal(persistedInteractions.interactions[nyId]?.convContext?.threadId, 'omt_om_ny_1');

      await bridge.onCardAction({
        event_id: 'ev_ny_click_1',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_grp_c', open_message_id: nyCard.id },
        action: { value: { action: nyAction } },
      });
      assert.equal(answeredItems.length, 1);
      assert.equal(answeredItems[0].comment, '确认发布');

      // (f) `Deferred Delivery` on Turn 1 timeout in regular group -> persisted with threadConvKey + threadId + replyInThread, delivered into thread!
      askMode = 'timeout';
      await bridge.accept(groupMentionEvent('om_def_1', '跑一个长任务', { chatId: 'oc_grp_c' }));
      const syncState = await state.loadSyncState();
      assert.equal(syncState.deferred.length, 1);
      assert.equal(syncState.deferred[0].convKey, 'group:oc_grp_c:thread:omt_om_def_1');
      assert.equal(syncState.deferred[0].threadId, 'omt_om_def_1');
      assert.equal(syncState.deferred[0].target.threadId, 'omt_om_def_1');
      assert.equal(syncState.deferred[0].replyInThread, true);

      const beforeDeferredPush = client.sent.length;
      sessionEntries = [...sessionEntries, { kind: 'message', role: 'assistant', text: '延迟任务已完成！' }];
      await bridge.runWatcherTick();
      const defReply = client.sent.slice(beforeDeferredPush).find((m) => String(m.data?.content).includes('延迟任务已完成'));
      assert.ok(defReply, 'Deferred reply must be delivered');
      assert.equal(defReply.kind, 'reply');
      assert.equal(defReply.path?.message_id, 'om_def_1');
      assert.equal(defReply.data?.reply_in_thread, true);

      // (g) Outbound file attachment follow-up in regular group thread uses reply_in_thread: true!
      askMode = 'with_file';
      await bridge.accept(groupMentionEvent('om_file_1', '导出报告', { chatId: 'oc_grp_c' }));
      const fileReply = client.sent.find((m) => m.path?.message_id === 'om_file_1' && m.data?.msg_type === 'file');
      assert.ok(fileReply, 'Outbound file attachment must be sent as reply');
      assert.equal(fileReply.data?.reply_in_thread, true);

      // (h) Parent group manual bot override inheritance: new top-level thread inherits `胖巴`!
      askMode = 'normal';
      await state.setBinding('group:oc_grp_inherited', { botName: '胖巴', chatId: '胖巴-home', title: 'Home', isHomeChat: true, source: 'manual' });
      await bridge.accept(groupMentionEvent('om_inh_1', '继承群默认 bot', { chatId: 'oc_grp_inherited' }));
      assert.equal(askCalls.at(-1).botName, '胖巴');
      const inhBinding = await state.getBinding('group:oc_grp_inherited:thread:omt_om_inh_1');
      assert.equal(inhBinding?.botName, '胖巴');
      assert.equal(inhBinding?.source, 'manual');

      await bridge.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('4. Two concurrent top-level @Bot messages in the same regular group open two isolated threads (omt_A, omt_B) with zero queue blocking or cross-talk', async () => {
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_concurrent');
    const client = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_par: 'group' },
      threadIdByReplyTo: { om_A: 'omt_A', om_B: 'omt_B' },
    });
    const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });

    let releaseA;
    let releaseB;
    const started = [];
    let chatSeq = 0;

    const bridge = new OrcaFeishuBridge({
      botId: 'bot_concurrent',
      client,
      channel,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      useHomeChat: false,
      presentationMode: 'streaming_card',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => null,
        ask: async (chatId, prompt, opts) => {
          const isA = prompt.includes('Task A');
          const resolvedChat = chatId || `chat_par_${++chatSeq}`;
          started.push(isA ? 'A' : 'B');
          await opts.onChatResolved?.(resolvedChat);
          await new Promise((resolve) => {
            if (isA) releaseA = resolve;
            else releaseB = resolve;
          });
          return {
            chatId: resolvedChat,
            text: isA ? 'Result for A' : 'Result for B',
            noReply: false,
            timedOut: false,
            outcome: 'success',
            waitStatus: 'done',
            needsYouItems: [],
            finalSnapshotEntries: [],
          };
        },
      },
    });

    // Launch A and B concurrently in the same regular group!
    const pA = bridge.accept(groupMentionEvent('om_A', 'Task A', { chatId: 'oc_grp_par' }));
    const pB = bridge.accept(groupMentionEvent('om_B', 'Task B', { chatId: 'oc_grp_par' }));

    // Wait briefly — BOTH A and B MUST start in parallel without blocking each other!
    for (let i = 0; i < 30 && started.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(started.sort(), ['A', 'B'], 'Both concurrent top-level group messages must run concurrently without queue blocking');

    // Finish B BEFORE A to prove complete isolation
    releaseB();
    await pB;
    releaseA();
    await pA;

    const bindingA = await state.getBinding('group:oc_grp_par:thread:omt_A');
    const bindingB = await state.getBinding('group:oc_grp_par:thread:omt_B');
    assert.ok(bindingA?.chatId && bindingB?.chatId);
    assert.notEqual(bindingA.chatId, bindingB.chatId, 'Each thread must have its own isolated Orca chat binding');
    assert.equal(await state.getBinding('group:oc_grp_par:root:om_A'), null);
    assert.equal(await state.getBinding('group:oc_grp_par:root:om_B'), null);

    // Check replies targeted their respective root messages with reply_in_thread: true
    assert.ok(client.sent.some((m) => m.path?.message_id === 'om_A' && m.data?.reply_in_thread === true));
    assert.ok(client.sent.some((m) => m.path?.message_id === 'om_B' && m.data?.reply_in_thread === true));

    await bridge.dispose();
  });

  test('5. Switching to topic_only restores legacy non-thread behavior in regular groups while keeping topic groups threaded', async () => {
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_topic_only');
    const client = createFakeFeishuClient({
      chatModeByChatId: {
        oc_reg: 'group',
        oc_topic: 'topic',
      },
      messageGetItemsById: {
        om_topic_1: { message_id: 'om_topic_1', thread_id: 'omt_topic_1' },
      },
    });
    const bridge = new OrcaFeishuBridge({
      botId: 'bot_topic_only',
      client,
      channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      groupReplyInThread: 'topic_only',
      presentationMode: 'post',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async (chatId, prompt) => ({
          chatId,
          text: `echo:${prompt}`,
          noReply: false,
          timedOut: false,
          outcome: 'success',
          waitStatus: 'done',
          needsYouItems: [],
          finalSnapshotEntries: [],
        }),
      },
    });

    // Regular group in topic_only -> NO reply_in_thread, binding keyed on `group:oc_reg`
    await bridge.accept(groupMentionEvent('om_reg_1', 'hello regular group', { chatId: 'oc_reg' }));
    const regReplies = client.sent.filter((m) => m.path?.message_id === 'om_reg_1');
    assert.ok(regReplies.length >= 1);
    assert.equal(regReplies.some((m) => m.data?.reply_in_thread === true), false);
    assert.ok(await state.getBinding('group:oc_reg'));
    assert.equal(await state.getBinding('group:oc_reg:root:om_reg_1'), null);

    // Topic group in topic_only -> STILL uses reply_in_thread: true and `group:oc_topic:thread:omt_topic_1`
    await bridge.accept(groupMentionEvent('om_topic_1', 'hello topic group', { chatId: 'oc_topic' }));
    const topicReplies = client.sent.filter((m) => m.path?.message_id === 'om_topic_1');
    assert.ok(topicReplies.some((m) => m.data?.reply_in_thread === true));
    assert.ok(await state.getBinding('group:oc_topic:thread:omt_topic_1'));

    await bridge.dispose();
  });

  test('6. Home Chat privacy invariant holds fail-closed for group threads (no unprompted leak unless explicit /watch on)', async () => {
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_thread_privacy');
    const client = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_priv: 'group' },
      threadIdByReplyTo: { om_grp_t1: 'omt_priv_1' },
    });

    let entries = [{ kind: 'message', role: 'user', text: 'seed' }];
    const bridge = new OrcaFeishuBridge({
      botId: 'bot_thread_privacy',
      client,
      channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      presentationMode: 'post',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-shared', title: 'Home', home: true }),
        readSession: async () => ({ state: 'idle', entries }),
        listNeedsYouItems: async () => [],
        ask: async (chatId, prompt) => {
          const reply = `Reply:${prompt}`;
          entries = [...entries, { kind: 'message', role: 'user', text: prompt }, { kind: 'message', role: 'assistant', text: reply }];
          return {
            chatId,
            text: reply,
            noReply: false,
            timedOut: false,
            outcome: 'success',
            waitStatus: 'done',
            needsYouItems: [],
            finalSnapshotEntries: entries,
          };
        },
      },
    });
    await bridge.init();

    // Both DM and a regular-group auto-thread bind the shared Home Chat
    await bridge.accept(p2pEvent('om_dm_1', '私聊问题', { chatId: 'oc_dm_priv' }));
    await bridge.accept(groupMentionEvent('om_grp_t1', '群里开线程问一句', { chatId: 'oc_grp_priv' }));
    assert.ok(await state.getBinding('group:oc_grp_priv:thread:omt_priv_1'));

    // Unprompted Home Chat reply arrives -> MUST push ONLY to DM, NEVER into group thread!
    const beforePush = client.sent.length;
    entries = [...entries, { kind: 'message', role: 'assistant', text: 'PRIVATE_DM_BACKGROUND_RESULT' }];
    await bridge.runWatcherTick();
    const pushed = client.sent.slice(beforePush);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].data?.receive_id, 'oc_dm_priv');

    // Explicit `/watch on` inside the group thread DOES opt in and pushes into that thread!
    await bridge.accept(p2pEvent('om_dm_off', '/watch off', { chatId: 'oc_dm_priv' }));
    await bridge.accept(groupMentionEvent('om_grp_watch_on', '/watch on', { chatId: 'oc_grp_priv', threadId: 'omt_priv_1' }));
    const beforeExplicit = client.sent.length;
    entries = [...entries, { kind: 'message', role: 'assistant', text: 'OPTED_IN_THREAD_UPDATE' }];
    await bridge.runWatcherTick();
    const threadPushed = client.sent.slice(beforeExplicit);
    assert.equal(threadPushed.length, 1);
    assert.equal(threadPushed[0].kind, 'reply');
    assert.equal(threadPushed[0].data?.reply_in_thread, true);
    assert.ok(String(threadPushed[0].data?.content).includes('OPTED_IN_THREAD_UPDATE'));

    await bridge.dispose();
  });

  test('7. Thread-unsupported fallback retries ONCE on 230072 (and falls back to group:<chatId>), NEVER retries on 230011 withdrawn, and backfills via message.get when thread_id is omitted', async () => {
    // Classifier checks
    assert.equal(isReplyInThreadUnsupportedError({ code: 230072, msg: 'not support reply_in_thread' }), true);
    assert.equal(isReplyInThreadUnsupportedError({ response: { data: { code: 230073, msg: 'thread not supported' } } }), true);
    assert.equal(isReplyInThreadUnsupportedError({ code: 230011, msg: 'The message was withdrawn' }), false);
    assert.equal(isReplyInThreadUnsupportedError({ code: 230011, msg: 'reply_in_thread failed: withdrawn' }), false);
    assert.equal(isReplyInThreadUnsupportedError({ code: 230001, msg: 'invalid href' }), false);

    // (a) Explicit 230072 -> retries once without reply_in_thread and falls back binding to group:<chatId>
    const orca1 = createStrictMockOrca();
    const state1 = new OrcaStorageSessionStore(orca1, 'bot_fallback_230072');
    const client1 = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_fb: 'group' },
      replyErrorOnce: { code: 230072, msg: 'This message does not support reply_in_thread' },
    });
    const bridge1 = new OrcaFeishuBridge({
      botId: 'bot_fallback_230072',
      client: client1,
      channel: new VerifiedFeishuChannel({ client: client1, streamFlushIntervalMs: 0 }),
      state: state1,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-fb', title: 'Home', home: true }),
        ask: async (chatId) => ({ chatId, text: 'Fallback delivered!', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [], finalSnapshotEntries: [] }),
      },
    });

    await bridge1.accept(groupMentionEvent('om_fb_1', 'hello fallback', { chatId: 'oc_grp_fb' }));
    assert.equal(client1.sent.length, 1);
    assert.equal(client1.sent[0].data?.reply_in_thread, undefined, 'Fallback retry must omit reply_in_thread');
    assert.ok(await state1.getBinding('group:oc_grp_fb'), 'Binding must fall back to group:<chatId>');
    assert.equal(await state1.getBinding('group:oc_grp_fb:root:om_fb_1'), null);
    await bridge1.dispose();

    // (b) 230011 withdrawn MUST NEVER retry without reply_in_thread!
    const orca2 = createStrictMockOrca();
    const state2 = new OrcaStorageSessionStore(orca2, 'bot_230011');
    let replyAttempts = 0;
    const client2 = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_wd: 'group' },
    });
    client2.im.v1.message.reply = async (req) => {
      replyAttempts += 1;
      assert.equal(req?.data?.reply_in_thread, true, '230011 must NEVER retry with reply_in_thread stripped');
      return { code: 230011, msg: 'The message was withdrawn' };
    };
    const bridge2 = new OrcaFeishuBridge({
      botId: 'bot_230011',
      client: client2,
      channel: new VerifiedFeishuChannel({ client: client2, streamFlushIntervalMs: 0 }),
      state: state2,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      presentationMode: 'post',
      watcherIntervalMs: 0,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-wd', title: 'Home', home: true }),
        ask: async (chatId) => ({ chatId, text: 'hello', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [], finalSnapshotEntries: [] }),
      },
    });
    await bridge2.accept(groupMentionEvent('om_wd_1', '/status', { chatId: 'oc_grp_wd' }));
    // Only 1 attempt for /status card + 1 for error text (both with reply_in_thread: true, NEVER stripped!)
    assert.ok(replyAttempts >= 1);
    await bridge2.dispose();

    // (c) When im.v1.message.reply omits data.thread_id, bridge looks up thread_id once via im.v1.message.get
    const orca3 = createStrictMockOrca();
    const state3 = new OrcaStorageSessionStore(orca3, 'bot_lookup_tid');
    const client3 = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_lu: 'group' },
      threadIdByReplyTo: { om_lu_1: null }, // response omits thread_id!
      messageGetItemsById: {
        om_reply_1: { message_id: 'om_reply_1', thread_id: 'omt_looked_up_1' },
      },
    });
    const bridge3 = new OrcaFeishuBridge({
      botId: 'bot_lookup_tid',
      client: client3,
      channel: new VerifiedFeishuChannel({ client: client3, streamFlushIntervalMs: 0 }),
      state: state3,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-lu', title: 'Home', home: true }),
        ask: async (chatId) => ({ chatId, text: 'Looked up!', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [], finalSnapshotEntries: [] }),
      },
    });
    await bridge3.accept(groupMentionEvent('om_lu_1', 'lookup thread id', { chatId: 'oc_grp_lu' }));
    assert.ok(await state3.getBinding('group:oc_grp_lu:thread:omt_looked_up_1'));
    assert.equal(await state3.getBinding('group:oc_grp_lu:root:om_lu_1'), null);
    await bridge3.dispose();
  });

  test('8. Card ⏹ 终止 button, /stop inside opened thread, and numeric menu fallback (1) inside opened thread all resolve canonical threadConvKey', async () => {
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_stop_menu');
    const client = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_sm: 'group' },
      threadIdByReplyTo: (replyTo) => `omt_${replyTo}`,
    });
    const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });

    let askSignal = null;
    const bridge = new OrcaFeishuBridge({
      botId: 'bot_stop_menu',
      client,
      channel,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      useHomeChat: false,
      presentationMode: 'streaming_card',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [
          { id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false },
          { id: 'b2', name: '胖巴', agent: 'codex', paused: false },
        ],
        listBotChats: async () => [],
        getHomeChat: async () => null,
        ask: async (_chatId, _prompt, opts) => {
          askSignal = opts.signal;
          return new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
          });
        },
      },
    });

    // (a) Top-level regular-group turn starts -> opens thread `omt_om_stop_1` -> `/stop` inside `omt_om_stop_1` stops it!
    const turnPromise = bridge.accept(groupMentionEvent('om_stop_1', 'long running task', { chatId: 'oc_grp_sm' }));
    for (let i = 0; i < 30 && !askSignal; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(askSignal, 'ask() must have started');
    assert.equal(askSignal.aborted, false);

    await bridge.accept(groupMentionEvent('om_stop_2', '/stop', { chatId: 'oc_grp_sm', threadId: 'omt_om_stop_1' }));
    await turnPromise;
    assert.equal(askSignal.aborted, true, '/stop inside opened thread must abort active Turn 1');
    assert.ok(client.cardUpdates.some((u) => String(u.data?.content).includes('已停止在飞书等待')));

    // (b) `/bots` opens thread `omt_om_num_1` -> replying `2` inside `omt_om_num_1` hits migrated pending menu and binds `胖巴`!
    await bridge.accept(groupMentionEvent('om_num_1', '/bots', { chatId: 'oc_grp_sm' }));
    await bridge.accept(groupMentionEvent('om_num_2', '2', { chatId: 'oc_grp_sm', threadId: 'omt_om_num_1' }));
    const numBinding = await state.getBinding('group:oc_grp_sm:thread:omt_om_num_1');
    assert.equal(numBinding?.botName, '胖巴');
    assert.equal(numBinding?.source, 'manual');

    await bridge.dispose();
  });

  test('9. [B1 Regression] Mid-turn follow-up in newly opened thread serializes strictly behind Turn 1 (no duplicate chat when useHomeChat=false, and /stop aborts Turn 1 cleanly when useHomeChat=true)', async () => {
    // Sub-case 1: useHomeChat: false — Turn 2 arrives in omt_1 while Turn 1 is still running ask()
    {
      const orca = createStrictMockOrca();
      const state = new OrcaStorageSessionStore(orca, 'bot_b1_ded');
      const client = createFakeFeishuClient({
        chatModeByChatId: { oc_grp_b1: 'group' },
        threadIdByReplyTo: { om_b1_t1: 'omt_b1_1' },
      });
      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });

      let inFlightAsk = 0;
      let maxConcurrentAsk = 0;
      let releaseTurn1;
      let createdChats = 0;
      const askCalls = [];

      const bridge = new OrcaFeishuBridge({
        botId: 'bot_b1_ded',
        client,
        channel,
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        useHomeChat: false,
        presentationMode: 'streaming_card',
        watcherIntervalMs: 0,
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => null,
          ask: async (chatId, prompt, opts) => {
            inFlightAsk += 1;
            maxConcurrentAsk = Math.max(maxConcurrentAsk, inFlightAsk);
            try {
              if (askCalls.length === 0) {
                await new Promise((resolve) => { releaseTurn1 = resolve; });
              }
              const resolvedChat = chatId || `chat_b1_${++createdChats}`;
              askCalls.push({ inChatId: chatId, resolvedChat, prompt });
              await opts.onChatResolved?.(resolvedChat);
              return {
                chatId: resolvedChat,
                text: `Reply ${askCalls.length}`,
                noReply: false,
                timedOut: false,
                outcome: 'success',
                waitStatus: 'done',
                needsYouItems: [],
                finalSnapshotEntries: [],
              };
            } finally {
              inFlightAsk -= 1;
            }
          },
        },
      });

      const p1 = bridge.accept(groupMentionEvent('om_b1_t1', 'Turn 1 create chat', { chatId: 'oc_grp_b1' }));
      for (let i = 0; i < 30 && !releaseTurn1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(releaseTurn1, 'Turn 1 must be in-flight');

      // Send Turn 2 inside Turn 1's newly opened thread while Turn 1 is still running!
      const p2 = bridge.accept(groupMentionEvent('om_b1_t2', 'Turn 2 follow up', {
        chatId: 'oc_grp_b1',
        threadId: 'omt_b1_1',
      }));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(inFlightAsk, 1, 'Turn 2 must wait in migrated #queues instead of running concurrently with Turn 1');

      releaseTurn1();
      await Promise.all([p1, p2]);

      assert.equal(maxConcurrentAsk, 1, 'Turn 1 and Turn 2 in the same thread must NEVER execute concurrently');
      assert.equal(askCalls.length, 2);
      assert.equal(askCalls[0].inChatId, null);
      assert.equal(askCalls[0].resolvedChat, 'chat_b1_1');
      assert.equal(askCalls[1].inChatId, 'chat_b1_1', 'Turn 2 must reuse Turn 1 created chat with zero duplicate chat');
      assert.equal(createdChats, 1);

      await bridge.dispose();
    }

    // Sub-case 2: useHomeChat: true — Turn 2 arrives in omt_h1 while Turn 1 is running, then /stop aborts Turn 1 cleanly!
    {
      const orca = createStrictMockOrca();
      const state = new OrcaStorageSessionStore(orca, 'bot_b1_home');
      const client = createFakeFeishuClient({
        chatModeByChatId: { oc_grp_b1h: 'group' },
        threadIdByReplyTo: { om_b1_h1: 'omt_b1_h1' },
      });
      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });

      let turn1Signal = null;
      const askPrompts = [];

      const bridge = new OrcaFeishuBridge({
        botId: 'bot_b1_home',
        client,
        channel,
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        useHomeChat: true,
        presentationMode: 'streaming_card',
        watcherIntervalMs: 0,
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-b1', title: 'Home', home: true }),
          ask: async (chatId, prompt, opts) => {
            askPrompts.push(prompt);
            if (askPrompts.length === 1) {
              turn1Signal = opts.signal;
              return new Promise((_resolve, reject) => {
                opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
              });
            }
            return {
              chatId,
              text: 'Turn 2 completed cleanly',
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
              finalSnapshotEntries: [],
            };
          },
        },
      });

      const p1 = bridge.accept(groupMentionEvent('om_b1_h1', 'Turn 1 slow Home task', { chatId: 'oc_grp_b1h' }));
      for (let i = 0; i < 30 && !turn1Signal; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(turn1Signal && !turn1Signal.aborted);

      // Follow-up Turn 2 arrives inside omt_b1_h1 -> MUST queue behind Turn 1 without clobbering #activeTurns!
      const p2 = bridge.accept(groupMentionEvent('om_b1_h2', 'Turn 2 queued follow up', {
        chatId: 'oc_grp_b1h',
        threadId: 'omt_b1_h1',
      }));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(askPrompts.length, 1, 'Turn 2 must stay queued behind Turn 1');

      // Send /stop in omt_b1_h1 -> MUST abort Turn 1 (NOT Turn 2!), then Turn 2 runs cleanly!
      await bridge.accept(groupMentionEvent('om_b1_stop', '/stop', {
        chatId: 'oc_grp_b1h',
        threadId: 'omt_b1_h1',
      }));
      await Promise.all([p1, p2]);

      assert.equal(turn1Signal.aborted, true, '/stop in thread must abort active Turn 1');
      assert.equal(askPrompts.length, 2, 'Queued Turn 2 must execute cleanly after Turn 1 is stopped');
      assert.ok(client.cardUpdates.some((u) => String(u.data?.content).includes('Turn 2 completed cleanly')));

      await bridge.dispose();
    }
  });

  test('10. [W1 Regression] Zero orphaned provisional :root: bindings on live_cot NO_REPLY, live_cot ask() error, and 230011 withdrawn on Turn 1', async () => {
    const scenarios = [
      {
        name: 'live_cot + NO_REPLY',
        mode: 'live_cot',
        ask: async (chatId) => ({ chatId, text: '', noReply: true, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [], finalSnapshotEntries: [] }),
        withdrawn: false,
      },
      {
        name: 'live_cot + ask() error',
        mode: 'live_cot',
        ask: async () => { throw new Error('simulated ask failure'); },
        withdrawn: false,
      },
      {
        name: 'streaming_card + 230011 withdrawn',
        mode: 'streaming_card',
        ask: async (chatId) => ({ chatId, text: 'hello', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [], finalSnapshotEntries: [] }),
        withdrawn: true,
      },
    ];

    for (const [idx, sc] of scenarios.entries()) {
      const orca = createStrictMockOrca();
      const state = new OrcaStorageSessionStore(orca, `bot_w1_${idx}`);
      const client = createFakeFeishuClient({
        chatModeByChatId: { oc_grp_w1: 'group' },
      });
      if (sc.withdrawn) {
        client.im.v1.message.reply = async () => ({ code: 230011, msg: 'The message was withdrawn' });
      }
      const bridge = new OrcaFeishuBridge({
        botId: `bot_w1_${idx}`,
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        useHomeChat: true,
        presentationMode: sc.mode,
        watcherIntervalMs: 0,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-w1', title: 'Home', home: true }),
          ask: sc.ask,
        },
      });

      await bridge.accept(groupMentionEvent(`om_w1_${idx}`, `trigger ${sc.name}`, { chatId: 'oc_grp_w1' }));
      const allBindings = await state.listBindings();
      const leakedRoots = allBindings.filter((b) => b.convKey.includes(':root:'));
      assert.deepEqual(leakedRoots, [], `${sc.name}: must leak ZERO provisional :root: bindings in storage`);

      await bridge.dispose();
    }
  });

  test('11. [W2 Regression] Multi-chunk #sendMarkdownCards (>24KB) on 230072 chat sends [true, false, false] without redundantly hitting 230072 on chunk 2', async () => {
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_w2_chunks');
    const client = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_w2: 'group' },
    });
    const replyFlags = [];
    let replyCount = 0;
    client.im.v1.message.reply = async (req) => {
      const flag = req?.data?.reply_in_thread === true;
      replyFlags.push(flag);
      if (flag) {
        return { code: 230072, msg: 'This message does not support reply_in_thread' };
      }
      const id = `om_w2_reply_${++replyCount}`;
      client.sent.push({ kind: 'reply', id, ...req });
      return { code: 0, data: { message_id: id } };
    };

    const bigReply = `${'这是一段超过卡片单卡字节预算的长文本内容。'.repeat(600)}\n\n${'第二段正文内容继续输出。'.repeat(600)}`;
    const bridge = new OrcaFeishuBridge({
      botId: 'bot_w2_chunks',
      client,
      channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      presentationMode: 'live_cot',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-w2', title: 'Home', home: true }),
        ask: async (chatId) => ({
          chatId,
          text: bigReply,
          noReply: false,
          timedOut: false,
          outcome: 'success',
          waitStatus: 'done',
          needsYouItems: [],
          finalSnapshotEntries: [],
        }),
      },
    });

    await bridge.accept(groupMentionEvent('om_w2_1', 'generate big report', { chatId: 'oc_grp_w2' }));
    assert.ok(replyFlags.length >= 3, `Expected multi-chunk send, got flags: ${JSON.stringify(replyFlags)}`);
    assert.equal(replyFlags[0], true, 'Chunk 1 attempts reply_in_thread: true first');
    assert.deepEqual(
      replyFlags.slice(1),
      new Array(replyFlags.length - 1).fill(false),
      `After chunk 1 falls back on 230072, chunks 2..N must send with reply_in_thread: false (got ${JSON.stringify(replyFlags)})`,
    );

    await bridge.dispose();
  });

  test('12. [W3 & N1 Regression] onCardAction keeps Needs you custom-answer & expired toggle notices inside thread after cardContexts LRU eviction, and #handleReplyThreadId never overwrites canonical :thread: keys', async () => {
    const orca = createStrictMockOrca();
    const state = new OrcaStorageSessionStore(orca, 'bot_w3_evict');
    const client = createFakeFeishuClient({
      chatModeByChatId: { oc_grp_w3: 'group' },
      threadIdByReplyTo: (replyTo) => (replyTo === 'om_w3_1' ? 'omt_w3_1' : 'omt_spurious_other'),
    });
    const bridge = new OrcaFeishuBridge({
      botId: 'bot_w3_evict',
      client,
      channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-w3', title: 'Home', home: true }),
        ask: async (chatId, _prompt, opts) => {
          await opts.onNeedsYou?.({
            itemNumber: 88,
            eventId: 'ev_ny_88',
            chatId,
            botName: '小狐妹',
            title: '选择环境',
            questions: [{
              prompt: '请选择目标环境',
              options: [{ label: 'Staging' }, { label: 'Prod' }],
              multi: true,
            }],
          });
          return { chatId, text: '', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [{ itemNumber: 88, eventId: 'ev_ny_88' }], finalSnapshotEntries: [] };
        },
      },
    });
    await bridge.init();

    // Turn 1 opens thread omt_w3_1 and presents Needs you card
    await bridge.accept(groupMentionEvent('om_w3_1', '开始部署', { chatId: 'oc_grp_w3' }));
    const nyCard = client.sent.find((m) => String(m.data?.content).includes('请选择目标环境'));
    assert.ok(nyCard);
    const nyId = String(nyCard.data.content).match(/answerCustom:(ny_88_[a-z0-9]+):0/)?.[1];
    assert.ok(nyId);

    // Simulate restart + cardContexts LRU eviction (>300 newer cards wipe nyCard.id from cardContexts!)
    const rawSession = orca.storageMap.get('feishu.sessions.bot_w3_evict.v1');
    rawSession.cardContexts = {};
    orca.storageMap.set('feishu.sessions.bot_w3_evict.v1', rawSession);

    const client2 = createFakeFeishuClient({ chatModeByChatId: { oc_grp_w3: 'group' } });
    const bridge2 = new OrcaFeishuBridge({
      botId: 'bot_w3_evict',
      client: client2,
      channel: new VerifiedFeishuChannel({ client: client2, streamFlushIntervalMs: 0 }),
      state: new OrcaStorageSessionStore(orca, 'bot_w3_evict'),
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner_1']),
      botOpenId: 'ou_bot_1',
      defaultOrcaBot: '小狐妹',
      watcherIntervalMs: 0,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-w3', title: 'Home', home: true }),
        ask: async (chatId) => ({ chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [], finalSnapshotEntries: [] }),
      },
    });
    await bridge2.init();

    // Click answerCustom: AFTER cardContexts eviction -> MUST reply inside thread (NOT message.create to main group!)
    await bridge2.onCardAction({
      event_id: 'ev_w3_custom',
      operator: { open_id: 'ou_owner_1' },
      context: { open_chat_id: 'oc_grp_w3', open_message_id: nyCard.id },
      action: { value: { action: `answerCustom:${nyId}:0` } },
    });
    assert.equal(client2.sent.length, 1);
    assert.equal(client2.sent[0].kind, 'reply', 'Evicted Needs you card action must still reply in thread, not create in main group');
    assert.equal(client2.sent[0].path?.message_id, nyCard.id);
    assert.equal(client2.sent[0].data?.reply_in_thread, true);

    // Click answerToggle: on an expired/missing interaction inside a known thread -> expired notice stays in thread!
    const state2 = new OrcaStorageSessionStore(orca, 'bot_w3_evict');
    await state2.rememberCardContext('om_expired_toggle_card', {
      convKey: 'group:oc_grp_w3:thread:omt_w3_1',
      chatId: 'oc_grp_w3',
      chatType: 'group',
      threadId: 'omt_w3_1',
    });
    const beforeExpiredToggle = client2.sent.length;
    await bridge2.onCardAction({
      event_id: 'ev_w3_expired_toggle',
      operator: { open_id: 'ou_owner_1' },
      context: { open_chat_id: 'oc_grp_w3', open_message_id: 'om_expired_toggle_card' },
      action: { value: { action: 'answerToggle:ny_expired_0:0:0' } },
    });
    const expiredNotice = client2.sent.slice(beforeExpiredToggle)[0];
    assert.equal(expiredNotice?.kind, 'reply');
    assert.equal(expiredNotice?.path?.message_id, 'om_expired_toggle_card');
    assert.equal(expiredNotice?.data?.reply_in_thread, true);

    // N1: Reply inside already-canonical thread `omt_w3_1` never overwrites binding even if response returns a differing thread_id
    await bridge2.accept(groupMentionEvent('om_n1_in_thread', 'inside canonical thread', {
      chatId: 'oc_grp_w3',
      threadId: 'omt_w3_1',
    }));
    assert.ok(await state2.getBinding('group:oc_grp_w3:thread:omt_w3_1'));
    assert.equal(await state2.getBinding('group:oc_grp_w3:thread:omt_spurious_other'), null);

    await bridge.dispose();
    await bridge2.dispose();
  });
});
