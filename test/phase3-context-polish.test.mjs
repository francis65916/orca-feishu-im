import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  redactSecrets,
  registerKnownSecret,
  unregisterKnownSecret,
  formatRedactedLogArgs,
  createLarkSdkLogger,
} from '../src/shared/redaction.mjs';
import {
  postContent,
  withoutMentions,
  extractInboundMessage,
  conversationKey,
  ChatModeCache,
  UserNameCache,
  sanitizeMarkdownURLs,
  formatFeishuCardMarkdown,
  extractOutboundMediaDirectives,
} from '../src/feishu/message-utils.mjs';
import {
  extractFeishuMergeForwardAttachments,
  formatFeishuMergeForward,
} from '../src/feishu/merge-forward.mjs';
import {
  stepStreamCard,
  splitStepStreamCardBlocks,
  thinkingHeartbeatCard,
  formatPresentationModeLabel,
  orcaHelpText,
  FEISHU_CARD_MAX_BYTES,
} from '../src/feishu/feishu-cards.mjs';
import { FeishuLiveCot } from '../src/feishu/live-cot.mjs';
import { VerifiedFeishuChannel } from '../src/feishu/feishu-channel.mjs';
import { OrcaFeishuBridge, writeStreamBounded } from '../src/feishu/bridge.mjs';
import { FeishuRuntime, extractEventAppId } from '../src/feishu/feishu-runtime.mjs';
import { MultiBotOrcaFeishuController, REQUIRED_TENANT_SCOPES } from '../src/feishu/multi-bot-controller.mjs';
import { CallbackRepairManager, FEISHU_CHAT_READ_SCOPE } from '../src/feishu/repair-manager.mjs';
import { OrcaStorageSessionStore, OrcaStorageConfigStore } from '../src/worker/persistence.mjs';
import { assertStrictOrcaStorageSet } from './helpers/strict-orca-storage.mjs';
import {
  OrcaBotHarnessClient,
  OrcaCliError,
  matchesSentPrompt,
  extractReasoningText,
  extractToolEvents,
  resolveOrcaCliCandidates,
  resolveDefaultOrcaBin,
} from '../src/orca/bot-harness-client.mjs';

function createFakeOrcaHost() {
  const storage = new Map();
  const secrets = new Map();
  return {
    storage: {
      get: async (k) => (storage.has(k) ? structuredClone(storage.get(k)) : null),
      set: async (k, v) => {
        assertStrictOrcaStorageSet(k, v);
        storage.set(k, structuredClone(v));
      },
      delete: async (k) => { storage.delete(k); },
    },
    secrets: {
      protection: async () => ({ available: true, backend: 'keychain' }),
      get: async (k) => (secrets.has(k) ? secrets.get(k) : null),
      set: async (k, v) => { secrets.set(k, v); },
      delete: async (k) => { secrets.delete(k); },
    },
    _storage: storage,
    _secrets: secrets,
  };
}

function createFakeFeishuClient(overrides = {}) {
  const sent = [];
  const patched = [];
  const deleted = [];
  const cardElementDeletes = [];
  const uploadedImages = [];
  const uploadedFiles = [];
  let seq = 0;

  return {
    sent,
    patched,
    deleted,
    cardElementDeletes,
    uploadedImages,
    uploadedFiles,
    im: {
      v1: {
        message: {
          create: async (req) => {
            seq += 1;
            const id = `om_sent_${seq}`;
            sent.push({ kind: 'create', id, ...req });
            return { code: 0, data: { message_id: id } };
          },
          reply: async (req) => {
            seq += 1;
            const id = `om_reply_${seq}`;
            sent.push({ kind: 'reply', id, ...req });
            return { code: 0, data: { message_id: id } };
          },
          patch: async (req) => {
            patched.push(req);
            return { code: 0, data: {} };
          },
          delete: async (req) => {
            deleted.push(req);
            return { code: 0, data: {} };
          },
          get: async (req) => {
            if (overrides.messageGet) return overrides.messageGet(req);
            return { code: 0, data: { items: [] } };
          },
        },
        messageResource: {
          get: async (req) => {
            if (overrides.resourceGet) return overrides.resourceGet(req);
            return {
              headers: { 'content-length': '4' },
              getReadableStream: () => Readable.from([Buffer.from('data')]),
            };
          },
        },
        chat: {
          get: async (req) => {
            if (overrides.chatGet) return overrides.chatGet(req);
            return { code: 0, data: { chat_mode: 'group' } };
          },
        },
        image: {
          create: async (req) => {
            uploadedImages.push(req);
            return { code: 0, data: { image_key: `img_v3_${uploadedImages.length}` } };
          },
        },
        file: {
          create: async (req) => {
            uploadedFiles.push(req);
            return { code: 0, data: { file_key: `file_v3_${uploadedFiles.length}` } };
          },
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          create: async () => ({ code: 0, data: { card_id: `card_${++seq}` } }),
          settings: async () => ({ code: 0, data: {} }),
        },
        cardElement: {
          content: async () => ({ code: 0, data: {} }),
          delete: async (req) => {
            cardElementDeletes.push(req);
            return { code: 0, data: {} };
          },
        },
      },
    },
    contact: {
      v3: {
        user: {
          get: async (req) => {
            if (overrides.userGet) return overrides.userGet(req);
            return { code: 0, data: { user: { name: '张三' } } };
          },
        },
      },
    },
  };
}

