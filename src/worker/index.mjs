/**
 * Orca trusted-worker entry point for `feishu-im`.
 *
 * Exports `default activate(orca)` and `deactivate()`, wires the persistent
 * status bar item, commands, `agent.status.changed` event listener, settings
 * synchronization, and panel RPC handlers (`orca.panels.handle` / `orca.panels.post`).
 */

import * as lark from '@larksuiteoapi/node-sdk';
import QRCode from 'qrcode';

import { verifyFeishuApp } from '../feishu/feishu-app.mjs';
import { FeishuRuntime } from '../feishu/feishu-runtime.mjs';
import { MultiBotOrcaFeishuController } from '../feishu/multi-bot-controller.mjs';
import { OrcaBotHarnessClient } from '../orca/bot-harness-client.mjs';
import { formatRedactedLogArgs } from '../shared/redaction.mjs';
import {
  OrcaSecretsCredentialStore,
  OrcaStorageConfigStore,
  OrcaStorageSessionStore,
  sanitizeJsonValue,
} from './persistence.mjs';

let activeInstance = null;

export function createLogger(orca, isDebugEnabled) {
  const safe = (prefix, args) => {
    const text = formatRedactedLogArgs(args);
    try {
      orca.log?.(`${prefix} ${text}`);
    } catch {
      // ignore log failures
    }
  };
  return {
    debug: (...args) => {
      if (isDebugEnabled()) safe('[debug]', args);
    },
    info: (...args) => safe('[info]', args),
    warn: (...args) => safe('[warn]', args),
    error: (...args) => safe('[error]', args),
  };
}

function defaultHttpInstanceFromLark(sdk) {
  return sdk?.defaultHttpInstance ?? {
    async request(options) {
      const response = await fetch(options.url, {
        method: options.method || 'GET',
        headers: options.headers,
        body: options.data ? JSON.stringify(options.data) : undefined,
        signal: options.signal,
      });
      return response.json();
    },
  };
}

/**
 * Factory exposed for unit tests and `orca plugin test` so tests can inject
 * fake Lark SDK / Orca CLI runners while exercising the exact worker protocol.
 */
