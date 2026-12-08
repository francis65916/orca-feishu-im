import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  extractCardActionDedupKey,
  OrcaFeishuBridge,
  parseFeishuCreateTimeMs,
} from '../src/feishu/bridge.mjs';
import { VerifiedFeishuChannel } from '../src/feishu/feishu-channel.mjs';
import { FeishuRuntime } from '../src/feishu/feishu-runtime.mjs';
import { MultiBotOrcaFeishuController } from '../src/feishu/multi-bot-controller.mjs';
import {
  diffNewEntries,
  extractLatestAssistantText,
  extractToolEvents,
  OrcaBotHarnessClient,
  OrcaCliError,
} from '../src/orca/bot-harness-client.mjs';
import { classifyConnectionError } from '../src/shared/connection-error.mjs';
import {
  OrcaSecretsCredentialStore,
  OrcaStorageConfigStore,
  OrcaStorageSessionStore,
} from '../src/worker/persistence.mjs';
import { assertStrictOrcaStorageSet } from './helpers/strict-orca-storage.mjs';

function createMockOrca({ secretsProtection = 'os-keyring' } = {}) {
  const storageMap = new Map();
  const secretsMap = new Map();
  return {
    storageMap,
    secretsMap,
    host: {
      has: () => true,
      call: async (method) => {
        if (method === 'secrets.protection') return { status: secretsProtection };
        return { ok: true };
      },
    },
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
  };
}

function createFakeClock() {
  let currentNow = 1_700_000_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => currentNow,
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, delayMs: ms, runAt: currentNow + ms });
      return id;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id);
    },
    pendingTimers: () => [...timers.values()].sort((a, b) => a.runAt - b.runAt),
    async advanceBy(ms) {
      const target = currentNow + ms;
      while (true) {
        const ready = [...timers.values()]
          .filter((t) => t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
        if (ready.length === 0) break;
        const next = ready[0];
        timers.delete(next.id);
        currentNow = next.runAt;
        next.fn();
        // Flush async microtasks so reconnect handlers settle deterministically
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
      }
      currentNow = target;
    },
    setNow(ts) {
      currentNow = ts;
    },
  };
}

