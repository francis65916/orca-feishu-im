import { assert, mockHost, mountWorker, test } from 'orca/testing';
import * as workerMain from '../dist/worker.mjs';
import {
  OrcaStorageConfigStore,
  OrcaStorageSessionStore,
} from '../src/worker/persistence.mjs';

test('trusted-worker activates cleanly, serves panel RPC & commands, handles events, and deactivates with zero refusals', async () => {
  const host = mockHost({
    capabilities: [
      'secrets:own',
      'storage:own',
      'settings:own',
      'agent:read',
      'workspace:read',
      'notifications:show',
    ],
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
    settings: {
      defaultOrcaBot: '小狐妹',
      presentationMode: 'streaming_card',
      groupResponseMode: 'mention',
      cardRefreshIntervalMs: 1500,
      needsYouSync: true,
      debugLogs: false,
    },
  });

  const worker = await mountWorker(workerMain, { host });

  // Verify initial state RPC works and returns structured snapshot
  const state = await worker.request('state.get') as {
    secretsProtection: string;
    summary: { total: number; connected: number };
    settings: { defaultOrcaBot: string };
  };
  assert.equal(state.secretsProtection, 'os-keyring');
  assert.equal(state.summary.total, 0);
  assert.equal(state.settings.defaultOrcaBot, '小狐妹');

  // Verify status bar item was updated on activation
  assert.ok(host.callsOf('statusBar.update').length >= 1);

  // Verify command palette handler
  const statusText = await worker.command('feishu-im.status') as string;
  assert.ok(typeof statusText === 'string' && statusText.includes('Feishu IM: 0/0'));

  // Verify sessions and diagnostics RPCs
  const sess = await worker.request('sessions.list') as { sessions: unknown[] };
  assert.deepEqual(sess.sessions, []);
  const diag = await worker.request('diagnostics.clear') as { diagnostics: unknown[] };
  assert.deepEqual(diag.diagnostics, []);

  // Verify Phase 2 outbound RPCs are registered and validate cleanly
  await assert.rejects(
    () => worker.request('message.send', { botId: 'nonexistent', chatId: 'oc_1', text: 'hi' }),
    /找不到指定的飞书机器人/,
  );
  await assert.rejects(
    () => worker.request('message.sendFile', { botId: 'nonexistent', chatId: 'oc_1', filePath: '/tmp/a.zip' }),
    /找不到指定的飞书机器人/,
  );
  await assert.rejects(
    () => worker.request('message.sendImage', { botId: 'nonexistent', chatId: 'oc_1', imagePath: '/tmp/a.png' }),
    /找不到指定的飞书机器人/,
  );

  // Verify agent.status.changed event is accepted cleanly
  await worker.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: 'structured-agent-session-test:pane-1',
    state: 'done',
    receivedAt: Date.now(),
  });

  // Zero host refusals!
  assert.deepEqual(worker.refusals, []);

  // Clean deactivation
  await worker.deactivate();
});

test('panel -> worker bot.update RPC persists 小狐妹 and clears stale 胖巴 session bindings', async () => {
  const botId = 'bot_preseeded_1';
  const host = mockHost({
    capabilities: [
      'secrets:own',
      'storage:own',
      'settings:own',
      'agent:read',
      'workspace:read',
      'notifications:show',
    ],
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
    storage: {
      'feishu.bots.v1': [
        {
          id: botId,
          appId: 'cli_test_000111222',
          secretRef: `feishu_app_secret_${botId}`,
          domain: 'feishu',
          botName: '测试飞书助手',
          botOpenId: 'ou_bot_1',
          ownerOpenIds: ['ou_owner_1'],
          defaultOrcaBot: '胖巴',
          useHomeChat: true,
          groupResponseMode: 'mention',
          presentationMode: 'streaming_card',
          needsYouSync: true,
          enabled: false,
        },
      ],
      [`feishu.sessions.${botId}.v1`]: {
        bindings: {
          'p2p:ou_owner_1': {
            botName: '胖巴',
            chatId: 'chat-pangba-home',
            title: 'Home',
            pendingNewChat: null,
          },
        },
        targets: {},
        lastTarget: null,
      },
    },
    settings: {
      defaultOrcaBot: '',
      presentationMode: 'streaming_card',
      groupResponseMode: 'mention',
      cardRefreshIntervalMs: 1500,
      needsYouSync: true,
      debugLogs: false,
    },
  });

  const worker = await mountWorker(workerMain, { host });

  const beforeSessions = await worker.request('sessions.list') as {
    sessions: Array<{ convKey: string; botName: string }>;
  };
  assert.equal(beforeSessions.sessions.length, 1);
  assert.equal(beforeSessions.sessions[0].botName, '胖巴');

  // Panel switches bound Orca Bot to 小狐妹 and toggles groupReplyInThread via bot.update RPC
  const beforeState = await worker.request('state.get') as {
    bots: Array<{ id: string; groupReplyInThread: string }>;
  };
  assert.equal(beforeState.bots[0].groupReplyInThread, 'always');

  const updated = await worker.request('bot.update', {
    botId,
    patch: { defaultOrcaBot: '小狐妹', groupReplyInThread: 'topic_only' },
  }) as {
    resetSessionsCount: number;
    bots: Array<{ id: string; defaultOrcaBot: string; effectiveOrcaBot: string; groupReplyInThread: string }>;
  };

  assert.equal(updated.resetSessionsCount, 1);
  assert.equal(updated.bots[0].defaultOrcaBot, '小狐妹');
  assert.equal(updated.bots[0].effectiveOrcaBot, '小狐妹');
  assert.equal(updated.bots[0].groupReplyInThread, 'topic_only');

  const afterSessions = await worker.request('sessions.list') as { sessions: unknown[] };
  assert.deepEqual(afterSessions.sessions, []);
  assert.deepEqual(worker.refusals, []);

  await worker.deactivate();
});