describe('Phase 3 — Rich Inbound Context, Security Hardening & Polish', () => {
  // ── P1-5 ──────────────────────────────────────────────────────────────────
  describe('[P1-5] Rich-Text post Parsing, Preserve Non-Bot @mentions & Group Sender Enrichment', () => {
    test('postContent unwraps multilingual envelopes, supports content_v2, links, at, code_block dynamic fence, md+img, emotion, hr, media', () => {
      const payload = {
        zh_cn: {
          title: '架构评审',
          content: [
            [
              { tag: 'at', user_id: 'ou_bot', user_name: '小狐妹' },
              { tag: 'text', text: ' 请让 ' },
              { tag: 'at', user_id: 'ou_zhang', user_name: '张三' },
              { tag: 'text', text: ' 看看 ' },
              { tag: 'a', text: '设计稿', href: 'https://example.com/spec' },
              { tag: 'text', text: ' ' },
              { tag: 'emotion', emoji_type: 'SMILE' },
            ],
            [
              { tag: 'hr' },
            ],
            [
              { tag: 'code_block', language: 'js', text: 'const x = "```nested```";\nconsole.log(x);' },
            ],
            [
              { tag: 'md', text: '内嵌图 ![图](img_v3_embedded_1) 和 **加粗**' },
            ],
            [
              { tag: 'img', image_key: 'img_v3_direct_1' },
              { tag: 'media', file_key: 'file_v3_vid_1', image_key: 'img_v3_thumb_1', file_name: 'demo.mp4' },
            ],
          ],
        },
      };

      const postEvent = { message: { message_type: 'post', content: JSON.stringify(payload) } };
      const parsed = postContent(postEvent, payload, { botOpenId: 'ou_bot' });
      assert.ok(parsed.text.includes('架构评审'));
      assert.ok(!parsed.text.includes('@小狐妹'), 'bot @mention must be stripped');
      assert.ok(parsed.text.includes('@张三'), 'non-bot @mention must be preserved');
      assert.ok(parsed.text.includes('[设计稿](https://example.com/spec)'), 'link href preserved');
      assert.ok(parsed.text.includes('[SMILE]'), 'emotion rendered');
      assert.ok(parsed.text.includes('---'), 'hr rendered');
      assert.ok(parsed.text.includes('````js\nconst x = "```nested```";'), 'code_block uses dynamic fence > embedded backticks');
      assert.ok(parsed.imageKeys.includes('img_v3_direct_1'));
      assert.ok(parsed.imageKeys.includes('img_v3_embedded_1'), 'md embedded img_ key extracted');
      assert.equal(parsed.mediaItems.length, 1);
      assert.equal(parsed.mediaItems[0].file_key, 'file_v3_vid_1');
      assert.equal(parsed.mediaItems[0].image_key, 'img_v3_thumb_1');
      assert.equal(parsed.mediaItems[0].file_name, 'demo.mp4');

      // en_us + content_v2 fallback
      const enPayload = {
        en_us: {
          title: 'V2 Title',
          content_v2: [[{ tag: 'link', text: 'Docs', href: 'https://docs.example.com' }]],
        },
      };
      const enV2 = postContent({ message: { message_type: 'post' } }, enPayload);
      assert.ok(enV2.text.includes('V2 Title'));
      assert.ok(enV2.text.includes('[Docs](https://docs.example.com)'));
    });

    test('withoutMentions strips ONLY bot mention, preserves non-bot @Name with $& safety and no double @@ or word-gluing', () => {
      const mentions = [
        { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小狐妹' },
        { key: '@_user_2', id: { open_id: 'ou_zhang' }, name: '张三 $& $1' },
        { key: '@_user_3', id: { open_id: 'ou_li' }, name: '@李四' },
      ];
      const out = withoutMentions('@_user_1 请让 @_user_2 和 @_user_3 复核 PR', mentions, 'ou_bot');
      assert.equal(out, '请让 @张三 $& $1 和 @李四 复核 PR');

      // Bot mention in middle preserves space between surrounding words
      const mid = withoutMentions('hello @_user_1 world', [mentions[0]], 'ou_bot');
      assert.equal(mid, 'hello world');
    });

    test('UserNameCache caches names with TTL/cap, degrades cleanly on 99991672 or timeout, and bridge injects group sender prefix', async () => {
      let userGetCalls = 0;
      const diagLogs = [];
      let nowMs = 1_000_000;

      // 1. Successful lookup + cache hit + TTL expiry
      const okClient = createFakeFeishuClient({
        userGet: async () => {
          userGetCalls += 1;
          return { code: 0, data: { user: { name: '张三' } } };
        },
      });
      const cache = new UserNameCache({
        ttlMs: 60_000,
        maxEntries: 2,
        timeoutMs: 200,
        now: () => nowMs,
        onDiagnostic: (msg, meta) => diagLogs.push({ msg, ...meta }),
      });
      assert.equal(await cache.getName('ou_1', okClient), '张三');
      assert.equal(await cache.getName('ou_1', okClient), '张三');
      assert.equal(userGetCalls, 1, 'second lookup must hit cache');
      nowMs += 61_000;
      assert.equal(await cache.getName('ou_1', okClient), '张三');
      assert.equal(userGetCalls, 2, 'expired TTL refreshes');

      // 2. Permission error 99991672 degrades to null + negative cache + rate-limited diagnostic
      let permCalls = 0;
      const permClient = createFakeFeishuClient({
        userGet: async () => {
          permCalls += 1;
          const err = new Error('permission denied');
          err.code = 99991672;
          throw err;
        },
      });
      assert.equal(await cache.getName('ou_perm', permClient), null);
      assert.equal(await cache.getName('ou_perm', permClient), null);
      assert.equal(permCalls, 1, 'permission failure negatively cached');
      assert.equal(diagLogs.length, 1);

      // 3. Bridge injects [发言人: 张三 (ou_owner)] in group, NOT in p2p
      const prompts = [];
      const orca = createFakeOrcaHost();
      const bridge = new OrcaFeishuBridge({
        client: okClient,
        channel: new VerifiedFeishuChannel({ client: okClient, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          ask: async (chatId, prompt) => {
            prompts.push(prompt);
            return { chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_p15'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });

      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_grp_1',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 请让 @_user_2 审查' }),
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小狐妹' },
            { key: '@_user_2', id: { open_id: 'ou_peer' }, name: '李四' },
          ],
        },
      });
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_p2p_1',
          chat_id: 'oc_p2p_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '私聊消息' }),
        },
      });
      await bridge.dispose();

      assert.equal(prompts[0], '[发言人: 张三 (ou_owner)]\n\n请让 @李四 审查');
      assert.equal(prompts[1], '私聊消息');
    });
  });

  // ── P1-6 ──────────────────────────────────────────────────────────────────
  describe('[P1-6] im:chat:readonly Scope, ChatModeCache Diag & Topic root_id Fallback', () => {
    test('im:chat:readonly is included in REQUIRED_TENANT_SCOPES and CallbackRepairManager', async () => {
      assert.ok(REQUIRED_TENANT_SCOPES.includes('im:chat:readonly'));
      assert.equal(FEISHU_CHAT_READ_SCOPE, 'im:chat:readonly');

      let capturedInit = null;
      const mgr = new CallbackRepairManager({
        appId: 'cli_test',
        registerApp: async (payload) => {
          capturedInit = payload;
          return {
            device_code: 'dc_1',
            verification_uri_complete: 'https://open.feishu.cn/app/cli_test/repair',
            expire_in: 300,
            interval: 5,
          };
        },
        onCredentials: async () => {},
      });
      const started = await mgr.start();
      assert.ok(started?.verificationUrl || started?.url || started?.deviceCode || capturedInit);
      assert.ok(
        JSON.stringify(capturedInit).includes('im:chat:readonly'),
        'CallbackRepairManager init payload must include im:chat:readonly',
      );
      mgr.cancel();
    });

    test('ChatModeCache negatively caches 99991672 for 5m and emits rate-limited diagnostic', async () => {
      let nowMs = 5_000_000;
      let calls = 0;
      const diags = [];
      const client = createFakeFeishuClient({
        chatGet: async () => {
          calls += 1;
          const err = new Error('missing im:chat:readonly');
          err.code = 99991672;
          throw err;
        },
      });

      const cache = new ChatModeCache({
        ttlMs: 10 * 60_000,
        negativeTtlMs: 5 * 60_000,
        errorLogIntervalMs: 10 * 60_000,
        now: () => nowMs,
        onDiagnostic: (msg, meta) => diags.push({ msg, ...meta }),
      });

      assert.equal(await cache.getMode('oc_perm_chat', client), null);
      assert.equal(await cache.getMode('oc_perm_chat', client), null);
      assert.equal(calls, 1, 'second call within 5m negative TTL must not hit Feishu');
      assert.equal(diags.length, 1);
      assert.equal(diags[0].code, 99991672);

      // Advance 6 min -> retries chat.get, still suppressed diag within 10m window
      nowMs += 6 * 60_000;
      assert.equal(await cache.getMode('oc_perm_chat', client), null);
      assert.equal(calls, 2);
      assert.equal(diags.length, 1, 'diagnostic remains throttled within 10m');

      // Advance another 6 min (total 12m) -> diagnostic fires again
      nowMs += 6 * 60_000;
      assert.equal(await cache.getMode('oc_perm_chat', client), null);
      assert.equal(calls, 3);
      assert.equal(diags.length, 2);
    });

    test('conversationKey falls back to root_id ONLY when chatMode === topic, keeping regular group quote replies in group:<chat_id>', () => {
      const normalQuote = conversationKey({
        sender: { sender_id: { open_id: 'ou_1' } },
        message: { chat_type: 'group', chat_id: 'oc_grp', message_id: 'om_2', root_id: 'om_root_1' },
      }, { chatMode: 'group' });
      assert.equal(normalQuote, 'group:oc_grp');

      const topicReplyWithRoot = conversationKey({
        sender: { sender_id: { open_id: 'ou_1' } },
        message: { chat_type: 'group', chat_id: 'oc_topic', message_id: 'om_2', root_id: 'om_root_1' },
      }, { chatMode: 'topic' });
      assert.equal(topicReplyWithRoot, 'group:oc_topic:thread:om_root_1');

      const topicWithThread = conversationKey({
        sender: { sender_id: { open_id: 'ou_1' } },
        message: { chat_type: 'group', chat_id: 'oc_topic', message_id: 'om_2', root_id: 'om_root_1', thread_id: 'omt_99' },
      }, { chatMode: 'topic' });
      assert.equal(topicWithThread, 'group:oc_topic:thread:omt_99');
    });
  });

  // ── P1-7 ──────────────────────────────────────────────────────────────────
  describe('[P1-7] #pendingCustomAnswer TTL, Valid-Interaction Check, /cancel & Bounded Pruning', () => {
    test('expires after 10m TTL, /cancel clears it, other slash commands are NOT swallowed, and answered interaction invalidates it', async () => {
      let nowMs = 10_000_000;
      const orca = createFakeOrcaHost();
      const state = new OrcaStorageSessionStore(orca, 'bot_p17');
      const client = createFakeFeishuClient();
      const prompts = [];
      const answered = [];

      const convKey = 'p2p:ou_owner';
      // Seed storage BEFORE constructing bridge so bridge hydrates on init!
      await state.saveInteraction({
        id: 'int_1',
        itemId: 'item_1',
        chatId: 'home-1',
        convKey,
        chatTarget: { chatId: 'oc_p2p', replyToMessageId: 'm0', replyInThread: false },
        cardMessageId: 'om_q_card',
        botName: '小狐妹',
        questions: [{ header: 'Q1', question: 'Pick?', options: [{ label: 'A' }], multi: false }],
        answers: [],
        createdAt: nowMs,
      }, { now: nowMs });
      await state.savePendingCustomAnswer(convKey, {
        interactionId: 'int_1',
        questionIndex: 0,
        createdAt: nowMs,
        expiresAt: nowMs + 10 * 60_000,
      }, { now: nowMs });

      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          answerNeedsYou: async (itemId, chatId, payload) => {
            answered.push({ itemId, chatId, payload });
            return { ok: true };
          },
          ask: async (chatId, prompt) => {
            prompts.push(prompt);
            return { chatId, text: `reply:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
        now: () => nowMs,
      });
      await bridge.init();

      // 1. Slash command /status MUST NOT be swallowed as custom answer
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_cmd_1', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/status' }) },
      });
      assert.equal(answered.length, 0);
      assert.ok(client.sent.some((m) => String(m.data.content).includes('Orca Bot 连接状态')));

      // 2. /cancel clears pendingCustomAnswer cleanly
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_cancel_1', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/cancel' }) },
      });
      assert.ok(client.sent.some((m) => String(m.data.content).includes('已取消')));

      // Next message goes to normal ask()
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_norm_1', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '普通问题' }) },
      });
      assert.deepEqual(prompts, ['普通问题']);

      // 3. Re-seed pendingCustomAnswer, then advance past 10m TTL -> must expire and NOT intercept!
      await state.savePendingCustomAnswer(convKey, {
        interactionId: 'int_1',
        questionIndex: 0,
        createdAt: nowMs,
        expiresAt: nowMs + 10 * 60_000,
      }, { now: nowMs });
      const bridge2 = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          answerNeedsYou: async () => { answered.push('should-not-run'); },
          ask: async (chatId, prompt) => {
            prompts.push(prompt);
            return { chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
        now: () => nowMs + 11 * 60_000,
      });
      await bridge2.init();
      await bridge2.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_late_1', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '11分钟后的新消息' }) },
      });
      assert.equal(answered.length, 0, 'expired pendingCustomAnswer must not intercept');
      assert.ok(prompts.includes('11分钟后的新消息'));

      // 4. Bounded cap (max 200) in persistence (linked to valid interaction int_1)
      for (let i = 0; i < 210; i += 1) {
        await state.savePendingCustomAnswer(`p2p:ou_${i}`, {
          interactionId: 'int_1',
          questionIndex: 0,
          createdAt: nowMs + i,
          expiresAt: nowMs + 600_000 + i,
        }, { now: nowMs + i });
      }
      const loaded = await state.loadInteractions({ now: nowMs + 210 });
      assert.equal(Object.keys(loaded.pendingCustomAnswers).length, 200);

      await bridge.dispose();
      await bridge2.dispose();
    });
  });

  // ── P1-8 ──────────────────────────────────────────────────────────────────
  describe('[P1-8] End-to-End Log Redaction & Bounded Streaming Inbound Downloads', () => {
    test('redactSecrets, formatRedactedLogArgs and createLarkSdkLogger scrub URL params, JSON secrets, Bearer, tokens & registered appSecret while preserving IDs', () => {
      registerKnownSecret('super-secret-value-xyz-999');
      try {
        const raw = [
          'wss://msg-frontier.feishu.cn/ws/v2?ticket=TK_SECRET_123&access_key=AK_SECRET_456&device_id=DEV_789',
          'Authorization: Bearer tok_live_abc123',
          '{"app_secret":"SEC_111","tenant_access_token":"t-g104abcde1234567890"}',
          'botId=bot_1 chatId=oc_123 appId=cli_a1234567890',
          'leaked=super-secret-value-xyz-999',
        ].join(' | ');

        const out = redactSecrets(raw);
        assert.ok(!out.includes('TK_SECRET_123'));
        assert.ok(!out.includes('AK_SECRET_456'));
        assert.ok(!out.includes('DEV_789'));
        assert.ok(!out.includes('tok_live_abc123'));
        assert.ok(!out.includes('SEC_111'));
        assert.ok(!out.includes('t-g104abcde1234567890'));
        assert.ok(!out.includes('super-secret-value-xyz-999'));
        assert.ok(out.includes('botId=bot_1'));
        assert.ok(out.includes('chatId=oc_123'));
        assert.ok(out.includes('cli_a1234567890'));

        // Lark SDK logger flattens array args and scrubs errors/objects
        const captured = [];
        const baseLogger = {
          error: (text) => captured.push({ lvl: 'error', text }),
          warn: (text) => captured.push({ lvl: 'warn', text }),
          info: (text) => captured.push({ lvl: 'info', text }),
          debug: (text) => captured.push({ lvl: 'debug', text }),
        };
        const sdkLog = createLarkSdkLogger(baseLogger);
        sdkLog.error(['ws failed', 'wss://x?ticket=TOPSECRET_999', { app_secret: 'HIDE_ME', botId: 'b1' }]);
        assert.equal(captured.length, 1);
        assert.ok(!captured[0].text.includes('TOPSECRET_999'));
        assert.ok(!captured[0].text.includes('HIDE_ME'));
        assert.ok(captured[0].text.includes('b1'));

        const formatted = formatRedactedLogArgs(['prefix', { tenant_access_token: 't-g9999999999999' }]);
        assert.ok(!formatted.includes('t-g9999999999999'));
      } finally {
        unregisterKnownSecret('super-secret-value-xyz-999');
      }
    });

    test('inbound download rejects oversized Content-Length pre-stream, unlinks on mid-stream overflow, sets 0o700/0o600 perms, and prevents duplicate filename collisions', async () => {
      const orca = createFakeOrcaHost();
      const prompts = [];
      let streamReadStarted = false;

      // Case 1: Pre-check Content-Length 500MB rejects BEFORE reading stream
      const hugeClient = createFakeFeishuClient({
        resourceGet: async () => ({
          headers: { 'content-length': String(500 * 1024 * 1024) },
          getReadableStream: () => new Readable({
            read() {
              streamReadStarted = true;
              this.push(Buffer.alloc(1024));
              this.push(null);
            },
          }),
        }),
      });
      const bridge1 = new OrcaFeishuBridge({
        client: hugeClient,
        channel: new VerifiedFeishuChannel({ client: hugeClient, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          ask: async (chatId, prompt) => {
            prompts.push(prompt);
            return { chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_p18_1'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });

      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_huge_1',
          chat_id: 'oc_p2p',
          chat_type: 'p2p',
          message_type: 'file',
          content: JSON.stringify({ file_key: 'fk_huge', file_name: 'huge.bin' }),
        },
      });
      assert.equal(streamReadStarted, false, '500MB Content-Length must reject BEFORE streaming body');
      assert.ok(
        hugeClient.sent.some((m) => String(m.data.content).includes('超过上限') || String(m.data.content).includes('25')),
        'oversized file-only message must surface limit error without streaming',
      );
      await bridge1.dispose();

      // Case 2: Mid-stream overflow (>25MB without Content-Length) aborts stream AND unlinks partial file
      const oneMb = Buffer.alloc(1024 * 1024, 0x61);
      let chunksPushed = 0;
      const overflowClient = createFakeFeishuClient({
        resourceGet: async () => ({
          headers: {},
          getReadableStream: () => new Readable({
            read() {
              if (chunksPushed >= 26) {
                this.push(null);
                return;
              }
              chunksPushed += 1;
              this.push(oneMb);
            },
          }),
        }),
      });
      const overflowMsgId = `m_ovf_${Date.now()}`;
      const bridgeOvf = new OrcaFeishuBridge({
        botId: 'bot_p18_ovf',
        client: overflowClient,
        channel: new VerifiedFeishuChannel({ client: overflowClient, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          ask: async (chatId) => ({ chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' }),
        },
        state: new OrcaStorageSessionStore(orca, 'bot_p18_ovf'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridgeOvf.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: overflowMsgId,
          chat_id: 'oc_p2p',
          chat_type: 'p2p',
          message_type: 'file',
          content: JSON.stringify({ file_key: 'fk_ovf', file_name: 'overflow.bin' }),
        },
      });
      const ovfDir = join(tmpdir(), 'orca-feishu-im', 'inbound', 'bot_p18_ovf', overflowMsgId);
      const leftoverFiles = existsSync(ovfDir) ? await readdir(ovfDir) : [];
      assert.deepEqual(leftoverFiles, [], 'partial overflow file must be immediately unlinked');
      await rm(ovfDir, { recursive: true, force: true });
      await bridgeOvf.dispose();

      // Case 3: Duplicate filenames (two media items both named attachment.bin in a post) -> 01- and 02- prefixes + 0o700 dir + 0o600 files
      const dupClient = createFakeFeishuClient({
        resourceGet: async (req) => ({
          headers: { 'content-length': '8' },
          getReadableStream: () => Readable.from([Buffer.from(req.path.file_key.slice(0, 8))]),
        }),
      });
      const bridge2 = new OrcaFeishuBridge({
        client: dupClient,
        channel: new VerifiedFeishuChannel({ client: dupClient, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          ask: async (chatId, prompt) => {
            prompts.push(prompt);
            return { chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_p18_2'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });

      await bridge2.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_dup_1',
          chat_id: 'oc_p2p',
          chat_type: 'p2p',
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              content: [[
                { tag: 'media', file_key: 'vid_aaaa1111', file_name: 'attachment.bin' },
                { tag: 'media', file_key: 'vid_bbbb2222', file_name: 'attachment.bin' },
              ]],
            },
          }),
        },
      });
      const savedPaths = [...prompts[0].matchAll(/(\/[^\s]+(?:01-|02-)attachment\.bin)/g)].map((m) => m[1]);
      assert.equal(savedPaths.length, 2, `expected 2 non-colliding saved paths in: ${prompts[0]}`);
      assert.notEqual(savedPaths[0], savedPaths[1]);
      const st1 = await stat(savedPaths[0]);
      assert.equal(st1.mode & 0o777, 0o600, 'attachment file must be 0o600');
      const parentDir = savedPaths[0].slice(0, savedPaths[0].lastIndexOf('/'));
      const dirSt = await stat(parentDir);
      assert.equal(dirSt.mode & 0o777, 0o700, 'attachment temp dir must be 0o700');
      assert.equal(await readFile(savedPaths[0], 'utf8'), 'vid_aaaa');
      assert.equal(await readFile(savedPaths[1], 'utf8'), 'vid_bbbb');
      await rm(parentDir, { recursive: true, force: true });
      await bridge2.dispose();
    });
  });

  // ── P2-1 ──────────────────────────────────────────────────────────────────
  describe('[P2-1] Fast-Path Commands, Queued Notice, Short-Window Debounce & /stop + Stop Button', () => {
    test('fast-path /status bypasses active long turn, queued notice fires on busy turn, and /stop aborts active turn + removes stop button', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });
      let turnStarted;
      const turnStartedP = new Promise((r) => { turnStarted = r; });
      let abortObserved = false;

      const bridge = new OrcaFeishuBridge({
        client,
        channel,
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          ask: async (chatId, prompt, opts = {}) => {
            if (prompt === 'long-task') {
              turnStarted();
              await new Promise((resolve) => {
                if (opts.signal?.aborted) {
                  abortObserved = true;
                  resolve();
                  return;
                }
                opts.signal?.addEventListener('abort', () => {
                  abortObserved = true;
                  resolve();
                }, { once: true });
              });
              return { chatId, text: '', noReply: false, timedOut: false, aborted: true, outcome: 'aborted', waitStatus: 'aborted' };
            }
            return { chatId, text: `done:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_p21'),
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });

      // Start long turn
      const pLong = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_long', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'long-task' }) },
      });
      await turnStartedP;

      // Heartbeat card sent with stop button!
      const hbCard = client.sent.find((m) => String(m.data.content).includes('stop_turn:'));
      assert.ok(hbCard, 'active heartbeat card must include ⏹ 终止 stop_turn button');

      // Fast-path /status executes IMMEDIATELY while long turn is still running!
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_fast_status', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/status' }) },
      });
      assert.ok(client.sent.some((m) => String(m.data.content).includes('Orca Bot 连接状态')), '/status must respond immediately');

      // Second normal message while busy triggers queued notice
      const pQueued = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_q2', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'second-task' }) },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(client.sent.some((m) => String(m.data.content).includes('已加入排队')), 'queued notice sent while busy');

      // /stop aborts active turn immediately (honest notice!)
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_stop', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/stop' }) },
      });
      await Promise.all([pLong, pQueued]);
      assert.equal(abortObserved, true, '/stop must abort active turn signal');
      assert.ok(
        client.sent.some((m) => String(m.data.content).includes('暂不支持远端强制中断')),
        '/stop must honestly inform user that Orca CLI cannot remotely interrupt backend agent',
      );
      // Queued second task still executes after aborted turn finishes
      assert.ok(client.sent.some((m) => String(m.data.content).includes('done:second-task')));

      await bridge.dispose();
    });

    test('short-window inboundDebounceMs coalesces rapid same-sender messages, bypasses slash commands, and cleans timers on dispose', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const prompts = [];

      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          ask: async (chatId, prompt) => {
            prompts.push(prompt);
            return { chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_debounce'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        inboundDebounceMs: 60,
        watcherIntervalMs: 0,
      });

      const p1 = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_d1', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '第一句' }) },
      });
      const p2 = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_d2', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '第二句' }) },
      });
      await Promise.all([p1, p2]);
      assert.equal(prompts.length, 1, 'two rapid messages must coalesce into 1 turn');
      assert.equal(prompts[0], '第一句\n第二句');

      // Pending debounce timer is cancelled cleanly on dispose without hanging
      const p3 = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_d3', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '待合并' }) },
      });
      await bridge.dispose();
      await p3;
    });
  });

  // ── P2-2 ──────────────────────────────────────────────────────────────────
  describe('[P2-2] Inbound audio, media, sticker & merge_forward Embedded Attachments', () => {
    test('extractInboundMessage handles audio, media, sticker and merge_forward embedded attachments with cap 10', async () => {
      const fakeClient = createFakeFeishuClient({
        messageGet: async () => ({
          code: 0,
          data: {
            items: [
              { message_id: 'om_root', chat_id: 'oc_p2p', msg_type: 'merge_forward', body: { content: '合并转发' } },
              {
                message_id: 'om_sub_1',
                upper_message_id: 'om_root',
                msg_type: 'image',
                sender: { id: 'ou_a' },
                body: { content: JSON.stringify({ image_key: 'img_sub_1' }) },
              },
              {
                message_id: 'om_sub_2',
                upper_message_id: 'om_root',
                msg_type: 'file',
                sender: { id: 'ou_b' },
                body: { content: JSON.stringify({ file_key: 'file_sub_2', file_name: 'spec.pdf' }) },
              },
            ],
          },
        }),
      });

      const audioMsg = extractInboundMessage({
        message: {
          message_id: 'm_aud',
          message_type: 'audio',
          content: JSON.stringify({ file_key: 'fk_aud', duration: 4200 }),
        },
      }, fakeClient);
      assert.equal(audioMsg.files.length, 1);
      assert.equal(audioMsg.files[0].kind, 'audio');
      assert.equal(audioMsg.files[0].name, 'audio.opus');
      assert.equal(audioMsg.files[0].durationMs, 4200);

      const mediaMsg = extractInboundMessage({
        message: {
          message_id: 'm_vid',
          message_type: 'media',
          content: JSON.stringify({ file_key: 'fk_vid', image_key: 'img_poster', file_name: 'clip.mp4', duration: 12000 }),
        },
      }, fakeClient);
      assert.equal(mediaMsg.files.length, 1);
      assert.equal(mediaMsg.files[0].kind, 'media');
      assert.equal(mediaMsg.files[0].name, 'clip.mp4');
      assert.equal(mediaMsg.files[0].durationMs, 12000);

      const stickerMsg = extractInboundMessage({
        message: {
          message_id: 'm_stk',
          message_type: 'sticker',
          content: JSON.stringify({ file_key: 'fk_stk_1' }),
        },
      }, fakeClient);
      assert.ok(stickerMsg.content.includes('表情包'));
      assert.ok(stickerMsg.content.includes('fk_stk_1'));

      const mfMsg = extractInboundMessage({
        message: {
          message_id: 'om_root',
          chat_id: 'oc_p2p',
          message_type: 'merge_forward',
          content: JSON.stringify({}),
        },
      }, fakeClient);
      const mfLoaded = await mfMsg.replyTo.load();
      assert.equal(mfLoaded.isMergeForward, true);
      assert.equal(mfLoaded.images.length, 1);
      assert.equal(mfLoaded.files.length, 1);
      assert.equal(mfLoaded.files[0].name, 'spec.pdf');

      // Cap at 10 attachments
      const bigItems = [{ message_id: 'om_r', msg_type: 'merge_forward', body: { content: '' } }];
      for (let i = 0; i < 15; i += 1) {
        bigItems.push({
          message_id: `om_s_${i}`,
          upper_message_id: 'om_r',
          msg_type: 'image',
          body: { content: JSON.stringify({ image_key: `img_${i}` }) },
        });
      }
      const extracted = extractFeishuMergeForwardAttachments(bigItems, 'om_r');
      assert.equal(extracted.attachments.length, 10, 'merge_forward attachments capped at 10');
      assert.equal(extracted.skipped.length, 5, '5 overflow attachments recorded as skipped');

      const formattedWithNote = formatFeishuMergeForward(
        [
          { message_id: 'om_r', msg_type: 'merge_forward', body: { content: '' } },
          { message_id: 'om_sub_1', upper_message_id: 'om_r', msg_type: 'image', body: { content: JSON.stringify({ image_key: 'img_sub_1' }) } },
        ],
        'om_r',
        { attachmentAnnotations: new Map([['om_sub_1:image:img_sub_1', { status: 'downloaded', path: '/tmp/01-img.png' }]]) },
      );
      assert.ok(formattedWithNote.includes('/tmp/01-img.png'));
    });
  });

  // ── P2-3 ──────────────────────────────────────────────────────────────────
  describe('[P2-3] Card 2.0 Markdown Sanitization & Formatting (Idempotent, Code-Safe, Ordering Preserved)', () => {
    test('sanitizeMarkdownURLs & formatFeishuCardMarkdown are idempotent, code-fence safe, strip dangerous schemes, and downgrade headings/local links', () => {
      const input = [
        '# 一级标题',
        '## 二级标题',
        '### 三级标题',
        '#### 四级保持',
        '安全链接 [Docs](https://example.com/a_(b)) 和 [Mail](mailto:hi@example.com) 和 ![图](img_v3_keep)',
        '危险链接 [点我](javascript:alert(1)) 和 [XSS](data:text/html,hi) 和 [VB](vbscript:msgbox)',
        '本地链接 [源码](file:///Users/me/a.mjs) 和 [内部](item:123) 和 [相对](./readme.md)',
        '行内代码 `[keep](javascript:void(0))` 不变',
        '```markdown',
        '# 代码块标题不变',
        '[代码内](javascript:alert(1))',
        '```',
        '表格上方紧贴文字',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '表格下方紧贴文字',
      ].join('\n');

      const once = formatFeishuCardMarkdown(input);
      const twice = formatFeishuCardMarkdown(once);
      assert.equal(twice, once, 'formatFeishuCardMarkdown MUST be strictly idempotent');

      assert.ok(once.includes('#### **一级标题**'));
      assert.ok(once.includes('#### **二级标题**'));
      assert.ok(once.includes('#### **三级标题**'));
      assert.ok(once.includes('#### 四级保持'));
      assert.ok(once.includes('[Docs](https://example.com/a_(b))'), 'balanced parens in https URL preserved');
      assert.ok(once.includes('[Mail](mailto:hi@example.com)'));
      assert.ok(once.includes('![图](img_v3_keep)'), 'Feishu img_key image preserved');
      assert.ok(!once.includes('[点我](javascript:'), 'javascript: stripped outside code');
      assert.ok(!once.includes('[XSS](data:'));
      assert.ok(!once.includes('[VB](vbscript:'));
      assert.ok(once.includes('点我'));
      assert.ok(once.includes('源码 (`file:///Users/me/a.mjs`)'));
      assert.ok(once.includes('内部 (`item:123`)'));
      assert.ok(once.includes('相对 (`./readme.md`)'));
      assert.ok(once.includes('`[keep](javascript:void(0))`'), 'inline code untouched');
      assert.ok(once.includes('# 代码块标题不变\n[代码内](javascript:alert(1))'), 'code fence untouched');
      assert.ok(once.includes('表格上方紧贴文字\n\n| A | B |'), 'blank line inserted before table');
      assert.ok(once.includes('| 1 | 2 |\n\n表格下方紧贴文字'), 'blank line inserted after table');

      assert.equal(sanitizeMarkdownURLs(sanitizeMarkdownURLs(input)), sanitizeMarkdownURLs(input));
    });

    test('ordering invariant: extractOutboundMediaDirectives uploads local image BEFORE URL sanitization runs', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'orca-p23-'));
      try {
        const pngPath = join(workDir, 'chart.png');
        await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
        const rawReply = `# 结果\n\n![图表](file://${pngPath})\n\n查看 [源码](file://${pngPath})`;
        const directives = extractOutboundMediaDirectives(rawReply);
        assert.equal(directives.localImages.length, 1);

        const client = createFakeFeishuClient();
        const orca = createFakeOrcaHost();
        const bridge = new OrcaFeishuBridge({
          client,
          channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
          harness: {
            getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
            ask: async (chatId) => ({ chatId, text: rawReply, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' }),
          },
          state: new OrcaStorageSessionStore(orca, 'bot_p23'),
          status: { ready: true },
          allowedSenderOpenIds: new Set(['ou_owner']),
          defaultOrcaBot: '小狐妹',
          presentationMode: 'post',
          allowedOutboundDirs: [workDir],
          watcherIntervalMs: 0,
        });
        await bridge.accept({
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
          message: { message_id: 'm_p23', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'show chart' }) },
        });
        await bridge.dispose();

        assert.equal(client.uploadedImages.length, 1);
        const card = client.sent.find((m) => m.data.msg_type === 'interactive' && String(m.data.content).includes('结果'));
        assert.ok(card, 'final reply card must be sent');
        const body = String(card.data.content);
        assert.ok(body.includes('![图表](img_v3_1)'), 'uploaded img_v3_1 preserved after formatting');
        assert.ok(body.includes('#### **结果**'), 'H1 downgraded');
        assert.ok(!body.includes('[源码](file://'), 'file:// citation link downgraded after media extraction');
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });

  // ── P2-4 ──────────────────────────────────────────────────────────────────
  describe('[P2-4] Safe orca agent send Flags, Large-Prompt Spill & Idempotent Retries', () => {
    test('passes --id= and --text= safely for leading-dash prompts, spills >maxInlinePromptBytes to 0o600/0o700 file, and handles E2BIG', async () => {
      const calls = [];
      const client = new OrcaBotHarnessClient({
        maxInlinePromptBytes: 120,
        execRunner: async (_bin, args) => {
          calls.push(args);
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-ok' } } };
        },
      });

      // 1. Leading dashes (-, --, ---, --help)
      await client.sendToSession('chat-1', '---hello\n--help');
      assert.deepEqual(calls[0], [
        'agent',
        'send',
        '--id=orca_session_id:chat-1',
        '--text=---hello\n--help',
        '--environment',
        'local',
        '--json',
      ]);

      // 2. Large prompt (>1024B min clamp) spills to 0o600 file inside 0o700 dir
      const bigPrompt = 'A'.repeat(2048);
      const spillRes = await client.sendToSession('chat-1', bigPrompt);
      assert.ok(spillRes.spilledFilePath);
      const spillTextArg = calls[1].find((a) => a.startsWith('--text='));
      assert.ok(spillTextArg && spillTextArg.includes(spillRes.spilledFilePath));
      assert.equal(await readFile(spillRes.spilledFilePath, 'utf8'), bigPrompt);
      assert.equal((await stat(spillRes.spilledFilePath)).mode & 0o777, 0o600);
      const spillDir = spillRes.spilledFilePath.slice(0, spillRes.spilledFilePath.lastIndexOf('/'));
      assert.equal((await stat(spillDir)).mode & 0o777, 0o700);
      await rm(spillRes.spilledFilePath, { force: true });

      // 3. E2BIG runtime recovery spills even below maxInlinePromptBytes
      let e2bigAttempt = 0;
      const e2bigClient = new OrcaBotHarnessClient({
        maxInlinePromptBytes: 100_000,
        execRunner: async () => {
          e2bigAttempt += 1;
          if (e2bigAttempt === 1) {
            const err = new Error('spawn E2BIG');
            err.code = 'E2BIG';
            throw err;
          }
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-e2big' } } };
        },
      });
      const e2Res = await e2bigClient.sendToSession('chat-e2', 'medium body');
      assert.equal(e2Res.requestId, 'req-e2big');
      assert.ok(e2Res.spilledFilePath && existsSync(e2Res.spilledFilePath));
      await rm(e2Res.spilledFilePath, { force: true });
    });

    test('retries transient error with server-issued --retry-request=<id>, retries pre-dispatch runtime_unavailable, and stops on retry_not_replayable/refused', async () => {
      // 1. Server returns retryRequestId -> retries with exact same --retry-request=<id>
      const seenRetryArgs = [];
      let attempt = 0;
      const client1 = new OrcaBotHarnessClient({
        sendRetryDelayMs: 1,
        execRunner: async (_bin, args) => {
          attempt += 1;
          seenRetryArgs.push(args.find((a) => a.startsWith('--retry-request=')) || null);
          if (attempt <= 2) {
            throw new OrcaCliError('timed out', {
              code: 'timeout',
              exitCode: 1,
              data: { retryRequestId: 'srv-receipt-42' },
            });
          }
          return { exitCode: 0, json: { ok: true, result: { requestId: 'srv-receipt-42' } } };
        },
      });
      const r1 = await client1.sendToSession('chat-r1', 'hi');
      assert.equal(r1.requestId, 'srv-receipt-42');
      assert.deepEqual(seenRetryArgs, [null, '--retry-request=srv-receipt-42', '--retry-request=srv-receipt-42']);

      // 2. Pre-dispatch runtime_unavailable retries WITHOUT --retry-request
      let preCalls = 0;
      const client2 = new OrcaBotHarnessClient({
        sendRetryDelayMs: 1,
        execRunner: async (_bin, args) => {
          preCalls += 1;
          assert.equal(args.some((a) => a.startsWith('--retry-request=')), false);
          if (preCalls === 1) {
            throw new OrcaCliError('restarting', { code: 'runtime_unavailable', exitCode: 1 });
          }
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-pre-ok' } } };
        },
      });
      assert.equal((await client2.sendToSession('chat-r2', 'hi')).requestId, 'req-pre-ok');
      assert.equal(preCalls, 2);

      // 3. Non-retryable retry_not_replayable and refused stop immediately (1 attempt)
      let refusedCalls = 0;
      const client3 = new OrcaBotHarnessClient({
        sendRetryDelayMs: 1,
        execRunner: async () => {
          refusedCalls += 1;
          throw new OrcaCliError('bot paused', { code: 'refused', exitCode: 1 });
        },
      });
      await assert.rejects(() => client3.sendToSession('chat-r3', 'hi'), /bot paused/);
      assert.equal(refusedCalls, 1);

      let notReplayCalls = 0;
      const client4 = new OrcaBotHarnessClient({
        sendRetryDelayMs: 1,
        execRunner: async () => {
          notReplayCalls += 1;
          throw new OrcaCliError('no receipt to replay', { code: 'retry_not_replayable', exitCode: 1 });
        },
      });
      await assert.rejects(() => client4.sendToSession('chat-r4', 'hi'), /no receipt/);
      assert.equal(notReplayCalls, 1);
    });
  });

  // ── P2-5 ──────────────────────────────────────────────────────────────────
  describe('[P2-5] Enriched Reasoning/Tool Extraction, Live CoT Dedup & Honest Labels', () => {
    test('extractReasoningText & extractToolEvents parse reasoning, arguments and tool-result; FeishuLiveCot deduplicates TOOL_CALL_START', async () => {
      assert.equal(extractReasoningText([{ kind: 'reasoning', text: '先检查日志' }]), '先检查日志');
      assert.equal(extractReasoningText([{ kind: 'message', role: 'assistant', thinking: '分析根因' }]), '分析根因');
      assert.equal(extractReasoningText([{ kind: 'message', role: 'user', text: '用户消息' }]), '');

      const tools = extractToolEvents([
        { kind: 'tool', id: 'tc-1', name: 'run_command', state: 'running', arguments: { cmd: 'npm test' } },
        { kind: 'tool', id: 'tc-1', name: 'run_command', state: 'completed', output: '84 passed' },
      ]);
      assert.equal(tools.length, 2);
      assert.equal(tools[0].callId, 'tc-1');
      assert.equal(tools[0].arguments, JSON.stringify({ cmd: 'npm test' }));
      assert.equal(tools[1].output, '84 passed');

      // FeishuLiveCot deduplicates TOOL_CALL_START when running -> completed share callId
      const emitted = [];
      const fakeChannel = {
        createCot: async () => ({ id: 'cot_1' }),
        writeCotEvents: async (_handle, evs) => { emitted.push(...evs); },
      };
      const cot = new FeishuLiveCot(fakeChannel, 'oc_1');
      await cot.handle({ type: 'turn-start', turn: 1 });
      await cot.handle({ type: 'reasoning', text: '思考步骤 1' });
      await cot.handle({ type: 'tool', callId: 'tc_1', name: 'shell', arguments: '{"cmd":"ls"}' });
      await cot.handle({ type: 'tool', callId: 'tc_1', name: 'shell', arguments: '{"cmd":"ls"}' }); // duplicate callId -> MUST NOT emit second START!
      await cot.handle({ type: 'tool-result', callId: 'tc_1', text: 'file1.mjs' });
      await cot.finish();

      const parsedEvents = emitted.map((e) => ({ type: e.event_type, body: JSON.parse(e.content) }));
      const startEvents = parsedEvents.filter((e) => e.type === 'TOOL_CALL_START');
      assert.equal(startEvents.length, 1, 'TOOL_CALL_START must not duplicate on same callId');
      assert.ok(parsedEvents.some((e) => e.type === 'REASONING_MESSAGE_CONTENT' && e.body.delta === '思考步骤 1'));
      assert.ok(parsedEvents.some((e) => e.type === 'TOOL_CALL_RESULT' && e.body.content?.code === 'file1.mjs'));
      assert.ok(parsedEvents.some((e) => e.type === 'TOOL_CALL_END' && e.body.toolCallId === 'tc_1'));
    });

    test('honest UI & help labels across feishu-cards.mjs, panel/index.html, and README.md', async () => {
      assert.ok(formatPresentationModeLabel('live_cot').includes('工具进度'));
      assert.ok(orcaHelpText().includes('/stop'));
      assert.ok(orcaHelpText().includes('/cancel'));

      // stepStreamCard & thinkingHeartbeatCard include stop button only when running & stopAction provided
      const runningCard = stepStreamCard(
        [{ kind: 'text', text: 'working...' }],
        { status: 'running', stopAction: 'stop_turn:conv1:1' },
      );
      assert.ok(runningCard.includes('stop_turn:conv1:1'));
      const doneCard = stepStreamCard(
        [{ kind: 'text', text: 'done' }],
        { status: 'done', stopAction: 'stop_turn:conv1:1' },
      );
      assert.ok(!doneCard.includes('stop_turn:conv1:1'), 'done card must not render stop button');

      const hbCard = thinkingHeartbeatCard({ botName: '小狐妹', stopAction: 'stop_turn:conv1:2' });
      assert.ok(hbCard.includes('stop_turn:conv1:2'));

      const panelHtml = await readFile(new URL('../panel/index.html', import.meta.url), 'utf8');
      const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
      assert.ok(panelHtml.includes('当前展示工具进度') && panelHtml.includes('Orca 暴露思考'));
      assert.ok(readme.includes('展示工具进度') && readme.includes('当 Orca 暴露思考文本'));
    });
  });

  // ── P2-6 & N2 ─────────────────────────────────────────────────────────────
  describe('[P2-6 & N2] Cross-Platform CLI Discovery, Event app_id Guard, Registration Eviction & Full-Prefix Matching', () => {
    test('resolveOrcaCliCandidates & resolveDefaultOrcaBin handle ORCA_CLI_COMMAND, darwin, linux (orca-ide preferred) and win32', () => {
      const envOverride = resolveOrcaCliCandidates({
        platform: 'linux',
        env: { ORCA_CLI_COMMAND: '/custom/bin/orca' },
      });
      assert.equal(envOverride[0], '/custom/bin/orca');

      const linuxCands = resolveOrcaCliCandidates({
        platform: 'linux',
        env: { PATH: '/usr/local/bin:/usr/bin' },
        homeDir: '/home/dev',
      });
      const ideIdx = linuxCands.findIndex((p) => p.endsWith('/orca-ide'));
      const orcaIdx = linuxCands.findIndex((p) => p.endsWith('/orca'));
      assert.ok(ideIdx >= 0 && orcaIdx >= 0 && ideIdx < orcaIdx, 'Linux prefers orca-ide over screen-reader orca');

      const winCands = resolveOrcaCliCandidates({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local', PATH: 'C:\\Tools' },
        homeDir: 'C:\\Users\\dev',
      });
      assert.ok(winCands.some((p) => p.endsWith('orca.exe')));
      assert.ok(winCands.some((p) => p.endsWith('orca.cmd')));

      const chosen = resolveDefaultOrcaBin({
        platform: 'linux',
        env: { PATH: '/opt/bin:/usr/bin' },
        homeDir: '/home/dev',
        isExecutable: (p) => p === '/opt/bin/orca-ide',
      });
      assert.equal(chosen, '/opt/bin/orca-ide');
    });

    test('FeishuRuntime verifies event.app_id ownership (drops mismatch, allows missing/matching app_id) and attaches redacting SDK logger', async () => {
      assert.equal(extractEventAppId({ app_id: 'cli_a' }), 'cli_a');
      assert.equal(extractEventAppId({ header: { app_id: 'cli_b' } }), 'cli_b');
      assert.equal(extractEventAppId({}), null);

      let acceptedMessages = 0;
      let handledCards = 0;
      let registeredHandlers = null;
      const clientLoggers = [];

      const fakeLark = {
        Domain: { Feishu: 'feishu', Lark: 'lark' },
        LoggerLevel: { warn: 2 },
        Client: class {
          constructor(opts) {
            this.opts = opts;
            clientLoggers.push(opts.logger);
          }
        },
        EventDispatcher: class {
          constructor(opts) {
            this.opts = opts;
            clientLoggers.push(opts.logger);
          }
          register(handlers) {
            registeredHandlers = handlers;
            return this;
          }
        },
        WSClient: class {
          constructor(opts) {
            this.opts = opts;
            clientLoggers.push(opts.logger);
          }
          async start() {
            this.opts.onReady?.();
          }
          close() {}
        },
      };

      const runtime = new FeishuRuntime({
        lark: fakeLark,
        botId: 'bot_app_check',
        appId: 'cli_expected',
        appSecret: 'sec_runtime_check_123',
        ownerOpenIds: ['ou_owner'],
        defaultOrcaBot: '小狐妹',
        harness: {
          ensureRunning: async () => ({ ok: true }),
          getHomeChat: async () => ({ id: 'home', home: true }),
        },
        state: new OrcaStorageSessionStore(createFakeOrcaHost(), 'bot_app_check'),
      });
      await runtime.start();
      assert.equal(clientLoggers.filter(Boolean).length, 3, 'Client, EventDispatcher, and WSClient all receive redacting logger');

      runtime.bridge.accept = async () => { acceptedMessages += 1; };
      runtime.bridge.onCardAction = async () => { handledCards += 1; return { toast: { type: 'info', content: 'ok' } }; };

      // 1. Mismatched app_id -> DROPPED on message, error toast on card action
      await registeredHandlers['im.message.receive_v1']({ app_id: 'cli_other', message: { message_id: 'm1' } });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(acceptedMessages, 0);
      const badCardRes = await registeredHandlers['card.action.trigger']({
        header: { app_id: 'cli_other' },
        operator: { open_id: 'ou_owner' },
        action: { value: { action: 'status' } },
      });
      assert.equal(handledCards, 0);
      assert.equal(badCardRes?.toast?.type, 'error');

      // 2. Matching app_id & missing app_id -> ALLOWED
      await registeredHandlers['im.message.receive_v1']({ app_id: 'cli_expected', message: { message_id: 'm2' } });
      await registeredHandlers['im.message.receive_v1']({ message: { message_id: 'm3' } });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(acceptedMessages, 2);

      await runtime.stop();
    });

    test('MultiBotOrcaFeishuController evicts expired (>30m) and excess (>50) registrations and clears on shutdown', async () => {
      let nowMs = 20_000_000;
      const orca = createFakeOrcaHost();
      const ctrl = new MultiBotOrcaFeishuController({
        orca,
        configStore: new OrcaStorageConfigStore(orca),
        sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
        credentials: {
          protection: async () => 'os-keyring',
          get: async () => null,
          set: async () => {},
          delete: async () => {},
        },
        harness: { listBots: async () => [] },
        registerApp: async () => ({
          device_code: 'dc_1',
          verification_uri_complete: 'https://open.feishu.cn/qr/1',
          expire_in: 300,
          interval: 5,
        }),
        createRuntime: () => ({ start: async () => {}, stop: async () => {}, getStatus: () => ({}) }),
        now: () => nowMs,
      });

      for (let i = 0; i < 55; i += 1) {
        nowMs += 1000;
        const reg = ctrl.startRegistration({ domain: 'feishu' });
        ctrl.cancelRegistration(reg.id);
      }
      assert.ok(ctrl.registrationCount <= 50, `expected <= 50 registrations, got ${ctrl.registrationCount}`);

      // Advance >30m -> starting 1 more evicts all stale ones
      nowMs += 31 * 60_000;
      const latest = ctrl.startRegistration({ domain: 'feishu' });
      assert.equal(ctrl.registrationCount, 1);
      ctrl.cancelRegistration(latest.id);

      await ctrl.shutdown();
      assert.equal(ctrl.registrationCount, 0);
    });

    test('N2: matchesSentPrompt distinguishes two >16KB prompts sharing an identical 80-char prefix', () => {
      const sharedPrefix = '这是一段长度超过八十个字符的公共系统提示词前缀，用来验证两个超长输入在尾部不同不会被错误地视为同一条消息——共用的前导部分到这里彻底结束并继续补充到八十字符以上。';
      assert.ok(sharedPrefix.length > 75);
      const promptA = sharedPrefix + 'A'.repeat(20_000) + 'TAIL_ALPHA';
      const promptB = sharedPrefix + 'B'.repeat(20_000) + 'TAIL_BETA';

      // Full echo matches itself and NEVER matches promptB
      assert.equal(matchesSentPrompt({ kind: 'message', role: 'user', text: promptA }, promptA), true);
      assert.equal(matchesSentPrompt({ kind: 'message', role: 'user', text: promptB }, promptA), false);

      // Raw shortened prefix (without ellipsis) at 500 chars matches promptA and NEVER matches promptB!
      const rawShortA = { kind: 'message', role: 'user', text: promptA.slice(0, 500), shortened: true };
      assert.equal(matchesSentPrompt(rawShortA, promptA), true);
      assert.equal(matchesSentPrompt(rawShortA, promptB), false);

      // Truncated echo with ellipsis marker at 500 chars still matches promptA but NOT promptB
      const truncA = { kind: 'message', role: 'user', text: promptA.slice(0, 500) + '...', shortened: true };
      assert.equal(matchesSentPrompt(truncA, promptA), true);
      assert.equal(matchesSentPrompt(truncA, promptB), false);
    });
  });

  // ── Wave 3 Adversarial Review Fixes (B1–B3, W1–W3, N1–N4) ────────────────
  describe('[Wave 3 Review Fixes — B1–B3, W1–W3, N1–N4]', () => {
    test('B1: synchronous AbortController.abort() during first Readable._read tick causes zero uncaughtException and leaks zero partial files', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'orca-b1-abort-'));
      const uncaught = [];
      const onUncaught = (err) => { uncaught.push(err); };
      process.on('uncaughtException', onUncaught);

      try {
        // 1. Direct writeStreamBounded sync-abort during first _read tick
        const ac = new AbortController();
        const destPath = join(workDir, '01-secret.bin');
        let streamDestroyed = false;
        const src = new Readable({
          read() {
            ac.abort(new DOMException('sync abort', 'AbortError'));
            this.push(Buffer.from('sensitive-partial-bytes'));
          },
          destroy(err, cb) {
            streamDestroyed = true;
            cb(err);
          },
        });

        await assert.rejects(
          () => writeStreamBounded(src, destPath, 1024 * 1024, ac.signal),
          (err) => err?.name === 'AbortError' || /sync abort/i.test(String(err?.message)),
        );
        // Allow any deferred fs.open / close / error ticks to settle
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(uncaught.length, 0, `expected zero uncaughtException, got: ${uncaught.map(String).join('; ')}`);
        assert.equal(streamDestroyed, true, 'source stream must be destroyed on abort');
        assert.deepEqual(await readdir(workDir), [], 'zero leftover partial files on disk');

        // 2. End-to-end bridge.accept() inbound file download sync-abort
        const bridgeAc = new AbortController();
        const msgId = `m_b1_abort_${Date.now()}`;
        const client = createFakeFeishuClient({
          resourceGet: async () => ({
            headers: {},
            getReadableStream: () => new Readable({
              read() {
                bridgeAc.abort(new DOMException('bridge sync abort', 'AbortError'));
                this.push(Buffer.from('partial-bridge-data'));
              },
            }),
          }),
        });
        const bridge = new OrcaFeishuBridge({
          botId: 'bot_b1_abort',
          client,
          channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
          harness: {
            getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
            ask: async () => ({ chatId: 'home-1', text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' }),
          },
          state: new OrcaStorageSessionStore(createFakeOrcaHost(), 'bot_b1_abort'),
          status: { ready: true },
          allowedSenderOpenIds: new Set(['ou_owner']),
          defaultOrcaBot: '小狐妹',
          presentationMode: 'post',
          watcherIntervalMs: 0,
          signal: bridgeAc.signal,
        });
        await bridge.accept({
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
          message: {
            message_id: msgId,
            chat_id: 'oc_p2p',
            chat_type: 'p2p',
            message_type: 'file',
            content: JSON.stringify({ file_key: 'fk_b1', file_name: 'secret.bin' }),
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        const inboundDir = join(tmpdir(), 'orca-feishu-im', 'inbound', 'bot_b1_abort', msgId);
        const leftovers = existsSync(inboundDir) ? await readdir(inboundDir) : [];
        assert.deepEqual(leftovers, [], 'bridge abort must leave zero partial files on disk');
        assert.equal(uncaught.length, 0, 'bridge abort must cause zero uncaughtException');
        await rm(inboundDir, { recursive: true, force: true });
        await bridge.dispose();
      } finally {
        process.off('uncaughtException', onUncaught);
        await rm(workDir, { recursive: true, force: true });
      }
    });

    test('B2: withoutMentions handles @_user_1 vs @_user_10 prefix collision, chained display names, $&/$$, @@ avoidance & preserves newlines', () => {
      // 1. Both non-bot: @_user_1 + @_user_10
      const out1 = withoutMentions(
        '@_user_1 和 @_user_10 请看',
        [
          { key: '@_user_1', id: { open_id: 'ou_alice' }, name: 'Alice' },
          { key: '@_user_10', id: { open_id: 'ou_bob' }, name: 'Bob' },
        ],
        'ou_bot',
      );
      assert.equal(out1, '@Alice 和 @Bob 请看');

      // 2. Bot as @_user_1 + non-bot as @_user_10
      const out2 = withoutMentions(
        '@_user_1 请让 @_user_10 复核',
        [
          { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小狐妹' },
          { key: '@_user_10', id: { open_id: 'ou_zhang' }, name: '张三' },
        ],
        'ou_bot',
      );
      assert.equal(out2, '请让 @张三 复核');

      // 3. Chained display name containing another mention placeholder + $& / $$ + @@ avoidance
      const out3 = withoutMentions(
        '@_user_1 and @_user_2 and @_user_3',
        [
          { key: '@_user_1', id: { open_id: 'ou_fake' }, name: 'Fake@_user_2 $& $$' },
          { key: '@_user_2', id: { open_id: 'ou_bob' }, name: '@Bob' },
          { key: '@_user_3', id: { open_id: 'ou_bot' }, name: '小狐妹' },
        ],
        'ou_bot',
      );
      assert.equal(out3, '@Fake@_user_2 $& $$ and @Bob and');

      // 4. Preserves newlines around stripped bot mention and avoids double spaces on consecutive bot mentions
      const out4 = withoutMentions(
        '第一行\n@_user_1\n第二行 @_user_1 @_user_1 结尾',
        [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小狐妹' }],
        'ou_bot',
      );
      assert.equal(out4, '第一行\n\n第二行 结尾');
    });

    test('B3: feishuResourceStream / feishuFileSource rejects Title-Case Content-Length and CONTENT-LENGTH pre-stream', async () => {
      for (const headerName of ['Content-Length', 'CONTENT-LENGTH', 'content-length']) {
        let streamReadStarted = false;
        const client = createFakeFeishuClient({
          resourceGet: async () => ({
            headers: { [headerName]: '524288000' },
            getReadableStream: () => new Readable({
              read() {
                streamReadStarted = true;
                this.push(Buffer.alloc(64));
                this.push(null);
              },
            }),
          }),
        });
        const inbound = extractInboundMessage({
          message: {
            message_id: `m_b3_${headerName}`,
            chat_id: 'oc_p2p',
            message_type: 'file',
            content: JSON.stringify({ file_key: 'fk_b3', file_name: 'huge.bin' }),
          },
        }, client);
        await assert.rejects(
          () => inbound.files[0].load({ maxBytes: 1024 }),
          (err) => err?.code === 'attachment-too-large',
          `header ${headerName} must reject with attachment-too-large`,
        );
        assert.equal(streamReadStarted, false, `header ${headerName} must reject BEFORE streaming body`);
      }
    });

    test('W1: redactSecrets scrubs JSON-quoted Basic/short Bearer, never produces [REDACTED]], is idempotent, and sorts dynamic secrets longest-first', () => {
      // 1. JSON-quoted Authorization Basic & short Bearer
      const basicOut = redactSecrets('{"Authorization": "Basic dXNlcjpwYXNz"}');
      assert.equal(basicOut, '{"Authorization": "Basic [REDACTED]"}');
      const shortBearerOut = redactSecrets('{"Authorization": "Bearer abc123"}');
      assert.equal(shortBearerOut, '{"Authorization": "Bearer [REDACTED]"}');

      // 2. Query string + key=value produces exact [REDACTED] (NEVER [REDACTED]])
      const wsUrl = 'ws://host/v2?ticket=abc&access_key=def&device_id=12345&ok=1';
      const wsOut = redactSecrets(wsUrl);
      assert.equal(wsOut, 'ws://host/v2?ticket=[REDACTED]&access_key=[REDACTED]&device_id=[REDACTED]&ok=1');
      assert.ok(!wsOut.includes('[REDACTED]]'));

      // 3. Strict idempotency f(f(x)) === f(x) across all formats
      for (const sample of [
        basicOut,
        shortBearerOut,
        wsOut,
        'boom app_secret=my$ecret+*(val)',
        '{"tenant_access_token":"t-g104abcde1234567890"}',
      ]) {
        const once = redactSecrets(sample);
        assert.equal(redactSecrets(once), once, `redactSecrets must be idempotent for: ${sample}`);
        assert.ok(!once.includes('[REDACTED]]'));
      }

      // 4. Overlapping dynamic secrets: shorter registered first, longer registered second -> longer masked completely
      registerKnownSecret('secret123');
      registerKnownSecret('secret123_extended_tail');
      try {
        const out = redactSecrets('leaked=secret123_extended_tail and short=secret123');
        assert.equal(out, 'leaked=[REDACTED] and short=[REDACTED]');
        assert.ok(!out.includes('_extended_tail'));
      } finally {
        unregisterKnownSecret('secret123');
        unregisterKnownSecret('secret123_extended_tail');
      }
    });

    test('W2: /stop immediately aborts DM B waiting on shared #withChatLock without disrupting DM A, creating a card, calling ask(), or enqueuing deferred delivery', async () => {
      const orca = createFakeOrcaHost();
      const state = new OrcaStorageSessionStore(orca, 'bot_w2');
      const client = createFakeFeishuClient();
      let releaseTurnA;
      let turnAStarted;
      const turnAStartedP = new Promise((r) => { turnAStarted = r; });
      const askCalls = [];

      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-shared', title: 'Home', home: true }),
          ask: async (chatId, prompt) => {
            askCalls.push(prompt);
            if (prompt === 'task-A') {
              turnAStarted();
              await new Promise((r) => { releaseTurnA = r; });
              return { chatId, text: 'answer-A', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
            }
            return { chatId, text: `answer:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_user_a', 'ou_user_b']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });

      // DM A acquires shared Home Chat lock
      const pA = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_a' } },
        message: { message_id: 'm_a1', chat_id: 'oc_dm_a', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'task-A' }) },
      });
      await turnAStartedP;

      // DM B enters #withChatLock waiting behind DM A
      let turnBResolved = false;
      const pB = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_b' } },
        message: { message_id: 'm_b1', chat_id: 'oc_dm_b', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'task-B' }) },
      }).then(() => { turnBResolved = true; });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(turnBResolved, false, 'DM B should be blocked waiting on shared chat lock');

      // DM B sends /stop while DM A is still running!
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_b' } },
        message: { message_id: 'm_b_stop', chat_id: 'oc_dm_b', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/stop' }) },
      });
      await pB;
      assert.equal(turnBResolved, true, 'DM B MUST resolve immediately upon /stop while DM A still holds lock');

      // Verify zero interactive progress card sent to DM B, zero ask() for task-B, STOP_TURN_NOTICE sent to DM B
      const dmBSent = client.sent.filter((m) => m.data?.receive_id === 'oc_dm_b' || m.path?.message_id === 'm_b1' || m.path?.message_id === 'm_b_stop');
      assert.ok(dmBSent.some((m) => String(m.data.content).includes('暂不支持远端强制中断')), 'STOP_TURN_NOTICE sent to DM B');
      assert.equal(dmBSent.some((m) => m.data.msg_type === 'interactive'), false, 'zero progress card created for stopped DM B');
      assert.deepEqual(askCalls, ['task-A'], 'harness.ask() must NEVER be invoked for stopped DM B');

      // Release DM A -> DM A finishes cleanly uninterrupted!
      releaseTurnA();
      await pA;
      assert.ok(client.sent.some((m) => String(m.data.content).includes('answer-A')), 'DM A completes uninterrupted');

      const sync = await state.loadSyncState();
      assert.equal(sync.deferred.length, 0, 'zero deferred deliveries created for stopped DM B');

      await bridge.dispose();
    });

    test('W3: sanitizeMarkdownURLs & formatFeishuCardMarkdown downgrade control-char-obfuscated ht\\ttps:// and strip java\\tscript:', () => {
      const badHttps = formatFeishuCardMarkdown('[bad](ht\ttps://evil.example/path)');
      assert.ok(!badHttps.includes('[bad](ht'), 'control-char obfuscated https must not remain a markdown link');
      assert.ok(badHttps.includes('bad ('));
      assert.equal(formatFeishuCardMarkdown(badHttps), badHttps, 'idempotent after downgrade');

      const badJs = formatFeishuCardMarkdown('[xss](java\tscript:alert(1))');
      assert.equal(badJs, 'xss');
    });

    test('N1–N4: stop-button card byte budget <= 24KB, spilled prompt deferred effectivePrompt, eviction cancel(), and user_id debounce separation', async () => {
      // N1: Heading-heavy 23,900B CJK step card with stop button stays <= FEISHU_CARD_MAX_BYTES (24,000B)
      const headingChunk = '# 标题行测试内容很长很长的中文说明文本\n\n正文段落用于验证字节预算严格控制。\n\n'.repeat(240);
      const chunks = splitStepStreamCardBlocks([{ kind: 'message', text: headingChunk }]);
      assert.ok(chunks.length >= 2);
      for (const chunkBlocks of chunks) {
        const runningCard = stepStreamCard(chunkBlocks, {
          status: 'running',
          stopAction: 'stop_turn:turn_12345678',
        });
        const bytes = Buffer.byteLength(runningCard, 'utf8');
        assert.ok(bytes <= FEISHU_CARD_MAX_BYTES, `running step card with stop button exceeded 24KB: ${bytes}`);
      }

      // N2: ask() returns effectivePrompt on >32KB spill, and deferredRecord.prompt stores pointerPrompt!
      const bigBody = 'Z'.repeat(2048);
      let spilledPath = null;
      const harness = new OrcaBotHarnessClient({
        maxInlinePromptBytes: 1024,
        pollIntervalMs: 10,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-spill', state: 'working', entries: [] } } };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            const textArg = args.find((a) => a.startsWith('--text=')) || '';
            const m = textArg.match(/文件路径：(\S+)/);
            if (m) spilledPath = m[1];
            return { exitCode: 0, json: { ok: true, result: { requestId: 'req-spill' } } };
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            return { exitCode: 0, json: { ok: true, result: { status: 'done', outcome: 'success' } } };
          }
          return { exitCode: 0, json: { ok: true, result: { items: [] } } };
        },
      });
      const askRes = await harness.ask('c-spill', bigBody, {
        botName: '小狐妹',
        needsYouSync: false,
      });
      assert.ok(askRes.effectivePrompt && askRes.effectivePrompt.includes('文件路径：'), 'askResult must expose effectivePrompt');
      assert.notEqual(askRes.effectivePrompt, bigBody);
      if (spilledPath) await rm(spilledPath, { force: true });

      const orcaN2 = createFakeOrcaHost();
      const stateN2 = new OrcaStorageSessionStore(orcaN2, 'bot_n2');
      const clientN2 = createFakeFeishuClient();
      const bridgeN2 = new OrcaFeishuBridge({
        client: clientN2,
        channel: new VerifiedFeishuChannel({ client: clientN2, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-n2', title: 'Home', home: true }),
          ask: async (chatId) => ({
            chatId,
            text: '',
            effectivePrompt: '[飞书超长消息已保存到本地文件]\n文件路径：/tmp/prompt-spilled.txt',
            noReply: false,
            timedOut: true,
            outcome: 'timed_out',
            waitStatus: 'timed_out',
            baselineEntries: [],
            finalSnapshotEntries: [],
          }),
        },
        state: stateN2,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridgeN2.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_n2', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: bigBody }) },
      });
      const syncN2 = await stateN2.loadSyncState();
      assert.equal(syncN2.deferred.length, 1);
      assert.equal(syncN2.deferred[0].prompt, '[飞书超长消息已保存到本地文件]\n文件路径：/tmp/prompt-spilled.txt');
      await bridgeN2.dispose();

      // N3: Forced eviction of >50 active non-terminal QR registrations cancels evicted manager cleanly
      const orcaN3 = createFakeOrcaHost();
      const regSignals = [];
      const ctrlN3 = new MultiBotOrcaFeishuController({
        orca: orcaN3,
        configStore: new OrcaStorageConfigStore(orcaN3),
        sessionStoreFactory: (id) => new OrcaStorageSessionStore(orcaN3, id),
        credentials: {
          protection: async () => 'os-keyring',
          get: async () => null,
          set: async () => {},
          delete: async () => {},
        },
        harness: { listBots: async () => [] },
        registerApp: async (opts) => {
          regSignals.push(opts?.signal ?? null);
          return new Promise(() => {}); // stays pending/active
        },
        createRuntime: () => ({ start: async () => {}, stop: async () => {}, getStatus: () => ({}) }),
      });
      const firstReg = ctrlN3.startRegistration({ domain: 'feishu' });
      for (let i = 0; i < 55; i += 1) {
        ctrlN3.startRegistration({ domain: 'feishu' });
      }
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(ctrlN3.registrationCount <= 50);
      assert.equal(ctrlN3.getRegistrationStatus(firstReg.id), null, 'evicted registration must be removed');
      assert.equal(regSignals[0]?.aborted, true, 'evicted non-terminal registration manager must have cancel() invoked');
      await ctrlN3.shutdown();

      // N4: Debounce bucketKey separates two user_id-only senders when open_id is absent and allowlist is '*'
      const clientN4 = createFakeFeishuClient();
      const promptsN4 = [];
      const bridgeN4 = new OrcaFeishuBridge({
        client: clientN4,
        channel: new VerifiedFeishuChannel({ client: clientN4, streamFlushIntervalMs: 0 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-n4', title: 'Home', home: true }),
          ask: async (chatId, prompt) => {
            promptsN4.push(prompt);
            return { chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          },
        },
        state: new OrcaStorageSessionStore(createFakeOrcaHost(), 'bot_n4'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['*']),
        groupResponseMode: 'all',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        inboundDebounceMs: 50,
        watcherIntervalMs: 0,
      });
      const pU1 = bridgeN4.accept({
        sender: { sender_type: 'user', sender_id: { user_id: 'u_alice' } },
        message: { message_id: 'm_u1', chat_id: 'oc_grp_n4', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'from-alice' }) },
      });
      const pU2 = bridgeN4.accept({
        sender: { sender_type: 'user', sender_id: { user_id: 'u_bob' } },
        message: { message_id: 'm_u2', chat_id: 'oc_grp_n4', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'from-bob' }) },
      });
      await Promise.all([pU1, pU2]);
      assert.equal(promptsN4.length, 2, 'two different user_id-only senders must NOT coalesce into one prompt');
      assert.ok(promptsN4[0].includes('from-alice') && !promptsN4[0].includes('from-bob'));
      assert.ok(promptsN4[1].includes('from-bob') && !promptsN4[1].includes('from-alice'));
      await bridgeN4.dispose();
    });
  });
});
