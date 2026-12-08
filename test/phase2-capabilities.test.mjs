import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { OrcaFeishuBridge } from '../src/feishu/bridge.mjs';
import {
  countMarkdownTables,
  degradeAllTablesInCardJson,
  degradeExcessMarkdownTables,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_TABLE_LIMIT,
  isCardRateLimitError,
  isCardTableLimitError,
  pruneStepPanelLines,
  questionCard,
  splitMarkdownByJsonBytes,
  splitStepStreamCardBlocks,
  STEP_STREAM_CARD_MAX_TABLES,
  STEP_STREAM_PANEL_MAX_BYTES,
  stepStreamCard,
} from '../src/feishu/feishu-cards.mjs';
import { splitStreamContent, VerifiedFeishuChannel } from '../src/feishu/feishu-channel.mjs';
import { FlushController } from '../src/feishu/flush-controller.mjs';
import { extractOutboundMediaDirectives } from '../src/feishu/message-utils.mjs';
import { OrcaBotHarnessClient } from '../src/orca/bot-harness-client.mjs';
import {
  assertSafeOutboundFilePath,
  FEISHU_MAX_FILE_BYTES,
  FEISHU_MAX_IMAGE_BYTES,
  resolveFeishuFileType,
} from '../src/shared/outbound-path.mjs';
import { createFeishuWorker } from '../dist/worker.mjs';
import { OrcaStorageSessionStore } from '../src/worker/persistence.mjs';
import { assertStrictOrcaStorageSet } from './helpers/strict-orca-storage.mjs';

function createFakeOrcaHost({ initialStorage = {}, initialSecrets = {} } = {}) {
  const storageMap = new Map(Object.entries(initialStorage));
  const secretMap = new Map(Object.entries(initialSecrets));
  const rpcHandlers = new Map();
  const eventHandlers = new Map();
  const commandHandlers = new Map();

  const orca = {
    log: () => {},
    storage: {
      async get(key) {
        const val = storageMap.get(key);
        return val === undefined ? undefined : structuredClone(val);
      },
      async set(key, value) {
        assertStrictOrcaStorageSet(key, value);
        storageMap.set(key, structuredClone(value));
      },
      async delete(key) {
        storageMap.delete(key);
      },
    },
    secrets: {
      async get(key) { return secretMap.get(key) ?? null; },
      async set(key, value) { secretMap.set(key, value); },
      async delete(key) { secretMap.delete(key); },
    },
    host: {
      has: () => true,
      async call(method) {
        if (method === 'secrets.protection') return { status: 'os-keyring' };
        return { ok: true };
      },
    },
    settings: {
      async get() { return undefined; },
      onDidChange: () => ({ dispose() {} }),
    },
    events: {
      on(name, fn) {
        if (!eventHandlers.has(name)) eventHandlers.set(name, new Set());
        eventHandlers.get(name).add(fn);
        return { dispose: () => eventHandlers.get(name)?.delete(fn) };
      },
      emit(name, payload) {
        for (const fn of eventHandlers.get(name) ?? []) fn(payload);
      },
    },
    commands: {
      register(name, fn) {
        commandHandlers.set(name, fn);
        return { dispose: () => commandHandlers.delete(name) };
      },
    },
    panels: {
      handle(name, fn) {
        rpcHandlers.set(name, fn);
        return { dispose: () => rpcHandlers.delete(name) };
      },
      post: () => {},
    },
    _storageMap: storageMap,
    _rpcHandlers: rpcHandlers,
  };
  return orca;
}

function createFakeFeishuClient() {
  let msgSeq = 0;
  let cardSeq = 0;
  let fileSeq = 0;
  let imgSeq = 0;
  const sent = [];
  const patched = [];
  const cardUpdates = [];
  const cardSettings = [];
  const deleted = [];
  const uploadedFiles = [];
  const uploadedImages = [];

  const client = {
    sent,
    patched,
    cardUpdates,
    cardSettings,
    deleted,
    uploadedFiles,
    uploadedImages,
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
        file: {
          create: async (req) => {
            const key = `file_v3_${++fileSeq}`;
            uploadedFiles.push({ key, ...req });
            return { file_key: key };
          },
        },
        image: {
          create: async (req) => {
            const key = `img_v3_${++imgSeq}`;
            uploadedImages.push({ key, ...req });
            return { image_key: key };
          },
        },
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

function makeFakeLarkSdk(sharedClient) {
  let activeDispatcher = null;
  return {
    Domain: { Feishu: 'feishu', Lark: 'lark' },
    LoggerLevel: { info: 2 },
    defaultHttpInstance: {
      request: async () => ({ code: 0, data: {} }),
      get: async () => ({ code: 0, data: {} }),
      post: async () => ({ code: 0, data: {} }),
      put: async () => ({ code: 0, data: {} }),
      patch: async () => ({ code: 0, data: {} }),
      delete: async () => ({ code: 0, data: {} }),
      head: async () => ({ code: 0, data: {} }),
      options: async () => ({ code: 0, data: {} }),
    },
    Client: class {
      constructor() {
        return sharedClient;
      }
    },
    EventDispatcher: class {
      register(handlers) {
        activeDispatcher = handlers;
        return this;
      }
    },
    WSClient: class {
      #opts;
      constructor(opts) { this.#opts = opts; }
      async start() {
        setTimeout(() => this.#opts.onReady?.(), 5);
      }
      close() {}
      getConnectionStatus() { return { state: 'connected' }; }
    },
    getDispatcher: () => activeDispatcher,
  };
}

function p2pTextEvent(messageId, text, { chatId = 'oc_dm_1', openId = 'ou_owner_1' } = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text }),
    },
  };
}

