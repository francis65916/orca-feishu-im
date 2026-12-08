import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

import {
  diffNewEntries,
  isNoReplyText,
  normalizeQuestionPayload,
  normalizeSessionId,
  OrcaBotHarnessClient,
  stripSessionPrefix,
} from '../src/orca/bot-harness-client.mjs';

describe('OrcaBotHarnessClient', () => {
  test('normalizes session IDs and detects NO_REPLY cleanly', () => {
    assert.equal(normalizeSessionId('abc-123'), 'orca_session_id:abc-123');
    assert.equal(normalizeSessionId('orca_session_id:abc-123'), 'orca_session_id:abc-123');
    assert.equal(stripSessionPrefix('orca_session_id:abc-123'), 'abc-123');
    assert.equal(isNoReplyText('NO_REPLY'), true);
    assert.equal(isNoReplyText('  NO_REPLY \n'), true);
    assert.equal(isNoReplyText('NO_REPLY extra'), false);
  });

  test('diffNewEntries handles sliding window overlap cleanly', () => {
    const base = [
      { kind: 'message', role: 'user', text: 'hi' },
      { kind: 'tool', name: 'shell', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'hello' },
    ];
    const curr = [
      { kind: 'tool', name: 'shell', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'hello' },
      { kind: 'tool', name: 'read_file', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'new answer' },
    ];
    const diff = diffNewEntries(base, curr);
    assert.equal(diff.length, 2);
    assert.equal(diff[0].name, 'read_file');
    assert.equal(diff[1].text, 'new answer');
  });

  test('listBots and listBotChats parse real Orca CLI JSON schemas', async () => {
    const calls = [];
    const client = new OrcaBotHarnessClient({
      execRunner: async (_bin, args) => {
        calls.push(args);
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                bots: [
                  { id: 'b1', name: '小狐妹', agent: 'antigravity', paused: false, specialty: '开发', chats: { count: 2, home: true } },
                  { id: 'b2', name: '胖巴', agent: 'codex', paused: false, specialty: '助手', chats: { count: 1, home: true } },
                ],
              },
            },
          };
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                bot: '小狐妹',
                chats: [
                  { id: 'chat-2', title: 'Feature', lastActivityAt: 200, home: false, closed: false },
                  { id: 'chat-home', title: 'Home', lastActivityAt: 100, home: true, closed: false },
                  { id: 'chat-closed', title: 'Old', lastActivityAt: 300, home: false, closed: true },
                ],
              },
            },
          };
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
      },
    });

    const bots = await client.listBots();
    assert.equal(bots.length, 2);
    assert.equal(bots[0].name, '小狐妹');
    assert.ok(calls[0].includes('--environment'));
    assert.ok(calls[0].includes('local'));
    assert.ok(calls[0].includes('--json'));

    const chats = await client.listBotChats('小狐妹');
    assert.equal(chats.length, 2);
    assert.equal(chats[0].id, 'chat-home'); // Home sorted first
    assert.equal(chats[0].sessionId, 'orca_session_id:chat-home');
    assert.equal(chats[1].id, 'chat-2');
  });

  test('ask() runs send + wait + read polling, emits tools, detects Needs you (0-based), answers via agent send, and handles steer', async () => {
    let readCall = 0;
    const captured = { sentPrompts: [], steeredNow: false, readLimits: [] };

    const client = new OrcaBotHarnessClient({
      pollIntervalMs: 20,
      execRunner: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          const items = readCall >= 2
            ? [{ uid: 'u1', number: 7, title: '确认发布', status: 'needs_you', version: 2, lastEventId: 'e5', chat: { id: 'c1' }, owner: { name: '小狐妹' } }]
            : [];
          return { exitCode: 0, json: { ok: true, result: { items } } };
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                item: { uid: 'u1', number: 7, title: '确认发布', status: 'needs_you', version: 2, lastEventId: 'e5', chat: { id: 'c1' }, owner: { name: '小狐妹' } },
                events: [
                  {
                    id: 'e5',
                    kind: 'commented',
                    data: {
                      ask: {
                        context: '构建已通过，请确认下一步：',
                        questions: [{
                          prompt: '是否继续执行？',
                          options: [{ label: '继续', detail: '立即执行' }, { label: '暂缓' }],
                          recommended: 0,
                        }],
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'comment') {
          throw new Error('Orca CLI forbids external bot item comment');
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          const limIdx = args.indexOf('--limit');
          captured.readLimits.push(Number(args[limIdx + 1]));
          readCall += 1;
          if (readCall === 1) {
            return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c1', state: 'done', entries: [{ kind: 'message', role: 'assistant', text: 'old' }] } } };
          }
          if (readCall === 2) {
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'c1',
                  state: 'working',
                  entries: [
                    { kind: 'message', role: 'assistant', text: 'old' },
                    { kind: 'tool', name: 'shell', state: 'running' },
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
                orcaSessionId: 'c1',
                state: 'done',
                entries: [
                  { kind: 'message', role: 'assistant', text: 'old' },
                  { kind: 'tool', name: 'shell', state: 'completed' },
                  { kind: 'message', role: 'assistant', text: '全部完成！' },
                ],
              },
            },
          };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          if (args.includes('--now')) {
            captured.steeredNow = true;
            return { exitCode: 0, json: { ok: true, result: { requestId: 'req-steer' } } };
          }
          const idArg = args.find((a) => a.startsWith('--id='));
          const textArg = args.find((a) => a.startsWith('--text='));
          captured.sentPrompts.push({
            target: idArg ? idArg.slice('--id='.length) : args[2],
            text: textArg ? textArg.slice('--text='.length) : args[3],
          });
          return { exitCode: 0, json: { ok: true, result: { requestId: `req-${captured.sentPrompts.length}` } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          await new Promise((r) => setTimeout(r, 60));
          return { exitCode: 0, json: { ok: true, result: { status: 'done', outcome: 'success' } } };
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
      },
    });

    const progress = [];
    const needsYou = [];
    const res = await client.ask('c1', '帮我跑一下测试', {
      botName: '小狐妹',
      onProgress: (ev) => progress.push(ev),
      onNeedsYou: (item) => needsYou.push(item),
    });

    // Baseline and poll MUST use the same --limit (P0-1)
    assert.ok(captured.readLimits.length >= 2);
    assert.equal(new Set(captured.readLimits).size, 1);

    assert.equal(captured.sentPrompts[0].text, '帮我跑一下测试');
    assert.equal(res.text, '全部完成！');
    assert.equal(res.noReply, false);
    assert.equal(res.waitStatus, 'done');
    // P2-6: both running and completed states emitted for tool transition
    assert.ok(progress.some((p) => p.type === 'tool' && p.name === 'shell' && p.state === 'running'));
    assert.ok(progress.some((p) => p.type === 'tool' && p.name === 'shell' && p.state === 'completed'));
    assert.equal(needsYou.length, 1);
    assert.equal(needsYou[0].itemNumber, 7);
    assert.equal(needsYou[0].questions[0].options[0].recommended, true);
    assert.equal(needsYou[0].questions[0].options[1].recommended, false);

    // P0-2: answerNeedsYouItem uses `orca agent send` into item's chat, NEVER `bot item comment`
    const ans = await client.answerNeedsYouItem(7, '继续', {
      chatId: 'c1',
      title: '确认发布',
      questionPrompt: '是否继续执行？',
    });
    assert.equal(ans.ok, true);
    assert.equal(ans.chatId, 'c1');
    assert.equal(captured.sentPrompts.length, 2);
    assert.equal(captured.sentPrompts[1].target, 'orca_session_id:c1');
    assert.match(captured.sentPrompts[1].text, /事项 #7/);
    assert.match(captured.sentPrompts[1].text, /继续/);

    await client.steerActiveTurn('c1', '加速');
    assert.equal(captured.steeredNow, true);
  });

  test('P0-1 & P2-6: diffNewEntries with >50 history entries and mutable tool state returns ONLY truly new entries', () => {
    const history = [];
    for (let i = 1; i <= 60; i += 1) {
      history.push({ kind: 'message', role: i % 2 === 1 ? 'user' : 'assistant', text: `msg-${i}` });
    }
    history.push({ kind: 'tool', name: 'run_command', state: 'running' });

    // Baseline took last 50 entries; poll took last 50 entries after tool completed + 2 new entries
    const base = history.slice(-50);
    const updatedHistory = [
      ...history.slice(0, -1),
      { kind: 'tool', name: 'run_command', state: 'completed' },
      { kind: 'tool', name: 'edit_file', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'final-new-answer' },
    ];
    const curr = updatedHistory.slice(-50);

    const diff = diffNewEntries(base, curr);
    assert.equal(diff.length, 2);
    assert.equal(diff[0].name, 'edit_file');
    assert.equal(diff[1].text, 'final-new-answer');

    // Also handles curr larger than base cleanly (e.g., base had 30, curr has 50)
    const diffLargerCurr = diffNewEntries(history.slice(-30), updatedHistory.slice(-50));
    assert.equal(diffLargerCurr.length, 2);
    assert.equal(diffLargerCurr[1].text, 'final-new-answer');
  });

  test('P0-3: normalizeQuestionPayload parses real Orca 1.4.288 item.question.decisions and events[].data.ask (0-based recommended)', () => {
    // Verbatim Orca 1.4.288 `item.question.decisions` schema
    const realItem = {
      number: 12,
      uid: 'item_uid_12',
      title: '选择发布策略',
      status: 'needs_you',
      version: 4,
      lastEventId: 'e19',
      owner: { name: '小狐妹' },
      chat: { id: 'chat-abc' },
      question: {
        eventId: 'e15',
        text: '请确认发布方式',
        gist: '所有测试均已通过',
        decisions: [
          {
            question: '是否立刻打 tag 并发布？',
            replies: [
              { label: '立刻发布', detail: '打 v1.1.0 tag', recommended: true },
              { label: '仅提交代码', detail: '暂不发布', recommended: false },
            ],
            multi: false,
          },
        ],
      },
    };
    const normalized = normalizeQuestionPayload(realItem, []);
    assert.equal(normalized.eventId, 'e15'); // Dedup key uses item.question.eventId, NOT lastEventId!
    assert.equal(normalized.context, '所有测试均已通过');
    assert.equal(normalized.fallbackText, '请确认发布方式');
    assert.equal(normalized.questions.length, 1);
    assert.equal(normalized.questions[0].prompt, '是否立刻打 tag 并发布？');
    assert.equal(normalized.questions[0].options.length, 2);
    assert.equal(normalized.questions[0].options[0].recommended, true);
    assert.equal(normalized.questions[0].options[1].recommended, false);

    // Fallback `events[].data.ask` schema with 0-based recommended: 0
    const askItem = { number: 13, title: '旧版格式', status: 'needs_you', lastEventId: 'e20' };
    const askEvents = [{
      id: 'e20',
      data: {
        text: 'fallback text',
        ask: {
          context: '上下文说明',
          questions: [{
            prompt: '请选择方案',
            options: [{ label: '方案A' }, { label: '方案B' }],
            recommended: 0,
          }],
        },
      },
    }];
    const normalizedAsk = normalizeQuestionPayload(askItem, askEvents);
    assert.equal(normalizedAsk.eventId, 'e20');
    assert.equal(normalizedAsk.questions[0].options[0].recommended, true);
    assert.equal(normalizedAsk.questions[0].options[1].recommended, false);
  });

  test('P0-4: createBotChat throws when unresolved; ask() without requestId does NOT exit on unknown and fires onChatResolved immediately', async () => {
    // 1. Unresolved chat throws explicit error
    const failingClient = new OrcaBotHarnessClient({
      chatLookupAttempts: 2,
      chatLookupIntervalMs: 10,
      execRunner: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return { exitCode: 0, json: { ok: true, result: { chats: [{ id: 'home-1', title: 'Home', home: true }] } } };
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          return { exitCode: 0, json: { ok: true, result: { sent: true } } };
        }
        throw new Error(`Unexpected: ${args.join(' ')}`);
      },
    });
    await assert.rejects(
      () => failingClient.createBotChat('小狐妹', { title: 'Lost', initialPrompt: 'hi' }),
      (err) => err.code === 'chat_create_unresolved',
    );

    // 2. ask() with state='unknown' keeps polling until state='done', and calls onChatResolved immediately
    let readCount = 0;
    let resolvedInCallback = null;
    let chatListCalls = 0;
    const client = new OrcaBotHarnessClient({
      pollIntervalMs: 15,
      chatLookupIntervalMs: 10,
      execRunner: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          chatListCalls += 1;
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                chats: chatListCalls === 1
                  ? [{ id: 'home-1', title: 'Home', home: true }]
                  : [{ id: 'home-1', title: 'Home', home: true }, { id: 'new-42', title: 'Topic', home: false }],
              },
            },
          };
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          return { exitCode: 0, json: { ok: true, result: { sent: true } } };
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          readCount += 1;
          if (readCount <= 2) {
            return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'new-42', state: 'unknown', entries: [] } } };
          }
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                orcaSessionId: 'new-42',
                state: 'done',
                entries: [{ kind: 'message', role: 'assistant', text: '首轮完整回复' }],
              },
            },
          };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const result = await client.ask(null, '你好', {
      botName: '小狐妹',
      createNewChat: true,
      newChatTitle: 'Topic',
      needsYouSync: false,
      onChatResolved: (cid) => { resolvedInCallback = cid; },
    });
    assert.equal(resolvedInCallback, 'new-42');
    assert.equal(result.chatId, 'new-42');
    assert.equal(result.text, '首轮完整回复');
    assert.ok(readCount >= 3);
  });

  test('P1-6 & P2-4: ask() propagates refused/fenced waitStatus and filters agent.status.changed by session', async () => {
    let readCalls = 0;
    const client = new OrcaBotHarnessClient({
      pollIntervalMs: 2_000,
      execRunner: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'read') {
          readCalls += 1;
          return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'chat-target', state: 'working', entries: [] } } };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-fenced' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          // Wait briefly while we emit unrelated vs matching status events
          await new Promise((r) => setTimeout(r, 80));
          return { exitCode: 1, json: { ok: false, result: { status: 'fenced', outcome: 'failure' }, error: { code: 'fenced', message: 'conversation replaced' } } };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const askPromise = client.ask('chat-target', 'test', {
      botName: '小狐妹',
      needsYouSync: false,
      pollIntervalMs: 2_000,
    });

    await new Promise((r) => setTimeout(r, 20));
    const readsBeforeUnrelated = readCalls;
    // Unrelated workspace worker event MUST NOT wake polling
    client.notifyAgentStatusChanged({ paneKey: 'structured-agent-session-other-worker:pane-1', state: 'done' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readCalls, readsBeforeUnrelated);

    // Matching session event wakes polling immediately
    client.notifyAgentStatusChanged({ paneKey: 'structured-agent-session-chat-target:pane-1', state: 'working' });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(readCalls > readsBeforeUnrelated);

    const res = await askPromise;
    assert.equal(res.waitStatus, 'fenced');
    assert.equal(res.waitMessage, 'conversation replaced');
    assert.equal(res.outcome, 'failure');
  });

  test('ask() suppresses NO_REPLY and supports createBotChat via orchestration send --chat new', async () => {
    let chatListCount = 0;
    let bodyFileContent = null;
    const client = new OrcaBotHarnessClient({
      pollIntervalMs: 15,
      execRunner: async (_bin, args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          chatListCount += 1;
          const chats = chatListCount === 1
            ? [{ id: 'home-1', title: 'Home', home: true, closed: false }]
            : [
                { id: 'home-1', title: 'Home', home: true, closed: false },
                { id: 'new-chat-99', title: 'Sprint', home: false, closed: false },
              ];
          return { exitCode: 0, json: { ok: true, result: { chats } } };
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          const idx = args.indexOf('--body-file');
          bodyFileContent = await readFile(args[idx + 1], 'utf8');
          return { exitCode: 0, json: { ok: true, result: { sent: true } } };
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                orcaSessionId: 'new-chat-99',
                state: 'done',
                entries: [{ kind: 'message', role: 'assistant', text: 'NO_REPLY' }],
              },
            },
          };
        }
        if (args[0] === 'bot' && args[1] === 'item') {
          return { exitCode: 0, json: { ok: true, result: { items: [] } } };
        }
        throw new Error(`Unexpected: ${args.join(' ')}`);
      },
    });

    const result = await client.ask(null, '新会话的首条消息', {
      botName: '小狐妹',
      createNewChat: true,
      newChatTitle: 'Sprint',
      needsYouSync: false,
    });

    assert.equal(bodyFileContent, '新会话的首条消息');
    assert.equal(result.chatId, 'new-chat-99');
    assert.equal(result.noReply, true);
    assert.equal(result.text, '');
    assert.equal(client.supportsSessionFork(), false);
    assert.equal(client.supportsModelSwitch(), false);
    assert.match(client.unsupportedFeatureMessage('model'), /\/model/);
    assert.match(client.unsupportedFeatureMessage('fork'), /\/fork/);
  });

  test('regression: agent wait returning unproven during Antigravity cold-start (done -> working -> done) waits cleanly and delivers reply', async () => {
    let readCall = 0;
    const progress = [];
    const baseline = [
      { kind: 'message', role: 'assistant', text: '嗨！收到啦，飞书这边已经顺利连上我（小狐妹）了 🎉' },
    ];
    const client = new OrcaBotHarnessClient({
      unprovenGraceMs: 500,
      execRunner: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'read') {
          readCall += 1;
          // 1: baseline before send
          if (readCall === 1) {
            return {
              exitCode: 0,
              json: {
                id: 'rpc-read-1',
                ok: true,
                result: {
                  orcaSessionId: '00000000-0000-4000-8000-000000000001',
                  kind: 'chat',
                  agent: 'antigravity',
                  source: 'chat',
                  entries: baseline,
                  limited: true,
                  state: 'done',
                },
              },
            };
          }
          // 2 & 3: startup latency race — session still reports done/idle before Antigravity wakes up
          if (readCall === 2 || readCall === 3) {
            return {
              exitCode: 0,
              json: {
                id: `rpc-read-${readCall}`,
                ok: true,
                result: {
                  orcaSessionId: '00000000-0000-4000-8000-000000000001',
                  kind: 'chat',
                  agent: 'antigravity',
                  source: 'chat',
                  entries: baseline,
                  limited: true,
                  state: readCall === 2 ? 'idle' : 'done',
                },
              },
            };
          }
          // 4: Antigravity booted and entered working with user message + tool
          if (readCall === 4) {
            return {
              exitCode: 0,
              json: {
                id: 'rpc-read-4',
                ok: true,
                result: {
                  orcaSessionId: '00000000-0000-4000-8000-000000000001',
                  kind: 'chat',
                  agent: 'antigravity',
                  source: 'chat',
                  entries: [
                    ...baseline,
                    { kind: 'message', role: 'user', text: 'hi' },
                    { kind: 'tool', name: 'execute', state: 'running' },
                  ],
                  limited: true,
                  state: 'working',
                },
              },
            };
          }
          // 5+: Turn finished with real assistant reply
          return {
            exitCode: 0,
            json: {
              id: `rpc-read-${readCall}`,
              ok: true,
              result: {
                orcaSessionId: '00000000-0000-4000-8000-000000000001',
                kind: 'chat',
                agent: 'antigravity',
                source: 'chat',
                entries: [
                  ...baseline,
                  { kind: 'message', role: 'user', text: 'hi' },
                  { kind: 'tool', name: 'execute', state: 'completed' },
                  { kind: 'message', role: 'assistant', text: '早安！在的，有什么需要我帮忙的？' },
                ],
                limited: true,
                state: 'done',
              },
            },
          };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { id: 'rpc-send-1', ok: true, result: { requestId: 'req-unproven-cold' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          // Exact Orca 1.4.290 unproven response shape (exitCode 1, ok: true, reason: receipt_unavailable)
          return {
            exitCode: 1,
            json: {
              id: 'rpc-wait-1',
              ok: true,
              result: { requestId: 'req-unproven-cold', status: 'unproven', reason: 'receipt_unavailable' },
            },
          };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const res = await client.ask('00000000-0000-4000-8000-000000000001', 'hi', {
      botName: '小狐妹',
      needsYouSync: false,
      pollIntervalMs: 15,
      onProgress: (ev) => progress.push(ev),
    });

    assert.equal(res.text, '早安！在的，有什么需要我帮忙的？');
    assert.equal(res.outcome, 'success');
    assert.equal(res.timedOut, false);
    assert.equal(res.waitStatus, 'unproven');
    assert.equal(res.waitMessage, 'receipt_unavailable');
    assert.ok(progress.some((p) => p.type === 'tool' && p.name === 'execute' && p.state === 'running'));
    assert.ok(progress.some((p) => p.type === 'assistant-message' && p.text === '早安！在的，有什么需要我帮忙的？'));
  });

  test('regression: agent wait returning unproven on fast reply (already idle/done + reply on first poll) delivers immediately', async () => {
    let readCall = 0;
    const client = new OrcaBotHarnessClient({
      unprovenGraceMs: 500,
      execRunner: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'read') {
          readCall += 1;
          if (readCall === 1) {
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'chat-fast',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'idle',
                  entries: [
                    { kind: 'message', role: 'user', text: 'hi' },
                    { kind: 'message', role: 'assistant', text: '旧回复' },
                  ],
                },
              },
            };
          }
          // Fast reply already landed before first poll!
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                orcaSessionId: 'chat-fast',
                kind: 'chat',
                agent: 'antigravity',
                state: 'idle',
                entries: [
                  { kind: 'message', role: 'user', text: 'hi' },
                  { kind: 'message', role: 'assistant', text: '旧回复' },
                  { kind: 'message', role: 'user', text: 'hi' },
                  { kind: 'message', role: 'assistant', text: '秒回成功！' },
                  { kind: 'message', role: 'assistant', text: '   ' }, // empty trailing entry must not shadow real text
                ],
              },
            },
          };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-fast' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { exitCode: 1, json: { ok: true, result: { requestId: 'req-fast', status: 'unproven', reason: 'receipt_unavailable' } } };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const started = Date.now();
    const res = await client.ask('chat-fast', 'hi', {
      botName: '小狐妹',
      needsYouSync: false,
      pollIntervalMs: 15,
    });
    const elapsed = Date.now() - started;

    assert.equal(res.text, '秒回成功！');
    assert.equal(res.outcome, 'success');
    assert.equal(res.timedOut, false);
    assert.ok(elapsed < 400, `expected immediate delivery without grace wait, took ${elapsed}ms`);
  });

  test('regression: agent wait returning unproven with genuinely unresponsive bot exits after grace window with failure outcome', async () => {
    const baseline = [{ kind: 'message', role: 'assistant', text: 'old answer' }];
    const client = new OrcaBotHarnessClient({
      unprovenGraceMs: 120,
      execRunner: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: { orcaSessionId: 'chat-dead', kind: 'chat', agent: 'antigravity', state: 'done', entries: baseline },
            },
          };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-dead' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { exitCode: 1, json: { ok: true, result: { requestId: 'req-dead', status: 'unproven', reason: 'receipt_unavailable' } } };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const started = Date.now();
    const res = await client.ask('chat-dead', 'hello?', {
      botName: '小狐妹',
      needsYouSync: false,
      pollIntervalMs: 20,
      timeoutMs: 10_000,
    });
    const elapsed = Date.now() - started;

    assert.equal(res.text, '');
    assert.equal(res.outcome, 'failure');
    assert.equal(res.timedOut, false);
    assert.equal(res.waitStatus, 'unproven');
    assert.equal(res.waitMessage, 'receipt_unavailable');
    assert.ok(elapsed >= 100 && elapsed < 2_000, `expected exit around 120ms grace window, took ${elapsed}ms`);
  });

  test('regression: agent wait returning shared waits for shared turn to finish and delivers reply cleanly', async () => {
    let readCall = 0;
    const client = new OrcaBotHarnessClient({
      unprovenGraceMs: 500,
      execRunner: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'read') {
          readCall += 1;
          if (readCall === 1) {
            return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'chat-shared', state: 'working', entries: [] } } };
          }
          if (readCall === 2) {
            return {
              exitCode: 0,
              json: {
                ok: true,
                result: {
                  orcaSessionId: 'chat-shared',
                  state: 'working',
                  entries: [{ kind: 'message', role: 'user', text: '补充一下' }],
                },
              },
            };
          }
          return {
            exitCode: 0,
            json: {
              ok: true,
              result: {
                orcaSessionId: 'chat-shared',
                state: 'done',
                entries: [
                  { kind: 'message', role: 'user', text: '补充一下' },
                  { kind: 'message', role: 'assistant', text: '合并处理完成！' },
                ],
              },
            },
          };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { ok: true, result: { requestId: 'req-shared' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          // Orca docs: Exits 0 only for done; 2 for timed_out; 1 otherwise (including shared).
          return { exitCode: 1, json: { ok: true, result: { requestId: 'req-shared', status: 'shared' } } };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const res = await client.ask('chat-shared', '补充一下', {
      botName: '小狐妹',
      needsYouSync: false,
      pollIntervalMs: 15,
    });

    assert.equal(res.text, '合并处理完成！');
    assert.equal(res.outcome, 'success');
    assert.equal(res.timedOut, false);
    assert.equal(res.waitStatus, 'shared');
  });

  test('regression: agent wait returning refused fails fast; sendToSession ignores RPC envelope json.id', async () => {
    let waitCalledWith = null;
    let readCalls = 0;
    const client = new OrcaBotHarnessClient({
      unprovenGraceMs: 500,
      execRunner: async (_bin, args) => {
        if (args[0] === 'agent' && args[1] === 'send' && (args.includes('--text=no-receipt') || args[3] === 'no-receipt')) {
          // Top-level `id` is RPC correlation UUID, NOT a send receipt!
          return { exitCode: 0, json: { id: 'rpc-envelope-uuid-not-receipt', ok: true, result: { accepted: true } } };
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { exitCode: 0, json: { id: 'rpc-envelope-2', ok: true, result: { requestId: 'req-refused' } } };
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          waitCalledWith = args[2];
          return {
            exitCode: 1,
            json: { ok: false, result: { status: 'refused' }, error: { code: 'refused', message: 'bot paused' } },
          };
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          readCalls += 1;
          return { exitCode: 0, json: { ok: true, result: { orcaSessionId: 'c-refuse', state: 'working', entries: [] } } };
        }
        return { exitCode: 0, json: { ok: true, result: { items: [] } } };
      },
    });

    const sent = await client.sendToSession('c-refuse', 'no-receipt');
    assert.equal(sent.requestId, null);

    const started = Date.now();
    const res = await client.ask('c-refuse', 'hello', {
      botName: '小狐妹',
      needsYouSync: false,
      pollIntervalMs: 50,
    });
    const elapsed = Date.now() - started;

    assert.equal(waitCalledWith, 'req-refused');
    assert.equal(res.waitStatus, 'refused');
    assert.equal(res.waitMessage, 'bot paused');
    assert.equal(res.outcome, 'failure');
    assert.ok(elapsed < 300, `expected refused to fail fast, took ${elapsed}ms`);
    assert.ok(readCalls >= 1);
  });

  test('regression: diffNewEntries accurately tracks repeated short "hi" turns in capped 100-entry Antigravity window', () => {
    const history = [];
    for (let i = 0; i < 48; i += 1) {
      history.push({ kind: 'message', role: 'user', text: `prompt-${i}` });
      history.push({ kind: 'message', role: 'assistant', text: `reply-${i}` });
    }
    history.push({ kind: 'message', role: 'user', text: 'hi' });
    history.push({ kind: 'message', role: 'assistant', text: '早安！在的，有什么需要我帮忙的？' });
    history.push({ kind: 'tool', name: 'execute', state: 'completed' });
    history.push({ kind: 'message', role: 'assistant', text: '上次总结' });

    const baseline = history.slice(-100);
    // Intermediate poll: only repeated "hi" user entry appended (window slides by 1)
    const afterUserOnly = [...history, { kind: 'message', role: 'user', text: 'hi' }].slice(-100);
    const addedBeforeReply = diffNewEntries(baseline, afterUserOnly);
    assert.equal(addedBeforeReply.length, 1);
    assert.equal(addedBeforeReply[0].role, 'user');
    assert.equal(addedBeforeReply[0].text, 'hi');

    // Final poll: repeated "hi" + assistant reply appended (window slides by 2)
    const afterReply = [
      ...history,
      { kind: 'message', role: 'user', text: 'hi' },
      { kind: 'message', role: 'assistant', text: '早安！在的，有什么需要我帮忙的？' },
    ].slice(-100);
    const addedFinal = diffNewEntries(baseline, afterReply);
    assert.equal(addedFinal.length, 2);
    assert.equal(addedFinal[1].role, 'assistant');
    assert.equal(addedFinal[1].text, '早安！在的，有什么需要我帮忙的？');
  });
});
