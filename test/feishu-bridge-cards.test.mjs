import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { cleanupInboundTmpDir, isBotMentioned, OrcaFeishuBridge } from '../src/feishu/bridge.mjs';
import { OrcaBotHarnessClient } from '../src/orca/bot-harness-client.mjs';
import {
  answeredQuestionCard,
  countMarkdownTables,
  questionCard,
  splitStepStreamCardBlocks,
  stepStreamCard,
} from '../src/feishu/feishu-cards.mjs';
import { splitStreamContent, VerifiedFeishuChannel } from '../src/feishu/feishu-channel.mjs';
import {
  extractInboundMessage,
  isBotSender,
  isEmailAuditError,
  maskEmailsForFeishu,
  stripLocalImageMarkdown,
} from '../src/feishu/message-utils.mjs';

function createMemorySessionStore() {
  const bindings = new Map();
  const targets = new Map();
  const cardContexts = new Map();
  return {
    async getBinding(key) { return bindings.get(key) ?? null; },
    async setBinding(key, val) { bindings.set(key, val); return val; },
    async deleteBinding(key) { bindings.delete(key); },
    async listBindings() { return [...bindings.entries()].map(([convKey, v]) => ({ convKey, ...v })); },
    async rememberTarget(key, target) { targets.set(key, { ...target, updatedAt: Date.now() }); },
    async rememberCardContext(msgId, ctx) { cardContexts.set(msgId, ctx); },
    async getCardContext(msgId) { return cardContexts.get(msgId) ?? null; },
    async findConvKeyByChatId(chatId, operatorOpenId) {
      if (chatId) {
        for (const [k, t] of targets.entries()) {
          if (t.chatId === chatId) return k;
        }
        if (bindings.has(`group:${chatId}`)) return `group:${chatId}`;
        return null;
      }
      if (operatorOpenId && bindings.has(`p2p:${operatorOpenId}`)) return `p2p:${operatorOpenId}`;
      return null;
    },
  };
}

function createFakeFeishuClient() {
  let msgSeq = 0;
  let cardSeq = 0;
  const sent = [];
  const patched = [];
  const cardUpdates = [];
  const cardSettings = [];
  const deleted = [];

  const client = {
    sent,
    patched,
    cardUpdates,
    cardSettings,
    deleted,
    cardkit: {
      v1: {
        card: {
          create: async () => ({ code: 0, data: { card_id: `card_${++cardSeq}` } }),
          settings: async (req) => {
            cardSettings.push(req);
            return { code: 0 };
          },
        },
        cardElement: {
          content: async (req) => {
            cardUpdates.push(req);
            return { code: 0 };
          },
        },
      },
    },
    im: {
      v1: {
        message: {
          create: async (req) => {
            const id = `om_${++msgSeq}`;
            sent.push({ kind: 'create', id, ...req });
            return { code: 0, data: { message_id: id } };
          },
          reply: async (req) => {
            const id = `om_${++msgSeq}`;
            sent.push({ kind: 'reply', id, ...req });
            return { code: 0, data: { message_id: id } };
          },
          patch: async (req) => {
            patched.push(req);
            return { code: 0 };
          },
          delete: async (req) => {
            deleted.push(req.path.message_id);
            return { code: 0 };
          },
        },
        messageReaction: {
          create: async () => ({ code: 0, data: { reaction_id: 'react_1' } }),
          delete: async () => ({ code: 0 }),
        },
      },
    },
  };
  return client;
}