function groupMentionTextEvent(messageId, text, { chatId = 'oc_grp_1', openId = 'ou_owner_1', botOpenId = 'ou_bot_1', threadId = null } = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      ...(threadId ? { thread_id: threadId } : {}),
      message_type: 'text',
      create_time: String(Date.now()),
      mentions: [{ key: '@_user_1', id: { open_id: botOpenId } }],
      content: JSON.stringify({ text: `@_user_1 ${text}` }),
    },
  };
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('Phase 2 — Core Capability Loop', () => {
  // ══════════════════════════════════════════════════════════════════════
  // 1. P1-1: UTF-8 JSON Byte Chunking, Table Limit = 3, 230099/11310, Panel Cap
  // ══════════════════════════════════════════════════════════════════════
  describe('[P1-1] Exact UTF-8 JSON Byte Chunking, Table Limit = 3, 230099/11310 & Panel Cap', () => {
    test('chunks 12,000 CJK chars (36KB UTF-8) strictly <= 24,000 JSON UTF-8 bytes without splitting surrogate pairs', () => {
      assert.equal(FEISHU_CARD_TABLE_LIMIT, 3);
      assert.equal(STEP_STREAM_CARD_MAX_TABLES, 3);

      const cjk = '测'.repeat(12_000);
      assert.equal(Buffer.byteLength(cjk, 'utf8'), 36_000);

      const streamChunks = splitStreamContent(cjk);
      assert.ok(streamChunks.length >= 2);
      assert.equal(streamChunks.join(''), cjk);
      for (const chunk of streamChunks) {
        const payloadBytes = Buffer.byteLength(
          JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: chunk }] } }),
          'utf8',
        );
        assert.ok(payloadBytes <= FEISHU_CARD_MAX_BYTES, `Chunk exceeded 24KB: ${payloadBytes}`);
      }

      // Emoji surrogate pair boundary safety
      const emojis = '🚀🎉🔥'.repeat(2_500);
      const emojiChunks = splitMarkdownByJsonBytes(emojis, 4_000);
      assert.ok(emojiChunks.length >= 4);
      assert.equal(emojiChunks.join(''), emojis);
      for (const chunk of emojiChunks) {
        assert.equal(hasLoneSurrogate(chunk), false, 'Found lone surrogate after split!');
      }
    });

    test('preserves Markdown fenced code blocks across splits within UTF-8 JSON byte budget', () => {
      const codeLines = Array.from({ length: 180 }, (_, i) => `const item_${i} = "这是一段很长的中文测试代码行_${i}";`).join('\n');
      const md = `前导说明\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\n结尾说明`;

      const chunks = splitMarkdownByJsonBytes(md, 4_000);
      assert.ok(chunks.length >= 3);
      for (const chunk of chunks) {
        const bytes = Buffer.byteLength(
          JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: chunk }] } }),
          'utf8',
        );
        assert.ok(bytes <= 4_000, `Code fence chunk exceeded budget: ${bytes}`);
        // Every chunk must have balanced ``` fences!
        const fenceMatches = chunk.match(/^ {0,3}```/gm) ?? [];
        assert.equal(fenceMatches.length % 2, 0, `Unbalanced fence in chunk:\n${chunk.slice(0, 120)}`);
      }
      // Reopened chunk preserves language tag `ts`
      assert.ok(chunks[1].startsWith('```ts\n'));
    });

    test('degrades tables #4+ into fenced code blocks (leaving <= 3 tables), preserves existing fences, and retries 230099/11310 with all tables degraded', async () => {
      const makeTable = (n) => `| H${n}A | H${n}B |\n| --- | --- |\n| r${n}a | r${n}b |`;
      const fiveTables = [1, 2, 3, 4, 5].map(makeTable).join('\n\n');
      assert.equal(countMarkdownTables(fiveTables), 5);

      const degraded = degradeExcessMarkdownTables(fiveTables, FEISHU_CARD_TABLE_LIMIT);
      assert.equal(countMarkdownTables(degraded), 3);
      assert.match(degraded, /```text\n\| H4A \| H4B \|/);
      assert.match(degraded, /```text\n\| H5A \| H5B \|/);

      // stepStreamCard enforces max 3 tables per single card
      const cardJson = stepStreamCard([{ kind: 'message', text: fiveTables }], { status: 'completed' });
      const parsed = JSON.parse(cardJson);
      const mdContent = parsed.body.elements.find((e) => e.tag === 'markdown')?.content ?? '';
      assert.equal(countMarkdownTables(mdContent), 3);

      // Classifier checks
      assert.equal(isCardTableLimitError({ response: { data: { code: 230099, msg: 'ErrCode: 11310: card table number over limit' } } }), true);
      assert.equal(isCardTableLimitError({ code: 11310 }), true);
      assert.equal(isCardTableLimitError({ code: 230099, msg: '200570 card contains invalid image keys' }), false);

      // All-table degradation in card JSON
      const allDegradedJson = degradeAllTablesInCardJson(cardJson);
      const allDegradedParsed = JSON.parse(allDegradedJson);
      assert.equal(countMarkdownTables(allDegradedParsed.body.elements[0].content), 0);

      // End-to-end 230099/11310 retry in VerifiedFeishuChannel.stream AND bridge.#sendCard
      const client = createFakeFeishuClient();
      let streamContentAttempts = 0;
      client.cardkit.v1.cardElement.content = async (req) => {
        streamContentAttempts += 1;
        client.cardUpdates.push(req);
        if (streamContentAttempts === 1 && countMarkdownTables(req.data.content) > 0) {
          throw Object.assign(new Error('card table number over limit'), {
            response: { data: { code: 230099, msg: 'ErrCode: 11310: card table number over limit' } },
          });
        }
        return { code: 0 };
      };
      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });
      await channel.stream('oc_1', {
        markdown: async (ctrl) => {
          await ctrl.setContent(`${makeTable(1)}\n\n${makeTable(2)}`, { final: true });
        },
      });
      assert.equal(streamContentAttempts, 2);
      assert.equal(countMarkdownTables(client.cardUpdates[1].data.content), 0);
    });

    test('secondary-splits single oversized block in splitStepStreamCardBlocks and caps toolBlock.lines to <= 12KB', () => {
      const hugeText = '这是一段超长单块文本，用于验证二次分块。'.repeat(700);
      const chunks = splitStepStreamCardBlocks([{ kind: 'message', text: hugeText }]);
      assert.ok(chunks.length >= 2);
      for (const chunkBlocks of chunks) {
        const cardJson = stepStreamCard(chunkBlocks, { status: 'completed' });
        assert.ok(Buffer.byteLength(cardJson, 'utf8') <= FEISHU_CARD_MAX_BYTES);
      }

      const manyTools = Array.from({ length: 400 }, (_, i) => `- \`tool_runner_${i}_with_long_description_日志记录\` (completed)`);
      const pruned = pruneStepPanelLines(manyTools, { maxBytes: STEP_STREAM_PANEL_MAX_BYTES, kind: 'tools' });
      assert.ok(pruned.omitted > 0);
      assert.ok(Buffer.byteLength(pruned.lines.join('\n'), 'utf8') <= STEP_STREAM_PANEL_MAX_BYTES);
      assert.match(pruned.lines[0], /已省略前 \d+ 条工具记录/);
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // 2. P1-2: FlushController, pollOnce Batching & 230020 Rate-Limit Backoff
  // ══════════════════════════════════════════════════════════════════════
  describe('[P1-2] FlushController Throttling, pollOnce Batching & 230020 Backoff', () => {
    test('FlushController enforces mutual exclusion, minInterval, latest-wins coalescing, flushFinal & clean cancel', async () => {
      let nowMs = 1_000;
      const timers = new Map();
      let nextTimerId = 1;
      const setTimeoutFn = (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, at: nowMs + ms });
        return id;
      };
      const clearTimeoutFn = (id) => timers.delete(id);
      const advance = async (ms) => {
        nowMs += ms;
        for (const [id, entry] of [...timers.entries()]) {
          if (entry.at <= nowMs) {
            timers.delete(id);
            entry.fn();
          }
        }
        await new Promise((r) => setImmediate(r));
      };

      let inFlight = 0;
      let maxInFlight = 0;
      let releaseFirst;
      const delivered = [];
      const fc = new FlushController({
        minIntervalMs: 600,
        now: () => nowMs,
        setTimeoutFn,
        clearTimeoutFn,
        flush: async (payload, meta) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (delivered.length === 0) {
            await new Promise((r) => { releaseFirst = r; });
          }
          delivered.push({ payload, meta });
          inFlight -= 1;
        },
      });

      // Rapid burst while first flush is in-flight -> coalesces to latest-wins ('v4')
      fc.schedule('v1');
      fc.schedule('v2');
      fc.schedule('v3');
      fc.schedule('v4');
      assert.equal(inFlight, 1);
      releaseFirst();
      await new Promise((r) => setImmediate(r));
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].payload, 'v1');
      assert.equal(maxInFlight, 1);

      // Still cooling down (<600ms) -> not yet flushed
      await advance(300);
      assert.equal(delivered.length, 1);

      // Past 600ms -> coalesced latest ('v4') delivered (v2/v3 skipped!)
      await advance(350);
      assert.equal(delivered.length, 2);
      assert.equal(delivered[1].payload, 'v4');

      // flushFinal delivers guaranteed final frame
      await fc.flushFinal('FINAL');
      assert.equal(delivered.length, 3);
      assert.equal(delivered[2].payload, 'FINAL');
      assert.equal(delivered[2].meta.isFinal, true);

      // Cancel leaves zero dangling timers
      fc.schedule('later');
      fc.cancel();
      assert.equal(timers.size, 0);
    });

    test('230020 rate-limit on intermediate update backs off without aborting stream/recalling card, and retries final frame cleanly', async () => {
      assert.equal(isCardRateLimitError({ response: { data: { code: 230020 } } }), true);
      assert.equal(isCardRateLimitError({ status: 429 }), true);

      const client = createFakeFeishuClient();
      let calls = 0;
      client.cardkit.v1.cardElement.content = async (req) => {
        calls += 1;
        client.cardUpdates.push(req);
        // Call 1 (intermediate) -> 230020 rate limit; Call 2 (first final attempt) -> 230020; Call 3 -> succeeds!
        if (calls === 1 || calls === 2) {
          throw Object.assign(new Error('Feishu rate limited 230020'), {
            response: { data: { code: 230020, msg: 'frequency limit' } },
          });
        }
        return { code: 0 };
      };

      const channel = new VerifiedFeishuChannel({
        client,
        streamFlushIntervalMs: 10,
        streamMaxBackoffMs: 50,
        finalRetryBaseMs: 5,
        finalMaxRetries: 3,
      });

      const receipt = await channel.stream('oc_1', {
        markdown: async (ctrl) => {
          await ctrl.setContent('intermediate frame 1');
          await new Promise((r) => setTimeout(r, 15));
          await ctrl.setContent('Final Answer After Rate Limit', { final: true });
        },
      });

      assert.equal(receipt.providerMessageIds.length, 1);
      assert.equal(client.deleted.length, 0, 'Card must NOT be recalled on intermediate 230020!');
      assert.equal(calls, 3);
      assert.equal(client.cardUpdates.at(-1).data.content, 'Final Answer After Rate Limit');
    });

    test('pollOnce collapses a burst of 6 tool calls into a single onProgressBatch render', async () => {
      let readCount = 0;
      const baseline = [{ kind: 'message', role: 'user', text: 'old' }];
      const sixTools = Array.from({ length: 6 }, (_, i) => ({
        kind: 'tool',
        name: `tool_${i}`,
        state: 'completed',
      }));
      const client = new OrcaBotHarnessClient({
        pollIntervalMs: 10,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            readCount += 1;
            if (readCount === 1) {
              return { exitCode: 0, json: { ok: true, result: { state: 'idle', entries: baseline } } };
            }
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  state: 'done',
                  entries: [
                    ...baseline,
                    { kind: 'message', role: 'user', text: 'run 6 tools' },
                    ...sixTools,
                    { kind: 'message', role: 'assistant', text: 'All 6 done!' },
                  ],
                },
              },
            };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            return { exitCode: 0, json: { ok: true, result: { requestId: 'req_batch' } } };
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            await new Promise((r) => setTimeout(r, 25));
            return { exitCode: 0, json: { ok: true, result: { status: 'done', outcome: 'success' } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const batches = [];
      const res = await client.ask('chat-batch', 'run 6 tools', {
        botName: '小狐妹',
        needsYouSync: false,
        pollIntervalMs: 10,
        onProgressBatch: async (batch) => {
          batches.push(batch);
        },
      });

      assert.equal(res.text, 'All 6 done!');
      assert.equal(batches.length, 1, 'All 6 tools + assistant text in one poll collapsed into 1 batch');
      assert.equal(batches[0].tools.length, 6);
      assert.equal(batches[0].assistantText, 'All 6 done!');
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // 3. P0-3: Outbound Media, Safe Path Validation & RPCs
  // ══════════════════════════════════════════════════════════════════════
  describe('[P0-3] Outbound File / Image / Rich Media Wiring & Safe Path Validation', () => {
    test('maps all 7 Feishu file_types accurately and rejects 0-byte & oversized files before upload', async () => {
      assert.equal(resolveFeishuFileType('voice.opus'), 'opus');
      assert.equal(resolveFeishuFileType('demo.MP4'), 'mp4');
      assert.equal(resolveFeishuFileType('report.pdf'), 'pdf');
      assert.equal(resolveFeishuFileType('a.doc'), 'doc');
      assert.equal(resolveFeishuFileType('b.docx'), 'doc');
      assert.equal(resolveFeishuFileType('c.xls'), 'xls');
      assert.equal(resolveFeishuFileType('d.xlsx'), 'xls');
      assert.equal(resolveFeishuFileType('e.ppt'), 'ppt');
      assert.equal(resolveFeishuFileType('f.pptx'), 'ppt');
      assert.equal(resolveFeishuFileType('archive.zip'), 'stream');

      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });

      // 0-byte rejected before calling SDK
      await assert.rejects(
        () => channel.sendFile('oc_1', { artifactId: 'a1', deliveryKey: 'd1', fileName: 'empty.pdf', bytes: Buffer.alloc(0) }),
        (err) => err.code === 'file_empty',
      );
      // >30MiB file rejected before calling SDK
      await assert.rejects(
        () => channel.sendFile('oc_1', { artifactId: 'a2', deliveryKey: 'd2', fileName: 'huge.zip', bytes: Buffer.alloc(FEISHU_MAX_FILE_BYTES + 1) }),
        (err) => err.code === 'file_too_large',
      );
      // >10MiB image rejected before calling SDK
      await assert.rejects(
        () => channel.sendImage('oc_1', { artifactId: 'a3', deliveryKey: 'd3', fileName: 'huge.png', bytes: Buffer.alloc(FEISHU_MAX_IMAGE_BYTES + 1) }),
        (err) => err.code === 'file_too_large',
      );
      assert.equal(client.uploadedFiles.length, 0);
      assert.equal(client.uploadedImages.length, 0);

      // Valid PDF + MP4 (with duration) + open_id target
      const pdfReceipt = await channel.sendFile('ou_user_1', {
        artifactId: 'a4',
        deliveryKey: 'd4',
        fileName: 'spec.pdf',
        bytes: Buffer.from('%PDF-1.4 test'),
      }, { receiveIdType: 'open_id' });
      assert.equal(pdfReceipt.fileType, 'pdf');
      assert.equal(client.uploadedFiles[0].data.file_type, 'pdf');
      assert.equal(client.sent[0].params.receive_id_type, 'open_id');

      const mp4Receipt = await channel.sendFile('oc_1', {
        artifactId: 'a5',
        deliveryKey: 'd5',
        fileName: 'clip.mp4',
        bytes: Buffer.from('mp4bytes'),
      }, { durationMs: 4200 });
      assert.equal(mp4Receipt.fileType, 'mp4');
      assert.equal(client.uploadedFiles[1].data.file_type, 'mp4');
      assert.equal(client.uploadedFiles[1].data.duration, 4200);
    });

    test('assertSafeOutboundFilePath enforces allowed roots, blocks .. traversal, symlink escapes, sensitive files, dirs & empty files', async () => {
      const allowedRoot = await mkdtemp(join(tmpdir(), 'orca-feishu-safe-root-'));
      const outsideRoot = await mkdtemp(join(tmpdir(), 'orca-feishu-outside-root-'));
      try {
        const safeFile = join(allowedRoot, 'bundle.zip');
        const emptyFile = join(allowedRoot, 'empty.zip');
        const envFile = join(allowedRoot, '.env');
        const pemFile = join(allowedRoot, 'private.pem');
        const botJson = join(allowedRoot, 'bot.json');
        const sshDir = join(allowedRoot, '.ssh');
        const outsideSecret = join(outsideRoot, 'secret.txt');
        const escapeLink = join(allowedRoot, 'escape.txt');
        const subDir = join(allowedRoot, 'subdir');

        await writeFile(safeFile, 'zip-content');
        await writeFile(emptyFile, '');
        await writeFile(envFile, 'SECRET=1');
        await writeFile(pemFile, 'PRIVATE KEY');
        await writeFile(botJson, '{}');
        await mkdir(sshDir, { recursive: true });
        await writeFile(join(sshDir, 'id_ed25519'), 'ssh-key');
        await writeFile(outsideSecret, 'outside');
        await symlink(outsideSecret, escapeLink);
        await mkdir(subDir, { recursive: true });

        // Safe pass
        const info = await assertSafeOutboundFilePath(safeFile, { allowedDirs: [allowedRoot] });
        assert.equal(info.fileName, 'bundle.zip');
        assert.equal(info.fileType, 'stream');

        // `..` traversal blocked
        await assert.rejects(
          () => assertSafeOutboundFilePath(join(allowedRoot, '..', 'etc', 'passwd'), { allowedDirs: [allowedRoot] }),
          (err) => err.code === 'path_not_allowed' || err.code === 'file_not_found',
        );
        // Outside root blocked
        await assert.rejects(
          () => assertSafeOutboundFilePath(outsideSecret, { allowedDirs: [allowedRoot] }),
          (err) => err.code === 'path_not_allowed',
        );
        // Symlink escape blocked
        await assert.rejects(
          () => assertSafeOutboundFilePath(escapeLink, { allowedDirs: [allowedRoot] }),
          (err) => err.code === 'path_not_allowed',
        );
        // Sensitive files denied EVEN inside allowed root
        for (const bad of [envFile, pemFile, botJson, join(sshDir, 'id_ed25519')]) {
          await assert.rejects(
            () => assertSafeOutboundFilePath(bad, { allowedDirs: [allowedRoot] }),
            (err) => err.code === 'sensitive_path_denied',
          );
        }
        // Directory & empty file rejected
        await assert.rejects(
          () => assertSafeOutboundFilePath(subDir, { allowedDirs: [allowedRoot] }),
          (err) => err.code === 'not_regular_file',
        );
        await assert.rejects(
          () => assertSafeOutboundFilePath(emptyFile, { allowedDirs: [allowedRoot] }),
          (err) => err.code === 'file_empty',
        );
      } finally {
        await rm(allowedRoot, { recursive: true, force: true });
        await rm(outsideRoot, { recursive: true, force: true });
      }
    });

    test('bridge uploads safe local images inline to img_key, degrades .svg to sendFile, sends explicit [feishu-file:...] directives, ignores code fences, and NEVER uploads normal file:// citation links', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'orca-feishu-media-'));
      try {
        const pngPath = join(workDir, 'chart shot.png');
        const svgPath = join(workDir, 'diagram.svg');
        const zipPath = join(workDir, 'release.zip');
        const pdfPath = join(workDir, 'report.pdf');
        const srcPath = join(workDir, 'bridge.mjs');
        const sshDir = join(workDir, '.ssh');
        const secretPngPath = join(sshDir, 'leak.png');
        const envPath = join(workDir, '.env');
        await mkdir(sshDir, { recursive: true });
        await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
        await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
        await writeFile(zipPath, 'PK\x03\x04zipdata');
        await writeFile(pdfPath, '%PDF-1.4 report');
        await writeFile(srcPath, 'export const ok = true;');
        await writeFile(secretPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
        await writeFile(envPath, 'TOKEN=secret');

        const replyMarkdown = [
          '请查收结果：',
          `查看源码 [bridge.mjs](file://${srcPath}) 和 [report.pdf](file://${pdfPath})。`,
          `![图表](file://${encodeURI(pngPath)})`,
          `![矢量图](${svgPath})`,
          `![被拦截](${secretPngPath})`,
          '```md',
          `![代码内不上传](${pngPath})`,
          `[feishu-file:${zipPath}]`,
          '```',
          `行内代码 \`[feishu-file:${pdfPath}]\` 也不上传。`,
          `[feishu-file:${zipPath}]`,
          `[feishu-file:${envPath}]`,
          `<!-- feishu-file: ${pdfPath} -->`,
        ].join('\n\n');

        // Verify parser directly
        const parsed = extractOutboundMediaDirectives(replyMarkdown);
        assert.equal(parsed.files.length, 3);
        assert.equal(parsed.localImages.length, 3);
        assert.ok(parsed.text.includes(`[bridge.mjs](file://${srcPath})`));

        const client = createFakeFeishuClient();
        const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 });
        const orca = createFakeOrcaHost();
        const state = new OrcaStorageSessionStore(orca, 'bot_media');

        const bridge = new OrcaFeishuBridge({
          client,
          channel,
          harness: {
            listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
            getHomeChat: async () => ({ id: 'home-media', title: 'Home', home: true }),
            ask: async (chatId) => ({
              chatId,
              text: replyMarkdown,
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
            }),
          },
          state,
          status: { ready: true },
          allowedSenderOpenIds: new Set(['ou_owner_1']),
          defaultOrcaBot: '小狐妹',
          presentationMode: 'post',
          allowedOutboundDirs: [workDir],
          watcherIntervalMs: 0,
        });

        await bridge.accept(p2pTextEvent('m_media_1', '把图表和打包发给我'));
        await bridge.dispose();

        // 1. Local PNG uploaded via im.v1.image.create and embedded as img_v3_1 inline in card!
        assert.equal(client.uploadedImages.length, 1);
        const cardSent = client.sent.find((m) => m.data.msg_type === 'interactive' && String(m.data.content).includes('请查收结果'));
        assert.ok(cardSent, 'Main reply card must be delivered');
        const cardContent = String(cardSent.data.content);
        assert.ok(cardContent.includes('![图表](img_v3_1)'), 'PNG must render inline via uploaded img_key');
        assert.ok(cardContent.includes('SVG 已作为附件发送'));
        assert.ok(cardContent.includes('图片未上传：敏感路径已拦截'));
        assert.ok(cardContent.includes('bridge.mjs') && cardContent.includes(`file://${srcPath}`), 'Ordinary file:// citation link text preserved in card');
        assert.ok(!cardContent.includes(`[bridge.mjs](file://${srcPath})`), 'Unsafe file:// markdown href sanitized for Feishu Card 2.0');
        assert.ok(!cardContent.includes(`[feishu-file:${zipPath}]\n`), 'Explicit directive stripped outside code fence');

        // 2. Uploaded files: ONLY release.zip (stream) + report.pdf (pdf) + diagram.svg (stream) — NEVER bridge.mjs or .env!
        const uploadedNames = client.uploadedFiles.map((f) => f.data.file_name);
        assert.deepEqual(uploadedNames.sort(), ['diagram.svg', 'release.zip', 'report.pdf']);
        assert.equal(client.uploadedFiles.find((f) => f.data.file_name === 'report.pdf').data.file_type, 'pdf');
        assert.equal(uploadedFilesHas(client.uploadedFiles, 'bridge.mjs'), false);
        assert.equal(uploadedFilesHas(client.uploadedFiles, '.env'), false);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });

    test('Worker RPCs message.send, message.sendFile, and message.sendImage validate params, enforce safe paths, and deliver cleanly', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'orca-feishu-rpc-'));
      const pngPath = join(workDir, 'shot.png');
      const pdfPath = join(workDir, 'doc.pdf');
      await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
      await writeFile(pdfPath, '%PDF-1.7 body');

      const client = createFakeFeishuClient();
      const fakeLark = makeFakeLarkSdk(client);
      const botId = 'bot_rpc_1';
      const orca = createFakeOrcaHost({
        initialStorage: {
          'feishu.bots.v1': [{
            id: botId,
            appId: 'cli_rpc_123456',
            secretRef: `feishu_app_secret_${botId}`,
            domain: 'feishu',
            botName: 'RPC Bot',
            botOpenId: 'ou_bot_rpc',
            ownerOpenIds: ['ou_owner_1'],
            defaultOrcaBot: '小狐妹',
            allowedOutboundDirs: [workDir],
            enabled: true,
          }],
        },
        initialSecrets: {
          [`feishu_app_secret_${botId}`]: 'sec_rpc_secret',
        },
      });

      const worker = await createFeishuWorker(orca, {
        lark: fakeLark,
        autoDiscoverBots: false,
        harness: new OrcaBotHarnessClient({
          execRunner: async (_bin, args) => {
            if (args[0] === 'status') {
              return { exitCode: 0, json: { ok: true, result: { runtime: { state: 'ready', reachable: true } } } };
            }
            return { exitCode: 0, json: { ok: true, result: { bots: [] } } };
          },
        }),
      });

      try {
        const callRpc = (name, input) => orca._rpcHandlers.get(name)(input, {});

        // Structured validation errors
        await assert.rejects(() => callRpc('message.send', { botId: 'missing', chatId: 'oc_1', text: 'hi' }), (e) => e.code === 'bot_not_found');
        await assert.rejects(() => callRpc('message.send', { botId, text: 'hi' }), (e) => e.code === 'invalid_params');
        await assert.rejects(() => callRpc('message.send', { botId, chatId: 'oc_1', text: '   ' }), (e) => e.code === 'invalid_params');

        // message.send markdown (card) & text
        const sendMd = await callRpc('message.send', { botId, chatId: 'oc_1', text: '**Hello** from RPC', title: '通知' });
        assert.ok(sendMd.messageId);
        assert.equal(sendMd.format, 'markdown');

        const sendTxt = await callRpc('message.send', { botId, openId: 'ou_owner_1', text: 'Plain text', format: 'text' });
        assert.ok(sendTxt.messageId);
        assert.equal(sendTxt.format, 'text');

        // message.sendFile
        const fileRes = await callRpc('message.sendFile', { botId, chatId: 'oc_1', filePath: pdfPath });
        assert.equal(fileRes.fileName, 'doc.pdf');
        assert.equal(fileRes.fileType, 'pdf');
        assert.ok(fileRes.fileKey);
        assert.ok(fileRes.messageId);

        // message.sendImage
        const imgRes = await callRpc('message.sendImage', { botId, openId: 'ou_owner_1', imagePath: pngPath });
        assert.equal(imgRes.fileName, 'shot.png');
        assert.ok(imgRes.imageKey);
        assert.ok(imgRes.messageId);

        // Disallowed path rejected
        await assert.rejects(
          () => callRpc('message.sendFile', { botId, chatId: 'oc_1', filePath: '/etc/hosts' }),
          (e) => e.code === 'path_not_allowed',
        );

        // Stopped bot returns bot_not_connected
        await worker.controller.stopBot(botId);
        await assert.rejects(
          () => callRpc('message.send', { botId, chatId: 'oc_1', text: 'after stop' }),
          (e) => e.code === 'bot_not_connected',
        );
      } finally {
        await worker.dispose();
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // 4. P1-3: Persistent Needs You Interactions & Multi-Select Cards
  // ══════════════════════════════════════════════════════════════════════
  describe('[P1-3] Persistent Needs You Interactions & Multi-Select Card Form', () => {
    test('Needs you interaction survives simulated worker restart, guards concurrent double-click, and keeps retry buttons on delivery failure', async () => {
      const orca = createFakeOrcaHost();
      const client1 = createFakeFeishuClient();
      const state1 = new OrcaStorageSessionStore(orca, 'bot_ny');

      const nyItem = {
        itemNumber: 42,
        title: '上线审批',
        botName: '小狐妹',
        chatId: 'chat-home-42',
        eventId: 'ev_42',
        context: '请确认上线方案',
        questions: [{
          prompt: '是否立即发布？',
          multi: false,
          options: [
            { label: '立即发布', recommended: true },
            { label: '暂缓发布', recommended: false },
          ],
        }],
      };

      const bridge1 = new OrcaFeishuBridge({
        client: client1,
        channel: new VerifiedFeishuChannel({ client: client1, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'chat-home-42', title: 'Home', home: true }),
          ask: async (chatId, _prompt, { onNeedsYou }) => {
            await onNeedsYou(nyItem);
            return { chatId, text: '', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [nyItem] };
          },
          answerNeedsYouItem: async () => ({ ok: true }),
        },
        state: state1,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge1.init();
      await bridge1.accept(p2pTextEvent('m_ny_1', '准备发布'));
      await bridge1.dispose();

      // Extract interactionId from the rendered question card
      const qCardSent = client1.sent.find((m) => String(m.data.content).includes('answer:ny_42_'));
      assert.ok(qCardSent, 'Question card must have been sent');
      const actionMatch = String(qCardSent.data.content).match(/answer:(ny_42_[a-z0-9]+):0:立即发布/);
      assert.ok(actionMatch, 'Must contain interaction action value');
      const interactionId = actionMatch[1];

      // Simulate full worker restart: brand-new store & bridge reading ONLY from persisted storage!
      const client2 = createFakeFeishuClient();
      const state2 = new OrcaStorageSessionStore(orca, 'bot_ny');
      let answerCalls = 0;
      let shouldFailOnce = true;
      let releaseSlowAnswer = null;

      const bridge2 = new OrcaFeishuBridge({
        client: client2,
        channel: new VerifiedFeishuChannel({ client: client2, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'chat-home-42', title: 'Home', home: true }),
          answerNeedsYouItem: async (itemNum, answer) => {
            answerCalls += 1;
            if (shouldFailOnce) {
              shouldFailOnce = false;
              throw new Error('temporary Orca CLI error');
            }
            if (releaseSlowAnswer) {
              await releaseSlowAnswer;
            }
            return { ok: true, itemNumber: itemNum, answer };
          },
        },
        state: state2,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 0,
      });

      const makeClick = (eventId) => ({
        event_id: eventId,
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: qCardSent.id },
        action: { value: { action: `answer:${interactionId}:0:立即发布` } },
      });

      // Attempt 1 after restart: delivery fails -> NEVER says "已过期", NEVER patches card to "已回答", remains retryable!
      await bridge2.onCardAction(makeClick('ev_click_1'));
      assert.equal(answerCalls, 1);
      assert.equal(client2.patched.length, 0, 'Card must NOT be patched to Answered when Orca delivery fails');
      assert.ok(client2.sent.some((m) => String(m.data.content).includes('卡片仍保留可重试')));

      // Attempt 2: concurrent double-click with two distinct event_ids while delivery is in flight -> only 1 Orca call!
      let finishSecond;
      releaseSlowAnswer = new Promise((r) => { finishSecond = r; });
      const p1 = bridge2.onCardAction(makeClick('ev_click_2a'));
      const p2 = bridge2.onCardAction(makeClick('ev_click_2b'));
      await new Promise((r) => setTimeout(r, 15));
      finishSecond();
      await Promise.all([p1, p2]);
      await bridge2.dispose();

      assert.equal(answerCalls, 2, 'Concurrent double-click must be guarded by in-flight lock');
      assert.equal(client2.patched.length, 1);
      assert.ok(String(client2.patched[0].data.content).includes('已回答'));
    });

    test('multi: true renders toggle checkboxes, rejects empty submit, persists toggles across restart, and supports multi-decision + custom answer', async () => {
      // Verify card structure directly
      const cardStr = questionCard({
        interactionId: 'ny_multi_1',
        header: '多选测试',
        question: '选择要启用的模块',
        options: [
          { label: '模块 A', recommended: true },
          { label: '模块 B', recommended: false },
          { label: '模块 C', recommended: false },
        ],
        index: 0,
        total: 2,
        multi: true,
        selectedIndices: [0, 2],
      });
      assert.ok(cardStr.includes('☑ 1. 模块 A（推荐）'));
      assert.ok(cardStr.includes('☐ 2. 模块 B'));
      assert.ok(cardStr.includes('☑ 3. 模块 C'));
      assert.ok(cardStr.includes('确认提交（已选 2 项）'));
      assert.ok(cardStr.includes('answerToggle:ny_multi_1:0:0'));
      assert.ok(cardStr.includes('answerSubmitMulti:ny_multi_1:0'));

      // Full multi-decision + restart flow
      const orca = createFakeOrcaHost();
      const client1 = createFakeFeishuClient();
      const multiItem = {
        itemNumber: 99,
        title: '多选发布配置',
        botName: '小狐妹',
        chatId: 'chat-multi-99',
        eventId: 'ev_99',
        questions: [
          {
            prompt: '选择目标平台',
            multi: true,
            options: [
              { label: 'macOS', recommended: true },
              { label: 'Linux', recommended: false },
              { label: 'Windows', recommended: false },
            ],
          },
          {
            prompt: '填写备注',
            multi: false,
            options: [{ label: '无备注', recommended: true }],
          },
        ],
      };

      const bridge1 = new OrcaFeishuBridge({
        client: client1,
        channel: new VerifiedFeishuChannel({ client: client1, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'chat-multi-99', title: 'Home', home: true }),
          ask: async (chatId, _p, { onNeedsYou }) => {
            await onNeedsYou(multiItem);
            return { chatId, text: '', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [multiItem] };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_multi'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge1.init();
      await bridge1.accept(p2pTextEvent('m_multi_0', '开始多选'));

      const q1Card = client1.sent.find((m) => String(m.data.content).includes('answerToggle:ny_99_'));
      const id = String(q1Card.data.content).match(/answerToggle:(ny_99_[a-z0-9]+):0:0/)[1];

      // Empty submit rejected gracefully without submitting!
      await bridge1.onCardAction({
        event_id: 'ev_empty_sub',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: q1Card.id },
        action: { value: { action: `answerSubmitMulti:${id}:0` } },
      });
      assert.ok(client1.sent.some((m) => String(m.data.content).includes('至少勾选 1 个选项')));

      // Toggle option 0 (macOS) & option 2 (Windows)
      await bridge1.onCardAction({
        event_id: 'ev_tog_0',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: q1Card.id },
        action: { value: { action: `answerToggle:${id}:0:0` } },
      });
      await bridge1.onCardAction({
        event_id: 'ev_tog_2',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: q1Card.id },
        action: { value: { action: `answerToggle:${id}:0:2` } },
      });
      assert.ok(String(client1.patched.at(-1).data.content).includes('已选 2 项'));
      await bridge1.dispose();

      // Simulate restart BEFORE submitting multi-select!
      const client2 = createFakeFeishuClient();
      const submittedAnswers = [];
      const bridge2 = new OrcaFeishuBridge({
        client: client2,
        channel: new VerifiedFeishuChannel({ client: client2, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'chat-multi-99', title: 'Home', home: true }),
          answerNeedsYouItem: async (itemNum, answerText) => {
            submittedAnswers.push({ itemNum, answerText });
            return { ok: true };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_multi'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 0,
      });

      // Submit Q1 -> advances to Q2!
      await bridge2.onCardAction({
        event_id: 'ev_sub_q1',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: q1Card.id },
        action: { value: { action: `answerSubmitMulti:${id}:0` } },
      });
      assert.equal(submittedAnswers.length, 0);
      const q2Card = client2.sent.find((m) => String(m.data.content).includes('填写备注'));
      assert.ok(q2Card, 'Q2 card must be sent after Q1 multi-select submit');

      // Click "✏️ 其他答案…" on Q2, restart AGAIN, then reply with custom text!
      await bridge2.onCardAction({
        event_id: 'ev_custom_q2',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: q2Card.id },
        action: { value: { action: `answerCustom:${id}:1` } },
      });
      await bridge2.dispose();

      const client3 = createFakeFeishuClient();
      const bridge3 = new OrcaFeishuBridge({
        client: client3,
        channel: new VerifiedFeishuChannel({ client: client3, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'chat-multi-99', title: 'Home', home: true }),
          answerNeedsYouItem: async (itemNum, answerText) => {
            submittedAnswers.push({ itemNum, answerText });
            return { ok: true };
          },
        },
        state: new OrcaStorageSessionStore(orca, 'bot_multi'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 0,
      });

      await bridge3.accept(p2pTextEvent('m_custom_reply_1', '周五晚间灰度发布'));
      await bridge3.dispose();

      assert.equal(submittedAnswers.length, 1);
      assert.equal(submittedAnswers[0].itemNum, 99);
      assert.match(submittedAnswers[0].answerText, /macOS、Windows/);
      assert.match(submittedAnswers[0].answerText, /周五晚间灰度发布/);
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // 5. P0-2: Session Watcher, Deferred Delivery, Async Needs You & Privacy
  // ══════════════════════════════════════════════════════════════════════
  describe('[P0-2] Async Background Task Tracking, Proactive Push, Privacy & Deferred Delivery', () => {
    test('cold-start silence, agent.status.changed async worker_done push, idle-only gating, NO_REPLY suppression, echo suppression & compaction safety', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_watch');

      let sessionState = 'idle';
      let sessionEntries = [
        { kind: 'message', role: 'user', text: 'ancient question' },
        { kind: 'message', role: 'assistant', text: 'ancient historical answer that MUST NOT be replayed' },
      ];

      const harness = new OrcaBotHarnessClient({
        pollIntervalMs: 10,
        execRunner: async (_bin, args) => {
          if (args[0] === 'bot' && args[1] === 'list') {
            return { exitCode: 0, json: { ok: true, result: { bots: [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }] } } };
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            return { exitCode: 0, json: { ok: true, result: { chats: [{ id: 'home-w1', title: 'Home', home: true }] } } };
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            return { exitCode: 0, json: { ok: true, result: { state: sessionState, entries: sessionEntries } } };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            sessionEntries = [
              ...sessionEntries,
              { kind: 'message', role: 'user', text: args[3] },
              { kind: 'message', role: 'assistant', text: '已派发后台 worker 执行，稍后完成后推送给你。' },
            ];
            return { exitCode: 0, json: { ok: true, result: { requestId: 'req_w1' } } };
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            return { exitCode: 0, json: { ok: true, result: { status: 'done', outcome: 'success' } } };
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
            return { exitCode: 0, json: { ok: true, result: { items: [] } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness,
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
        watcherDebounceMs: 15,
      });
      await bridge.init();

      // 1. `/watch on` cold-start silence: seeds watermark silently, NEVER dumps ancient history!
      await bridge.accept(p2pTextEvent('m_w_on', '/watch on'));
      await bridge.runWatcherTick();
      assert.equal(
        client.sent.some((m) => String(m.data.content).includes('ancient historical answer')),
        false,
        'Cold-start /watch on must NEVER replay historical assistant messages',
      );

      // 2. Interactive ask() completes -> advances watermark + delivered hash so watcher NEVER echoes it!
      const sentBeforeAsk = client.sent.length;
      await bridge.accept(p2pTextEvent('m_w_ask', '派发后台任务'));
      assert.ok(client.sent.slice(sentBeforeAsk).some((m) => String(m.data.content).includes('已派发后台 worker')));
      const sentAfterAsk = client.sent.length;
      await bridge.runWatcherTick();
      assert.equal(client.sent.length, sentAfterAsk, 'Watcher must NEVER echo interactive ask() reply');

      // 3. Background worker starts writing partial tokens while state === 'working' -> watcher MUST WAIT until idle!
      sessionState = 'working';
      sessionEntries = [
        ...sessionEntries,
        { kind: 'message', role: 'assistant', text: '正在写入一半的后台结果…' },
      ];
      await bridge.runWatcherTick();
      assert.equal(client.sent.length, sentAfterAsk, 'Watcher must NOT push half-written tokens while session is working');

      // 4. Background worker finishes (state -> idle) and fires `agent.status.changed` -> proactive push!
      sessionState = 'idle';
      sessionEntries = [
        ...sessionEntries.slice(0, -1),
        { kind: 'message', role: 'assistant', text: '🎉 后台 worker 已完成全部测试，结果全部通过！' },
      ];
      harness.notifyAgentStatusChanged({ sessionId: 'orca_session_id:home-w1', state: 'done' });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        client.sent.slice(sentAfterAsk).some((m) => String(m.data.content).includes('后台 worker 已完成全部测试')),
        'agent.status.changed idle wake must proactively push completed worker reply',
      );
      const sentAfterWorkerDone = client.sent.length;

      // 5. Subsequent NO_REPLY on watched chat is silently suppressed
      sessionEntries = [
        ...sessionEntries,
        { kind: 'message', role: 'assistant', text: '  NO_REPLY  ' },
      ];
      await bridge.runWatcherTick();
      assert.equal(client.sent.length, sentAfterWorkerDone, 'NO_REPLY must be suppressed by watcher');

      // 6. Compaction (zero overlap with previous watermark!) -> advances watermark silently, NEVER dumps compacted history!
      sessionEntries = [
        { kind: 'message', role: 'system', text: 'Summary of earlier conversation' },
        { kind: 'message', role: 'assistant', text: 'Compacted summary old reply that must not be re-pushed' },
      ];
      await bridge.runWatcherTick();
      assert.equal(client.sent.length, sentAfterWorkerDone, 'Compaction on watched chat must NEVER dump historical entries');

      // 7. After compaction silently advanced watermark, a genuinely NEW background reply IS pushed cleanly!
      sessionEntries = [
        ...sessionEntries,
        { kind: 'message', role: 'assistant', text: '压缩后的全新后台任务结果' },
      ];
      await bridge.runWatcherTick();
      assert.ok(
        client.sent.slice(sentAfterWorkerDone).some((m) => String(m.data.content).includes('压缩后的全新后台任务结果')),
      );

      await bridge.dispose();
    });

    test('Home Chat privacy invariant: auto-watch DM only, NEVER broadcast private Home Chat replies into group chats unless explicit /watch on', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_privacy');

      let entries = [
        { kind: 'message', role: 'user', text: 'init' },
        { kind: 'message', role: 'assistant', text: 'init ok' },
      ];

      const harness = {
        listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
        getHomeChat: async () => ({ id: 'home-shared', title: 'Home', home: true }),
        readSession: async () => ({ state: 'idle', entries }),
        ask: async (chatId, prompt) => {
          const reply = `Reply to: ${prompt}`;
          entries = [...entries, { kind: 'message', role: 'user', text: prompt }, { kind: 'message', role: 'assistant', text: reply }];
          return {
            chatId,
            text: reply,
            noReply: false,
            timedOut: false,
            outcome: 'success',
            waitStatus: 'done',
            needsYouItems: [],
            baselineEntries: entries.slice(0, -2),
            finalSnapshotEntries: entries,
          };
        },
        listNeedsYouItems: async () => [],
      };

      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness,
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        groupReplyInThread: 'topic_only',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge.init();

      // Both DM and Group interact with the shared Home Chat
      await bridge.accept(p2pTextEvent('m_priv_dm', '私聊问一句', { chatId: 'oc_dm_priv' }));
      await bridge.accept(groupMentionTextEvent('m_priv_grp', '群里问一句', { chatId: 'oc_grp_priv' }));

      const beforeAsync = client.sent.length;
      // Later, an unprompted private Home Chat background reply lands!
      entries = [...entries, { kind: 'message', role: 'assistant', text: '私密 Home Chat 后台结果' }];
      await bridge.runWatcherTick();

      const pushed = client.sent.slice(beforeAsync);
      assert.equal(pushed.length, 1, 'Unprompted Home Chat reply must push ONLY to the private DM');
      assert.equal(pushed[0].data.receive_id, 'oc_dm_priv');
      assert.equal(pushed.some((m) => m.data.receive_id === 'oc_grp_priv'), false, 'MUST NOT leak private Home Chat reply into group!');

      // `/watch off` in DM disables auto-push; explicit `/watch on` in group enables group push
      await bridge.accept(p2pTextEvent('m_dm_off', '/watch off', { chatId: 'oc_dm_priv' }));
      await bridge.accept(groupMentionTextEvent('m_grp_on', '/watch on', { chatId: 'oc_grp_priv' }));
      await bridge.accept(groupMentionTextEvent('m_grp_status', '/watch status', { chatId: 'oc_grp_priv' }));
      assert.ok(client.sent.some((m) => String(m.data.content).includes('手动 `/watch on`')));

      const beforeGroupPush = client.sent.length;
      entries = [...entries, { kind: 'message', role: 'assistant', text: '显式开启后的群推送结果' }];
      await bridge.runWatcherTick();
      const grpPushed = client.sent.slice(beforeGroupPush);
      assert.equal(grpPushed.length, 1);
      assert.equal(grpPushed[0].data.receive_id, 'oc_grp_priv');

      await bridge.dispose();
    });

    test('timeout deferred delivery survives simulated store reload/restart, delivers strictly to originating thread, and prunes expired entries', async () => {
      const orca = createFakeOrcaHost();
      const client1 = createFakeFeishuClient();
      let nowMs = 1_700_000_000_000;

      const baseEntries = [{ kind: 'message', role: 'user', text: 'old' }];
      const bridge1 = new OrcaFeishuBridge({
        client: client1,
        channel: new VerifiedFeishuChannel({ client: client1, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-def', title: 'Home', home: true }),
          readSession: async () => ({ state: 'working', entries: [...baseEntries, { kind: 'message', role: 'user', text: '[发言人: ou_owner_1]\n\nlong build task' }] }),
          ask: async (chatId, sentPrompt) => ({
            chatId,
            text: '',
            noReply: false,
            timedOut: true,
            outcome: 'timed_out',
            waitStatus: 'timed_out',
            needsYouItems: [],
            baselineEntries: baseEntries,
            finalSnapshotEntries: [...baseEntries, { kind: 'message', role: 'user', text: sentPrompt }],
          }),
        },
        state: new OrcaStorageSessionStore(orca, 'bot_def'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
        deferredTtlMs: 60_000,
        now: () => nowMs,
      });
      await bridge1.init();

      // Group topic message times out -> deferred entry persisted strictly for that topic thread!
      await bridge1.accept(groupMentionTextEvent('m_def_1', 'long build task', { chatId: 'oc_grp_def', threadId: 'omt_topic_7' }));
      assert.ok(client1.sent.some((m) => String(m.data.content).includes('会自动推送最终结果')));
      await bridge1.dispose();

      // Verify deferred entry persisted in dedicated sync key
      const storeCheck = new OrcaStorageSessionStore(orca, 'bot_def');
      const persistedSync = await storeCheck.loadSyncState({ now: nowMs });
      assert.equal(persistedSync.deferred.length, 1);
      assert.equal(persistedSync.deferred[0].replyToMessageId, 'm_def_1');
      assert.equal(persistedSync.deferred[0].replyInThread, true);

      // Simulate full worker restart!
      const client2 = createFakeFeishuClient();
      const finishedEntries = [
        ...baseEntries,
        { kind: 'message', role: 'user', text: '[发言人: ou_owner_1]\n\nlong build task' },
        { kind: 'message', role: 'assistant', text: '🚀 耗时构建已全部成功！' },
      ];
      const bridge2 = new OrcaFeishuBridge({
        client: client2,
        channel: new VerifiedFeishuChannel({ client: client2, streamFlushIntervalMs: 0 }),
        harness: {
          readSession: async () => ({ state: 'idle', entries: finishedEntries }),
          listNeedsYouItems: async () => [],
        },
        state: new OrcaStorageSessionStore(orca, 'bot_def'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 0,
        now: () => nowMs + 10_000,
      });
      await bridge2.init();
      await bridge2.runWatcherTick();

      // Delivered strictly to originating reply message & thread!
      assert.equal(client2.sent.length, 1);
      assert.equal(client2.sent[0].kind, 'reply');
      assert.equal(client2.sent[0].path.message_id, 'm_def_1');
      assert.equal(client2.sent[0].data.reply_in_thread, true);
      assert.ok(String(client2.sent[0].data.content).includes('耗时构建已全部成功'));

      // Deferred queue is now empty
      const afterSync = await storeCheck.loadSyncState({ now: nowMs + 10_000 });
      assert.equal(afterSync.deferred.length, 0);

      // Test expiry pruning
      await storeCheck.putDeferred({
        id: 'def_expired_1',
        convKey: 'p2p:ou_owner_1',
        botName: '小狐妹',
        chatId: 'home-def',
        target: { chatId: 'oc_dm_1', chatType: 'p2p' },
        prompt: 'stale',
        createdAt: nowMs,
        expiresAt: nowMs + 1_000,
      }, { now: nowMs });
      const prunedSync = await storeCheck.loadSyncState({ now: nowMs + 5_000 });
      assert.equal(prunedSync.deferred.length, 0, 'Expired deferred entry must be pruned');

      await bridge2.dispose();
    });

    test('async Needs you auto-push fires via fallback timer tick without duplicate spam and clears timers on dispose', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_async_ny');

      let needsYouList = [];
      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-ny', title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries: [{ kind: 'message', role: 'user', text: 'seed' }] }),
          listNeedsYouItems: async () => needsYouList,
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 25,
        needsYouWatchMinIntervalMs: 0,
      });
      await bridge.init();
      await bridge.accept(p2pTextEvent('m_ny_watch_on', '/watch on'));

      const sentBefore = client.sent.length;
      needsYouList = [{
        itemNumber: 77,
        title: '后台数据库迁移确认',
        botName: '小狐妹',
        chatId: 'home-ny',
        eventId: 'ev_async_77',
        context: '后台 worker 请求确认是否执行迁移',
        questions: [{
          prompt: '确认执行数据库迁移吗？',
          multi: false,
          options: [
            { label: '确认执行', recommended: true },
            { label: '取消', recommended: false },
          ],
        }],
      }];

      // Let fallback timer tick multiple times -> must push ONCE and never spam duplicates!
      await new Promise((r) => setTimeout(r, 95));
      await bridge.dispose();

      const nyCards = client.sent
        .slice(sentBefore)
        .filter((m) => String(m.data.content).includes('后台数据库迁移确认'));
      assert.equal(nyCards.length, 1, 'Async Needs you item must be pushed exactly once (zero spam)');
    });
  });

  // ══════════════════════════════════════════════════════════════════════
  // 6. Wave 2 Review Regression Tests (B1–B3, W1–W4, N1–N3)
  // ══════════════════════════════════════════════════════════════════════
  describe('[Wave 2 Review Fixes — B1–B3, W1–W4, N1–N3]', () => {
    test('B1-1a: group binding Home Chat via /chats or use_chat: (or legacy binding with isHomeChat: undefined) is NEVER auto-watched', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_b1_1a');

      let entries = [{ kind: 'message', role: 'user', text: 'seed' }];
      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          listBotChats: async () => [
            { id: 'home-1', title: 'Home', home: true },
            { id: 'ded-1', title: 'Dedicated', home: false },
          ],
          getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries }),
          ask: async (chatId, prompt) => {
            entries = [...entries, { kind: 'message', role: 'user', text: prompt }, { kind: 'message', role: 'assistant', text: `ack:${prompt}` }];
            return {
              chatId,
              text: `ack:${prompt}`,
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
              finalSnapshotEntries: entries,
            };
          },
          listNeedsYouItems: async () => [],
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge.init();

      // 1. Group binds Home Chat via `/chats home-1` and sends a message
      await bridge.accept(groupMentionTextEvent('m_b1a_1', '/chats home-1', { chatId: 'oc_grp_a' }));
      await bridge.accept(groupMentionTextEvent('m_b1a_2', 'hello from group A', { chatId: 'oc_grp_a' }));

      // 2. Group B binds Home Chat via card `use_chat:home-1` and sends a message
      await state.rememberTarget('group:oc_grp_b', { chatId: 'oc_grp_b', chatType: 'group', senderOpenId: 'ou_owner_1' });
      await bridge.onCardAction({
        event_id: 'ev_use_home_b',
        operator: { open_id: 'ou_owner_1' },
        context: { open_chat_id: 'oc_grp_b', open_message_id: 'om_menu_b' },
        action: { value: { action: 'use_chat:home-1' } },
      });
      await bridge.accept(groupMentionTextEvent('m_b1a_3', 'hello from group B', { chatId: 'oc_grp_b' }));

      // 3. Group C has a legacy binding with `isHomeChat: undefined` (fail-closed!)
      await state.setBinding('group:oc_grp_c', { botName: '小狐妹', chatId: 'home-1', title: 'Home', source: 'default' });
      await bridge.accept(groupMentionTextEvent('m_b1a_4', 'hello from legacy group C', { chatId: 'oc_grp_c' }));

      const beforePrivate = client.sent.length;
      entries = [...entries, { kind: 'message', role: 'assistant', text: 'PRIVATE HOME CHAT REPLY' }];
      await bridge.runWatcherTick();

      assert.equal(client.sent.length, beforePrivate, 'NONE of groups A/B/C may receive unprompted Home Chat pushes!');
      await bridge.dispose();
    });

    test('B1-1b: stale deferred delivery from group on shared Home Chat NEVER leaks a later private DM reply into the group (both via turn retirement and user-boundary truncation)', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_b1_1b');

      let entries = [{ kind: 'message', role: 'user', text: 'initial' }];
      let mode = 'timeout_group';
      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-shared', title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries }),
          ask: async (chatId, prompt) => {
            if (mode === 'timeout_group') {
              const base = [...entries];
              entries = [
                ...entries,
                { kind: 'message', role: 'user', text: prompt },
                { kind: 'message', role: 'assistant', text: 'Partial group ack' },
              ];
              return {
                chatId,
                text: 'Partial group ack',
                noReply: false,
                timedOut: true,
                outcome: 'timed_out',
                waitStatus: 'timed_out',
                needsYouItems: [],
                baselineEntries: base,
                finalSnapshotEntries: entries,
              };
            }
            const base = [...entries];
            entries = [
              ...entries,
              { kind: 'message', role: 'user', text: prompt },
              { kind: 'message', role: 'assistant', text: 'TOP_SECRET_PRIVATE_DM_DATA' },
            ];
            return {
              chatId,
              text: 'TOP_SECRET_PRIVATE_DM_DATA',
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
              baselineEntries: base,
              finalSnapshotEntries: entries,
            };
          },
          listNeedsYouItems: async () => [],
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge.init();

      // Step 1: Group turn times out with partial text
      await bridge.accept(groupMentionTextEvent('m_grp_to', 'run slow group check', { chatId: 'oc_grp_leak' }));

      // Step 2a (Desktop-direct DM turn simulation BEFORE interactive DM):
      // Even if a private DM turn happened directly in Orca Desktop (bypassing `#recordTurnCompletionSync`),
      // Section 1 MUST truncate at the subsequent user prompt and NEVER leak `TOP_SECRET_DESKTOP_DATA` to group!
      entries = [
        ...entries,
        { kind: 'message', role: 'user', text: 'show my private desktop secrets' },
        { kind: 'message', role: 'assistant', text: 'TOP_SECRET_DESKTOP_DATA' },
      ];
      const beforeTick1 = client.sent.length;
      await bridge.runWatcherTick();
      const leaked1 = client.sent.slice(beforeTick1).filter((m) => String(m.data.content).includes('TOP_SECRET_DESKTOP_DATA'));
      assert.equal(leaked1.length, 0, 'Desktop DM reply MUST NOT leak into group via stale deferred delivery!');

      // Step 2b (Interactive DM turn after another timed-out group turn):
      // Interactive DM completion retires older deferred records on the same Home Chat too!
      mode = 'timeout_group';
      await bridge.accept(groupMentionTextEvent('m_grp_to_2', 'hi', { chatId: 'oc_grp_leak' }));
      mode = 'dm_secret';
      await bridge.accept(p2pTextEvent('m_dm_secret', 'hi', { chatId: 'oc_dm_priv' }));
      const beforeTick2 = client.sent.length;
      await bridge.runWatcherTick();
      const leaked2 = client.sent.slice(beforeTick2).filter((m) => m.path?.message_id === 'm_grp_to_2' || m.data?.receive_id === 'oc_grp_leak');
      assert.equal(leaked2.length, 0, 'Private DM reply (even with identical "hi" prompt!) MUST NOT leak into group!');

      await bridge.dispose();
    });

    test('B1-1c: group non-Home sole-owner auto-watch is disabled once a second convKey shares that chat, while explicit /watch on remains enabled', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_b1_1c');

      let entries = [{ kind: 'message', role: 'user', text: 'seed' }];
      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          listBotChats: async () => [{ id: 'ded-chat-1', title: 'Project X', home: false }],
          getHomeChat: async () => ({ id: 'home-other', title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries }),
          ask: async (chatId, prompt) => {
            entries = [...entries, { kind: 'message', role: 'user', text: prompt }, { kind: 'message', role: 'assistant', text: `ok:${prompt}` }];
            return {
              chatId,
              text: `ok:${prompt}`,
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
              finalSnapshotEntries: entries,
            };
          },
          listNeedsYouItems: async () => [],
        },
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        botOpenId: 'ou_bot_1',
        defaultOrcaBot: '小狐妹',
        groupReplyInThread: 'topic_only',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge.init();

      // Group binds dedicated non-Home chat (`home: false`) -> sole owner -> auto-watched!
      await bridge.accept(groupMentionTextEvent('m_1c_1', '/chats ded-chat-1', { chatId: 'oc_grp_ded' }));
      await bridge.accept(groupMentionTextEvent('m_1c_2', 'start project x', { chatId: 'oc_grp_ded' }));

      // Verify sole-owner group receives async reply before DM joins
      const beforeSolePush = client.sent.length;
      entries = [...entries, { kind: 'message', role: 'assistant', text: 'Sole-owner async update' }];
      await bridge.runWatcherTick();
      assert.equal(client.sent.slice(beforeSolePush).filter((m) => m.data.receive_id === 'oc_grp_ded').length, 1);

      // Now DM ALSO binds & uses `ded-chat-1` -> group is NO LONGER sole owner -> non-explicit group auto-watch MUST be disabled!
      await bridge.accept(p2pTextEvent('m_1c_3', '/chats ded-chat-1', { chatId: 'oc_dm_1' }));
      await bridge.accept(p2pTextEvent('m_1c_4', 'dm follow up', { chatId: 'oc_dm_1' }));

      const beforeSharedPush = client.sent.length;
      entries = [...entries, { kind: 'message', role: 'assistant', text: 'Now-shared async update' }];
      await bridge.runWatcherTick();
      const pushedAfterShare = client.sent.slice(beforeSharedPush);
      assert.equal(pushedAfterShare.filter((m) => m.data.receive_id === 'oc_dm_1').length, 1);
      assert.equal(pushedAfterShare.filter((m) => m.data.receive_id === 'oc_grp_ded').length, 0, 'Non-explicit group auto-watch must disable once shared');

      // Explicit `/watch on` in group still works when user opts in!
      await bridge.accept(groupMentionTextEvent('m_1c_5', '/watch on', { chatId: 'oc_grp_ded' }));
      const beforeExplicitPush = client.sent.length;
      entries = [...entries, { kind: 'message', role: 'assistant', text: 'Explicit watch update' }];
      await bridge.runWatcherTick();
      assert.equal(client.sent.slice(beforeExplicitPush).filter((m) => m.data.receive_id === 'oc_grp_ded').length, 1);

      await bridge.dispose();
    });

    test('B2-1, B2-2, B2-3: transient watcher error retries on next tick, empty-session /watch on delivers first real reply, and deferred failure skips Section 2 on same tick', async () => {
      // B2-1 + B2-2: Empty session `/watch on` + transient Feishu failure on tick 1 -> delivered cleanly on tick 2!
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      let failCreateOnce = true;
      const origCreate = client.im.v1.message.create;
      client.im.v1.message.create = async (req) => {
        if (failCreateOnce && req.data?.msg_type === 'interactive' && String(req.data.content).includes('First async reply on empty chat')) {
          failCreateOnce = false;
          throw new Error('503 Feishu temporary error');
        }
        return origCreate(req);
      };

      let entries = []; // Starts COMPLETELY EMPTY!
      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-empty', title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries }),
          listNeedsYouItems: async () => [],
        },
        state: new OrcaStorageSessionStore(orca, 'bot_b2_empty'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 0,
      });
      await bridge.init();

      // `/watch on` on empty chat seeds `seeded: true, tailSignatures: []`
      await bridge.accept(p2pTextEvent('m_b2_on', '/watch on'));

      // First real async reply arrives!
      entries = [{ kind: 'message', role: 'assistant', text: 'First async reply on empty chat' }];
      const beforeFailTick = client.sent.length;
      await bridge.runWatcherTick(); // Fails transiently -> watermark MUST NOT advance!
      assert.equal(client.sent.length, beforeFailTick);

      // Tick 2 succeeds and delivers the first real reply (NOT swallowed by empty seed AND NOT lost to tick 1 failure!)
      await bridge.runWatcherTick();
      const delivered = client.sent.slice(beforeFailTick).filter((m) => String(m.data.content).includes('First async reply on empty chat'));
      assert.equal(delivered.length, 1);

      // Tick 3 does NOT duplicate
      await bridge.runWatcherTick();
      assert.equal(client.sent.slice(beforeFailTick).filter((m) => String(m.data.content).includes('First async reply on empty chat')).length, 1);
      await bridge.dispose();

      // B2-3: Deferred delivery transient `message.reply` failure MUST skip Section 2 on same tick -> delivers exactly ONCE on tick 2!
      const orca2 = createFakeOrcaHost();
      const client2 = createFakeFeishuClient();
      let failReplyOnce = true;
      const origReply = client2.im.v1.message.reply;
      client2.im.v1.message.reply = async (req) => {
        if (failReplyOnce && String(req.data?.content).includes('Deferred final result')) {
          failReplyOnce = false;
          throw new Error('transient reply 500');
        }
        return origReply(req);
      };

      const base2 = [{ kind: 'message', role: 'user', text: 'old' }];
      let entries2 = [...base2, { kind: 'message', role: 'user', text: 'slow dm task' }];
      const bridge2 = new OrcaFeishuBridge({
        client: client2,
        channel: new VerifiedFeishuChannel({ client: client2, streamFlushIntervalMs: 0 }),
        harness: {
          listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
          getHomeChat: async () => ({ id: 'home-b2-def', title: 'Home', home: true }),
          readSession: async () => ({ state: 'idle', entries: entries2 }),
          ask: async (chatId) => ({
            chatId,
            text: '',
            noReply: false,
            timedOut: true,
            outcome: 'timed_out',
            waitStatus: 'timed_out',
            needsYouItems: [],
            baselineEntries: base2,
            finalSnapshotEntries: entries2,
          }),
          listNeedsYouItems: async () => [],
        },
        state: new OrcaStorageSessionStore(orca2, 'bot_b2_race'),
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        watcherIntervalMs: 0,
      });
      await bridge2.init();

      await bridge2.accept(p2pTextEvent('m_b2_def_1', 'slow dm task'));
      const beforeTicks = client2.sent.length;
      entries2 = [...entries2, { kind: 'message', role: 'assistant', text: 'Deferred final result' }];

      // Tick 1: Section 1 reply fails transiently -> Section 2 MUST be skipped (0 sends on tick 1!)
      await bridge2.runWatcherTick();
      assert.equal(client2.sent.length, beforeTicks, 'Section 2 must NOT race Section 1 on transient deferred failure');

      // Tick 2: Section 1 reply succeeds -> Section 2 sees updated watermark -> total deliveries = 1!
      await bridge2.runWatcherTick();
      const finalMatches = client2.sent.slice(beforeTicks).filter((m) => String(m.data.content).includes('Deferred final result'));
      assert.equal(finalMatches.length, 1, 'Deferred reply must be delivered exactly once (no double-send)');
      assert.equal(finalMatches[0].kind, 'reply');
      await bridge2.dispose();
    });

    test('B3: VerifiedFeishuChannel.stream() rotate() clears armed FlushController preview timer so zero phantom Card 2 spawns below Needs you', async () => {
      const client = createFakeFeishuClient();
      const createdCardIds = [];
      let cardSeq = 0;
      client.cardkit.v1.card.create = async () => {
        const id = `card_${++cardSeq}`;
        createdCardIds.push(id);
        return { code: 0, data: { card_id: id } };
      };

      const channel = new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 60 });
      await channel.stream('oc_rot_1', {
        markdown: async (ctrl) => {
          await ctrl.setContent('frame 1'); // fires immediately
          await ctrl.setContent('frame 2'); // arms 60ms cooldown timer!
          await ctrl.rotate();              // MUST clear armed timer!
          ctrl.interactionPresented();      // awaitingPresentation -> false
          ctrl.skipFinalCard();
          await new Promise((r) => setTimeout(r, 90)); // wait past 60ms timer expiry!
        },
      });

      assert.deepEqual(createdCardIds, ['card_1'], 'Zero phantom Card 2 may be created after rotate()!');
    });

    test('W1: balanced parentheses and angle-bracketed image destinations parse intact and $& in alt text is not corrupted', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'orca-feishu-w1-'));
      try {
        const parenImg = join(workDir, 'a (1).png');
        const spaceImg = join(workDir, 'my shot.png');
        await writeFile(parenImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
        await writeFile(spaceImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]));

        const md = [
          `Paren: ![shot](${parenImg})`,
          `Angle: ![angle](<${parenImg}>)`,
          `Dollar: ![cost $& $$ 100](${spaceImg})`,
        ].join('\n');

        const parsed = extractOutboundMediaDirectives(md);
        assert.equal(parsed.localImages.length, 3);
        assert.equal(parsed.localImages[0].target, parenImg);
        assert.equal(parsed.localImages[1].target, parenImg);
        assert.equal(parsed.localImages[2].target, spaceImg);

        const client = createFakeFeishuClient();
        const bridge = new OrcaFeishuBridge({
          client,
          channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
          harness: {
            listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
            getHomeChat: async () => ({ id: 'home-w1', title: 'Home', home: true }),
            ask: async (chatId) => ({ chatId, text: md, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done', needsYouItems: [] }),
          },
          state: new OrcaStorageSessionStore(createFakeOrcaHost(), 'bot_w1'),
          status: { ready: true },
          allowedSenderOpenIds: new Set(['ou_owner_1']),
          defaultOrcaBot: '小狐妹',
          presentationMode: 'post',
          allowedOutboundDirs: [workDir],
          watcherIntervalMs: 0,
        });

        await bridge.accept(p2pTextEvent('m_w1_1', 'show screenshots'));
        await bridge.dispose();

        const card = client.sent.find((m) => m.data.msg_type === 'interactive' && String(m.data.content).includes('Paren:'));
        assert.ok(card);
        const content = JSON.parse(card.data.content).body.elements[0].content;
        assert.ok(content.includes('![shot](img_v3_1)'));
        assert.ok(content.includes('![angle](img_v3_2)'));
        assert.ok(content.includes('![cost $& $$ 100](img_v3_3)'));
        assert.equal(content.includes('__ORCA_FEISHU_LOCAL_IMG_'), false, '$& must NOT expand back into placeholder token!');
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });

    test('W2: splitOversizedStepBlock enforces <= 24KB serialized JSON bytes for heavy-escaped single tool line and preserves true total count 500', () => {
      // Case 1: Single giant tool line packed with `"\n` (doubles in JSON serialization!)
      const giantEscapedLine = '- `' + '"\n'.repeat(6_000) + '` (completed)';
      const escapedChunks = splitStepStreamCardBlocks([{ kind: 'tools', lines: [giantEscapedLine] }], FEISHU_CARD_MAX_BYTES);
      assert.equal(escapedChunks.length, 1);
      const escapedCard = stepStreamCard(escapedChunks[0], { status: 'completed' });
      assert.ok(
        Buffer.byteLength(escapedCard, 'utf8') <= FEISHU_CARD_MAX_BYTES,
        `Heavy-escaped tool card exceeded 24KB: ${Buffer.byteLength(escapedCard, 'utf8')}`,
      );

      // Case 2: 500 tool lines split at 8,000 bytes -> header MUST show true total 500 and single summary line!
      const fiveHundredTools = Array.from({ length: 500 }, (_, i) => `- \`tool_step_${i}_output_summary_text\` (completed)`);
      const split500 = splitStepStreamCardBlocks([{ kind: 'tools', lines: fiveHundredTools }], 8_000);
      assert.equal(split500.length, 1);
      const card500 = stepStreamCard(split500[0], { status: 'completed' });
      assert.ok(Buffer.byteLength(card500, 'utf8') <= 8_000);
      assert.ok(card500.includes('工具摘要（500）'), `Expected total count 500 in header, got: ${card500.slice(0, 300)}`);
      const summaryOccurrences = (card500.match(/已省略前 \d+ 条工具记录/g) ?? []).length;
      assert.equal(summaryOccurrences, 1, 'Summary header must appear exactly once');
    });

    test('W3: agent.status.changed with official Orca blocked/waiting states immediately pushes Needs you without leaking partial unsettled assistant text', async () => {
      const orca = createFakeOrcaHost();
      const client = createFakeFeishuClient();
      const state = new OrcaStorageSessionStore(orca, 'bot_w3');

      let sessionState = 'blocked';
      let entries = [{ kind: 'message', role: 'user', text: 'seed' }];
      let needsYouList = [];

      const harness = new OrcaBotHarnessClient({
        execRunner: async (_bin, args) => {
          if (args[0] === 'bot' && args[1] === 'list') {
            return { exitCode: 0, json: { ok: true, result: { bots: [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }] } } };
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            return { exitCode: 0, json: { ok: true, result: { chats: [{ id: 'home-w3', title: 'Home', home: true }] } } };
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            return { exitCode: 0, json: { ok: true, result: { state: sessionState, entries } } };
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
            return { exitCode: 0, json: { ok: true, result: { items: needsYouList } } };
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
            const num = Number(args[3]);
            const found = needsYouList.find((it) => it.number === num);
            return { exitCode: 0, json: { ok: true, result: { item: found, events: [] } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const bridge = new OrcaFeishuBridge({
        client,
        channel: new VerifiedFeishuChannel({ client, streamFlushIntervalMs: 0 }),
        harness,
        state,
        status: { ready: true },
        allowedSenderOpenIds: new Set(['ou_owner_1']),
        defaultOrcaBot: '小狐妹',
        watcherIntervalMs: 0,
        watcherDebounceMs: 10,
      });
      await bridge.init();
      await bridge.accept(p2pTextEvent('m_w3_on', '/watch on'));

      // Partial unsettled assistant text + Needs you item -> fire `blocked` then `waiting`
      entries = [...entries, { kind: 'message', role: 'assistant', text: 'UNSETTLED_PARTIAL_STREAM' }];
      needsYouList = [{
        number: 88,
        title: '需要人工确认',
        status: 'needs_you',
        owner: { name: '小狐妹' },
        chat: { id: 'home-w3' },
        question: { eventId: 'ev_w3_88', decisions: [{ question: '批准吗？', replies: [{ label: '批准', recommended: true }] }] },
      }];

      const beforeBlocked = client.sent.length;
      harness.notifyAgentStatusChanged({ sessionId: 'orca_session_id:home-w3', state: 'blocked' });
      await new Promise((r) => setTimeout(r, 40));

      const sentAfterBlocked = client.sent.slice(beforeBlocked);
      assert.equal(sentAfterBlocked.some((m) => String(m.data.content).includes('批准吗')), true, 'blocked event must trigger immediate Needs you push');
      assert.equal(sentAfterBlocked.some((m) => String(m.data.content).includes('UNSETTLED_PARTIAL_STREAM')), false, 'Partial text must NOT push while state is blocked');

      // New item arrives under `waiting` state
      sessionState = 'waiting';
      needsYouList.push({
        number: 89,
        title: '等待第二确认',
        status: 'needs_you',
        owner: { name: '小狐妹' },
        chat: { id: 'home-w3' },
        question: { eventId: 'ev_w3_89', decisions: [{ question: '继续部署？', replies: [{ label: '继续', recommended: true }] }] },
      });
      harness.notifyAgentStatusChanged({ sessionId: 'orca_session_id:home-w3', state: 'waiting' });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(client.sent.some((m) => String(m.data.content).includes('继续部署')), true, 'waiting event must trigger immediate Needs you push');

      await bridge.dispose();
    });

    test('W4: SSH key suffix variants (id_rsa_backup, id_ed25519-work, id_ecdsa_prod) throw sensitive_path_denied', async () => {
      const root = await mkdtemp(join(tmpdir(), 'orca-feishu-w4-'));
      try {
        for (const name of ['id_rsa_backup', 'id_ed25519-work', 'id_ecdsa_prod', 'id_dsa.old']) {
          const p = join(root, name);
          await writeFile(p, 'PRIVATE KEY');
          await assert.rejects(
            () => assertSafeOutboundFilePath(p, { allowedDirs: [root] }),
            (err) => err.code === 'sensitive_path_denied',
            `Expected sensitive_path_denied for ${name}`,
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('N1, N2, N3: combined 230099+EMAIL_ADDRESS recovery in streaming card, serialized concurrent flushFinal(), and zero duplicate image uploads on streaming fallback', async () => {
      // N1: combined table limit + EMAIL_ADDRESS in VerifiedFeishuChannel.#updateStreamCard
      const clientN1 = createFakeFeishuClient();
      let n1Attempts = 0;
      clientN1.cardkit.v1.cardElement.content = async (req) => {
        n1Attempts += 1;
        clientN1.cardUpdates.push(req);
        if (n1Attempts === 1) {
          throw Object.assign(new Error('table limit'), { response: { data: { code: 230099, msg: 'ErrCode: 11310: card table number over limit' } } });
        }
        if (n1Attempts === 2) {
          throw Object.assign(new Error('email audit'), { response: { data: { code: 400, msg: 'EMAIL_ADDRESS policy' } } });
        }
        return { code: 0 };
      };
      const chN1 = new VerifiedFeishuChannel({ client: clientN1, streamFlushIntervalMs: 0 });
      await chN1.stream('oc_n1', {
        markdown: async (ctrl) => {
          await ctrl.setContent('| A | B |\n| --- | --- |\n| 1 | alice@example.com |', { final: true });
        },
      });
      assert.equal(n1Attempts, 3);
      assert.equal(countMarkdownTables(clientN1.cardUpdates[2].data.content), 0);
      assert.ok(clientN1.cardUpdates[2].data.content.includes('alice [at] example.com'));

      // N2: concurrent flushFinal() callers strictly serialize (maxInFlight === 1)
      let inFlight = 0;
      let maxInFlight = 0;
      const order = [];
      const fc = new FlushController({
        minIntervalMs: 0,
        flush: async (val) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          order.push(val);
          inFlight -= 1;
        },
      });
      await Promise.all([fc.flushFinal('first'), fc.flushFinal('second')]);
      assert.equal(maxInFlight, 1);
      assert.deepEqual(order, ['first', 'second']);
      fc.dispose();

      // N3: streaming fallback reuses already-prepared media instead of re-uploading local PNG twice!
      const workDir = await mkdtemp(join(tmpdir(), 'orca-feishu-n3-'));
      try {
        const pngPath = join(workDir, 'chart.png');
        await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
        const clientN3 = createFakeFeishuClient();
        // Let cardElement.content fail (with recall succeeding) so bridge falls back to #sendMarkdownCards!
        clientN3.cardkit.v1.cardElement.content = async () => { throw new Error('cardkit down'); };

        const bridgeN3 = new OrcaFeishuBridge({
          client: clientN3,
          channel: new VerifiedFeishuChannel({ client: clientN3, streamFlushIntervalMs: 0 }),
          harness: {
            listBots: async () => [{ id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false }],
            getHomeChat: async () => ({ id: 'home-n3', title: 'Home', home: true }),
            ask: async (chatId) => ({
              chatId,
              text: `Result:\n![chart](${pngPath})`,
              noReply: false,
              timedOut: false,
              outcome: 'success',
              waitStatus: 'done',
              needsYouItems: [],
            }),
          },
          state: new OrcaStorageSessionStore(createFakeOrcaHost(), 'bot_n3'),
          status: { ready: true },
          allowedSenderOpenIds: new Set(['ou_owner_1']),
          defaultOrcaBot: '小狐妹',
          presentationMode: 'streaming_card',
          allowedOutboundDirs: [workDir],
          watcherIntervalMs: 0,
        });
        await bridgeN3.accept(p2pTextEvent('m_n3_1', 'chart please'));
        await bridgeN3.dispose();

        assert.equal(clientN3.uploadedImages.length, 1, 'Local image must be uploaded ONCE, not re-uploaded on streaming fallback!');
        assert.ok(clientN3.sent.some((m) => String(m.data.content).includes('![chart](img_v3_1)')));
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });
});

function uploadedFilesHas(list, fileName) {
  return list.some((item) => item?.data?.file_name === fileName);
}