export async function createFeishuWorker(orca, overrides = {}) {
  const sdk = overrides.lark ?? lark;
  const disposables = [];
  let settingsCache = {
    defaultOrcaBot: '',
    presentationMode: 'streaming_card',
    groupResponseMode: 'mention',
    cardRefreshIntervalMs: 1_500,
    needsYouSync: true,
    debugLogs: false,
  };

  const refreshSettings = async () => {
    try {
      const keys = Object.keys(settingsCache);
      for (const key of keys) {
        const val = await orca.settings.get(key);
        if (val !== undefined && val !== null) {
          settingsCache[key] = val;
        }
      }
    } catch {
      // keep defaults when settings store is empty or unavailable
    }
  };
  await refreshSettings();

  const logger = createLogger(orca, () => Boolean(settingsCache.debugLogs));
  const harness = overrides.harness ?? new OrcaBotHarnessClient({
    logger,
    pollIntervalMs: settingsCache.cardRefreshIntervalMs,
  });

  const credentials = new OrcaSecretsCredentialStore(orca, { logger });
  const configStore = new OrcaStorageConfigStore(orca);
  const httpInstance = defaultHttpInstanceFromLark(sdk);

  let pushTimer = null;
  let pushInFlight = false;
  let pushQueued = false;
  let disposed = false;
  let cachedOrcaBots = [];
  let cachedOrcaBotsError = null;

  const updateStatusBar = async (snapshot) => {
    const { total, connected, reconnecting = 0, error } = snapshot.summary;
    let text = 'Feishu: Idle';
    let tone = 'neutral';
    if (total > 0 && connected === total) {
      text = `Feishu: ${connected} Online`;
      tone = 'success';
    } else if (connected > 0) {
      text = `Feishu: ${connected}/${total}`;
      tone = 'warning';
    } else if (reconnecting > 0) {
      text = `Feishu: Reconnecting (${reconnecting})`;
      tone = 'warning';
    } else if (error > 0) {
      text = `Feishu: Error (${error})`;
      tone = 'danger';
    } else if (total > 0) {
      text = `Feishu: ${total} Paused`;
      tone = 'neutral';
    }
    try {
      await orca.host.call('statusBar.update', {
        id: 'feishu-status',
        text,
        icon: 'bot',
        tone,
        tooltip: `Feishu IM for Orca Bots — ${connected}/${total} connected`,
      });
    } catch {
      // statusBar.update is desktop-only; ignore when unavailable in test/headless hosts
    }
  };

  const buildFullState = async () => {
    const snap = await controller.snapshot();
    return {
      ...snap,
      settings: { ...settingsCache },
      orcaBots: cachedOrcaBots,
      orcaBotsError: cachedOrcaBotsError,
    };
  };

  const flushPushState = async () => {
    if (disposed) return;
    if (pushInFlight) {
      pushQueued = true;
      return;
    }
    pushInFlight = true;
    try {
      do {
        pushQueued = false;
        if (disposed) break;
        const full = await buildFullState();
        if (disposed) break;
        await updateStatusBar(full);
        if (disposed) break;
        orca.panels?.post?.('state.changed', sanitizeJsonValue(full));
      } while (pushQueued && !disposed);
    } catch (error) {
      logger.warn('Failed to push state update:', error?.message);
    } finally {
      pushInFlight = false;
    }
  };

  const schedulePushState = () => {
    if (disposed) return;
    if (pushInFlight) {
      pushQueued = true;
      return;
    }
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void flushPushState();
    }, 120);
    pushTimer.unref?.();
  };

  const controller = new MultiBotOrcaFeishuController({
    registerApp: overrides.registerApp ?? ((options) => sdk.registerApp(options)),
    verifyApp: overrides.verifyApp ?? ((params) => verifyFeishuApp({ ...params, httpInstance })),
    renderQrPng: overrides.renderQrPng ?? ((url) => QRCode.toBuffer(url, { type: 'png', width: 280, margin: 2 })),
    credentials,
    configStore,
    sessionStoreFactory: (botId) => new OrcaStorageSessionStore(orca, botId),
    defaultSettingsProvider: () => ({ ...settingsCache }),
    onChange: () => schedulePushState(),
    logger,
    createRuntime: overrides.createRuntime ?? (({
      config,
      appSecret,
      sessionStore,
      globalDefaultOrcaBot,
      cardRefreshIntervalMs,
      onStatusChange,
      onDiagnostic,
      onFatalError,
      onPresentationModeChange,
      repair,
    }) => new FeishuRuntime({
      lark: sdk,
      botId: config.id,
      appId: config.appId,
      appSecret,
      domain: config.domain,
      botOpenId: config.botOpenId,
      ownerOpenIds: config.ownerOpenIds,
      defaultOrcaBot: config.defaultOrcaBot,
      globalDefaultOrcaBot: globalDefaultOrcaBot ?? settingsCache.defaultOrcaBot,
      useHomeChat: config.useHomeChat,
      groupResponseMode: config.groupResponseMode,
      groupReplyInThread: config.groupReplyInThread,
      presentationMode: config.presentationMode,
      stepCardPanels: config.stepCardPanels,
      needsYouSync: config.needsYouSync,
      autoPushAsyncReplies: config.autoPushAsyncReplies !== false,
      allowedOutboundDirs: config.allowedOutboundDirs,
      cardRefreshIntervalMs: cardRefreshIntervalMs ?? settingsCache.cardRefreshIntervalMs,
      harness,
      state: sessionStore,
      repair,
      onPresentationModeChange,
      logger,
      onStatusChange,
      onDiagnostic,
      onFatalError,
    })),
  });

  const refreshOrcaBots = async () => {
    try {
      cachedOrcaBots = await harness.listBots();
      cachedOrcaBotsError = null;
    } catch (error) {
      cachedOrcaBotsError = error?.message || 'Unable to reach Orca CLI';
    }
    schedulePushState();
    return { bots: cachedOrcaBots, error: cachedOrcaBotsError };
  };

  // Subscribe to Orca agent status changes to wake active bot polling immediately
  if (typeof orca.events?.on === 'function') {
    const sub = orca.events.on('agent.status.changed', (payload) => {
      harness.notifyAgentStatusChanged(payload);
    });
    if (sub?.dispose) disposables.push(sub);
  }

  // Subscribe to Orca Settings changes
  if (typeof orca.settings?.onDidChange === 'function') {
    const sub = orca.settings.onDidChange(async () => {
      await refreshSettings();
      await controller.applyGlobalSettings(settingsCache);
      schedulePushState();
    });
    if (sub?.dispose) disposables.push(sub);
  }

  // Register palette & status-bar commands
  if (typeof orca.commands?.register === 'function') {
    const reg1 = orca.commands.register('feishu-im.status', async () => {
      const snap = await controller.snapshot();
      const lines = [
        `Feishu IM: ${snap.summary.connected}/${snap.summary.total} connected (errors: ${snap.summary.error})`,
        ...snap.bots.map((b) => `- ${b.name} [${b.phase}] -> Orca Bot: ${b.defaultOrcaBot || 'auto'}`),
      ];
      return lines.join('\n');
    });
    const reg2 = orca.commands.register('feishu-im.reconnectAll', async () => {
      const results = await controller.reconnectAll();
      await orca.host.call('notifications.show', {
        title: 'Feishu IM',
        body: `Reconnected ${results.filter((r) => r.ok).length}/${results.length} Feishu bot(s).`,
      }).catch(() => {});
      return results;
    });
    const reg3 = orca.commands.register('feishu-im.refreshBots', async () => {
      return refreshOrcaBots();
    });
    for (const d of [reg1, reg2, reg3]) {
      if (d?.dispose) disposables.push(d);
    }
  }

  // Register worker <-> panel RPC handlers
  const handle = (name, fn) => {
    if (typeof orca.panels?.handle !== 'function') return;
    const sub = orca.panels.handle(name, async (input, ctx) => {
      try {
        return sanitizeJsonValue(await fn(input ?? {}, ctx));
      } catch (error) {
        logger.warn(`RPC ${name} failed:`, error?.message ?? String(error));
        throw error;
      }
    });
    if (sub?.dispose) disposables.push(sub);
  };

  handle('state.get', async () => buildFullState());

  handle('orca.bots.list', async () => refreshOrcaBots());

  handle('orca.chats.list', async ({ botName }) => {
    if (!botName) return { chats: [] };
    const chats = await harness.listBotChats(botName);
    return { chats };
  });

  handle('qr.start', async (input) => {
    const status = controller.startRegistration({
      defaultOrcaBot: input.defaultOrcaBot ?? settingsCache.defaultOrcaBot,
      domain: input.domain ?? 'feishu',
      useHomeChat: input.useHomeChat !== false,
    });
    schedulePushState();
    return status;
  });

  handle('qr.status', async ({ id }) => {
    return controller.getRegistrationStatus(id);
  });

  handle('qr.cancel', async ({ id }) => {
    const res = controller.cancelRegistration(id);
    schedulePushState();
    return res;
  });

  handle('bot.addManual', async (input) => {
    const config = await controller.addManualBot(input);
    const full = await buildFullState();
    return { botId: config.id, state: full };
  });

  handle('bot.update', async ({ botId, patch }) => {
    const updated = await controller.updateBotConfig(botId, patch);
    const full = await buildFullState();
    return {
      ...full,
      resetSessionsCount: updated?.resetSessionsCount ?? 0,
    };
  });

  handle('bot.start', async ({ botId }) => {
    await controller.startBot(botId);
    return buildFullState();
  });

  handle('bot.stop', async ({ botId }) => {
    await controller.stopBot(botId);
    return buildFullState();
  });

  handle('bot.reconnect', async ({ botId }) => {
    await controller.reconnectBot(botId);
    return buildFullState();
  });

  handle('bot.remove', async ({ botId }) => {
    await controller.removeBot(botId);
    return buildFullState();
  });

  handle('bot.test', async ({ botId, text }) => {
    return controller.testBotConnection(botId, text);
  });

  handle('bot.repair.start', async ({ botId }) => {
    return controller.startCallbackRepair(botId);
  });

  handle('bot.groupPerm.start', async ({ botId }) => {
    return controller.startGroupPermissionUpgrade(botId);
  });

  handle('bot.appUpdate.cancel', async ({ botId }) => {
    return controller.cancelAppUpdate(botId);
  });

  handle('sessions.list', async ({ botId }) => {
    return { sessions: await controller.listSessions(botId) };
  });

  handle('sessions.reset', async ({ botId, convKey }) => {
    await controller.resetSession(botId, convKey);
    return { sessions: await controller.listSessions(botId) };
  });

  handle('diagnostics.get', async () => {
    return { diagnostics: controller.getDiagnostics() };
  });

  handle('diagnostics.clear', async () => {
    controller.clearDiagnostics();
    return { diagnostics: [] };
  });

  handle('message.send', async (input) => {
    return controller.sendMessage(input);
  });

  handle('message.sendFile', async (input) => {
    return controller.sendFile(input);
  });

  handle('message.sendImage', async (input) => {
    return controller.sendImage(input);
  });

  // Boot saved bots and update status bar (non-fatal if no bots configured yet)
  await controller.initialize();
  const initialSnap = await controller.snapshot();
  await updateStatusBar(initialSnap);

  // Best-effort non-blocking discovery of Orca Bots in the background
  if (overrides.autoDiscoverBots !== false) {
    void refreshOrcaBots().catch(() => {});
  }

  const dispose = async () => {
    disposed = true;
    pushQueued = false;
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    for (const d of disposables.splice(0)) {
      try {
        d.dispose();
      } catch {
        // ignore dispose errors
      }
    }
    await controller.shutdown();
  };

  return {
    controller,
    harness,
    dispose,
    refreshOrcaBots,
  };
}

export default async function activate(orca) {
  if (activeInstance) {
    await activeInstance.dispose().catch(() => {});
    activeInstance = null;
  }
  activeInstance = await createFeishuWorker(orca);
}

export async function deactivate() {
  const inst = activeInstance;
  activeInstance = null;
  if (inst) {
    await inst.dispose();
  }
}