describe('Feishu Cards, Streaming Rotation & Bridge', () => {
  test('stepStreamCard splits >5 markdown tables and strips local image markdown safely', () => {
    const oneTable = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n';
    const sixTables = oneTable.repeat(6);
    assert.equal(countMarkdownTables(sixTables), 6);
    const chunks = splitStepStreamCardBlocks([{ kind: 'message', text: sixTables }]);
    assert.equal(chunks.length, 2);

    const cardJson = stepStreamCard([
      { kind: 'tools', lines: ['- `shell` (completed)'] },
      { kind: 'message', text: 'Done!' },
    ], { status: 'completed' });
    const parsed = JSON.parse(cardJson);
    assert.equal(parsed.schema, '2.0');
    assert.ok(parsed.body.elements.some((el) => el.tag === 'collapsible_panel'));

    const cleaned = stripLocalImageMarkdown('Look: ![shot](/tmp/a.png) and ![web](https://example.com/a.png)');
    assert.equal(cleaned, 'Look: shot and ![web](https://example.com/a.png)');
  });

  test('VerifiedFeishuChannel.stream rotates card on interaction and deduplicates frozen prefix', async () => {
    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });

    const receipt = await channel.stream('oc_chat_1', {
      markdown: async (controller) => {
        await controller.setContent('阶段一进度');
        await controller.rotate();
        // While awaitingPresentation, updates advance snapshot without creating card early
        await controller.setContent('阶段一进度\n阶段二新内容');
        controller.interactionPresented();
        await controller.setContent('阶段一进度\n阶段二新内容');
      },
    });

    assert.equal(receipt.providerMessageIds.length, 2);
    // First card was frozen with pointer below
    assert.ok(client.cardUpdates.some((u) => u.data.content.includes('⤵️ 最终结果见下方')));
    // Second card only contains the incremental delta without repeating 阶段一进度
    const secondCardUpdates = client.cardUpdates.filter((u) => u.path.card_id === 'card_2');
    assert.ok(secondCardUpdates.length > 0);
    assert.equal(secondCardUpdates.at(-1).data.content.trim(), '阶段二新内容');
  });

  test('OrcaFeishuBridge enforces allowlist & group @mention and handles slash commands', async () => {
    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    const steered = [];
    const harness = {
      listBots: async () => [
        { id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false },
        { id: 'b2', name: '胖巴', agent: 'codex', paused: false },
      ],
      listBotChats: async () => [{ id: 'chat-home', title: 'Home', home: true }],
      getHomeChat: async () => ({ id: 'chat-home', title: 'Home', home: true }),
      steerActiveTurn: async (chatId, text) => { steered.push({ chatId, text }); },
      unsupportedFeatureMessage: (f) => `unsupported:${f}`,
    };

    const status = { ready: true, feishuLongConnectionState: 'connected' };
    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness,
      state,
      status,
      allowedSenderOpenIds: new Set(['ou_owner']),
      botOpenId: 'ou_bot',
      defaultOrcaBot: '小狐妹',
      groupResponseMode: 'mention',
    });

    // 1. Non-allowlisted sender is rejected
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_stranger' } },
      message: { message_id: 'm1', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/status' }) },
    });
    assert.equal(client.sent.length, 0);
    assert.equal(status.messagesRejected, 1);

    // 2. Group message without @mention is ignored
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm2', chat_id: 'oc_grp', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'hello' }), mentions: [] },
    });
    assert.equal(client.sent.length, 0);

    // 3. /bots, /chats, /new, /status, /mode, /model fallback, /steer
    const sendCmd = (id, text) => bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: id, chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) },
    });

    await sendCmd('m3', '/bots 胖巴');
    assert.equal((await state.getBinding('p2p:ou_owner')).botName, '胖巴');

    await sendCmd('m4', '/steer 继续推进');
    assert.deepEqual(steered, [{ chatId: 'chat-home', text: '继续推进' }]);

    await sendCmd('m5', '/new 调研飞书插件');
    assert.equal((await state.getBinding('p2p:ou_owner')).pendingNewChat.title, '调研飞书插件');

    await sendCmd('m6', '/mode step-push');
    await sendCmd('m7', '/status');
    await sendCmd('m8', '/model');
    assert.ok(client.sent.some((m) => String(m.data.content).includes('unsupported:model')));
  });

  test('OrcaFeishuBridge syncs Needs you question card and patches Answered-State receipt card on click', async () => {
    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    const answeredItems = [];

    const harness = {
      listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
      getHomeChat: async () => ({ id: 'chat-home', title: 'Home', home: true }),
      ask: async (_chatId, _prompt, { onNeedsYou }) => {
        await onNeedsYou({
          itemNumber: 42,
          title: '部署确认',
          context: '准备发布 v1.0.0',
          questions: [{
            prompt: '选择目标环境？',
            options: [
              { label: '仅本地', detail: '不推送远端', recommended: true },
              { label: '推送 GitHub' },
            ],
          }],
        });
        return { chatId: 'chat-home', text: '等待你的确认。', noReply: false, timedOut: false, needsYouItems: [{}] };
      },
      answerNeedsYouItem: async (num, text) => {
        answeredItems.push({ num, text });
        return { ok: true };
      },
    };

    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      needsYouSync: true,
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm10', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '发布吧' }) },
    });

    // Find the question card message sent to Feishu
    const qMsg = client.sent.find((m) => m.data.msg_type === 'interactive' && String(m.data.content).includes('选择目标环境'));
    assert.ok(qMsg, 'Expected interactive Needs you question card');
    const qCard = JSON.parse(qMsg.data.content);
    const btnCol = qCard.body.elements.find((el) => el.tag === 'column_set');
    const actionVal = btnCol.columns[0].elements[0].behaviors[0].value.action;
    assert.match(actionVal, /^answer:ny_42_/);

    // Simulate user clicking option 1 in Feishu
    await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_dm', open_message_id: qMsg.id },
      action: { value: { action: actionVal } },
    });

    assert.deepEqual(answeredItems, [{ num: 42, text: '仅本地' }]);
    assert.equal(client.patched.length, 1);
    const receiptCard = JSON.parse(client.patched[0].data.content);
    assert.match(receiptCard.header.title.content, /已回答/);
    // Answered-State receipt card MUST have zero clickable buttons
    assert.equal(receiptCard.body.elements.some((el) => el.tag === 'column_set' || el.tag === 'button'), false);
    assert.ok(JSON.stringify(receiptCard).includes('✅ 已选择：仅本地'));

    // Also verify standalone questionCard / answeredQuestionCard builders directly
    const directQ = JSON.parse(questionCard({ interactionId: 'x', question: 'Q?', options: [{ label: 'A' }] }));
    assert.equal(directQ.schema, '2.0');
    const directA = JSON.parse(answeredQuestionCard({ question: 'Q?', options: [{ label: 'A' }], chosen: 'A' }));
    assert.equal(directA.schema, '2.0');
  });

  test('routes to 小狐妹 (index 1) over 胖巴 (index 0) via per-bot default, global default, and stale-binding auto-migration', async () => {
    const bots = [
      { id: 'b-pangba', name: '胖巴', agent: 'codex', paused: false },
      { id: 'b-xiaohumei', name: '小狐妹', agent: 'antigravity', paused: false },
    ];
    const homeChats = {
      胖巴: { id: 'chat-pangba-home', title: 'Home', home: true },
      小狐妹: { id: 'chat-xiaohumei-home', title: 'Home', home: true },
    };

    const runScenario = async ({ defaultOrcaBot, globalDefaultOrcaBot, preSeededBinding }) => {
      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });
      const state = createMemorySessionStore();
      if (preSeededBinding) {
        await state.setBinding('p2p:ou_owner', preSeededBinding);
      }
      const askCalls = [];
      const harness = {
        listBots: async () => bots,
        getHomeChat: async (name) => homeChats[name],
        ask: async (chatId, prompt, opts) => {
          askCalls.push({ chatId, prompt, botName: opts.botName });
          return { chatId, text: `reply from ${opts.botName}`, noReply: false, timedOut: false, needsYouItems: [] };
        },
      };
      const bridge = new OrcaFeishuBridge({
        client,
        channel,
        harness,
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner']),
        defaultOrcaBot,
        globalDefaultOrcaBot,
        presentationMode: 'streaming_card',
      });

      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm-route-1',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hi' }),
        },
      });
      return { askCalls, binding: await state.getBinding('p2p:ou_owner') };
    };

    // Case 1: per-bot defaultOrcaBot = 小狐妹 routes to 小狐妹, never 胖巴
    const case1 = await runScenario({ defaultOrcaBot: '小狐妹', globalDefaultOrcaBot: '' });
    assert.deepEqual(case1.askCalls, [{ chatId: 'chat-xiaohumei-home', prompt: 'hi', botName: '小狐妹' }]);
    assert.equal(case1.binding.botName, '小狐妹');
    assert.equal(case1.binding.chatId, 'chat-xiaohumei-home');

    // Case 2: per-bot defaultOrcaBot = '' falls back to global Orca Settings defaultOrcaBot = 小狐妹
    const case2 = await runScenario({ defaultOrcaBot: '', globalDefaultOrcaBot: '小狐妹' });
    assert.deepEqual(case2.askCalls, [{ chatId: 'chat-xiaohumei-home', prompt: 'hi', botName: '小狐妹' }]);
    assert.equal(case2.binding.botName, '小狐妹');

    // Case 3: stale legacy binding to 胖巴 (without source: 'manual') auto-migrates to 小狐妹
    // and NEVER reuses 胖巴's chatId!
    const case3 = await runScenario({
      defaultOrcaBot: '小狐妹',
      globalDefaultOrcaBot: '',
      preSeededBinding: { botName: '胖巴', chatId: 'chat-pangba-home', title: 'Home', pendingNewChat: null },
    });
    assert.deepEqual(case3.askCalls, [{ chatId: 'chat-xiaohumei-home', prompt: 'hi', botName: '小狐妹' }]);
    assert.equal(case3.binding.botName, '小狐妹');
    assert.equal(case3.binding.chatId, 'chat-xiaohumei-home');
  });

  test('P0-2 & P0-3: failed Needs-you delivery keeps card interactive & retryable; 0-option card renders custom reply button', async () => {
    const emptyOptsCard = JSON.parse(questionCard({
      interactionId: 'ny_1_abcd',
      question: '请提供自定义备注',
      options: [],
    }));
    const serialized = JSON.stringify(emptyOptsCard);
    assert.ok(serialized.includes('answerCustom:ny_1_abcd:0'));
    assert.ok(serialized.includes('输入回复'));

    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    let attempt = 0;
    const harness = {
      listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
      getHomeChat: async () => ({ id: 'chat-home', title: 'Home', home: true }),
      ask: async (_chatId, _prompt, { onNeedsYou }) => {
        await onNeedsYou({
          itemNumber: 88,
          chatId: 'chat-home',
          botName: '小狐妹',
          title: '确认部署',
          questions: [{ prompt: '是否发布？', options: [{ label: '发布', recommended: true }] }],
        });
        return { chatId: 'chat-home', text: '', noReply: false, timedOut: false, needsYouItems: [{}] };
      },
      answerNeedsYouItem: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('temporary network failure');
        return { ok: true };
      },
    };

    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      needsYouSync: true,
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-ny-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '发布' }) },
    });

    // P2-3: rotated streaming card with no post-interaction text should NOT send a wrong-direction "下方" card
    assert.equal(client.cardUpdates.some((u) => u.data.content.includes('请在下方卡片中选择回复')), false);

    const qMsg = client.sent.find((m) => m.data.msg_type === 'interactive' && String(m.data.content).includes('是否发布'));
    const qCard = JSON.parse(qMsg.data.content);
    const actionVal = qCard.body.elements.find((el) => el.tag === 'column_set').columns[0].elements[0].behaviors[0].value.action;

    // First click fails delivery -> card MUST NOT be patched to Answered!
    await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_dm', open_message_id: qMsg.id },
      action: { value: { action: actionVal } },
    });
    assert.equal(client.patched.length, 0);
    assert.ok(client.sent.some((m) => String(m.data.content).includes('卡片仍保留可重试')));

    // Second click retries and succeeds -> card IS patched to Answered!
    await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_dm', open_message_id: qMsg.id },
      action: { value: { action: actionVal } },
    });
    assert.equal(client.patched.length, 1);
    assert.ok(client.patched[0].data.content.includes('已回答'));
  });

  test('P0-4: /new fires onChatResolved immediately so /steer works during first turn', async () => {
    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    const steered = [];
    let releaseAsk;

    const harness = {
      listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
      getHomeChat: async () => ({ id: 'chat-home', title: 'Home', home: true }),
      ask: async (_chatId, _prompt, { onChatResolved }) => {
        await onChatResolved('new-chat-777');
        await new Promise((r) => { releaseAsk = r; });
        return { chatId: 'new-chat-777', text: '完成', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [] };
      },
      steerActiveTurn: async (cid, text) => { steered.push({ cid, text }); },
    };

    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'post',
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-new-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/new First' }) },
    });

    const turnPromise = bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-new-2', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '开始执行' }) },
    });

    await new Promise((r) => setTimeout(r, 25));
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-steer-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/steer 快一点' }) },
    });
    assert.deepEqual(steered, [{ cid: 'new-chat-777', text: '快一点' }]);

    releaseAsk();
    await turnPromise;
  });

  test('P1-1, P1-4, P1-5, P1-12: group card click is never hijacked to p2p, #bindChat preserves manual source, pendingMenus clears on ordinary text, /mode persists', async () => {
    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    const persistedModes = [];

    // Pre-seed a p2p binding for the same operator!
    await state.setBinding('p2p:ou_owner', { botName: '胖巴', chatId: 'p2p-chat', source: 'manual' });
    await state.setBinding('group:oc_grp_1', { botName: '小狐妹', chatId: 'grp-chat-1', source: 'manual' });

    const harness = {
      listBots: async () => [
        { id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false },
        { id: 'b2', name: '胖巴', agent: 'codex', paused: false },
      ],
      listBotChats: async () => [
        { id: 'grp-chat-1', title: 'Home', home: true },
        { id: 'grp-chat-2', title: 'Feature', home: false },
      ],
      getHomeChat: async () => ({ id: 'grp-chat-1', title: 'Home', home: true }),
      ask: async (chatId, prompt) => ({ chatId, text: `echo:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [] }),
    };

    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner']),
      botOpenId: 'ou_bot_self',
      defaultOrcaBot: '小狐妹',
      groupResponseMode: 'all',
      groupReplyInThread: 'topic_only',
      presentationMode: 'post',
      onPresentationModeChange: async (m) => { persistedModes.push(m); },
    });

    // Open /menu in group chat
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-grp-menu', chat_id: 'oc_grp_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '/menu' }) },
    });
    const menuMsg = client.sent.find((m) => m.data.msg_type === 'interactive' && String(m.data.content).includes('Orca Bot 助手中心'));
    assert.ok(menuMsg);

    // Click chat_pick on the group menu card -> MUST update `group:oc_grp_1` and preserve `source: 'manual'`, NEVER touching `p2p:ou_owner`!
    await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_grp_1', open_message_id: menuMsg.id },
      action: { value: { action: 'chat_pick' }, option: 'grp-chat-2' },
    });
    const grpBinding = await state.getBinding('group:oc_grp_1');
    const p2pBinding = await state.getBinding('p2p:ou_owner');
    assert.equal(grpBinding.chatId, 'grp-chat-2');
    assert.equal(grpBinding.source, 'manual');
    assert.equal(p2pBinding.chatId, 'p2p-chat');

    // Clicking an unknown/expired card in an unknown chat tells the user menu expired instead of hijacking p2p
    await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_unknown_group', open_message_id: 'om_expired' },
      action: { value: { action: 'status' } },
    });
    assert.ok(client.sent.some((m) => String(m.data.content).includes('菜单已过期')));

    // P1-5: ordinary text clears pendingMenus so a subsequent "1" is NOT hijacked as a menu choice
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-ord-1', chat_id: 'oc_grp_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '普通消息' }) },
    });
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-ord-2', chat_id: 'oc_grp_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '1' }) },
    });
    assert.ok(
      client.sent.some((m) => {
        const c = String(m.data.content);
        return c.includes('echo:') && c.includes('[发言人: ou_owner]') && c.includes('\\n\\n1');
      }),
    );

    // P1-12: /mode & set_mode: persist via onPresentationModeChange
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-mode-1', chat_id: 'oc_grp_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '/mode step-push' }) },
    });
    await bridge.onCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_grp_1', open_message_id: menuMsg.id },
      action: { value: { action: 'set_mode:live_cot' } },
    });
    assert.deepEqual(persistedModes, ['step_push', 'live_cot']);
  });

  test('P1-2: drops sender_type=app and self botOpenId; botOpenId=null fails closed and @_all is ignored', async () => {
    assert.equal(isBotSender({ sender: { sender_type: 'app' } }), true);
    assert.equal(isBotSender({ sender: { sender_type: 'bot' } }), true);
    assert.equal(isBotSender({ sender: { sender_type: 'user' } }), false);

    // botOpenId=null MUST fail closed (false)
    assert.equal(isBotMentioned({
      message: { mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone' } }] },
    }, null), false);

    // @_all MUST NOT match
    assert.equal(isBotMentioned({
      message: { mentions: [{ key: '@_all', id: { open_id: 'all' } }] },
    }, 'ou_bot_self'), false);

    // Real mention matches
    assert.equal(isBotMentioned({
      message: { mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' } }] },
    }, 'ou_bot_self'), true);

    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness: { listBots: async () => [], getHomeChat: async () => null },
      state,
      status: { ready: true },
      allowedSenderOpenIds: new Set(['*']),
      botOpenId: 'ou_bot_self',
    });

    await bridge.accept({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_other_app' } },
      message: { message_id: 'm-app-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/status' }) },
    });
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_bot_self' } },
      message: { message_id: 'm-self-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/status' }) },
    });
    assert.equal(client.sent.length, 0);
  });

  test('P1-3 & P1-11: forwarded card always loads full body (including user_dsl), merge_forward expands, download error surfaces, topic group looks up thread_id and replies in thread', async () => {
    const client = createFakeFeishuClient();
    client.im.v1.chat = {
      get: async () => ({ code: 0, data: { chat_mode: 'topic' } }),
    };
    client.im.v1.message.get = async ({ path }) => {
      if (path.message_id === 'om_fwd_card') {
        return {
          code: 0,
          data: {
            items: [{
              message_id: 'om_fwd_card',
              chat_id: 'oc_topic_1',
              thread_id: 'omt_topic_99',
              msg_type: 'interactive',
              body: {
                content: JSON.stringify({
                  user_dsl: JSON.stringify({
                    header: { title: { tag: 'plain_text', content: '任务卡片' } },
                    body: { elements: [{ tag: 'markdown', content: '完整正文详情 XYZ' }] },
                  }),
                }),
              },
            }],
          },
        };
      }
      if (path.message_id === 'om_mf_1') {
        return {
          code: 0,
          data: {
            items: [
              { message_id: 'om_mf_1', chat_id: 'oc_dm', msg_type: 'merge_forward', sender: { id: 'ou_1' }, create_time: '1700000000' },
              { message_id: 'om_mf_child', upper_message_id: 'om_mf_1', chat_id: 'oc_dm', msg_type: 'text', sender: { id: 'ou_2' }, create_time: '1700000001', body: { content: JSON.stringify({ text: '合并转发子消息内容' }) } },
            ],
          },
        };
      }
      return { code: 230027, msg: 'no permission' };
    };
    client.im.v1.messageResource = {
      get: async () => {
        const err = new Error('forbidden');
        err.code = 99991672;
        throw err;
      },
    };

    const prompts = [];
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    const harness = {
      listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
      getHomeChat: async () => ({ id: 'chat-home', title: 'Home', home: true }),
      ask: async (chatId, prompt) => {
        prompts.push(prompt);
        return { chatId, text: '收到', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [] };
      },
    };

    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness,
      state,
      status: { ready: true, feishuLongConnectionState: 'connected' },
      allowedSenderOpenIds: new Set(['ou_owner']),
      botOpenId: 'ou_bot',
      defaultOrcaBot: '小狐妹',
      groupResponseMode: 'all',
      presentationMode: 'post',
    });

    // 1. Forwarded card in topic group (missing thread_id on event, header title already non-empty)
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_fwd_card',
        chat_id: 'oc_topic_1',
        chat_type: 'group',
        message_type: 'interactive',
        content: JSON.stringify({ title: '任务卡片' }),
      },
    });
    assert.ok(prompts[0].includes('完整正文详情 XYZ'));
    assert.ok(await state.getBinding('group:oc_topic_1:thread:omt_topic_99'));
    assert.ok(client.sent.some((m) => m.kind === 'reply' && m.data.reply_in_thread === true));

    // 2. merge_forward message expands into transcript
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_mf_1',
        chat_id: 'oc_dm',
        chat_type: 'p2p',
        message_type: 'merge_forward',
        content: '{}',
      },
    });
    assert.ok(prompts[1].includes('合并转发子消息内容'));

    // 3. Image download permission failure surfaces user-facing permission error (not "目前支持...")
    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_img_fail',
        chat_id: 'oc_dm',
        chat_type: 'p2p',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_123' }),
      },
    });
    assert.ok(client.sent.some((m) => String(m.data.content).includes('im:message:readonly')));
  });

  test('P1-6, P1-7, P2-1, P2-2: fenced clears chatId, channel-delivery-uncertain prevents duplicate resend, >5 tables & email masking work, post mode cleans heartbeat on error', async () => {
    // P2-2: email masking + >5 tables split in streaming content
    assert.equal(maskEmailsForFeishu('Contact alice@example.com for help'), 'Contact alice [at] example.com for help');
    assert.equal(isEmailAuditError({ response: { data: { msg: 'blocked EMAIL_ADDRESS policy' } } }), true);
    const sixTables = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n'.repeat(6);
    assert.equal(splitStreamContent(sixTables).length, 2);

    // P1-7: VerifiedFeishuChannel throws channel-delivery-uncertain when settings fails after answer written and recall fails
    const failClient = createFakeFeishuClient();
    failClient.cardkit.v1.card.settings = async () => { throw new Error('settings timeout'); };
    failClient.im.v1.message.delete = async () => ({ code: 99999, msg: 'cannot delete' });
    const uncertainChannel = new VerifiedFeishuChannel({ client: failClient, cardOperationTimeoutMs: 500 });
    await assert.rejects(
      () => uncertainChannel.stream('oc_1', {
        markdown: async (ctrl) => {
          await ctrl.setContent('Final Answer', { final: true });
        },
      }),
      (err) => err.code === 'channel-delivery-uncertain',
    );

    // P1-6: fenced wait status clears stale chatId and surfaces clear error
    const client = createFakeFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = createMemorySessionStore();
    await state.setBinding('p2p:ou_owner', { botName: '小狐妹', chatId: 'stale-chat', source: 'default' });
    const bridge = new OrcaFeishuBridge({
      client,
      channel,
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async () => ({
          chatId: 'stale-chat',
          text: '',
          noReply: false,
          timedOut: false,
          outcome: 'failure',
          waitStatus: 'fenced',
          waitMessage: 'replaced',
          needsYouItems: [],
        }),
      },
      state,
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'post',
    });

    await bridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-fenced-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello' }) },
    });
    assert.equal((await state.getBinding('p2p:ou_owner')).chatId, null);
    assert.ok(client.sent.some((m) => String(m.data.content).includes('fenced')));

    // P2-1: post mode recalls heartbeat card in finally even if ask() throws
    const errClient = createFakeFeishuClient();
    const errBridge = new OrcaFeishuBridge({
      client: errClient,
      channel: new VerifiedFeishuChannel({ client: errClient }),
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async () => { throw new Error('boom'); },
      },
      state: createMemorySessionStore(),
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'post',
    });
    await errBridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-err-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'fail me' }) },
    });
    assert.equal(errClient.deleted.length, 1);

    // P2-1: step_push seals >2 chunks (3 chunks) cleanly using liveMessageId
    const stepClient = createFakeFeishuClient();
    const bigTable = '| C1 | C2 |\n| --- | --- |\n| 1 | 2 |\n\n';
    const twelveTables = bigTable.repeat(12); // splits into 4 chunks (3 + 3 + 3 + 3 tables under FEISHU_CARD_TABLE_LIMIT=3)
    const stepBridge = new OrcaFeishuBridge({
      client: stepClient,
      channel: new VerifiedFeishuChannel({ client: stepClient }),
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async (chatId) => ({
          chatId,
          text: twelveTables,
          noReply: false,
          timedOut: false,
          outcome: 'success',
          waitStatus: 'done',
          needsYouItems: [],
        }),
      },
      state: createMemorySessionStore(),
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'step_push',
    });
    await stepBridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-step-3chunks', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '12 tables' }) },
    });
    // 1 initial heartbeat card (patched to chunk 1), chunk 2..4 sent -> total 4 cards!
    const interactiveSent = stepClient.sent.filter((m) => m.data.msg_type === 'interactive');
    assert.equal(interactiveSent.length, 4);

    // P2-5: cleanupInboundTmpDir prunes expired files
    const tmpRoot = await mkdtemp(join(tmpdir(), 'orca-feishu-clean-test-'));
    try {
      const botDir = join(tmpRoot, 'bot_1');
      const oldMsgDir = join(botDir, 'old_msg');
      const newMsgDir = join(botDir, 'new_msg');
      const { mkdir, stat } = await import('node:fs/promises');
      await mkdir(oldMsgDir, { recursive: true });
      await mkdir(newMsgDir, { recursive: true });
      await writeFile(join(oldMsgDir, 'a.txt'), 'old');
      await writeFile(join(newMsgDir, 'b.txt'), 'new');
      const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
      await utimes(oldMsgDir, oldTime, oldTime);

      await cleanupInboundTmpDir({ rootDir: tmpRoot, maxAgeMs: 24 * 3600 * 1000 });
      await assert.rejects(() => stat(oldMsgDir));
      assert.ok(await stat(newMsgDir));
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test('regression: unproven/shared replies deliver cleanly in streaming_card without error banners, while unresponsive unproven & refused surface accurate errors', async () => {
    // 1. End-to-end OrcaBotHarnessClient + OrcaFeishuBridge: `agent wait` returns `unproven`
    //    immediately during Antigravity cold-start, then transitions idle -> working -> done + reply.
    let readCall = 0;
    const realHarness = new OrcaBotHarnessClient({
      unprovenGraceMs: 500,
      execRunner: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { exitCode: 0, json: { ok: true, result: { bot: '小狐妹', chats: [{ id: 'chat-home-01', title: 'Home', home: true, closed: false }] } } };
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          readCall += 1;
          if (readCall <= 2) {
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'chat-home-01',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'done',
                  entries: [{ kind: 'message', role: 'assistant', text: '旧消息' }],
                },
              },
            };
          }
          if (readCall === 3) {
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'chat-home-01',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'working',
                  entries: [
                    { kind: 'message', role: 'assistant', text: '旧消息' },
                    { kind: 'message', role: 'user', text: 'hi' },
                  ],
                },
              },
            };
          }
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                orcaSessionId: 'chat-home-01',
                kind: 'chat',
                agent: 'antigravity',
                state: 'done',
                entries: [
                  { kind: 'message', role: 'assistant', text: '旧消息' },
                  { kind: 'message', role: 'user', text: 'hi' },
                  { kind: 'message', role: 'assistant', text: '早安！在的，有什么需要我帮忙的？' },
                ],
              },
            },
          };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { id: 'rpc-1', ok: true, result: { requestId: 'req-hi' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { exitCode: 1, json: { id: 'rpc-2', ok: true, result: { requestId: 'req-hi', status: 'unproven', reason: 'receipt_unavailable' } } };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const streamClient = createFakeFeishuClient();
    const streamBridge = new OrcaFeishuBridge({
      client: streamClient,
      channel: new VerifiedFeishuChannel({ client: streamClient }),
      harness: realHarness,
      state: createMemorySessionStore(),
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      needsYouSync: false,
      cardRefreshIntervalMs: 15,
    });
    const origAsk = realHarness.ask.bind(realHarness);
    realHarness.ask = (cid, prompt, opts) => origAsk(cid, prompt, { ...opts, pollIntervalMs: 15 });

    await streamBridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-hi-unproven', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
    });

    const finalUpdate = streamClient.cardUpdates.at(-1)?.data?.content ?? '';
    assert.equal(finalUpdate, '早安！在的，有什么需要我帮忙的？');
    assert.ok(!finalUpdate.includes('unproven'));
    assert.ok(!finalUpdate.includes('无法确认'));
    assert.ok(!finalUpdate.includes('⚠️'));

    // 2. `shared` waitStatus with real reply delivers cleanly without warning banner
    const sharedClient = createFakeFeishuClient();
    const sharedBridge = new OrcaFeishuBridge({
      client: sharedClient,
      channel: new VerifiedFeishuChannel({ client: sharedClient }),
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async (chatId) => ({
          chatId,
          text: '合并处理后的正常回复',
          noReply: false,
          timedOut: false,
          outcome: 'success',
          waitStatus: 'shared',
          waitMessage: null,
          needsYouItems: [],
        }),
      },
      state: createMemorySessionStore(),
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
    });
    await sharedBridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-shared-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '补充' }) },
    });
    const sharedContent = sharedClient.cardUpdates.at(-1)?.data?.content ?? '';
    assert.equal(sharedContent, '合并处理后的正常回复');
    assert.ok(!sharedContent.includes('⚠️'));

    // 3. Genuinely unresponsive `unproven` (outcome: failure, text: '') surfaces clear fallback
    const deadClient = createFakeFeishuClient();
    const deadBridge = new OrcaFeishuBridge({
      client: deadClient,
      channel: new VerifiedFeishuChannel({ client: deadClient }),
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async (chatId) => ({
          chatId,
          text: '',
          noReply: false,
          timedOut: false,
          outcome: 'failure',
          waitStatus: 'unproven',
          waitMessage: 'receipt_unavailable',
          needsYouItems: [],
        }),
      },
      state: createMemorySessionStore(),
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
    });
    await deadBridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-dead-unproven', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'ping' }) },
    });
    const deadContent = deadClient.cardUpdates.at(-1)?.data?.content ?? '';
    assert.match(deadContent, /暂未收到/);
    assert.match(deadContent, /unproven/);

    // 4. `refused` fails fast with accurate Chinese refused error
    const refusedClient = createFakeFeishuClient();
    const refusedBridge = new OrcaFeishuBridge({
      client: refusedClient,
      channel: new VerifiedFeishuChannel({ client: refusedClient }),
      harness: {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async (chatId) => ({
          chatId,
          text: '',
          noReply: false,
          timedOut: false,
          outcome: 'failure',
          waitStatus: 'refused',
          waitMessage: 'bot paused',
          needsYouItems: [],
        }),
      },
      state: createMemorySessionStore(),
      status: { ready: true },
      allowedSenderOpenIds: new Set(['ou_owner']),
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
    });
    await refusedBridge.accept({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'm-refused-1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
    });
    const refusedContent = refusedClient.cardUpdates.at(-1)?.data?.content ?? '';
    assert.match(refusedContent, /拒绝接收/);
    assert.match(refusedContent, /bot paused/);
  });
});
