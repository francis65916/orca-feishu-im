import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { FeishuRuntime } from '../src/feishu/feishu-runtime.mjs';
import { MultiBotOrcaFeishuController } from '../src/feishu/multi-bot-controller.mjs';
import { REGISTRATION_STATES, RegistrationManager } from '../src/feishu/registration-manager.mjs';
import { assertTargetedAppUpdateUrl } from '../src/feishu/repair-manager.mjs';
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

describe('QR Onboarding, Secrets Isolation & Multi-Bot Controller', () => {
  test('RegistrationManager transitions cleanly and never leaks client_secret in status snapshots', async () => {
    let resolveRegister;
    const saved = [];
    const manager = new RegistrationManager({
      registerApp: (opts) => new Promise((resolve) => {
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?tp=sdk', expireIn: 120 });
        opts.onStatusChange({ status: 'polling' });
        resolveRegister = resolve;
      }),
      onCredentials: async (creds) => {
        saved.push(creds);
      },
    });

    const initial = manager.start({ source: 'orca-feishu-im' });
    assert.equal(initial.state, REGISTRATION_STATES.STARTING);

    await new Promise((r) => setTimeout(r, 10));
    const polling = manager.status();
    assert.equal(polling.state, REGISTRATION_STATES.POLLING);
    assert.equal(polling.qrCodeUrl, 'https://open.feishu.cn/page/launcher?tp=sdk');
    assert.ok(polling.remainingSeconds > 0);

    resolveRegister({
      client_id: 'cli_test1234567890',
      client_secret: 'SUPER_SECRET_SHOULD_NEVER_LEAK',
      user_info: { open_id: 'ou_scanner_1' },
    });
    await new Promise((r) => setTimeout(r, 15));

    const done = manager.status();
    assert.equal(done.state, REGISTRATION_STATES.SUCCEEDED);
    assert.equal(JSON.stringify(done).includes('SUPER_SECRET_SHOULD_NEVER_LEAK'), false);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].user_info.open_id, 'ou_scanner_1');
  });

  test('MultiBotOrcaFeishuController stores appSecret ONLY in orca.secrets and auto-allowlists QR scanner', async () => {
    const orca = createMockOrca();
    const credentials = new OrcaSecretsCredentialStore(orca);
    const configStore = new OrcaStorageConfigStore(orca);
    const startedRuntimes = [];

    let finishQr;
    const controller = new MultiBotOrcaFeishuController({
      registerApp: (opts) => new Promise((resolve) => {
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?tp=sdk', expireIn: 180 });
        finishQr = resolve;
      }),
      verifyApp: async ({ appId }) => ({
        appId,
        name: '小狐妹飞书版',
        openId: 'ou_bot_99',
        activated: true,
      }),
      credentials,
      configStore,
      sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
      createRuntime: ({ config, appSecret }) => {
        const rt = {
          config,
          appSecret,
          status: { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true },
          start: async () => rt.status,
          stop: async () => {},
          updateConfig: (patch) => Object.assign(rt.config, patch),
          sendConnectionTest: async () => ({ sent: true, target: 'ou_scanner_42' }),
        };
        startedRuntimes.push(rt);
        return rt;
      },
    });

    controller.startRegistration({ defaultOrcaBot: '小狐妹', domain: 'feishu' });
    await new Promise((r) => setTimeout(r, 10));

    finishQr({
      client_id: 'cli_aabbccddeeff0011',
      client_secret: 'TOP_SECRET_KEY_VALUE',
      user_info: { open_id: 'ou_scanner_42' },
    });
    await new Promise((r) => setTimeout(r, 25));

    const snap = await controller.snapshot();
    assert.equal(snap.summary.total, 1);
    assert.equal(snap.summary.connected, 1);
    assert.equal(snap.bots[0].name, '小狐妹飞书版');
    assert.deepEqual(snap.bots[0].ownerOpenIds, ['ou_scanner_42']);
    assert.equal(snap.bots[0].defaultOrcaBot, '小狐妹');

    // Verify ZERO secret leaked into storage or UI snapshot
    const serializedStorage = JSON.stringify([...orca.storageMap.entries()]);
    const serializedSnap = JSON.stringify(snap);
    assert.equal(serializedStorage.includes('TOP_SECRET_KEY_VALUE'), false);
    assert.equal(serializedSnap.includes('TOP_SECRET_KEY_VALUE'), false);

    // Verify secret IS stored in orca.secrets
    assert.equal(orca.secretsMap.size, 1);
    assert.equal([...orca.secretsMap.values()][0], 'TOP_SECRET_KEY_VALUE');

    // Remove bot cleans up secret too
    await controller.removeBot(snap.bots[0].id);
    assert.equal(orca.secretsMap.size, 0);
    assert.equal((await controller.snapshot()).summary.total, 0);
    await controller.shutdown();
  });

  test('refuses to save credentials when secrets.protection is unavailable', async () => {
    const orca = createMockOrca({ secretsProtection: 'unavailable' });
    const credentials = new OrcaSecretsCredentialStore(orca);
    const configStore = new OrcaStorageConfigStore(orca);

    const controller = new MultiBotOrcaFeishuController({
      registerApp: async () => ({}),
      verifyApp: async () => ({ name: 'Test', openId: 'ou_1' }),
      credentials,
      configStore,
      sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
      createRuntime: () => { throw new Error('should not start'); },
    });

    await assert.rejects(
      () => controller.addManualBot({ appId: 'cli_123', appSecret: 'sec_456', skipVerify: true }),
      /unavailable|钥匙串/i,
    );
    assert.equal(orca.storageMap.size, 0);
    assert.equal(orca.secretsMap.size, 0);
  });

  test('assertTargetedAppUpdateUrl rejects unsafe or placeholder repair URLs', () => {
    const valid = assertTargetedAppUpdateUrl(
      'https://open.feishu.cn/page/launcher?tp=sdk&clientID=cli_12345&addons=abc',
      'cli_12345',
      'feishu',
    );
    assert.match(valid, /^https:\/\/open\.feishu\.cn/);

    assert.throws(() => assertTargetedAppUpdateUrl(
      'https://open.feishu.cn/page/launcher?tp=sdk&clientID={{client_id}}&addons=abc',
      'cli_12345',
      'feishu',
    ));
    assert.throws(() => assertTargetedAppUpdateUrl(
      'https://evil.example/page/launcher?tp=sdk&clientID=cli_12345&addons=abc',
      'cli_12345',
      'feishu',
    ));
  });

  test('switching bound Orca Bot resets stale 胖巴 binding and startup auto-migrates legacy stale bindings to 小狐妹', async () => {
    const orca = createMockOrca();
    const credentials = new OrcaSecretsCredentialStore(orca);
    const configStore = new OrcaStorageConfigStore(orca);
    const runtimeUpdates = [];
    let globalSettings = { defaultOrcaBot: '' };

    const controller = new MultiBotOrcaFeishuController({
      registerApp: async () => ({}),
      verifyApp: async ({ appId }) => ({ appId, name: 'Test Bot', openId: 'ou_bot' }),
      credentials,
      configStore,
      sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
      defaultSettingsProvider: () => globalSettings,
      createRuntime: ({ config, globalDefaultOrcaBot }) => {
        const rt = {
          config: { ...config, globalDefaultOrcaBot },
          status: { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true },
          start: async () => rt.status,
          stop: async () => {},
          updateConfig: (patch) => {
            Object.assign(rt.config, patch);
            runtimeUpdates.push({ ...patch });
          },
        };
        return rt;
      },
    });

    // 1. Add bot initially in auto mode (''), simulate earlier message creating a binding to 胖巴
    const bot = await controller.addManualBot({
      appId: 'cli_route_test_1',
      appSecret: 'sec_route_test_1',
      defaultOrcaBot: '',
      skipVerify: true,
    });
    const sessionStore = new OrcaStorageSessionStore(orca, bot.id);
    await sessionStore.setBinding('p2p:ou_user_1', {
      botName: '胖巴',
      chatId: 'chat-pangba-home',
      title: 'Home',
      pendingNewChat: null,
    });
    assert.equal((await sessionStore.getBinding('p2p:ou_user_1')).botName, '胖巴');

    // 2. Owner selects 小狐妹 in the panel UI (updateBotConfig)
    const updated = await controller.updateBotConfig(bot.id, { defaultOrcaBot: '小狐妹' });
    assert.equal(updated.resetSessionsCount, 1);
    assert.equal(await sessionStore.getBinding('p2p:ou_user_1'), null);
    assert.equal(runtimeUpdates.at(-1).defaultOrcaBot, '小狐妹');

    // 3. Simulate reload with a legacy stale 胖巴 binding while config.defaultOrcaBot is 小狐妹
    await sessionStore.setBinding('p2p:ou_user_1', {
      botName: '胖巴',
      chatId: 'chat-pangba-home',
      title: 'Home',
      pendingNewChat: null,
    });
    await controller.shutdown();

    const controllerAfterReload = new MultiBotOrcaFeishuController({
      registerApp: async () => ({}),
      verifyApp: async ({ appId }) => ({ appId, name: 'Test Bot', openId: 'ou_bot' }),
      credentials,
      configStore,
      sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
      defaultSettingsProvider: () => globalSettings,
      createRuntime: ({ config, globalDefaultOrcaBot }) => ({
        config: { ...config, globalDefaultOrcaBot },
        status: { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true },
        start: async () => ({ ready: true, feishuLongConnectionState: 'connected', harnessReachable: true }),
        stop: async () => {},
        updateConfig: () => {},
      }),
    });

    await controllerAfterReload.initialize();
    assert.equal(await sessionStore.getBinding('p2p:ou_user_1'), null);

    // 4. Global Orca Settings defaultOrcaBot updates auto bots and clears non-manual stale bindings
    await controllerAfterReload.updateBotConfig(bot.id, { defaultOrcaBot: '' });
    await sessionStore.setBinding('p2p:ou_user_1', {
      botName: '胖巴',
      chatId: 'chat-pangba-home',
      title: 'Home',
      pendingNewChat: null,
      source: 'default',
    });
    globalSettings = { defaultOrcaBot: '小狐妹' };
    await controllerAfterReload.applyGlobalSettings(globalSettings);
    assert.equal(await sessionStore.getBinding('p2p:ou_user_1'), null);

    await controllerAfterReload.shutdown();
  });

  test('P0-5, P1-2, P1-8, P1-10, P1-12: /repair private flow + probe, botOpenId auto-populate, tenant_brand domain & repair verification, lifecycle lock & dedup, global settings sync', async () => {
    const orca = createMockOrca();
    const credentials = new OrcaSecretsCredentialStore(orca);
    const configStore = new OrcaStorageConfigStore(orca);
    const sentDirectTexts = [];
    let probeCalls = 0;
    let runtimeStarts = 0;
    let runtimeStops = 0;
    let repairCallback = null;
    let qrCallback = null;

    const controller = new MultiBotOrcaFeishuController({
      registerApp: (opts) => new Promise((resolve) => {
        if (opts.appId) {
          opts.onQRCodeReady({
            url: `https://open.larksuite.com/page/launcher?tp=sdk&clientID=${opts.appId}&addons=repair`,
            expireIn: 120,
          });
          repairCallback = resolve;
        } else {
          opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?tp=sdk', expireIn: 120 });
          qrCallback = resolve;
        }
      }),
      verifyApp: async ({ appId, appSecret }) => ({
        appId,
        name: 'Lark 机器人',
        openId: appSecret === 'wrong_bot_secret' ? 'ou_wrong_bot' : 'ou_bot_real',
        activated: true,
      }),
      credentials,
      configStore,
      sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
      createRuntime: ({ config, onPresentationModeChange }) => {
        const rt = {
          config: { ...config },
          status: { ready: true, feishuLongConnectionState: 'connected', harnessReachable: true },
          start: async () => {
            runtimeStarts += 1;
            await new Promise((r) => setTimeout(r, 15));
            return rt.status;
          },
          stop: async () => { runtimeStops += 1; },
          updateConfig: (patch) => Object.assign(rt.config, patch),
          sendDirectText: async (chatId, text) => { sentDirectTexts.push({ chatId, text }); },
          beginCardActionProbe: async ({ expectedOperatorOpenId }) => {
            probeCalls += 1;
            return { verified: true, messageId: 'om_probe_1', operatorOpenId: expectedOperatorOpenId };
          },
          onPresentationModeChange,
        };
        return rt;
      },
    });

    // 1. P1-8: QR domain_switched derives final domain from user_info.tenant_brand ('lark')
    controller.startRegistration({ defaultOrcaBot: '小狐妹', domain: 'feishu' });
    await new Promise((r) => setTimeout(r, 10));
    qrCallback({
      client_id: 'cli_lark_12345',
      client_secret: 'sec_lark_1',
      user_info: { open_id: 'ou_owner_1', tenant_brand: 'lark' },
    });
    await new Promise((r) => setTimeout(r, 40));

    let snap = await controller.snapshot();
    assert.equal(snap.bots.length, 1);
    assert.equal(snap.bots[0].domain, 'lark');
    const botId = snap.bots[0].id;

    // 2. P1-10: Adding duplicate (appId, domain) updates existing bot instead of creating a second one
    await controller.addManualBot({
      appId: 'cli_lark_12345',
      appSecret: 'sec_lark_2',
      domain: 'lark',
      skipVerify: true,
    });
    snap = await controller.snapshot();
    assert.equal(snap.bots.length, 1);
    assert.equal(snap.bots[0].id, botId);

    // 3. P1-10: Concurrent startBot calls are serialized without leaking orphan runtimes
    const startsBefore = runtimeStarts;
    const stopsBefore = runtimeStops;
    await Promise.all([controller.startBot(botId), controller.startBot(botId)]);
    assert.equal(runtimeStarts - startsBefore, 2);
    assert.equal(runtimeStops - stopsBefore, 2); // previous stopped before 1st, 1st stopped before 2nd

    // 4. P1-8: Repair rejects mismatched client_id / openId BEFORE overwriting stored secret!
    await controller.startCallbackRepair(botId);
    await new Promise((r) => setTimeout(r, 10));
    repairCallback({
      client_id: 'cli_DIFFERENT_APP',
      client_secret: 'sec_evil',
      user_info: { tenant_brand: 'lark' },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(await credentials.get(`feishu_app_secret_${botId}`), 'sec_lark_2'); // NOT overwritten!

    // 5. P0-5: Private chat /repair sends auth URL, reconnects on valid credentials, and runs beginCardActionProbe
    await controller.handleChatRepairCommand(botId, {
      chatId: 'oc_dm_1',
      operatorOpenId: 'ou_owner_1',
      replyTo: 'om_cmd_1',
      args: '',
    });
    assert.ok(sentDirectTexts.some((m) => m.text.includes('https://open.larksuite.com/page/launcher')));

    repairCallback({
      client_id: 'cli_lark_12345',
      client_secret: 'sec_lark_repaired',
      user_info: { tenant_brand: 'lark' },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await credentials.get(`feishu_app_secret_${botId}`), 'sec_lark_repaired');
    assert.ok(probeCalls >= 1);
    assert.ok(sentDirectTexts.some((m) => m.text.includes('卡片按钮回调验证通过')));

    // 6. P1-12: applyGlobalSettings propagates presentationMode / groupResponseMode / needsYouSync
    await controller.applyGlobalSettings({
      presentationMode: 'step_push',
      groupResponseMode: 'all',
      needsYouSync: false,
    });
    snap = await controller.snapshot();
    assert.equal(snap.bots[0].presentationMode, 'step_push');
    assert.equal(snap.bots[0].groupResponseMode, 'all');
    assert.equal(snap.bots[0].needsYouSync, false);

    // Explicit per-bot update marks override so subsequent global change does not clobber it
    await controller.updateBotConfig(botId, { presentationMode: 'live_cot' });
    await controller.applyGlobalSettings({ presentationMode: 'post' });
    snap = await controller.snapshot();
    assert.equal(snap.bots[0].presentationMode, 'live_cot');

    // 7. P1-2: startBot auto-populates missing botOpenId via verifyApp
    const rawCfg = await configStore.get(botId);
    await configStore.upsert({ ...rawCfg, botOpenId: null });
    await controller.startBot(botId);
    assert.equal((await configStore.get(botId)).botOpenId, 'ou_bot_real');

    await controller.shutdown();
  });

  test('P2-5: OrcaSecretsCredentialStore fails closed on RPC error and sendConnectionTest refuses group chat fallback', async () => {
    const brokenOrca = {
      host: {
        has: () => true,
        call: async () => { throw new Error('IPC disconnected'); },
      },
      secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    };
    const store = new OrcaSecretsCredentialStore(brokenOrca, { logger: { warn: () => {}, error: () => {} } });
    assert.equal(await store.protection(), 'unavailable');
    await assert.rejects(() => store.set('k', 'secret'), (err) => err.code === 'secrets_unavailable');

    // FeishuRuntime.sendConnectionTest refuses to send to a remembered group chat when ownerOpenIds is ['*']
    const orca = createMockOrca();
    const sessionStore = new OrcaStorageSessionStore(orca, 'bot_group_safety');
    await sessionStore.rememberTarget('group:oc_group_only', { chatId: 'oc_group_only', chatType: 'group' });

    const sent = [];
    const fakeLark = {
      Domain: { Feishu: 'feishu', Lark: 'lark' },
      LoggerLevel: { info: 2 },
      Client: class {
        im = { v1: { message: { create: async (req) => { sent.push(req); return { code: 0, data: { message_id: 'om_1' } }; } } } };
      },
      EventDispatcher: class { register() { return this; } },
      WSClient: class {
        constructor(opts) { this.opts = opts; }
        async start() { this.opts.onReady(); }
        close() {}
      },
    };
    const runtime = new FeishuRuntime({
      lark: fakeLark,
      botId: 'bot_group_safety',
      appId: 'cli_1',
      appSecret: 'sec_1',
      ownerOpenIds: ['*'],
      harness: { ensureRunning: async () => ({ ok: true }) },
      state: sessionStore,
      slashCommands: false,
    });
    await runtime.start();

    await assert.rejects(
      () => runtime.sendConnectionTest('test'),
      (err) => err.code === 'test-target-unavailable',
    );
    assert.equal(sent.length, 0);

    // Once a private (p2p) target exists, sendConnectionTest uses the private target
    await sessionStore.rememberTarget('p2p:ou_me', { chatId: 'oc_dm_me', chatType: 'p2p' });
    const res = await runtime.sendConnectionTest('test dm');
    assert.equal(res.sent, true);
    assert.equal(res.target, 'oc_dm_me');
    await runtime.stop();
  });
});
