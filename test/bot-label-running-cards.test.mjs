import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { OrcaFeishuBridge } from '../src/feishu/bridge.mjs';
import {
  FEISHU_CARD_MAX_BYTES,
  formatConnectingThinkingText,
  formatOrcaBotLabel,
  orcaHelpText,
  splitStepStreamCardBlocks,
  stepStreamCard,
  thinkingHeartbeatCard,
} from '../src/feishu/feishu-cards.mjs';
import { VerifiedFeishuChannel } from '../src/feishu/feishu-channel.mjs';
import { OrcaStorageSessionStore } from '../src/worker/persistence.mjs';
import { assertStrictOrcaStorageSet } from './helpers/strict-orca-storage.mjs';

function createStrictMockOrca(initialStorage = {}) {
  const storageMap = new Map(Object.entries(initialStorage).map(([k, v]) => [k, structuredClone(v)]));
  return {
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

function createRecordingFeishuClient() {
  const createdCards = [];
  const sentMessages = [];
  const patchedMessages = [];
  const cotRequests = [];
  let seq = 0;

  return {
    createdCards,
    sentMessages,
    patchedMessages,
    cotRequests,
    async request(opts) {
      cotRequests.push(opts);
      if (opts.method === 'POST' && String(opts.url).includes('/message_cot')) {
        return { code: 0, data: { cot_id: `cot_${++seq}`, message_id: `om_cot_${seq}` } };
      }
      return { code: 0, data: {} };
    },
    cardkit: {
      v1: {
        card: {
          async create({ data }) {
            const parsed = JSON.parse(data.data);
            createdCards.push({ raw: data.data, parsed });
            return { code: 0, data: { card_id: `card_${++seq}` } };
          },
          async settings() {
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          async content() {
            return { code: 0, data: {} };
          },
          async delete() {
            return { code: 0, data: {} };
          },
        },
      },
    },
    im: {
      v1: {
        message: {
          async reply({ path, data }) {
            sentMessages.push({ mode: 'reply', replyTo: path?.message_id, msgType: data.msg_type, content: data.content });
            return { code: 0, data: { message_id: `om_msg_${++seq}` } };
          },
          async create({ params, data }) {
            sentMessages.push({ mode: 'create', receiveId: params?.receive_id, msgType: data.msg_type, content: data.content });
            return { code: 0, data: { message_id: `om_msg_${++seq}` } };
          },
          async patch({ path, data }) {
            patchedMessages.push({ messageId: path?.message_id, content: data.content });
            return { code: 0, data: {} };
          },
          async delete() {
            return { code: 0, data: {} };
          },
        },
        messageReaction: {
          async create() {
            return { code: 0, data: { reaction_id: `react_${++seq}` } };
          },
          async delete() {
            return { code: 0, data: {} };
          },
        },
      },
    },
  };
}

function makeTextEvent(messageId, text, openId = 'ou_owner_1') {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: {
      message_id: messageId,
      chat_id: 'oc_p2p_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

describe('Item 10: Show actual Orca Bot name & chat title on running Feishu cards', () => {
  test('formatOrcaBotLabel and formatConnectingThinkingText format all combinations, fallbacks, truncation, and sanitization', () => {
    assert.equal(formatOrcaBotLabel('小狐妹', 'Home'), 'Orca 小狐妹(Home)');
    assert.equal(formatConnectingThinkingText('小狐妹', 'Home'), '已连接 Orca 小狐妹(Home)，正在思考…');

    assert.equal(formatOrcaBotLabel('胖巴', 'PR 审查'), 'Orca 胖巴(PR 审查)');
    assert.equal(formatConnectingThinkingText('胖巴', 'PR 审查'), '已连接 Orca 胖巴(PR 审查)，正在思考…');

    // Missing chatTitle
    assert.equal(formatOrcaBotLabel('小狐妹', ''), 'Orca 小狐妹');
    assert.equal(formatConnectingThinkingText('小狐妹', ''), '已连接 Orca 小狐妹，正在思考…');

    // Missing botName
    assert.equal(formatOrcaBotLabel('', 'Home'), 'Orca Bot(Home)');
    assert.equal(formatConnectingThinkingText('', 'Home'), '已连接 Orca Bot(Home)，正在思考…');

    // Both missing / whitespace / undefined
    assert.equal(formatOrcaBotLabel('', ''), 'Orca Bot');
    assert.equal(formatOrcaBotLabel(undefined, undefined), 'Orca Bot');
    assert.equal(formatConnectingThinkingText('   ', '\n\t\r'), '已连接 Orca Bot，正在思考…');

    // Newlines & control chars sanitized into single-line text
    assert.equal(
      formatOrcaBotLabel('小狐妹\n\r\t\x00助手', '第一行\n第二行\r\n\x07标题'),
      'Orca 小狐妹 助手(第一行 第二行 标题)',
    );

    // Long chatTitle truncated cleanly at 30 Unicode code points without splitting emoji surrogate pairs
    const longTitle = '🚀'.repeat(35);
    const labelWithEmoji = formatOrcaBotLabel('小狐妹', longTitle);
    assert.equal(labelWithEmoji, `Orca 小狐妹(${'🚀'.repeat(29)}…)`);
    assert.equal(Buffer.isUtf8 ? Buffer.isUtf8(Buffer.from(labelWithEmoji)) : true, true);

    const longCjkTitle = '这是一个非常非常非常非常非常非常非常长的飞书会话标题超过三十个字符';
    const labelWithLongCjk = formatOrcaBotLabel('小狐妹', longCjkTitle);
    assert.ok(labelWithLongCjk.startsWith('Orca 小狐妹(') && labelWithLongCjk.endsWith('…)'));
    const extractedTitle = labelWithLongCjk.slice('Orca 小狐妹('.length, -1);
    assert.equal([...extractedTitle].length, 30);

    // Special characters (emoji, Markdown punctuation, $ / $& / $$) never corrupt output
    const trickyBot = '🦊Bot*_[1]$&$$';
    const trickyTitle = 'PR #42 `$1`';
    assert.equal(
      formatConnectingThinkingText(trickyBot, trickyTitle),
      `已连接 Orca ${trickyBot}(${trickyTitle})，正在思考…`,
    );
  });

  test('thinkingHeartbeatCard and stepStreamCard render bot name + chat title and stay within 24KB Card 2.0 JSON budget', () => {
    const hbXiao = JSON.parse(thinkingHeartbeatCard({ botName: '小狐妹', chatTitle: 'Home', stopAction: 'stop_turn:t1' }));
    assert.equal(hbXiao.header.title.content, '⏳ 已连接 Orca 小狐妹(Home)，正在思考…');

    const hbPang = JSON.parse(thinkingHeartbeatCard({ botName: '胖巴', chatTitle: 'PR 审查' }));
    assert.equal(hbPang.header.title.content, '⏳ 已连接 Orca 胖巴(PR 审查)，正在思考…');

    const hbFallback = JSON.parse(thinkingHeartbeatCard({}));
    assert.equal(hbFallback.header.title.content, '⏳ 已连接 Orca Bot，正在思考…');

    const stepXiao = JSON.parse(stepStreamCard([{ kind: 'message', text: '进度' }], { botName: '小狐妹', chatTitle: 'Home' }));
    assert.equal(stepXiao.header.title.content, '⚙️ Orca 小狐妹(Home) 任务过程');

    const stepFallback = JSON.parse(stepStreamCard([{ kind: 'message', text: '进度' }], {}));
    assert.equal(stepFallback.header.title.content, '⚙️ 任务过程');

    // Huge hostile botName + chatTitle still produces valid JSON well under FEISHU_CARD_MAX_BYTES
    const hostileBot = '🦊$&$1*_`~'.repeat(100);
    const hostileTitle = '换行\n标题$&\x00'.repeat(100);
    const hugeHbJson = thinkingHeartbeatCard({ botName: hostileBot, chatTitle: hostileTitle });
    const hugeStepJson = stepStreamCard([{ kind: 'message', text: 'ok' }], { botName: hostileBot, chatTitle: hostileTitle });
    assert.ok(Buffer.byteLength(hugeHbJson, 'utf8') <= FEISHU_CARD_MAX_BYTES);
    assert.ok(Buffer.byteLength(hugeStepJson, 'utf8') <= FEISHU_CARD_MAX_BYTES);
    assert.doesNotThrow(() => JSON.parse(hugeHbJson));
    assert.doesNotThrow(() => JSON.parse(hugeStepJson));
    assert.equal(JSON.parse(hugeHbJson).header.title.content.includes('\n'), false);
  });

  test('streaming_card mode shows 已连接 Orca 小狐妹(Home)，正在思考… and custom chat title 胖巴(PR 审查)', async () => {
    const botId = 'bot_label_stream';
    const orca = createStrictMockOrca({
      [`feishu.sessions.${botId}.v1`]: {
        bindings: {
          'p2p:ou_owner_1': {
            botName: '小狐妹',
            chatId: 'chat-xiao-home',
            title: 'Home',
            isHomeChat: true,
            pendingNewChat: null,
            source: 'default',
            revision: 1,
          },
          'p2p:ou_owner_2': {
            botName: '胖巴',
            chatId: 'chat-pang-pr',
            title: 'PR 审查',
            isHomeChat: false,
            pendingNewChat: null,
            source: 'manual',
            revision: 1,
          },
        },
        targets: {},
        cardContexts: {},
        lastTarget: null,
      },
    });
    const client = createRecordingFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = new OrcaStorageSessionStore(orca, botId);

    const bridge = new OrcaFeishuBridge({
      botId,
      client,
      channel,
      harness: {
        async ask(chatId) {
          return { chatId, text: '完成', finalSnapshotEntries: [] };
        },
      },
      state,
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      allowedSenderOpenIds: ['ou_owner_1', 'ou_owner_2'],
      inboundDebounceMs: 0,
      watcherIntervalMs: 0,
    });

    await bridge.accept(makeTextEvent('om_s1', '你好', 'ou_owner_1'));
    await bridge.accept(makeTextEvent('om_s2', '请看 PR', 'ou_owner_2'));

    assert.equal(client.createdCards.length, 2);
    assert.equal(
      client.createdCards[0].parsed.body.elements[0].content,
      '已连接 Orca 小狐妹(Home)，正在思考…',
    );
    assert.equal(
      client.createdCards[0].parsed.config.summary.content,
      '已连接 Orca 小狐妹(Home)，正在思考…',
    );
    assert.equal(
      client.createdCards[1].parsed.body.elements[0].content,
      '已连接 Orca 胖巴(PR 审查)，正在思考…',
    );
    assert.equal(
      client.createdCards[1].parsed.config.summary.content,
      '已连接 Orca 胖巴(PR 审查)，正在思考…',
    );

    bridge.dispose();
  });

  test('/new uses explicit pendingNewChat.title when given, and falls back to 新会话 when omitted', async () => {
    const botId = 'bot_label_new';
    const orca = createStrictMockOrca();
    const client = createRecordingFeishuClient();
    const channel = new VerifiedFeishuChannel({ client });
    const state = new OrcaStorageSessionStore(orca, botId);

    const bridge = new OrcaFeishuBridge({
      botId,
      client,
      channel,
      harness: {
        async ask(_chatId, _prompt, opts) {
          await opts.onChatResolved?.('chat-new-resolved');
          return { chatId: 'chat-new-resolved', text: '新会话已创建', finalSnapshotEntries: [] };
        },
      },
      state,
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      allowedSenderOpenIds: ['ou_owner_1'],
      inboundDebounceMs: 0,
      watcherIntervalMs: 0,
    });

    // 1. `/new 架构讨论` -> uses explicit title `架构讨论`
    await bridge.accept(makeTextEvent('om_n1_cmd', '/new 架构讨论'));
    await bridge.accept(makeTextEvent('om_n1_msg', '聊聊设计'));
    assert.equal(client.createdCards.length, 1);
    assert.equal(
      client.createdCards[0].parsed.body.elements[0].content,
      '已连接 Orca 小狐妹(架构讨论)，正在思考…',
    );

    // 2. `/new` without args -> falls back to `新会话`
    await bridge.accept(makeTextEvent('om_n2_cmd', '/new'));
    await bridge.accept(makeTextEvent('om_n2_msg', '开始新话题'));
    assert.equal(client.createdCards.length, 2);
    assert.equal(
      client.createdCards[1].parsed.body.elements[0].content,
      '已连接 Orca 小狐妹(新会话)，正在思考…',
    );

    bridge.dispose();
  });

  test('step_push, live_cot, and post modes all display actual Orca Bot name & chat title while /help preserves product branding', async () => {
    const runMode = async (mode, botName, title) => {
      const botId = `bot_label_${mode}`;
      const orca = createStrictMockOrca({
        [`feishu.sessions.${botId}.v1`]: {
          bindings: {
            'p2p:ou_owner_1': {
              botName,
              chatId: `chat-${mode}`,
              title,
              isHomeChat: title === 'Home',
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
      const client = createRecordingFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });
      const state = new OrcaStorageSessionStore(orca, botId);

      const bridge = new OrcaFeishuBridge({
        botId,
        client,
        channel,
        harness: {
          async ask(chatId, _prompt, opts) {
            await opts.onProgress?.({ type: 'tool', callId: 't1', name: 'search', state: 'running' });
            return { chatId, text: '执行完毕', finalSnapshotEntries: [] };
          },
        },
        state,
        defaultOrcaBot: botName,
        presentationMode: mode,
        allowedSenderOpenIds: ['ou_owner_1'],
        inboundDebounceMs: 0,
        watcherIntervalMs: 0,
      });

      await bridge.accept(makeTextEvent(`om_${mode}_1`, '测试进度展示'));
      bridge.dispose();
      return client;
    };

    // step_push
    const stepClient = await runMode('step_push', '小狐妹', 'Home');
    const stepSentCards = stepClient.sentMessages
      .filter((m) => m.msgType === 'interactive')
      .map((m) => JSON.parse(m.content));
    assert.equal(stepSentCards[0].header.title.content, '⏳ 已连接 Orca 小狐妹(Home)，正在思考…');
    const stepPatchedCards = stepClient.patchedMessages.map((m) => JSON.parse(m.content));
    assert.ok(stepPatchedCards.some((c) => c.header?.title?.content === '⚙️ Orca 小狐妹(Home) 任务过程'));

    // live_cot
    const cotClient = await runMode('live_cot', '胖巴', 'PR 审查');
    const cotWrites = cotClient.cotRequests.filter((r) => r.method === 'PUT');
    const allCotEvents = cotWrites.flatMap((r) => r.data.events || []);
    assert.ok(
      allCotEvents.some(
        (ev) => ev.event_type === 'TEXT_MESSAGE_CONTENT'
          && JSON.parse(ev.content).delta === '已连接 Orca 胖巴(PR 审查)，正在思考…',
      ),
      'Live CoT must emit initial connecting banner with actual botName and chatTitle',
    );

    // post
    const postClient = await runMode('post', '小狐妹', 'Home');
    const postSentCards = postClient.sentMessages
      .filter((m) => m.msgType === 'interactive')
      .map((m) => JSON.parse(m.content));
    assert.equal(postSentCards[0].header.title.content, '⏳ 已连接 Orca 小狐妹(Home)，正在思考…');

    // Plugin-level branding remains intact
    assert.ok(orcaHelpText().includes('Orca Bot 飞书连接器'));
  });

  test('W1: splitStepStreamCardBlocks + stepStreamCard stays <= 24,000 UTF-8 bytes with botLabel headers across running, completed, and sealed (23.5KB & 25KB)', async () => {
    const cases = [
      { name: 'normal Orca 小狐妹(Home)', botName: '小狐妹', chatTitle: 'Home' },
      { name: 'max-length 4-byte emoji (40cp botName + 30cp chatTitle)', botName: '🚀'.repeat(40), chatTitle: '🔥'.repeat(30) },
    ];
    const bodies = [
      { label: '23.5KB boundary body', text: 'A'.repeat(23_500) },
      { label: '25KB multi-chunk body', text: 'A'.repeat(25_000) },
    ];
    const stopAction = 'stop_turn:turn_12345678';

    for (const c of cases) {
      const botLabel = formatOrcaBotLabel(c.botName, c.chatTitle);
      const title = `⚙️ ${botLabel} 任务过程`;

      for (const body of bodies) {
        // Test object { title }, raw string title, and { botName, chatTitle }
        for (const splitOpts of [{ title }, title, { botName: c.botName, chatTitle: c.chatTitle }]) {
          const chunks = splitStepStreamCardBlocks(
            [{ kind: 'message', text: body.text }],
            undefined,
            undefined,
            undefined,
            splitOpts,
          );
          assert.ok(chunks.length >= 1, `${c.name} / ${body.label}: must produce at least 1 chunk`);

          for (const chunk of chunks) {
            for (const status of ['running', 'completed', 'sealed']) {
              const cardJson = stepStreamCard(chunk, {
                status,
                title,
                stopAction: status === 'running' ? stopAction : null,
              });
              const byteLen = Buffer.byteLength(cardJson, 'utf8');
              assert.ok(
                byteLen <= FEISHU_CARD_MAX_BYTES,
                `${c.name} / ${body.label} / ${status}: ${byteLen} bytes > ${FEISHU_CARD_MAX_BYTES}`,
              );
              const parsed = JSON.parse(cardJson);
              assert.equal(parsed.header.title.content, title);
            }
          }
        }
      }

      // E2E OrcaFeishuBridge step_push check for both 23.5KB and 25KB payloads
      for (const body of bodies) {
        const botId = `bot_w1_${c.botName === '小狐妹' ? 'normal' : 'emoji'}_${body.text.length}`;
        const orca = createStrictMockOrca({
          [`feishu.sessions.${botId}.v1`]: {
            bindings: {
              'p2p:ou_owner_1': {
                botName: c.botName,
                chatId: `chat-w1-${body.text.length}`,
                title: c.chatTitle,
                isHomeChat: c.chatTitle === 'Home',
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
        const client = createRecordingFeishuClient();
        const channel = new VerifiedFeishuChannel({ client });
        const state = new OrcaStorageSessionStore(orca, botId);

        const bridge = new OrcaFeishuBridge({
          botId,
          client,
          channel,
          harness: {
            async ask(chatId, _prompt, opts) {
              await opts.onProgress?.({ type: 'assistant-message', text: body.text });
              return { chatId, text: body.text, finalSnapshotEntries: [] };
            },
          },
          state,
          defaultOrcaBot: c.botName,
          presentationMode: 'step_push',
          allowedSenderOpenIds: ['ou_owner_1'],
          inboundDebounceMs: 0,
          watcherIntervalMs: 0,
        });

        await bridge.accept(makeTextEvent(`om_w1_${body.text.length}`, '生成长输出'));
        bridge.dispose();

        const allCardPayloads = [
          ...client.sentMessages.filter((m) => m.msgType === 'interactive').map((m) => m.content),
          ...client.patchedMessages.map((m) => m.content),
        ];
        assert.ok(allCardPayloads.length >= 2, `${c.name} / ${body.label}: expected step_push card updates`);
        for (const payload of allCardPayloads) {
          const byteLen = Buffer.byteLength(payload, 'utf8');
          assert.ok(
            byteLen <= FEISHU_CARD_MAX_BYTES,
            `E2E step_push ${c.name} / ${body.label}: card payload ${byteLen} bytes > ${FEISHU_CARD_MAX_BYTES}`,
          );
          assert.doesNotThrow(() => JSON.parse(payload));
        }
      }
    }
  });

  test('W2: live_cot emits RUN_ERROR on non-stop ask() failure and finishes stopped turns cleanly without double-finishing', async () => {
    // 1. Non-stop ask() failure must close the eagerly opened CoT card with RUN_ERROR
    {
      const botId = 'bot_w2_cot_err';
      const orca = createStrictMockOrca({
        [`feishu.sessions.${botId}.v1`]: {
          bindings: {
            'p2p:ou_owner_1': {
              botName: '小狐妹',
              chatId: 'chat-cot-err',
              title: 'Home',
              isHomeChat: true,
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
      const client = createRecordingFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });
      const state = new OrcaStorageSessionStore(orca, botId);

      const bridge = new OrcaFeishuBridge({
        botId,
        client,
        channel,
        harness: {
          async ask() {
            throw new Error('Orca CLI crashed');
          },
        },
        state,
        defaultOrcaBot: '小狐妹',
        presentationMode: 'live_cot',
        allowedSenderOpenIds: ['ou_owner_1'],
        inboundDebounceMs: 0,
        watcherIntervalMs: 0,
      });

      await bridge.accept(makeTextEvent('om_w2_err_1', '触发失败'));
      bridge.dispose();

      const cotCreates = client.cotRequests.filter((r) => r.method === 'POST');
      assert.equal(cotCreates.length, 1, 'CoT card should be eagerly opened before ask()');

      const cotEvents = client.cotRequests
        .filter((r) => r.method === 'PUT')
        .flatMap((r) => r.data.events || []);
      const runStarted = cotEvents.filter((ev) => ev.event_type === 'RUN_STARTED');
      const runErrors = cotEvents.filter((ev) => ev.event_type === 'RUN_ERROR');
      const runFinished = cotEvents.filter((ev) => ev.event_type === 'RUN_FINISHED');

      assert.equal(runStarted.length, 1);
      assert.equal(runErrors.length, 1, 'Non-stop ask() failure must emit exactly one RUN_ERROR event');
      assert.equal(runFinished.length, 0);
      assert.match(JSON.parse(runErrors[0].content).message, /Orca CLI crashed/);

      // Error notice is still delivered to Feishu chat
      assert.ok(
        client.sentMessages.some((m) => m.msgType === 'text' && m.content.includes('Orca CLI crashed')),
        'Error reply should still surface to the user',
      );
    }

    // 2. User-stopped turn in live_cot mode (ask rejects on abort) finishes cleanly once without double-finishing
    {
      const botId = 'bot_w2_cot_stop';
      const orca = createStrictMockOrca({
        [`feishu.sessions.${botId}.v1`]: {
          bindings: {
            'p2p:ou_owner_1': {
              botName: '胖巴',
              chatId: 'chat-cot-stop',
              title: 'PR 审查',
              isHomeChat: false,
              pendingNewChat: null,
              source: 'manual',
              revision: 1,
            },
          },
          targets: {},
          cardContexts: {},
          lastTarget: null,
        },
      });
      const client = createRecordingFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });
      const state = new OrcaStorageSessionStore(orca, botId);

      let notifyAskStarted;
      const askStarted = new Promise((resolve) => { notifyAskStarted = resolve; });

      const bridge = new OrcaFeishuBridge({
        botId,
        client,
        channel,
        harness: {
          async ask(_chatId, _prompt, opts) {
            notifyAskStarted();
            await new Promise((_resolve, reject) => {
              if (opts.signal?.aborted) {
                reject(opts.signal.reason || new Error('aborted'));
                return;
              }
              opts.signal?.addEventListener('abort', () => {
                reject(opts.signal.reason || new Error('aborted'));
              }, { once: true });
            });
          },
        },
        state,
        defaultOrcaBot: '胖巴',
        presentationMode: 'live_cot',
        allowedSenderOpenIds: ['ou_owner_1'],
        inboundDebounceMs: 0,
        watcherIntervalMs: 0,
      });

      const turnPromise = bridge.accept(makeTextEvent('om_w2_stop_1', '运行耗时任务'));
      await askStarted;
      await bridge.accept(makeTextEvent('om_w2_stop_cmd', '/stop'));
      await turnPromise;
      bridge.dispose();

      const cotEvents = client.cotRequests
        .filter((r) => r.method === 'PUT')
        .flatMap((r) => r.data.events || []);
      const terminalEvents = cotEvents.filter(
        (ev) => ev.event_type === 'RUN_ERROR' || ev.event_type === 'RUN_FINISHED',
      );
      assert.equal(terminalEvents.length, 1, 'Stopped live_cot turn must emit exactly one terminal event (no double-finish)');
      assert.equal(terminalEvents[0].event_type, 'RUN_ERROR');
      assert.equal(JSON.parse(terminalEvents[0].content).message, 'Turn ended: stopped');

      const stopNotices = client.sentMessages.filter(
        (m) => m.msgType === 'text' && m.content.includes('已停止在飞书等待 Orca 胖巴(PR 审查) 的当前回合'),
      );
      assert.equal(stopNotices.length, 1, 'Stopped turn should send exactly one stop notice');
    }

    // 3. User-stopped turn where ask() resolves after abort also finishes cleanly once without double-finishing
    {
      const botId = 'bot_w2_cot_stop_resolve';
      const orca = createStrictMockOrca({
        [`feishu.sessions.${botId}.v1`]: {
          bindings: {
            'p2p:ou_owner_1': {
              botName: '胖巴',
              chatId: 'chat-cot-stop-resolve',
              title: 'PR 审查',
              isHomeChat: false,
              pendingNewChat: null,
              source: 'manual',
              revision: 1,
            },
          },
          targets: {},
          cardContexts: {},
          lastTarget: null,
        },
      });
      const client = createRecordingFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });
      const state = new OrcaStorageSessionStore(orca, botId);

      let notifyAskStarted;
      const askStarted = new Promise((resolve) => { notifyAskStarted = resolve; });

      const bridge = new OrcaFeishuBridge({
        botId,
        client,
        channel,
        harness: {
          async ask(chatId, _prompt, opts) {
            notifyAskStarted();
            await new Promise((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return { chatId, text: 'late reply after stop', finalSnapshotEntries: [] };
          },
        },
        state,
        defaultOrcaBot: '胖巴',
        presentationMode: 'live_cot',
        allowedSenderOpenIds: ['ou_owner_1'],
        inboundDebounceMs: 0,
        watcherIntervalMs: 0,
      });

      const turnPromise = bridge.accept(makeTextEvent('om_w2_stop_res_1', '运行耗时任务2'));
      await askStarted;
      await bridge.accept(makeTextEvent('om_w2_stop_res_cmd', '/stop'));
      await turnPromise;
      bridge.dispose();

      const cotEvents = client.cotRequests
        .filter((r) => r.method === 'PUT')
        .flatMap((r) => r.data.events || []);
      const terminalEvents = cotEvents.filter(
        (ev) => ev.event_type === 'RUN_ERROR' || ev.event_type === 'RUN_FINISHED',
      );
      assert.equal(terminalEvents.length, 1, 'Stopped live_cot turn (resolved ask) must emit exactly one terminal event');
      assert.equal(terminalEvents[0].event_type, 'RUN_ERROR');
      assert.equal(JSON.parse(terminalEvents[0].content).message, 'Turn ended: stopped');

      const stopNotices = client.sentMessages.filter(
        (m) => m.msgType === 'text' && m.content.includes('已停止在飞书等待 Orca 胖巴(PR 审查) 的当前回合'),
      );
      assert.equal(stopNotices.length, 1, 'Stopped turn (resolved ask) should send exactly one stop notice');
    }
  });
});