test('real Orca host storage.set accepts every OrcaStorageSessionStore & OrcaStorageConfigStore write with zero invalid_params refusals', async () => {
  const host = mockHost({
    capabilities: [
      'secrets:own',
      'storage:own',
      'settings:own',
      'agent:read',
      'workspace:read',
      'notifications:show',
    ],
    results: {
      'secrets.protection': { status: 'os-keyring' },
    },
  });

  // Mount a minimal harness worker to obtain the real Orca host-validated `orca` API
  let realOrca: any = null;
  const harnessWorker = await mountWorker(
    { default: (orca) => { realOrca = orca; } },
    { host },
  );
  assert.ok(realOrca, 'Expected real Orca worker API');

  // Verify the test host itself actually enforces real Orca 1.4.297 Zod validation on raw storage.set
  // (using a separate probe host so our main host refusal list stays strictly at zero).
  const probeHost = mockHost({ capabilities: ['storage:own'] });
  let probeOrca: any = null;
  const probeWorker = await mountWorker(
    { default: (orca) => { probeOrca = orca; } },
    { host: probeHost },
  );
  await assert.rejects(
    () => probeOrca.storage.set('probe.undefined', { isHomeChat: undefined }),
    /Invalid input/,
  );
  assert.equal(probeHost.refusals.length, 1);
  assert.equal(probeHost.refusals[0].code, 'invalid_params');
  await probeWorker.deactivate();

  const configStore = new OrcaStorageConfigStore(realOrca);
  const sessionStore = new OrcaStorageSessionStore(realOrca, 'bot_real_host_1');

  await configStore.upsert({
    id: 'bot_real_host_1',
    appId: 'cli_host_parity',
    botOpenId: undefined,
    appSecret: 'must-be-stripped',
    extraNaN: Number.NaN,
    enabled: true,
  });

  await sessionStore.setBinding('p2p:ou_real_1', {
    botName: '小狐妹',
    chatId: 'chat-home-1',
    title: 'Home',
    isHomeChat: undefined,
    pendingNewChat: null,
  });

  const cas = await sessionStore.setBindingIfRevision('p2p:ou_real_1', {
    botName: '小狐妹',
    chatId: 'chat-home-1',
    title: 'Home',
    isHomeChat: undefined,
    pendingNewChat: null,
    source: 'default',
  }, 1);
  assert.equal(cas.updated, true);

  await sessionStore.rememberTarget('p2p:ou_real_1', {
    chatId: 'oc_real_1',
    chatType: 'p2p',
    threadId: undefined,
    senderOpenId: 'ou_real_1',
  });

  await sessionStore.rememberCardContext('om_real_card_1', {
    convKey: 'p2p:ou_real_1',
    chatId: 'oc_real_1',
    chatType: undefined,
    threadId: undefined,
  });

  await sessionStore.saveSyncState({
    watches: {
      'p2p:ou_real_1': {
        convKey: 'p2p:ou_real_1',
        botName: '小狐妹',
        chatId: 'chat-home-1',
        isHomeChat: undefined,
        target: { chatId: 'oc_real_1', chatType: 'p2p', threadId: undefined, senderOpenId: 'ou_real_1' },
        enabled: true,
      },
    },
    deferred: [{
      id: 'def_real_1',
      convKey: 'p2p:ou_real_1',
      botName: '小狐妹',
      chatId: 'chat-home-1',
      target: { chatId: 'oc_real_1', chatType: 'p2p', threadId: undefined },
      replyToMessageId: undefined,
      threadId: undefined,
    }],
  });

  await sessionStore.saveSeenMessageIds([['om_seen_1', Date.now()], ['om_bad_ts', Number.NaN]]);

  const sparseAnswers: unknown[] = [];
  sparseAnswers[1] = 'Yes';
  await sessionStore.saveInteraction({
    id: 'ny_1_realhost',
    convKey: 'p2p:ou_real_1',
    chatId: 'oc_real_1',
    convContext: { convKey: 'p2p:ou_real_1', chatId: 'oc_real_1', threadId: undefined },
    itemNumber: 1,
    title: 'Confirm deployment',
    answers: sparseAnswers,
    messageIds: new Map([[0, 'om_q0'], [1, undefined]]),
    extraUndef: undefined,
  });

  await sessionStore.savePendingCustomAnswer('p2p:ou_real_1', {
    interactionId: 'ny_1_realhost',
    questionIndex: 0,
  });

  // Zero host refusals across every real storage.set call!
  assert.deepEqual(harnessWorker.refusals, []);
  assert.deepEqual(host.refusals, []);

  await harnessWorker.deactivate();
});