function createFakeFeishuClient({
  chatGet = async () => ({ code: 0, data: { chat_mode: 'group' } }),
  messageGet = async () => ({ code: 0, data: { items: [] } }),
} = {}) {
  let msgSeq = 0;
  let cardSeq = 0;
  const sent = [];
  const patched = [];
  const cardUpdates = [];

  return {
    sent,
    patched,
    cardUpdates,
    cardkit: {
      v1: {
        card: {
          create: async () => ({ code: 0, data: { card_id: `card_${++cardSeq}` } }),
          settings: async () => ({ code: 0 }),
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
        chat: {
          get: chatGet,
        },
        message: {
          get: messageGet,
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
          delete: async () => ({ code: 0 }),
        },
        messageReaction: {
          create: async () => ({ code: 0, data: { reaction_id: 'react_1' } }),
          delete: async () => ({ code: 0 }),
        },
      },
    },
  };
}

describe('Phase 1 — Reliability & Security', () => {
  describe('[P0-1] Exponential Backoff Reconnect & Error Classification', () => {
    test('classifyConnectionError distinguishes retryable transient errors from non-retryable auth/config/abort errors', () => {
      assert.deepEqual(
        classifyConnectionError(new OrcaCliError('Orca runtime is not ready (graph_not_ready)', { code: 'orca_not_ready' })),
        { retryable: true, category: 'orca_not_ready', reason: 'graph_not_ready' },
      );
      assert.equal(classifyConnectionError(new Error('Feishu WebSocket handshake timed out after 15000ms')).retryable, true);
      assert.equal(classifyConnectionError(new Error('pullConnectConfig failed: code=1000040343, msg=internal error')).retryable, true);
      assert.equal(classifyConnectionError(new Error('pullConnectConfig failed: code=1, msg=system busy')).retryable, true);

      assert.equal(classifyConnectionError(Object.assign(new Error('no secret'), { code: 'missing_credentials' })).retryable, false);
      assert.equal(classifyConnectionError(new Error('pullConnectConfig failed: code=514, msg=auth failed')).retryable, false);
      assert.equal(classifyConnectionError(new Error('pullConnectConfig failed: code=403, msg=forbidden')).retryable, false);
      assert.equal(classifyConnectionError(Object.assign(new Error('invalid app_secret'), { providerCode: 10014 })).retryable, false);
      assert.equal(classifyConnectionError(Object.assign(new Error('bad token'), { providerCode: 99991663 })).retryable, false);
      assert.equal(classifyConnectionError(new DOMException('stopped', 'AbortError')).retryable, false);
    });

    test('startup graph_not_ready retries with 2s->4s->8s->15s->30s capped backoff, deduplicates diagnostics, and resets backoff after stable period', async () => {
      const clock = createFakeClock();
      const orca = createMockOrca();
      const credentials = new OrcaSecretsCredentialStore(orca);
      const configStore = new OrcaStorageConfigStore(orca);
      const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

      let attemptCount = 0;
      let shouldFail = true;
      const runtimes = [];

      const controller = new MultiBotOrcaFeishuController({
        registerApp: async () => ({}),
        verifyApp: async ({ appId }) => ({ appId, name: '小狐妹', openId: 'ou_bot_1' }),
        credentials,
        configStore,
        sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
        logger: silentLogger,
        reconnectBackoffMs: [2_000, 4_000, 8_000, 15_000, 30_000],
        reconnectStableResetMs: 30_000,
        now: clock.now,
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        createRuntime: ({ config, onStatusChange, onFatalError }) => {
          const rt = {
            id: runtimes.length + 1,
            config,
            stopped: false,
            status: { ready: false, feishuLongConnectionState: 'connecting', harnessReachable: false },
            onStatusChange,
            onFatalError,
            async start() {
              attemptCount += 1;
              if (shouldFail) {
                rt.status = { ready: false, feishuLongConnectionState: 'failed', harnessReachable: false };
                throw new OrcaCliError('Orca runtime is not ready (graph_not_ready)', { code: 'orca_not_ready' });
              }
              rt.status = { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true };
              onStatusChange(rt.status);
              return rt.status;
            },
            async stop() {
              rt.stopped = true;
            },
            updateConfig() {},
          };
          runtimes.push(rt);
          return rt;
        },
      });

      await credentials.set('feishu_app_secret_bot_1', 'sec_1');
      await configStore.upsert({
        id: 'bot_1',
        appId: 'cli_1234567890',
        secretRef: 'feishu_app_secret_bot_1',
        domain: 'feishu',
        botName: '小狐妹',
        botOpenId: 'ou_bot_1',
        ownerOpenIds: ['ou_owner'],
        enabled: true,
      });

      // Initial startup hits graph_not_ready -> schedules 2s retry (attempt 1)
      await controller.initialize();
      assert.equal(attemptCount, 1);
      let snap = await controller.snapshot();
      assert.equal(snap.bots[0].phase, 'reconnecting');
      assert.equal(snap.bots[0].reconnectAttempt, 1);
      assert.equal(snap.bots[0].nextRetryAt, new Date(clock.now() + 2_000).toISOString());
      assert.match(snap.bots[0].lastError, /graph_not_ready/);
      assert.equal(clock.pendingTimers()[0].delayMs, 2_000);

      // Walk through 2s -> 4s -> 8s -> 15s -> 30s -> 30s (capped)
      const expectedDelays = [4_000, 8_000, 15_000, 30_000, 30_000];
      const stepAdvances = [2_000, 4_000, 8_000, 15_000, 30_000];
      for (let i = 0; i < expectedDelays.length; i += 1) {
        await clock.advanceBy(stepAdvances[i]);
        assert.equal(attemptCount, i + 2);
        assert.equal(clock.pendingTimers()[0].delayMs, expectedDelays[i]);
      }

      // Identical graph_not_ready errors MUST NOT spam diagnostic entries every tick
      const errorDiags = controller.getDiagnostics().filter((d) => d.level === 'error');
      assert.equal(errorDiags.length, 1);

      // Now Orca graph becomes ready -> next retry succeeds!
      shouldFail = false;
      await clock.advanceBy(30_000);
      snap = await controller.snapshot();
      assert.equal(snap.bots[0].phase, 'connected');
      assert.equal(snap.bots[0].connected, true);
      assert.equal(snap.bots[0].nextRetryAt, null);
      assert.equal(snap.bots[0].lastError, null);
      // Still remembers backoff attempts until stable window elapses
      assert.ok(snap.bots[0].reconnectAttempt > 0);

      // After 30s stable connection, reconnectAttempt resets to 0
      await clock.advanceBy(30_000);
      snap = await controller.snapshot();
      assert.equal(snap.bots[0].reconnectAttempt, 0);

      // Runtime fatal WS disconnect triggers clean disposal + fresh runtime reconnect starting at 2s!
      const liveRuntime = runtimes.at(-1);
      shouldFail = false;
      liveRuntime.onFatalError(new Error('WS retry budget exhausted'));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(liveRuntime.stopped, true);
      assert.equal(clock.pendingTimers()[0].delayMs, 2_000);

      await clock.advanceBy(2_000);
      assert.equal(runtimes.length, attemptCount);
      assert.notEqual(runtimes.at(-1), liveRuntime);
      snap = await controller.snapshot();
      assert.equal(snap.bots[0].phase, 'connected');

      await controller.shutdown();
    });

    test('cancels pending retry timer on stopBot, removeBot, manual startBot, shutdown, non-retryable auth error, and ignores stale epoch callbacks', async () => {
      const clock = createFakeClock();
      const orca = createMockOrca();
      const credentials = new OrcaSecretsCredentialStore(orca);
      const configStore = new OrcaStorageConfigStore(orca);
      const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

      let mode = 'transient';
      const runtimes = [];
      const controller = new MultiBotOrcaFeishuController({
        registerApp: async () => ({}),
        verifyApp: async ({ appId }) => ({ appId, name: 'Test', openId: 'ou_bot' }),
        credentials,
        configStore,
        sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
        logger: silentLogger,
        reconnectBackoffMs: [2_000, 4_000],
        reconnectStableResetMs: 10_000,
        now: clock.now,
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
        createRuntime: ({ config, onStatusChange, onFatalError }) => {
          const rt = {
            id: runtimes.length + 1,
            config,
            stopped: false,
            status: { ready: false, feishuLongConnectionState: 'connecting' },
            onFatalError,
            async start() {
              if (mode === 'transient') {
                throw new OrcaCliError('Orca runtime is not ready (graph_not_ready)', { code: 'orca_not_ready' });
              }
              if (mode === 'auth_fail') {
                throw new Error('pullConnectConfig failed: code=514, msg=auth failed');
              }
              rt.status = { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true };
              onStatusChange(rt.status);
              return rt.status;
            },
            async stop() { rt.stopped = true; },
            updateConfig() {},
          };
          runtimes.push(rt);
          return rt;
        },
      });

      await credentials.set('feishu_app_secret_b1', 'sec_1');
      await configStore.upsert({
        id: 'b1',
        appId: 'cli_1',
        secretRef: 'feishu_app_secret_b1',
        domain: 'feishu',
        botName: 'Bot1',
        botOpenId: 'ou_bot',
        ownerOpenIds: ['ou_owner'],
        enabled: true,
      });

      // 1. Transient failure schedules timer -> stopBot cancels immediately
      await controller.initialize();
      assert.equal(clock.pendingTimers().length, 1);
      await controller.stopBot('b1');
      assert.equal(clock.pendingTimers().length, 0);

      // 2. Non-retryable Lark auth error (514) MUST NOT schedule any retry timer
      mode = 'auth_fail';
      await assert.rejects(() => controller.startBot('b1'), /code=514/);
      assert.equal(clock.pendingTimers().length, 0);
      let snap = await controller.snapshot();
      assert.equal(snap.bots[0].phase, 'error');
      assert.equal(snap.bots[0].nextRetryAt, null);

      // 3. Stale onFatalError from an older disposed runtime MUST NOT tear down the active newer runtime
      mode = 'ok';
      await controller.startBot('b1');
      const oldRt = runtimes.at(-1);
      await controller.reconnectBot('b1');
      const newRt = runtimes.at(-1);
      assert.notEqual(oldRt, newRt);
      assert.equal(oldRt.stopped, true);
      assert.equal(newRt.stopped, false);

      // Fire stale callback on oldRt -> must be ignored!
      oldRt.onFatalError(new Error('stale WS disconnect'));
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(newRt.stopped, false);
      assert.equal(clock.pendingTimers().length, 0);
      snap = await controller.snapshot();
      assert.equal(snap.bots[0].phase, 'connected');

      // 4. Missing credentials stops retries
      await credentials.delete('feishu_app_secret_b1');
      await assert.rejects(() => controller.startBot('b1'), /App Secret/);
      assert.equal(clock.pendingTimers().length, 0);

      // 5. removeBot cancels pending retry timer
      await credentials.set('feishu_app_secret_b1', 'sec_1');
      mode = 'transient';
      await assert.rejects(() => controller.startBot('b1'), /graph_not_ready/);
      assert.equal(clock.pendingTimers().length, 1);
      await controller.removeBot('b1');
      assert.equal(clock.pendingTimers().length, 0);

      await controller.shutdown();
    });
  });

  describe('[P0-4] Diff Anchoring, Compaction/Window/Pre-Read Safety, Multi-Part Merging & Stable Tool callId', () => {
    test('compaction mid-turn NEVER dumps old history; anchors strictly after this turn user prompt and handles repeated "hi"', () => {
      const baseline = [
        { kind: 'message', role: 'user', text: 'earlier question' },
        { kind: 'message', role: 'assistant', text: 'old historical answer' },
        { kind: 'message', role: 'user', text: 'hi' },
        { kind: 'message', role: 'assistant', text: 'old hi reply' },
      ];

      // 1. Compaction occurred before new user prompt landed (zero overlap, no new prompt) -> MUST return []!
      const compactedBeforeNewUser = [
        { kind: 'message', role: 'system', text: '[Compacted summary of conversation]' },
        { kind: 'message', role: 'assistant', text: 'residual old answer' },
      ];
      assert.deepEqual(
        diffNewEntries(baseline, compactedBeforeNewUser, { sentPrompt: 'new task please' }),
        [],
      );

      // 2. Compaction dropped head but left pre-turn [user: 'hi', assistant: 'old hi reply'] tail intact -> MUST NOT falsely match old 'hi'!
      const compactedWithOldHiTail = [
        { kind: 'message', role: 'system', text: '[Compacted summary]' },
        { kind: 'message', role: 'user', text: 'hi' },
        { kind: 'message', role: 'assistant', text: 'old hi reply' },
      ];
      assert.deepEqual(
        diffNewEntries(baseline, compactedWithOldHiTail, { sentPrompt: 'hi' }),
        [],
      );

      // 3. Compaction + new repeated 'hi' + new reply -> matches latest 'hi' and returns ONLY entries strictly after it!
      const compactedWithNewHi = [
        { kind: 'message', role: 'system', text: '[Compacted summary]' },
        { kind: 'message', role: 'user', text: 'hi' },
        { kind: 'message', role: 'assistant', text: 'old hi reply' },
        { kind: 'message', role: 'user', text: '  hi \n' },
        { kind: 'tool', name: 'read_file', state: 'completed' },
        { kind: 'message', role: 'assistant', text: 'fresh hi reply' },
      ];
      const addedAfterNewHi = diffNewEntries(baseline, compactedWithNewHi, { sentPrompt: 'hi' });
      assert.equal(addedAfterNewHi.length, 2);
      assert.equal(addedAfterNewHi[0].name, 'read_file');
      assert.equal(addedAfterNewHi[1].text, 'fresh hi reply');

      // 4. Long prompt truncated by Orca (`shortened: true`) still anchors cleanly
      const longPrompt = 'Please inspect the entire repository architecture and produce a detailed audit report covering reliability.';
      const compactedShortened = [
        { kind: 'message', role: 'system', text: '[Summary]' },
        { kind: 'message', role: 'user', text: 'Please inspect the entire repository architecture...', shortened: true },
        { kind: 'message', role: 'assistant', text: 'Here is the audit report.' },
      ];
      const addedShortened = diffNewEntries(baseline, compactedShortened, { sentPrompt: longPrompt });
      assert.equal(addedShortened.length, 1);
      assert.equal(addedShortened[0].text, 'Here is the audit report.');

      // 5. Entries with stable `id` or monotonic `seq` use stable cursors directly
      const baseWithId = [
        { id: 'e1', kind: 'message', role: 'user', text: 'hi' },
        { id: 'e2', kind: 'message', role: 'assistant', text: 'old' },
      ];
      const currWithId = [
        { id: 'e2', kind: 'message', role: 'assistant', text: 'old' },
        { id: 'e3', kind: 'message', role: 'user', text: 'hi' },
        { id: 'e4', kind: 'message', role: 'assistant', text: 'new' },
      ];
      const idDiff = diffNewEntries(baseWithId, currWithId, { sentPrompt: 'hi' });
      assert.deepEqual(idDiff.map((e) => e.id), ['e3', 'e4']);
    });

    test('multi-part assistant text merging preserves earlier paragraphs across tools, filters NO_REPLY, and deduplicates progressive revisions', () => {
      // Multi-part across tool calls
      const multiPart = [
        { kind: 'message', role: 'user', text: 'analyze' },
        { kind: 'message', role: 'assistant', text: 'Part 1: Detailed findings.' },
        { kind: 'tool', name: 'save_memory', state: 'completed' },
        { kind: 'message', role: 'assistant', text: 'Part 2: All done, please check.' },
      ];
      assert.equal(
        extractLatestAssistantText(multiPart),
        'Part 1: Detailed findings.\n\nPart 2: All done, please check.',
      );

      // Standalone NO_REPLY filtered out when real assistant text exists
      const withNoReply = [
        { kind: 'message', role: 'assistant', text: 'Real answer here' },
        { kind: 'tool', name: 'notify', state: 'completed' },
        { kind: 'message', role: 'assistant', text: '  NO_REPLY  ' },
      ];
      assert.equal(extractLatestAssistantText(withNoReply), 'Real answer here');

      // Only NO_REPLY returns 'NO_REPLY' sentinel
      assert.equal(
        extractLatestAssistantText([{ kind: 'message', role: 'assistant', text: 'NO_REPLY' }]),
        'NO_REPLY',
      );

      // Consecutive progressive streaming revisions and same-ID updates deduplicated
      const progressive = [
        { kind: 'message', role: 'assistant', text: 'Hello' },
        { kind: 'message', role: 'assistant', text: 'Hello world' },
        { kind: 'message', role: 'assistant', text: 'Hello world' },
      ];
      assert.equal(extractLatestAssistantText(progressive), 'Hello world');

      const sameId = [
        { id: 'a1', kind: 'message', role: 'assistant', text: 'Draft v1' },
        { id: 'a1', kind: 'message', role: 'assistant', text: 'Final v2' },
      ];
      assert.equal(extractLatestAssistantText(sameId), 'Final v2');
    });

    test('pre-send readSession failure aborts cleanly without sending; empty new session succeeds', async () => {
      let sendCalled = false;
      let readAttempts = 0;
      const failingClient = new OrcaBotHarnessClient({
        preReadRetries: 1,
        preReadRetryDelayMs: 10,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            readAttempts += 1;
            throw new OrcaCliError('temporary IPC error', { code: 'orca_cli_error' });
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            sendCalled = true;
            return { exitCode: 0, json: { ok: true, result: { requestId: 'req-1' } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      await assert.rejects(
        () => failingClient.ask('chat-1', 'do work', { botName: '小狐妹', needsYouSync: false }),
        (err) => err.code === 'baseline_read_failed' && err.retryable === true,
      );
      assert.equal(readAttempts, 2);
      assert.equal(sendCalled, false);

      // Genuine empty new session (`entries: []`) proceeds normally
      let emptyReads = 0;
      const emptyClient = new OrcaBotHarnessClient({
        pollIntervalMs: 15,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            emptyReads += 1;
            if (emptyReads === 1) {
              return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-empty', state: 'idle', entries: [] } } };
            }
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'c-empty',
                  state: 'done',
                  entries: [
                    { kind: 'message', role: 'user', text: 'first' },
                    { kind: 'message', role: 'assistant', text: 'welcome!' },
                  ],
                },
              },
            };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            return { exitCode: 0, json: { ok: true, result: { requestId: 'req-empty' } } };
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            return { exitCode: 0, json: { ok: true, result: { status: 'done', outcome: 'success' } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const res = await emptyClient.ask('c-empty', 'first', { botName: '小狐妹', needsYouSync: false });
      assert.equal(res.text, 'welcome!');
      assert.equal(res.outcome, 'success');
    });

    test('>100-entry window slide keeps stable tool callIds without phantom tool spam and merges earlier + final assistant paragraphs', async () => {
      // Explicit toolCallId is preserved when present
      const explicitTools = extractToolEvents([
        { kind: 'tool', toolCallId: 'tc_abc', name: 'execute', state: 'completed' },
      ]);
      assert.equal(explicitTools[0].callId, 'tc_abc');

      // Simulate a 100-entry capped window where baseline has 100 entries and this turn produces
      // an early assistant report + 105 tools + closing assistant paragraph (overflowing limit=100!)
      const baseline = Array.from({ length: 100 }, (_, i) => ({
        kind: 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `hist-${i}`,
      }));

      const turnUser = { kind: 'message', role: 'user', text: 'run huge audit' };
      const earlyReport = { kind: 'message', role: 'assistant', text: 'Stage 1: Initial report.' };
      const makeTools = (count) => Array.from({ length: count }, (_, i) => ({
        kind: 'tool',
        name: `step_${i}`,
        state: 'completed',
      }));
      const closing = { kind: 'message', role: 'assistant', text: 'Stage 2: Audit finished.' };

      const fullHistory1 = [...baseline, turnUser, earlyReport, ...makeTools(60)];
      const fullHistory2 = [...baseline, turnUser, earlyReport, ...makeTools(105), closing];

      let readCall = 0;
      const client = new OrcaBotHarnessClient({
        pollIntervalMs: 15,
        readLimit: 100,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            readCall += 1;
            if (readCall === 1) {
              return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-big', state: 'done', entries: baseline } } };
            }
            if (readCall === 2) {
              return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-big', state: 'working', entries: fullHistory1.slice(-100) } } };
            }
            return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-big', state: 'done', entries: fullHistory2.slice(-100) } } };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            return { exitCode: 0, json: { ok: true, result: { requestId: null } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const emittedTools = [];
      const res = await client.ask('c-big', 'run huge audit', {
        botName: '小狐妹',
        needsYouSync: false,
        pollIntervalMs: 15,
        onProgress: (ev) => {
          if (ev.type === 'tool') emittedTools.push(ev);
        },
      });

      // Exactly 105 unique tool events emitted (ZERO shifted callId re-emissions!)
      assert.equal(emittedTools.length, 105);
      assert.equal(emittedTools[0].callId, 'tool-0-step_0');
      assert.equal(emittedTools[59].callId, 'tool-59-step_59');
      assert.equal(emittedTools[60].callId, 'tool-60-step_60');
      assert.equal(emittedTools[104].callId, 'tool-104-step_104');

      // Both Stage 1 (even after sliding out of 100-entry window!) and Stage 2 merged cleanly
      assert.equal(res.text, 'Stage 1: Initial report.\n\nStage 2: Audit finished.');
    });

    test('OrcaBotHarnessClient serializes concurrent ask() calls on the same chatId without blocking steerActiveTurn or createNewChat', async () => {
      let inFlightSameChat = 0;
      let maxConcurrentSameChat = 0;
      let releaseFirstWait;
      let firstWaitStarted;
      const firstWaitStartedPromise = new Promise((r) => { firstWaitStarted = r; });
      let steerSucceededWhileLocked = false;
      let newChatSucceededWhileLocked = false;

      const client = new OrcaBotHarnessClient({
        pollIntervalMs: 15,
        chatLookupIntervalMs: 10,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'send') {
            if (args.includes('--now')) {
              steerSucceededWhileLocked = inFlightSameChat === 1;
              return { exitCode: 0, json: { ok: true, result: { requestId: 'req-steer' } } };
            }
            const idArg = args.find((a) => a.startsWith('--id='));
            const textArg = args.find((a) => a.startsWith('--text='));
            const target = idArg ? idArg.slice('--id='.length) : args[2];
            const body = textArg ? textArg.slice('--text='.length) : args[3];
            if (target === 'orca_session_id:shared-home') {
              inFlightSameChat += 1;
              maxConcurrentSameChat = Math.max(maxConcurrentSameChat, inFlightSameChat);
            }
            return { exitCode: 0, json: { ok: true, result: { requestId: `req-${body}` } } };
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            if (args[2] === 'req-first') {
              firstWaitStarted();
              await new Promise((r) => { releaseFirstWait = r; });
              inFlightSameChat -= 1;
            } else if (args[2] === 'req-second') {
              inFlightSameChat -= 1;
            }
            return { exitCode: 0, json: { ok: true, result: { status: 'done', outcome: 'success' } } };
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            return { exitCode: 0, json: { ok: true, result: { chats: [{ id: 'shared-home', title: 'Home', home: true }] } } };
          }
          if (args[0] === 'orchestration' && args[1] === 'send') {
            newChatSucceededWhileLocked = inFlightSameChat === 1;
            return { exitCode: 0, json: { ok: true, result: { chatId: 'brand-new-chat', requestId: 'req-new' } } };
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: args[2],
                  state: 'done',
                  entries: [{ kind: 'message', role: 'assistant', text: 'done' }],
                },
              },
            };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const p1 = client.ask('shared-home', 'first', { botName: '小狐妹', needsYouSync: false });
      await firstWaitStartedPromise;
      const p2 = client.ask('shared-home', 'second', { botName: '小狐妹', needsYouSync: false });

      await client.steerActiveTurn('shared-home', 'nudge');
      assert.equal(steerSucceededWhileLocked, true);

      const newRes = await client.ask(null, 'fresh', { botName: '小狐妹', createNewChat: true, needsYouSync: false });
      assert.equal(newRes.chatId, 'brand-new-chat');
      assert.equal(newChatSucceededWhileLocked, true);

      assert.equal(maxConcurrentSameChat, 1);
      releaseFirstWait();
      await Promise.all([p1, p2]);
      assert.equal(maxConcurrentSameChat, 1);
    });
  });

  describe('[P0-5] Cross-convKey Chat Serialization, Binding Revision CAS & Topic-Group Ordering', () => {
    test('serializes concurrent ask() across different convKeys sharing Home Chat without blocking /steer or createNewChat', async () => {
      const orca = createMockOrca();
      const state = new OrcaStorageSessionStore(orca, 'bot_lock');
      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });

      let inFlightHome = 0;
      let maxConcurrentHome = 0;
      let releaseTurnA;
      let turnAStarted;
      const turnAStartedPromise = new Promise((r) => { turnAStarted = r; });
      const steered = [];
      let newChatRanWhileHomeLocked = false;

      const harness = {
        getHomeChat: async () => ({ id: 'home-shared', title: 'Home', home: true }),
        steerActiveTurn: async (chatId, text) => { steered.push({ chatId, text }); },
        ask: async (chatId, prompt, { createNewChat }) => {
          if (createNewChat) {
            newChatRanWhileHomeLocked = inFlightHome === 1;
            return { chatId: 'new-chat-1', text: 'created', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          }
          inFlightHome += 1;
          maxConcurrentHome = Math.max(maxConcurrentHome, inFlightHome);
          try {
            if (prompt === 'from-A') {
              turnAStarted();
              await new Promise((r) => { releaseTurnA = r; });
            }
            return { chatId, text: `reply:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
          } finally {
            inFlightHome -= 1;
          }
        },
      };

      // Pre-bind conv C with pendingNewChat so it creates a brand-new chat
      await state.setBinding('p2p:ou_c', {
        botName: '小狐妹',
        chatId: null,
        title: 'Fresh',
        pendingNewChat: { title: 'Fresh', requestedAt: Date.now() },
        source: 'default',
      });

      const bridge = new OrcaFeishuBridge({
        client,
        channel,
        harness,
        state,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['*']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
      });

      const pA = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_a' } },
        message: { message_id: 'm_a', chat_id: 'oc_a', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'from-A' }) },
      });

      await turnAStartedPromise;

      // Start B on a DIFFERENT convKey (`p2p:ou_b`) sharing the same Home Chat
      const pB = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_b' } },
        message: { message_id: 'm_b', chat_id: 'oc_b', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'from-B' }) },
      });

      // `/steer` MUST execute immediately while A holds Home Chat lock
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_a' } },
        message: { message_id: 'm_steer', chat_id: 'oc_a', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/steer hurry up' }) },
      });
      assert.deepEqual(steered, [{ chatId: 'home-shared', text: 'hurry up' }]);

      // Brand-new chat (`createNewChat`) MUST NOT wait on Home Chat lock
      await bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_c' } },
        message: { message_id: 'm_c', chat_id: 'oc_c', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'start fresh' }) },
      });
      assert.equal(newChatRanWhileHomeLocked, true);

      // Verify B did not overlap with A
      assert.equal(maxConcurrentHome, 1);

      releaseTurnA();
      await Promise.all([pA, pB]);
      assert.equal(maxConcurrentHome, 1);
      await bridge.dispose();
    });

    test('binding revision CAS migrates legacy bindings (0->1) and prevents stale turns from overwriting concurrent card switches', async () => {
      const orca = createMockOrca();
      // Seed legacy binding WITHOUT revision field
      orca.storageMap.set('feishu.sessions.bot_cas.v1', {
        bindings: {
          'p2p:ou_owner': { botName: '小狐妹', chatId: 'chat-old', title: 'Old', pendingNewChat: null, source: 'default' },
        },
        targets: {
          'p2p:ou_owner': { chatId: 'oc_dm', chatType: 'p2p', updatedAt: 100 },
        },
        cardContexts: {},
        lastTarget: null,
      });

      const state = new OrcaStorageSessionStore(orca, 'bot_cas');
      const legacy = await state.getBinding('p2p:ou_owner');
      assert.equal(legacy.revision, 0);

      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });

      let releaseSlowTurn;
      let slowTurnStarted;
      const slowStarted = new Promise((r) => { slowTurnStarted = r; });

      const harness = {
        listBotChats: async () => [
          { id: 'chat-old', title: 'Old', home: true },
          { id: 'chat-new-picked', title: 'Picked Chat', home: false },
        ],
        ask: async (chatId) => {
          slowTurnStarted();
          await new Promise((r) => { releaseSlowTurn = r; });
          return { chatId, text: 'late answer from old turn', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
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
        presentationMode: 'post',
      });

      // Start slow turn on chat-old (revision 0)
      const slowTurnPromise = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_slow', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'long task' }) },
      });
      await slowStarted;

      // User clicks card button `use_chat:chat-new-picked` while slow turn is running -> bumps revision to 1!
      await bridge.onCardAction({
        event_id: 'ev_switch_1',
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_menu' },
        action: { value: { action: 'use_chat:chat-new-picked' } },
      });
      const switched = await state.getBinding('p2p:ou_owner');
      assert.equal(switched.chatId, 'chat-new-picked');
      assert.equal(switched.revision, 1);

      // Slow turn finishes -> MUST deliver reply to originating message, MUST NOT overwrite binding back to chat-old!
      releaseSlowTurn();
      await slowTurnPromise;

      const afterBinding = await state.getBinding('p2p:ou_owner');
      assert.equal(afterBinding.chatId, 'chat-new-picked');
      assert.equal(afterBinding.revision, 1);
      assert.ok(client.sent.some((m) => String(m.data.content).includes('late answer from old turn')));
      await bridge.dispose();
    });

    test('topic-group first-message ingress serialization preserves arrival order without blocking on long turn execution', async () => {
      const orca = createMockOrca();
      const state = new OrcaStorageSessionStore(orca, 'bot_topic');

      let releaseMsg1Lookup;
      const client = createFakeFeishuClient({
        chatGet: async () => ({ code: 0, data: { chat_mode: 'topic' } }),
        messageGet: async ({ path }) => {
          if (path.message_id === 'm_topic_1') {
            await new Promise((r) => { releaseMsg1Lookup = r; });
          }
          return { code: 0, data: { items: [{ thread_id: 'omt_topic_1' }] } };
        },
      });
      const channel = new VerifiedFeishuChannel({ client });

      const askOrder = [];
      let releaseTurn1;
      let turn1Started;
      const turn1StartedPromise = new Promise((r) => { turn1Started = r; });

      const harness = {
        getHomeChat: async () => ({ id: 'home-topic', title: 'Home', home: true }),
        ask: async (chatId, prompt) => {
          askOrder.push(prompt);
          if (prompt.endsWith('first-msg')) {
            turn1Started();
            await new Promise((r) => { releaseTurn1 = r; });
          }
          return { chatId, text: `echo:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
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

      // Message 1 lacks thread_id (triggers slow chat.get + message.get)
      const p1 = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_topic_1', chat_id: 'oc_topic', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'first-msg' }) },
      });
      await new Promise((r) => setTimeout(r, 15));

      // Message 2 arrives 15ms later ALREADY carrying thread_id (would overtake m1 without ingress serialization!)
      const p2 = bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_topic_2', chat_id: 'oc_topic', chat_type: 'group', thread_id: 'omt_topic_1', message_type: 'text', content: JSON.stringify({ text: 'second-msg' }) },
      });

      // Message 2 must NOT have jumped ahead while m1 is resolving metadata
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(askOrder, []);

      // Release m1 metadata lookup -> m1 starts turn 1 first, and m2 queues cleanly behind m1
      releaseMsg1Lookup();
      await turn1StartedPromise;
      assert.deepEqual(askOrder, ['[发言人: ou_owner]\n\nfirst-msg']);

      releaseTurn1();
      await Promise.all([p1, p2]);
      assert.deepEqual(askOrder, ['[发言人: ou_owner]\n\nfirst-msg', '[发言人: ou_owner]\n\nsecond-msg']);
      await bridge.dispose();
    });
  });

  describe('[P0-6] Persistent Dedup, create_time Expiry Guard & Pre-Dedup Non-@bot Filter', () => {
    test('seenMessageIds persists across bridge reload, enforces create_time expiry in ms & s (tolerating future skew), and filters non-@bot before dedup/metrics', async () => {
      const clock = createFakeClock();
      const orca = createMockOrca();
      const state1 = new OrcaStorageSessionStore(orca, 'bot_dedup');
      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });

      const prompts = [];
      const harness = {
        getHomeChat: async () => ({ id: 'home-1', title: 'Home', home: true }),
        ask: async (chatId, prompt) => {
          prompts.push(prompt);
          return { chatId, text: `ok:${prompt}`, noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' };
        },
      };

      const diagnostics = [];
      const status1 = { ready: true, feishuLongConnectionState: 'connected', messagesReceived: 0, messagesRejected: 0 };
      const bridge1 = new OrcaFeishuBridge({
        client,
        channel,
        harness,
        state: state1,
        status: status1,
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        groupResponseMode: 'mention',
        presentationMode: 'post',
        maxSeenMessages: 3,
        maxMessageAgeMs: 30 * 60 * 1000,
        dedupFlushIntervalMs: 500,
        now: clock.now,
        onDiagnostic: (d) => diagnostics.push(d),
      });

      // 1. Handle a valid @bot message (id: m_keep)
      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_keep',
          chat_id: 'oc_grp',
          chat_type: 'group',
          create_time: String(clock.now() - 5_000), // ms string, fresh
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 hello bot' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
        },
      });
      assert.deepEqual(prompts, ['[发言人: ou_owner]\n\nhello bot']);
      assert.equal(status1.messagesReceived, 1);

      // 2. Flood 10 noisy group messages WITHOUT @bot -> MUST NOT evict m_keep or increment messagesReceived/messagesRejected!
      for (let i = 0; i < 10; i += 1) {
        await bridge1.accept({
          sender: { sender_type: 'user', sender_id: { open_id: `ou_random_${i}` } },
          message: {
            message_id: `m_noise_${i}`,
            chat_id: 'oc_grp',
            chat_type: 'group',
            create_time: String(clock.now()),
            message_type: 'text',
            content: JSON.stringify({ text: `chatter ${i}` }),
            mentions: [],
          },
        });
      }
      assert.equal(status1.messagesReceived, 1);
      assert.equal(status1.messagesRejected, 0);

      // 3. Stale message (ms string >30m old) -> dropped
      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_stale_ms',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          create_time: String(clock.now() - 31 * 60 * 1000),
          message_type: 'text',
          content: JSON.stringify({ text: 'old ms' }),
        },
      });

      // 4. Stale message (10-digit seconds string >30m old) -> dropped
      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_stale_sec',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          create_time: String(Math.floor((clock.now() - 40 * 60 * 1000) / 1000)),
          message_type: 'text',
          content: JSON.stringify({ text: 'old sec' }),
        },
      });
      assert.equal(prompts.length, 1);
      assert.equal(diagnostics.filter((d) => d.message.includes('Skipped stale Feishu message')).length, 2);

      // 5. Fresh 10-digit seconds string, future-skewed timestamp, and malformed create_time all accepted safely!
      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_fresh_sec',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          create_time: String(Math.floor((clock.now() - 10_000) / 1000)),
          message_type: 'text',
          content: JSON.stringify({ text: 'fresh sec' }),
        },
      });
      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_future',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          create_time: String(clock.now() + 120_000),
          message_type: 'text',
          content: JSON.stringify({ text: 'future skew' }),
        },
      });
      await bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_malformed_ts',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          create_time: 'not-a-timestamp',
          message_type: 'text',
          content: JSON.stringify({ text: 'malformed ts' }),
        },
      });
      assert.deepEqual(prompts, ['[发言人: ou_owner]\n\nhello bot', 'fresh sec', 'future skew', 'malformed ts']);

      // Verify helper directly for ms / s / malformed
      assert.equal(parseFeishuCreateTimeMs('1733550000000').ms, 1733550000000);
      assert.equal(parseFeishuCreateTimeMs('1733550000').ms, 1733550000000);
      assert.equal(parseFeishuCreateTimeMs('abc').invalid, true);
      assert.equal(parseFeishuCreateTimeMs(undefined), null);

      // Flush persisted seenMessageIds and simulate worker restart with a brand-new bridge + session store!
      await bridge1.flush();
      // Confirm concurrent bindings were NOT clobbered by dedup persistence
      const persistedBinding = await state1.getBinding('p2p:ou_owner');
      assert.equal(persistedBinding.chatId, 'home-1');

      const state2 = new OrcaStorageSessionStore(orca, 'bot_dedup');
      const bridge2 = new OrcaFeishuBridge({
        client,
        channel,
        harness,
        state: state2,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        groupResponseMode: 'mention',
        presentationMode: 'post',
        maxSeenMessages: 3,
        maxMessageAgeMs: 30 * 60 * 1000,
        now: clock.now,
      });

      // Replaying m_future (within FIFO cap of 3: m_fresh_sec, m_future, m_malformed_ts) MUST be deduplicated after reload!
      await bridge2.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'm_future',
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          create_time: String(clock.now()),
          message_type: 'text',
          content: JSON.stringify({ text: 'future skew' }),
        },
      });
      assert.equal(prompts.length, 4);

      await bridge2.dispose();
    });
  });

  describe('[P1-4 & P1-3] Error Isolation, Fail-Closed Card Auth, Toast Ack & Callback Dedup', () => {
    test('malformed events and storage errors in accept() and onCardAction() NEVER throw or reject', async () => {
      const client = createFakeFeishuClient();
      const channel = new VerifiedFeishuChannel({ client });
      const errors = [];
      const brokenStore = {
        async loadSeenMessageIds() { throw new Error('storage read down'); },
        async saveSeenMessageIds() { throw new Error('storage write down'); },
        async getCardContext() { throw new Error('card context read down'); },
        async findConvKeyByChatId() { throw new Error('findConvKey down'); },
      };

      const bridge = new OrcaFeishuBridge({
        client,
        channel,
        harness: {},
        state: brokenStore,
        status: {},
        allowedSenderOpenIds: new Set(['*']),
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: (...a) => errors.push(a) },
      });

      // Missing senderId on p2p (conversationKey throws) -> must resolve cleanly!
      await assert.doesNotReject(() => bridge.accept({
        sender: { sender_type: 'user', sender_id: {} },
        message: { message_id: 'm_bad_p2p', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
      }));

      // Missing chat_id on group (conversationKey throws) -> must resolve cleanly!
      await assert.doesNotReject(() => bridge.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } },
        message: { message_id: 'm_bad_grp', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
      }));

      // Storage throw in findConvKeyByChatId during onCardAction -> must resolve cleanly!
      const res = await bridge.onCardAction({
        operator: { open_id: 'ou_1' },
        context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
        action: { value: { action: 'status' } },
      });
      assert.equal(res.toast.type, 'error');
      assert.ok(errors.length >= 2);
      await bridge.dispose();
    });

    test('FeishuRuntime card.action.trigger enforces fail-closed auth, returns standard Toast acks, deduplicates callbacks without auth-poisoning, and handles probes safely', async () => {
      const orca = createMockOrca();
      const sessionStore = new OrcaStorageSessionStore(orca, 'bot_cb');
      await sessionStore.rememberTarget('p2p:ou_owner', { chatId: 'oc_dm', chatType: 'p2p' });
      await sessionStore.setBinding('p2p:ou_owner', { botName: '小狐妹', chatId: 'home-1', title: 'Home', pendingNewChat: null });

      let registeredHandlers = null;
      const sent = [];
      let msgSeq = 0;

      const fakeLark = {
        Domain: { Feishu: 'feishu', Lark: 'lark' },
        LoggerLevel: { info: 2 },
        Client: class {
          im = {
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
                patch: async () => ({ code: 0 }),
              },
            },
          };
        },
        EventDispatcher: class {
          register(handlers) {
            registeredHandlers = handlers;
            return this;
          }
        },
        WSClient: class {
          constructor(opts) { this.opts = opts; }
          async start() { this.opts.onReady(); }
          close() {}
        },
      };

      const runtime = new FeishuRuntime({
        lark: fakeLark,
        botId: 'bot_cb',
        appId: 'cli_cb',
        appSecret: 'sec_cb',
        ownerOpenIds: ['ou_owner'],
        defaultOrcaBot: '小狐妹',
        harness: {
          ensureRunning: async () => ({ ok: true }),
          listBots: async () => [{ id: 'b1', name: '小狐妹', paused: false }],
          listBotChats: async () => [{ id: 'home-1', title: 'Home', home: true }],
        },
        state: sessionStore,
        slashCommands: false,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      });

      await runtime.start();
      const onCardTrigger = registeredHandlers['card.action.trigger'];
      assert.equal(typeof onCardTrigger, 'function');

      // 1. Fail-closed auth: missing/empty operator.open_id MUST be rejected (NOT bypassed!)
      const emptyOpRes = onCardTrigger({
        event_id: 'ev_shared_1',
        operator: { user_id: 'u_no_openid' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(emptyOpRes, { toast: { type: 'error', content: '无权操作此卡片' } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 0);

      // 2. Unlisted operator MUST be rejected AND MUST NOT consume dedup key `ev_shared_1`!
      const badOpRes = onCardTrigger({
        event_id: 'ev_shared_1',
        operator: { open_id: 'ou_attacker' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(badOpRes, { toast: { type: 'error', content: '无权操作此卡片' } });

      // 3. Valid operator with same `ev_shared_1` succeeds immediately with standard info Toast!
      const okRes = onCardTrigger({
        event_id: 'ev_shared_1',
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(okRes, { toast: { type: 'info', content: '收到，处理中…' } });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sent.length, 1);

      // 4. Duplicate callback with same `event_id` returns duplicate Toast and does NOT run `new` twice
      const dupRes = onCardTrigger({
        event_id: 'ev_shared_1',
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(dupRes, { toast: { type: 'info', content: '已收到，请勿重复点击' } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 1);

      // 5. Deduplication falls back to per-action `token`, NOT static `open_message_id`
      assert.equal(extractCardActionDedupKey({ header: { event_id: 'hdr_1' }, token: 'tok_1' }), 'ev:hdr_1');
      assert.equal(extractCardActionDedupKey({ token: 'tok_unique_1' }), 'tok:tok_unique_1');
      assert.equal(extractCardActionDedupKey({ context: { open_message_id: 'om_static' } }), null);

      const tok1 = onCardTrigger({
        token: 'c-action-tok-1',
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(tok1, { toast: { type: 'info', content: '收到，处理中…' } });
      const tok1Dup = onCardTrigger({
        token: 'c-action-tok-1',
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(tok1Dup, { toast: { type: 'info', content: '已收到，请勿重复点击' } });

      // Different click on the SAME card (`om_card_1`) with a new token executes cleanly!
      const tok2 = onCardTrigger({
        token: 'c-action-tok-2',
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_dm', open_message_id: 'om_card_1' },
        action: { value: { action: 'new' } },
      });
      assert.deepEqual(tok2, { toast: { type: 'info', content: '收到，处理中…' } });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sent.length, 3);

      // 6. Malformed probe payload does not crash; valid repair probe returns success Toast!
      const probePromise = runtime.beginCardActionProbe({ expectedOperatorOpenId: 'ou_owner', timeoutMs: 2_000 });
      await new Promise((r) => setTimeout(r, 15));
      const probeMsg = sent.at(-1);
      const probeCard = JSON.parse(probeMsg.data.content);
      const probeCol = probeCard.body.elements.find((el) => el.tag === 'column_set');
      const probeAction = probeCol.columns[0].elements[0].behaviors[0].value.action;

      // Malformed probe does not crash
      assert.doesNotThrow(() => onCardTrigger(null));
      assert.doesNotThrow(() => onCardTrigger({ context: { open_message_id: probeMsg.id }, action: { value: 'not-an-object' } }));

      const probeToast = onCardTrigger({
        operator: { open_id: 'ou_owner' },
        context: { open_message_id: probeMsg.id },
        action: { value: { action: probeAction } },
      });
      assert.deepEqual(probeToast, { toast: { type: 'success', content: '回调验证成功' } });
      const probeResult = await probePromise;
      assert.equal(probeResult.verified, true);

      await runtime.stop();
    });
  });

  describe('[Wave 1 Review Fixes — B1, W1, W2, N1–N3]', () => {
    test('B1 Repro 1: createNewChat / empty baseline >100-entry sliding window preserves Stage 1, progressive growth, and exact 105 tool callIds without phantom re-emissions', async () => {
      const turnUser = { kind: 'message', role: 'user', text: 'run new-chat audit' };
      const stage1Partial = { kind: 'message', role: 'assistant', text: 'Stage 1: Initial' };
      const stage1Full = { kind: 'message', role: 'assistant', text: 'Stage 1: Initial report.' };
      const makeTools = (count) => Array.from({ length: count }, (_, i) => ({
        kind: 'tool',
        name: `step_${i}`,
        state: 'completed',
      }));
      const stage2 = { kind: 'message', role: 'assistant', text: 'Stage 2: Audit finished.' };

      const pollWindows = [
        // Poll 1: partial streaming text on brand-new chat
        [turnUser, stage1Partial],
        // Poll 2: progressive growth of Stage 1 (must update in place, never duplicate!)
        [turnUser, stage1Full],
        // Poll 3: Stage 1 + first 60 tools (62 entries total, <100)
        [turnUser, stage1Full, ...makeTools(60)],
        // Poll 4: 105 tools + Stage 2, capped to last 100 entries (user, Stage 1, step_0..step_5 slid off!)
        [turnUser, stage1Full, ...makeTools(105), stage2].slice(-100),
      ];

      let readIdx = 0;
      const client = new OrcaBotHarnessClient({
        pollIntervalMs: 15,
        readLimit: 100,
        execRunner: async (_bin, args) => {
          if (args[0] === 'bot' && args[1] === 'chats') {
            return { exitCode: 0, json: { ok: true, result: { chats: [{ id: 'home-1', title: 'Home', home: true }] } } };
          }
          if (args[0] === 'orchestration' && args[1] === 'send') {
            return { exitCode: 0, json: { ok: true, result: { chatId: 'new-big-1', requestId: null } } };
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            const idx = Math.min(readIdx, pollWindows.length - 1);
            readIdx += 1;
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'new-big-1',
                  state: idx < pollWindows.length - 1 ? 'working' : 'done',
                  entries: pollWindows[idx],
                },
              },
            };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });

      const emittedTools = [];
      const res = await client.ask(null, 'run new-chat audit', {
        botName: '小狐妹',
        createNewChat: true,
        needsYouSync: false,
        pollIntervalMs: 15,
        onProgress: (ev) => {
          if (ev.type === 'tool') emittedTools.push(ev);
        },
      });

      assert.equal(res.text, 'Stage 1: Initial report.\n\nStage 2: Audit finished.');
      assert.equal(emittedTools.length, 105);
      assert.equal(emittedTools[0].callId, 'tool-0-step_0');
      assert.equal(emittedTools[6].callId, 'tool-6-step_6');
      assert.equal(emittedTools[104].callId, 'tool-104-step_104');
    });

    test('B1 Repro 2a & 2b: existing chat with baseline ending in 1 or 5 consecutive tool:execute calls preserves Stage 1 across >100-entry execute slide', async () => {
      for (const trailingExecutes of [1, 5]) {
        const baseline = [
          ...Array.from({ length: 100 - trailingExecutes }, (_, i) => ({
            kind: 'message',
            role: i % 2 === 0 ? 'user' : 'assistant',
            text: `old-${i}`,
          })),
          ...Array.from({ length: trailingExecutes }, () => ({
            kind: 'tool',
            name: 'execute',
            state: 'completed',
          })),
        ];
        const turnUser = { kind: 'message', role: 'user', text: 'run execute loop' };
        const stage1 = { kind: 'message', role: 'assistant', text: 'Stage 1: Initial report.' };
        const execTools = (n) => Array.from({ length: n }, () => ({ kind: 'tool', name: 'execute', state: 'completed' }));
        const stage2 = { kind: 'message', role: 'assistant', text: 'Stage 2: Audit finished.' };

        // Test even the adversarial case where poll 1 has only 2 executes (< 5 trailingExecutes!)
        // and poll 2 jumps to 105 executes + Stage 2, followed by poll 3 adding Stage 3!
        const stage3 = { kind: 'message', role: 'assistant', text: 'Stage 3: Follow-up.' };
        const history1 = [...baseline, turnUser, stage1, ...execTools(2)];
        const history2 = [...baseline, turnUser, stage1, ...execTools(105), stage2];
        const history3 = [...baseline, turnUser, stage1, ...execTools(105), stage2, stage3];

        let readCall = 0;
        const client = new OrcaBotHarnessClient({
          pollIntervalMs: 15,
          readLimit: 100,
          execRunner: async (_bin, args) => {
            if (args[0] === 'agent' && args[1] === 'read') {
              readCall += 1;
              if (readCall === 1) {
                return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-exec', state: 'done', entries: baseline } } };
              }
              if (readCall === 2) {
                return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-exec', state: 'working', entries: history1.slice(-100) } } };
              }
              if (readCall === 3) {
                return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-exec', state: 'working', entries: history2.slice(-100) } } };
              }
              return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-exec', state: 'done', entries: history3.slice(-100) } } };
            }
            if (args[0] === 'agent' && args[1] === 'send') {
              return { exitCode: 0, json: { ok: true, result: { requestId: null } } };
            }
            return { exitCode: 0, json: { ok: true, result: {} } };
          },
        });

        const res = await client.ask('c-exec', 'run execute loop', {
          botName: '小狐妹',
          needsYouSync: false,
          pollIntervalMs: 15,
        });

        assert.equal(
          res.text,
          'Stage 1: Initial report.\n\nStage 2: Audit finished.\n\nStage 3: Follow-up.',
          `Failed for trailingExecutes=${trailingExecutes}`,
        );
      }
    });

    test('B1 compaction after poll 1 already anchored: preserves Stage 1 without duplication in both full-retained and collapsed-Stage-1 compaction', async () => {
      const baseline = [
        { kind: 'message', role: 'user', text: 'old q' },
        { kind: 'message', role: 'assistant', text: 'old a' },
      ];
      const userPrompt = 'run compaction resilience check';

      // Scenario A: compaction keeps [summary, user, Stage 1, tool_1, tool_2, Stage 2]
      let readsA = 0;
      const clientA = new OrcaBotHarnessClient({
        pollIntervalMs: 15,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            readsA += 1;
            if (readsA === 1) {
              return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-cmp-a', state: 'done', entries: baseline } } };
            }
            if (readsA === 2) {
              return {
                exitCode: 0,
                json: {
                  ok: true,
                  result: {
                    orcaSessionId: 'c-cmp-a',
                    state: 'working',
                    entries: [
                      ...baseline,
                      { kind: 'message', role: 'user', text: userPrompt },
                      { kind: 'message', role: 'assistant', text: 'Stage 1' },
                      { kind: 'tool', name: 'tool_1', state: 'running' },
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
                  orcaSessionId: 'c-cmp-a',
                  state: 'done',
                  entries: [
                    { kind: 'message', role: 'system', text: '[Compacted summary]' },
                    { kind: 'message', role: 'user', text: userPrompt },
                    { kind: 'message', role: 'assistant', text: 'Stage 1' },
                    { kind: 'tool', name: 'tool_1', state: 'completed' },
                    { kind: 'tool', name: 'tool_2', state: 'completed' },
                    { kind: 'message', role: 'assistant', text: 'Stage 2' },
                  ],
                },
              },
            };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            return { exitCode: 0, json: { ok: true, result: { requestId: null } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });
      const resA = await clientA.ask('c-cmp-a', userPrompt, { botName: '小狐妹', needsYouSync: false, pollIntervalMs: 15 });
      assert.equal(resA.text, 'Stage 1\n\nStage 2');

      // Scenario B: aggressive compaction drops Stage 1, leaving [summary, user, Stage 2] -> still preserves Stage 1 without duplicating Stage 2 on repeated polls!
      let readsB = 0;
      const clientB = new OrcaBotHarnessClient({
        pollIntervalMs: 15,
        execRunner: async (_bin, args) => {
          if (args[0] === 'agent' && args[1] === 'read') {
            readsB += 1;
            if (readsB === 1) {
              return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-cmp-b', state: 'done', entries: baseline } } };
            }
            if (readsB === 2) {
              return {
                exitCode: 0,
                json: {
                  ok: true,
                  result: {
                    orcaSessionId: 'c-cmp-b',
                    state: 'working',
                    entries: [
                      ...baseline,
                      { kind: 'message', role: 'user', text: userPrompt },
                      { kind: 'message', role: 'assistant', text: 'Stage 1' },
                      { kind: 'tool', name: 'tool_1', state: 'completed' },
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
                  orcaSessionId: 'c-cmp-b',
                  state: readsB === 3 ? 'working' : 'done',
                  entries: [
                    { kind: 'message', role: 'system', text: '[Compacted summary]' },
                    { kind: 'message', role: 'user', text: userPrompt },
                    { kind: 'message', role: 'assistant', text: 'Stage 2' },
                  ],
                },
              },
            };
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            return { exitCode: 0, json: { ok: true, result: { requestId: null } } };
          }
          return { exitCode: 0, json: { ok: true, result: {} } };
        },
      });
      const resB = await clientB.ask('c-cmp-b', userPrompt, { botName: '小狐妹', needsYouSync: false, pollIntervalMs: 15 });
      assert.equal(resB.text, 'Stage 1\n\nStage 2');
    });

    test('N2: matchesSentPrompt handles shortened prompts with non-ellipsis markers and 64+ char leading prefix without false-matching short messages', () => {
      const baseline = [{ kind: 'message', role: 'assistant', text: 'old' }];
      const longPrompt = 'Please perform a thorough architectural review of the worker persistence layer, backoff scheduler, and session binding compare-and-swap invariants.';

      // Non-ellipsis `[truncated]` marker
      const withMarker = [
        { kind: 'message', role: 'system', text: '[Summary]' },
        {
          kind: 'message',
          role: 'user',
          text: 'Please perform a thorough architectural review of the worker persistence layer [truncated]',
          shortened: true,
        },
        { kind: 'message', role: 'assistant', text: 'marker matched' },
      ];
      assert.equal(diffNewEntries(baseline, withMarker, { sentPrompt: longPrompt })[0]?.text, 'marker matched');

      // Middle-truncated prompt sharing >=64 leading normalized chars
      const middleTruncated = [
        { kind: 'message', role: 'system', text: '[Summary]' },
        {
          kind: 'message',
          role: 'user',
          text: `${longPrompt.slice(0, 72)} <...omitted...> ${longPrompt.slice(-16)}`,
          shortened: true,
        },
        { kind: 'message', role: 'assistant', text: 'prefix matched' },
      ];
      assert.equal(diffNewEntries(baseline, middleTruncated, { sentPrompt: longPrompt })[0]?.text, 'prefix matched');

      // Short prompt (<16 chars) still NEVER false-matches a longer shortened prompt
      const shortFalseCandidate = [
        { kind: 'message', role: 'system', text: '[Summary]' },
        { kind: 'message', role: 'user', text: 'hi there, let us refactor...', shortened: true },
        { kind: 'message', role: 'assistant', text: 'wrong' },
      ];
      assert.deepEqual(diffNewEntries(baseline, shortFalseCandidate, { sentPrompt: 'hi' }), []);
    });

    test('W1 & N3: transient configStore.get failures during scheduled reconnect and runtime fatal error cause zero unhandled rejections and reschedule backoff cleanly', async () => {
      const clock = createFakeClock();
      const orca = createMockOrca();
      const credentials = new OrcaSecretsCredentialStore(orca);
      const baseConfigStore = new OrcaStorageConfigStore(orca);
      const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

      let failGetCount = 0;
      const flakyConfigStore = {
        list: () => baseConfigStore.list(),
        upsert: (c) => baseConfigStore.upsert(c),
        remove: (id) => baseConfigStore.remove(id),
        get: async (id) => {
          if (failGetCount > 0) {
            failGetCount -= 1;
            throw new Error('transient storage IPC error');
          }
          return baseConfigStore.get(id);
        },
      };

      const unhandled = [];
      const onUnhandled = (err) => unhandled.push(err);
      process.on('unhandledRejection', onUnhandled);

      try {
        let shouldStartFail = true;
        const runtimes = [];
        const controller = new MultiBotOrcaFeishuController({
          registerApp: async () => ({}),
          verifyApp: async ({ appId }) => ({ appId, name: 'BotW1', openId: 'ou_bot_w1' }),
          credentials,
          configStore: flakyConfigStore,
          sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
          logger: silentLogger,
          reconnectBackoffMs: [1_000, 2_000, 4_000],
          reconnectStableResetMs: 10_000,
          now: clock.now,
          setTimeoutFn: clock.setTimeoutFn,
          clearTimeoutFn: clock.clearTimeoutFn,
          createRuntime: ({ config, onStatusChange, onFatalError }) => {
            const rt = {
              config,
              onFatalError,
              status: { ready: false, feishuLongConnectionState: 'connecting' },
              async start() {
                if (shouldStartFail) {
                  throw new OrcaCliError('Orca runtime is not ready (graph_not_ready)', { code: 'orca_not_ready' });
                }
                rt.status = { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true };
                onStatusChange(rt.status);
                return rt.status;
              },
              async stop() {},
              updateConfig() {},
            };
            runtimes.push(rt);
            return rt;
          },
        });

        await credentials.set('feishu_app_secret_w1', 'sec_w1');
        await baseConfigStore.upsert({
          id: 'bot_w1',
          appId: 'cli_w1',
          secretRef: 'feishu_app_secret_w1',
          domain: 'feishu',
          botName: 'BotW1',
          botOpenId: 'ou_bot_w1',
          ownerOpenIds: ['ou_owner'],
          enabled: true,
        });

        // 1. Initial start fails transiently -> retry scheduled in 1s
        await controller.initialize();
        assert.equal(clock.pendingTimers().length, 1);

        // 2. Scheduled reconnect tick hits transient configStore.get error -> MUST NOT reject unhandled, MUST reschedule backoff!
        failGetCount = 1;
        shouldStartFail = false;
        await clock.advanceBy(1_000);
        assert.equal(unhandled.length, 0);
        assert.equal(clock.pendingTimers().length, 1);
        assert.equal(clock.pendingTimers()[0].delayMs, 2_000);

        // 3. Next tick recovers cleanly!
        await clock.advanceBy(2_000);
        let snap = await controller.snapshot();
        assert.equal(snap.bots[0].phase, 'connected');

        // 4. Runtime fatal error hits transient configStore.get error -> MUST NOT reject unhandled, MUST reschedule backoff and recover!
        failGetCount = 1;
        const liveRt = runtimes.at(-1);
        liveRt.onFatalError(new Error('WS fatal disconnect'));
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        assert.equal(unhandled.length, 0);
        assert.equal(clock.pendingTimers().length, 1);

        await clock.advanceBy(4_000);
        snap = await controller.snapshot();
        assert.equal(snap.bots[0].phase, 'connected');
        assert.equal(unhandled.length, 0);

        await controller.shutdown();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('W2 & N1: post-abort ensureSeenLoaded race never arms dedup timer, concurrent flush() calls serialize cleanly, and first-turn useHomeChat preserves custom home.title', async () => {
      // Part 1 (W2): abort while accept() is suspended on loadSeenMessageIds -> must NOT arm dedup timer or save
      let resolveLoad;
      let saveCalls = 0;
      const slowLoadStore = {
        loadSeenMessageIds: () => new Promise((r) => { resolveLoad = () => r([]); }),
        saveSeenMessageIds: async () => { saveCalls += 1; },
      };
      const ac = new AbortController();
      const client1 = createFakeFeishuClient();
      const bridge1 = new OrcaFeishuBridge({
        client: client1,
        channel: new VerifiedFeishuChannel({ client: client1 }),
        harness: {},
        state: slowLoadStore,
        status: {},
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        dedupFlushIntervalMs: 10,
        signal: ac.signal,
      });

      const acceptPromise = bridge1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_late', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
      });

      // Stop / abort + flush BEFORE loadSeenMessageIds resolves!
      ac.abort(new DOMException('stopped', 'AbortError'));
      await bridge1.flush();
      resolveLoad();
      await acceptPromise;
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(saveCalls, 0);

      // Part 2 (W2): concurrent flush() calls serialize cleanly via while (this.#dedupFlushInFlight)
      let inFlightSaves = 0;
      let maxConcurrentSaves = 0;
      let totalSaves = 0;
      const slowSaveStore = {
        loadSeenMessageIds: async () => [],
        saveSeenMessageIds: async () => {
          inFlightSaves += 1;
          maxConcurrentSaves = Math.max(maxConcurrentSaves, inFlightSaves);
          totalSaves += 1;
          await new Promise((r) => setTimeout(r, 15));
          inFlightSaves -= 1;
        },
      };
      const client2 = createFakeFeishuClient();
      const bridge2 = new OrcaFeishuBridge({
        client: client2,
        channel: new VerifiedFeishuChannel({ client: client2 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-custom', title: 'Workspace HQ', home: true }),
          ask: async (chatId) => ({ chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' }),
        },
        state: Object.assign(new OrcaStorageSessionStore(createMockOrca(), 'bot_n1'), slowSaveStore),
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
        dedupFlushIntervalMs: 5_000,
      });

      // Trigger first turn with custom home.title = 'Workspace HQ' (also tests N1!)
      await bridge2.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_hq_1', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello' }) },
      });

      // Call 3 concurrent flush() calls at once -> maxConcurrentSaves MUST be 1
      await Promise.all([bridge2.flush(), bridge2.flush(), bridge2.flush()]);
      assert.equal(maxConcurrentSaves, 1);
      assert.ok(totalSaves >= 1);

      // Verify N1: first-turn useHomeChat preserved custom home.title ('Workspace HQ', NOT reset to 'Home')!
      // Access binding via bridge2's session store by creating a clean bridge3 with standard store:
      const orcaN1 = createMockOrca();
      const storeN1 = new OrcaStorageSessionStore(orcaN1, 'bot_n1_clean');
      const clientN1 = createFakeFeishuClient();
      const bridgeN1 = new OrcaFeishuBridge({
        client: clientN1,
        channel: new VerifiedFeishuChannel({ client: clientN1 }),
        harness: {
          getHomeChat: async () => ({ id: 'home-custom', title: 'Workspace HQ', home: true }),
          ask: async (chatId) => ({ chatId, text: 'ok', noReply: false, timedOut: false, outcome: 'success', waitStatus: 'done' }),
        },
        state: storeN1,
        status: { ready: true, feishuLongConnectionState: 'connected' },
        allowedSenderOpenIds: new Set(['ou_owner']),
        botOpenId: 'ou_bot',
        defaultOrcaBot: '小狐妹',
        presentationMode: 'post',
      });
      await bridgeN1.accept({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: { message_id: 'm_hq_2', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello' }) },
      });
      const binding = await storeN1.getBinding('p2p:ou_owner');
      assert.equal(binding.chatId, 'home-custom');
      assert.equal(binding.title, 'Workspace HQ');
      await bridgeN1.dispose();
    });
  });
});
