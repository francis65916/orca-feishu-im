/**
 * Multi-bot Feishu controller adapted from xmanrui/dsh-im (MIT) for Orca Bots.
 *
 * Manages multiple Feishu bots, QR one-click registration (with QR-scanner
 * auto-allowlist), manual credentials verification, callback repair,
 * group-message permission upgrades, session bindings, diagnostics, and
 * lifecycle transitions backed by Orca secrets + storage.
 */

import { randomUUID } from 'node:crypto';

import {
  atConnectionStage,
  classifyConnectionError,
  createConnectionDiagnostics,
} from '../shared/connection-error.mjs';
import { verifyFeishuApp } from './feishu-app.mjs';
import { GroupMessagePermissionManager } from './group-message-permission-manager.mjs';
import {
  normalizeFeishuGroupReplyInThread,
  normalizeFeishuGroupResponseMode,
} from './group-response-mode.mjs';
import { RegistrationManager } from './registration-manager.mjs';
import { CallbackRepairManager } from './repair-manager.mjs';
import { SLASH_COMMAND_TENANT_SCOPES } from './slash-command-registry.mjs';
import {
  DEFAULT_FEISHU_STEP_CARD_PANELS,
  DEFAULT_FEISHU_STEP_PUSH_MODE,
  normalizeFeishuStepCardPanels,
  normalizeFeishuStepPushMode,
} from './step-push-mode.mjs';

export const REQUIRED_TENANT_SCOPES = Object.freeze([
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message.group_at_msg.include_bot:readonly',
  'im:message.group_msg',
  'im:message:readonly',
  'im:chat:readonly',
  'im:message:send_as_bot',
  'im:message.reactions:write_only',
  'im:message:recall',
  'im:resource',
  'cardkit:card:write',
  ...SLASH_COMMAND_TENANT_SCOPES,
]);

const MAX_DIAGNOSTICS = 80;
const DEFAULT_RECONNECT_BACKOFF_MS = Object.freeze([2_000, 4_000, 8_000, 15_000, 30_000]);
const DEFAULT_RECONNECT_STABLE_RESET_MS = 30_000;
const DEFAULT_REGISTRATION_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_REGISTRATIONS = 50;
const TERMINAL_REGISTRATION_STATES = new Set(['succeeded', 'expired', 'cancelled', 'error']);

function maskedAppId(appId) {
  const value = String(appId ?? '');
  return value.length > 12 ? `${value.slice(0, 8)}••••${value.slice(-4)}` : 'cli_••••';
}

function secretKeyFor(botId) {
  return `feishu_app_secret_${botId}`;
}

function normalizeOwnerOpenIds(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,;]+/u)
      : [];
  const cleaned = [...new Set(list.map((v) => String(v ?? '').trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : ['*'];
}

function normalizeDomain(value) {
  return value === 'lark' || value === 'larksuite.com' ? 'lark' : 'feishu';
}

function resolveTenantBrandDomain(userInfo, fallbackDomain) {
  const brand = typeof userInfo?.tenant_brand === 'string' ? userInfo.tenant_brand.trim().toLowerCase() : '';
  if (brand === 'lark') return 'lark';
  if (brand === 'feishu') return 'feishu';
  return normalizeDomain(fallbackDomain);
}

const REPAIR_ACTIVE_STATES = new Set(['starting', 'qr_ready', 'polling', 'slow_down', 'domain_switched', 'saving']);

export class MultiBotOrcaFeishuController {
  #registerApp;
  #verifyApp;
  #credentials;
  #configStore;
  #sessionStoreFactory;
  #createRuntime;
  #renderQrPng;
  #logger;
  #diagnostics;
  #onChange;
  #defaultSettingsProvider;
  #reconnectBackoffMs;
  #reconnectStableResetMs;
  #registrationTtlMs;
  #maxRegistrations;
  #now;
  #setTimeoutFn;
  #clearTimeoutFn;

  #runtimes = new Map();
  #lifecycleChains = new Map();
  #reconnectStates = new Map();
  #fatalHandledRuntimes = new WeakSet();
  #botErrors = new Map();
  #registrations = new Map();
  #appUpdates = new Map();
  #latestRegistrationId = null;
  #eventLog = [];
  #closed = false;

  constructor({
    registerApp,
    verifyApp = verifyFeishuApp,
    credentials,
    configStore,
    sessionStoreFactory,
    createRuntime,
    renderQrPng = null,
    defaultSettingsProvider = () => ({}),
    onChange = () => {},
    logger = console,
    reconnectBackoffMs = DEFAULT_RECONNECT_BACKOFF_MS,
    reconnectStableResetMs = DEFAULT_RECONNECT_STABLE_RESET_MS,
    registrationTtlMs = DEFAULT_REGISTRATION_TTL_MS,
    maxRegistrations = DEFAULT_MAX_REGISTRATIONS,
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle?.unref?.();
      return handle;
    },
    clearTimeoutFn = (handle) => clearTimeout(handle),
  }) {
    if (typeof registerApp !== 'function') throw new TypeError('registerApp is required');
    if (typeof verifyApp !== 'function') throw new TypeError('verifyApp is required');
    if (!credentials) throw new TypeError('credentials store is required');
    if (!configStore) throw new TypeError('configStore is required');
    if (typeof sessionStoreFactory !== 'function') throw new TypeError('sessionStoreFactory is required');
    if (typeof createRuntime !== 'function') throw new TypeError('createRuntime is required');

    this.#registerApp = registerApp;
    this.#verifyApp = verifyApp;
    this.#credentials = credentials;
    this.#configStore = configStore;
    this.#sessionStoreFactory = sessionStoreFactory;
    this.#createRuntime = createRuntime;
    this.#renderQrPng = typeof renderQrPng === 'function' ? renderQrPng : null;
    this.#defaultSettingsProvider = defaultSettingsProvider;
    this.#onChange = onChange;
    this.#logger = logger;
    const normalizedBackoff = Array.isArray(reconnectBackoffMs)
      ? reconnectBackoffMs.map((v) => Math.max(1, Number(v) || 1)).filter(Number.isFinite)
      : [];
    this.#reconnectBackoffMs = normalizedBackoff.length > 0
      ? Object.freeze(normalizedBackoff)
      : DEFAULT_RECONNECT_BACKOFF_MS;
    this.#reconnectStableResetMs = Math.max(0, Number(reconnectStableResetMs ?? DEFAULT_RECONNECT_STABLE_RESET_MS));
    this.#registrationTtlMs = Math.max(1, Number(registrationTtlMs ?? DEFAULT_REGISTRATION_TTL_MS));
    this.#maxRegistrations = Math.max(1, Math.round(Number(maxRegistrations || DEFAULT_MAX_REGISTRATIONS)));
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#setTimeoutFn = setTimeoutFn;
    this.#clearTimeoutFn = clearTimeoutFn;
    this.#diagnostics = createConnectionDiagnostics({ channel: 'feishu', logger });
  }

  #getReconnectState(botId) {
    let state = this.#reconnectStates.get(botId);
    if (!state) {
      state = {
        generation: 0,
        attempt: 0,
        timer: null,
        nextRetryAt: null,
        stableTimer: null,
        inFlight: false,
        lastErrorKey: null,
      };
      this.#reconnectStates.set(botId, state);
    }
    return state;
  }

  #clearStableTimer(state) {
    if (state?.stableTimer != null) {
      this.#clearTimeoutFn(state.stableTimer);
      state.stableTimer = null;
    }
  }

  #clearRetryTimer(state) {
    if (state?.timer != null) {
      this.#clearTimeoutFn(state.timer);
      state.timer = null;
    }
    if (state) state.nextRetryAt = null;
  }

  #cancelReconnect(botId, { bumpGeneration = false, resetAttempt = false } = {}) {
    const state = this.#reconnectStates.get(botId);
    if (!state) {
      if (bumpGeneration) {
        const created = this.#getReconnectState(botId);
        created.generation += 1;
      }
      return;
    }
    this.#clearRetryTimer(state);
    this.#clearStableTimer(state);
    if (bumpGeneration) {
      state.generation += 1;
      state.inFlight = false;
    }
    if (resetAttempt) {
      state.attempt = 0;
      state.lastErrorKey = null;
    }
  }

  #armStableReset(botId, generation) {
    const state = this.#reconnectStates.get(botId);
    if (!state || this.#closed || state.generation !== generation) return;
    if (state.attempt === 0 || state.stableTimer != null) return;
    if (this.#reconnectStableResetMs === 0) {
      state.attempt = 0;
      state.lastErrorKey = null;
      this.#emitChange();
      return;
    }
    state.stableTimer = this.#setTimeoutFn(() => {
      state.stableTimer = null;
      if (this.#closed || state.generation !== generation) return;
      const runtime = this.#runtimes.get(botId);
      const st = runtime?.status;
      if (st?.ready && st?.feishuLongConnectionState === 'connected') {
        state.attempt = 0;
        state.lastErrorKey = null;
        this.#emitChange();
      }
    }, this.#reconnectStableResetMs);
  }

  #recordDedupedErrorDiagnostic(botId, state, publicError, suffix = '') {
    const key = `${publicError?.code ?? 'error'}:${publicError?.message ?? ''}`;
    if (state.lastErrorKey === key) {
      this.#logger?.debug?.(`[orca-feishu-im] bot ${botId} reconnect retry error unchanged (${key})${suffix}`);
      return;
    }
    state.lastErrorKey = key;
    this.recordDiagnostic({
      level: 'error',
      botId,
      message: `Connect failed: ${publicError?.message || 'unknown error'}${suffix}`,
    });
  }

  #scheduleReconnect(botId, generation, publicError, classification) {
    const state = this.#getReconnectState(botId);
    if (this.#closed || state.generation !== generation) return false;
    this.#clearRetryTimer(state);
    this.#clearStableTimer(state);

    const delayIdx = Math.min(state.attempt, this.#reconnectBackoffMs.length - 1);
    const delayMs = this.#reconnectBackoffMs[delayIdx];
    state.attempt += 1;
    state.nextRetryAt = this.#now() + delayMs;

    const retrySuffix = ` (retrying in ${Math.round(delayMs / 1000 * 10) / 10}s, attempt ${state.attempt}, ${classification.reason})`;
    this.#recordDedupedErrorDiagnostic(botId, state, publicError, retrySuffix);

    state.timer = this.#setTimeoutFn(() => {
      void this.#runScheduledReconnect(botId, generation).catch((error) => {
        this.#logger?.error?.(`[orca-feishu-im] unhandled scheduled reconnect error for ${botId}:`, error);
      });
    }, delayMs);
    this.#emitChange();
    return true;
  }

  async #runScheduledReconnect(botId, expectedGeneration) {
    const state = this.#reconnectStates.get(botId);
    if (!state) return;
    state.timer = null;
    state.nextRetryAt = null;
    if (this.#closed || state.generation !== expectedGeneration || state.inFlight) return;

    state.inFlight = true;
    try {
      await this.#withBotLock(botId, async () => {
        if (this.#closed || state.generation !== expectedGeneration) return;
        const config = await this.#configStore.get(botId);
        if (!config || config.enabled === false) {
          this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
          return;
        }
        try {
          await this.#startBotUnlocked(botId, { expectedGeneration, isAutoReconnect: true });
        } catch {
          // Failure already recorded and rescheduled (if retryable) by #startBotUnlocked
        }
      });
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] scheduled reconnect error for ${botId}: ${error?.message || error}`);
      if (!this.#closed && state.generation === expectedGeneration) {
        const report = this.#diagnostics.report(error, { operation: 'connection.reconnect', botId });
        this.#botErrors.set(botId, report.publicError);
        const classification = classifyConnectionError(error);
        if (classification.retryable) {
          this.#scheduleReconnect(botId, expectedGeneration, report.publicError, classification);
        } else {
          this.#recordDedupedErrorDiagnostic(botId, state, report.publicError);
          this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
          this.#emitChange();
        }
      }
    } finally {
      if (state.generation === expectedGeneration) {
        state.inFlight = false;
      }
    }
  }

  async #handleRuntimeFatalError(botId, runtime, runtimeGeneration, error) {
    if (!runtime || this.#fatalHandledRuntimes.has(runtime)) return;
    const state = this.#reconnectStates.get(botId);
    if (!state || this.#closed || state.generation !== runtimeGeneration) return;
    if (this.#runtimes.get(botId) !== runtime) return;
    this.#fatalHandledRuntimes.add(runtime);

    this.#clearStableTimer(state);

    try {
      await this.#withBotLock(botId, async () => {
        if (this.#closed || state.generation !== runtimeGeneration) return;
        if (this.#runtimes.get(botId) !== runtime) return;

        await runtime.stop({ preserveError: true }).catch(() => {});
        if (this.#runtimes.get(botId) === runtime) {
          this.#runtimes.delete(botId);
        }

        const report = this.#diagnostics.report(error, { operation: 'connection.monitor', botId });
        this.#botErrors.set(botId, report.publicError);

        const config = await this.#configStore.get(botId);
        const classification = classifyConnectionError(error);
        if (classification.retryable && config && config.enabled !== false && !this.#closed && state.generation === runtimeGeneration) {
          this.#scheduleReconnect(botId, runtimeGeneration, report.publicError, classification);
        } else {
          this.#recordDedupedErrorDiagnostic(botId, state, report.publicError);
          this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
          this.#emitChange();
        }
      });
    } catch (handlerError) {
      this.#logger?.warn?.(`[orca-feishu-im] fatal error recovery failed for ${botId}: ${handlerError?.message || handlerError}`);
      if (!this.#closed && state.generation === runtimeGeneration) {
        const report = this.#diagnostics.report(handlerError, { operation: 'connection.monitor', botId });
        this.#botErrors.set(botId, report.publicError);
        const origClass = classifyConnectionError(error);
        const handlerClass = classifyConnectionError(handlerError);
        if (origClass.retryable && handlerClass.retryable) {
          this.#scheduleReconnect(botId, runtimeGeneration, report.publicError, handlerClass);
        } else {
          this.#recordDedupedErrorDiagnostic(botId, state, report.publicError);
          this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
          this.#emitChange();
        }
      }
    }
  }

  #withBotLock(botId, fn) {
    const prev = this.#lifecycleChains.get(botId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.#lifecycleChains.set(botId, tail);
    void tail.finally(() => {
      if (this.#lifecycleChains.get(botId) === tail) {
        this.#lifecycleChains.delete(botId);
      }
    });
    return run;
  }

  recordDiagnostic(entry) {
    const item = {
      id: randomUUID().slice(0, 8),
      at: entry.at ?? Date.now(),
      level: entry.level ?? 'info',
      botId: entry.botId ?? null,
      message: String(entry.message ?? ''),
    };
    this.#eventLog.unshift(item);
    if (this.#eventLog.length > MAX_DIAGNOSTICS) {
      this.#eventLog.length = MAX_DIAGNOSTICS;
    }
    this.#emitChange();
  }

  getDiagnostics() {
    return [...this.#eventLog];
  }

  clearDiagnostics() {
    this.#eventLog.length = 0;
    this.#emitChange();
  }

  #emitChange() {
    try {
      this.#onChange();
    } catch {
      // ignore notification errors
    }
  }

  async initialize() {
    if (this.#closed) return this.snapshot();
    const bots = await this.#configStore.list();
    await Promise.allSettled(
      bots
        .filter((b) => b.enabled !== false)
        .map((config) => this.startBot(config.id)),
    );
    this.#emitChange();
    return this.snapshot();
  }

  async shutdown() {
    this.#closed = true;
    for (const botId of [...this.#reconnectStates.keys()]) {
      this.#cancelReconnect(botId, { bumpGeneration: true, resetAttempt: true });
    }
    for (const reg of this.#registrations.values()) {
      try {
        reg.manager.cancel();
      } catch {
        // ignore
      }
    }
    this.#registrations.clear();
    this.#latestRegistrationId = null;
    for (const upd of this.#appUpdates.values()) {
      try {
        upd.manager.cancel();
      } catch {
        // ignore
      }
    }
    this.#appUpdates.clear();

    const stops = [...this.#runtimes.entries()].map(async ([id, runtime]) => {
      try {
        await runtime.stop();
      } catch (error) {
        this.#logger?.warn?.(`[orca-feishu-im] error stopping bot ${id}: ${error?.message}`);
      }
    });
    this.#runtimes.clear();
    await Promise.allSettled(stops);
  }

  #effectiveDefaultOrcaBot(config) {
    const perBot = typeof config?.defaultOrcaBot === 'string' ? config.defaultOrcaBot.trim() : '';
    if (perBot) return perBot;
    const defaults = this.#defaultSettingsProvider() ?? {};
    return typeof defaults.defaultOrcaBot === 'string' ? defaults.defaultOrcaBot.trim() : '';
  }

  /**
   * Reconcile stored Feishu chat session bindings against the effective Orca Bot.
   * - On startup/global setting change (`includeManual: false`), removes legacy/auto
   *   bindings whose botName disagrees with the configured Orca Bot while keeping
   *   conversations explicitly switched via `/bots` in chat.
   * - On explicit per-bot Orca Bot change in the panel UI (`includeManual: true`),
   *   resets all bindings pointing to a different bot (or all bindings when switching
   *   to auto) so the user's new selection takes effect immediately on the next message.
   */
  async reconcileStaleBindings(botId, effectiveBotName, { includeManual = false, clearWhenEmpty = false } = {}) {
    const store = this.#sessionStoreFactory(botId);
    const bindings = await store.listBindings?.() ?? [];
    const target = typeof effectiveBotName === 'string' ? effectiveBotName.trim() : '';
    let resetCount = 0;

    for (const binding of bindings) {
      if (!binding?.convKey) continue;
      if (!includeManual && binding.source === 'manual') continue;
      const shouldReset = target
        ? (Boolean(binding.botName) && binding.botName !== target)
        : clearWhenEmpty;
      if (shouldReset) {
        await store.deleteBinding(binding.convKey);
        resetCount += 1;
      }
    }

    if (resetCount > 0) {
      this.recordDiagnostic({
        level: 'info',
        botId,
        message: target
          ? `Reconciled ${resetCount} stale session binding(s) to Orca Bot ${target}`
          : `Cleared ${resetCount} session binding(s) after switching Orca Bot to auto`,
      });
    }
    return resetCount;
  }

  async snapshot() {
    const bots = await this.#configStore.list();
    const protection = await this.#credentials.protection();
    const defaults = this.#defaultSettingsProvider() ?? {};
    const globalDefaultOrcaBot = typeof defaults.defaultOrcaBot === 'string' ? defaults.defaultOrcaBot.trim() : '';
    const botRows = await Promise.all(bots.map(async (config) => {
      const runtime = this.#runtimes.get(config.id);
      const connection = runtime?.status ?? {
        ready: false,
        feishuLongConnectionState: config.enabled === false ? 'paused' : 'idle',
        harnessReachable: false,
        messagesReceived: 0,
        messagesReplied: 0,
        messagesRejected: 0,
        cardActionsReceived: 0,
      };
      const error = this.#botErrors.get(config.id) ?? connection.error ?? null;
      const reconnectState = this.#reconnectStates.get(config.id);
      const reconnectAttempt = reconnectState?.attempt ?? 0;
      const nextRetryAt = reconnectState?.nextRetryAt ? new Date(reconnectState.nextRetryAt).toISOString() : null;
      const lastError = error?.message ?? connection.lastError ?? null;
      let phase = 'idle';
      if (config.enabled === false) phase = 'paused';
      else if (connection.ready && connection.feishuLongConnectionState === 'connected') phase = 'connected';
      else if (connection.feishuLongConnectionState === 'connecting' || connection.feishuLongConnectionState === 'reconnecting') {
        phase = connection.feishuLongConnectionState;
      } else if (nextRetryAt !== null) {
        phase = 'reconnecting';
      } else if (error || connection.feishuLongConnectionState === 'failed') {
        phase = 'error';
      }

      const appUpdate = this.#appUpdates.get(config.id);
      const store = this.#sessionStoreFactory(config.id);
      const sessionBindings = await store.listBindings?.().catch(() => []) ?? [];
      const effectiveOrcaBot = (config.defaultOrcaBot || '').trim() || globalDefaultOrcaBot;
      return {
        id: config.id,
        name: config.botName || 'Feishu Bot',
        appIdMasked: maskedAppId(config.appId),
        domain: config.domain,
        enabled: config.enabled !== false,
        phase,
        connected: phase === 'connected',
        defaultOrcaBot: config.defaultOrcaBot ?? '',
        effectiveOrcaBot,
        activeSessions: sessionBindings.map((s) => ({
          convKey: s.convKey,
          botName: s.botName ?? '',
          chatId: s.chatId ?? null,
          source: s.source ?? 'default',
        })),
        useHomeChat: config.useHomeChat !== false,
        ownerOpenIds: config.ownerOpenIds ?? ['*'],
        groupResponseMode: normalizeFeishuGroupResponseMode(config.groupResponseMode),
        groupReplyInThread: normalizeFeishuGroupReplyInThread(config.groupReplyInThread),
        presentationMode: normalizeFeishuStepPushMode(config.presentationMode),
        stepCardPanels: normalizeFeishuStepCardPanels(config.stepCardPanels),
        needsYouSync: config.needsYouSync !== false,
        autoPushAsyncReplies: config.autoPushAsyncReplies !== false,
        createdAt: config.createdAt ?? null,
        connection,
        error,
        lastError,
        reconnectAttempt,
        nextRetryAt,
        appUpdate: appUpdate ? { kind: appUpdate.kind, ...appUpdate.manager.status() } : null,
      };
    }));

    this.#pruneRegistrations();
    const latestReg = this.#latestRegistrationId ? this.#registrations.get(this.#latestRegistrationId) : null;
    const connectedCount = botRows.filter((b) => b.connected).length;
    const reconnectingCount = botRows.filter((b) => b.phase === 'reconnecting').length;
    const errorCount = botRows.filter((b) => b.phase === 'error').length;

    return {
      secretsProtection: protection,
      summary: {
        total: botRows.length,
        connected: connectedCount,
        reconnecting: reconnectingCount,
        error: errorCount,
      },
      bots: botRows,
      registration: latestReg
        ? {
            id: latestReg.id,
            defaultOrcaBot: latestReg.defaultOrcaBot,
            domain: latestReg.domain,
            ...latestReg.manager.status(),
          }
        : null,
      diagnostics: this.getDiagnostics().slice(0, 30),
    };
  }

  // ── QR One-Click Onboarding ────────────────────────────────────────────

  #pruneRegistrations() {
    const nowMs = this.#now();
    for (const [id, record] of this.#registrations.entries()) {
      const state = record.manager?.status?.()?.state;
      if (TERMINAL_REGISTRATION_STATES.has(state)) {
        if (record.finishedAt === null) {
          record.finishedAt = nowMs;
        }
        if (nowMs - record.finishedAt > this.#registrationTtlMs) {
          this.#registrations.delete(id);
          if (this.#latestRegistrationId === id) {
            this.#latestRegistrationId = null;
          }
        }
      }
    }
    if (this.#registrations.size > this.#maxRegistrations) {
      // Evict oldest terminal records first, then oldest records if still over capacity
      const terminalIds = [];
      for (const [id, record] of this.#registrations.entries()) {
        const state = record.manager?.status?.()?.state;
        if (TERMINAL_REGISTRATION_STATES.has(state)) terminalIds.push(id);
      }
      for (const id of terminalIds) {
        if (this.#registrations.size <= this.#maxRegistrations) break;
        this.#registrations.delete(id);
        if (this.#latestRegistrationId === id) this.#latestRegistrationId = null;
      }
      while (this.#registrations.size > this.#maxRegistrations) {
        const oldest = this.#registrations.keys().next().value;
        if (!oldest) break;
        const evicted = this.#registrations.get(oldest);
        try {
          evicted?.manager?.cancel?.();
        } catch {
          // ignore cancel errors during forced eviction
        }
        this.#registrations.delete(oldest);
        if (this.#latestRegistrationId === oldest) this.#latestRegistrationId = null;
      }
    }
  }

  get registrationCount() {
    this.#pruneRegistrations();
    return this.#registrations.size;
  }

  startRegistration({ defaultOrcaBot = '', domain = 'feishu', useHomeChat = true } = {}) {
    if (this.#closed) throw new Error('Controller is shut down');
    this.#pruneRegistrations();
    const id = `reg_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const normalizedDomain = normalizeDomain(domain);
    const manager = new RegistrationManager({
      diagnostics: this.#diagnostics,
      registerApp: this.#registerApp,
      onCredentials: async (result) => {
        const finalDomain = resolveTenantBrandDomain(result?.user_info, normalizedDomain);
        await this.#acceptRegisteredCredentials({
          clientId: result.client_id,
          clientSecret: result.client_secret,
          userInfo: result.user_info,
          domain: finalDomain,
          defaultOrcaBot,
          useHomeChat,
        });
      },
    });

    const record = {
      id,
      manager,
      defaultOrcaBot,
      domain: normalizedDomain,
      createdAt: this.#now(),
      finishedAt: null,
    };
    this.#registrations.set(id, record);
    this.#latestRegistrationId = id;
    this.#pruneRegistrations();

    const status = manager.start({
      source: 'orca-feishu-im',
      createOnly: true,
      domain: normalizedDomain === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn',
      appPreset: {
        name: '{user} 的 Orca Bot 飞书助手',
        desc: '连接飞书与本地 Orca Bot，支持流式卡片进度、斜杠命令与 Needs you 确认同步。',
      },
      addons: {
        preset: false,
        scopes: { tenant: [...REQUIRED_TENANT_SCOPES] },
        events: { items: { tenant: ['im.message.receive_v1'] } },
        callbacks: { items: ['card.action.trigger'] },
      },
    });

    this.recordDiagnostic({ level: 'info', message: `Started Feishu QR onboarding (${normalizedDomain})` });
    return { id, defaultOrcaBot, domain: normalizedDomain, ...status };
  }

  getRegistrationStatus(registrationId) {
    this.#pruneRegistrations();
    const id = registrationId || this.#latestRegistrationId;
    if (!id) return null;
    const record = this.#registrations.get(id);
    if (!record) return null;
    return {
      id: record.id,
      defaultOrcaBot: record.defaultOrcaBot,
      domain: record.domain,
      ...record.manager.status(),
    };
  }

  cancelRegistration(registrationId) {
    this.#pruneRegistrations();
    const id = registrationId || this.#latestRegistrationId;
    if (!id) return null;
    const record = this.#registrations.get(id);
    if (!record) return null;
    const status = record.manager.cancel();
    record.finishedAt = this.#now();
    this.recordDiagnostic({ level: 'info', message: 'Cancelled Feishu QR onboarding' });
    return { id: record.id, ...status };
  }

  async #acceptRegisteredCredentials({
    clientId,
    clientSecret,
    userInfo,
    domain,
    defaultOrcaBot,
    useHomeChat,
  }) {
    const protection = await this.#credentials.protection();
    if (protection === 'unavailable') {
      throw new Error('OS Keychain / secrets storage is unavailable; cannot store Feishu App Secret safely.');
    }

    let verified = { name: null, openId: null, activated: null };
    try {
      verified = await this.#verifyApp({ appId: clientId, appSecret: clientSecret, domain });
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] verifyFeishuApp warning after QR: ${error?.message}`);
    }

    // QR-scanner auto-allowlist!
    const scannerOpenId = typeof userInfo?.open_id === 'string' && userInfo.open_id.trim()
      ? userInfo.open_id.trim()
      : null;
    const ownerOpenIds = scannerOpenId ? [scannerOpenId] : ['*'];

    // Deduplicate by (appId, domain): update existing bot rather than spawning a duplicate WS client
    const existingBots = await this.#configStore.list();
    const existingBot = existingBots.find((b) => b.appId === clientId && b.domain === domain);
    const botId = existingBot?.id ?? `bot_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const secretRef = existingBot?.secretRef ?? secretKeyFor(botId);
    await this.#credentials.set(secretRef, clientSecret);

    const defaults = this.#defaultSettingsProvider() ?? {};
    const config = {
      ...(existingBot ?? {}),
      id: botId,
      appId: clientId,
      secretRef,
      domain,
      botName: verified.name || existingBot?.botName || `Feishu Bot (${clientId.slice(-4)})`,
      botOpenId: verified.openId ?? existingBot?.botOpenId ?? null,
      ownerOpenIds: existingBot?.ownerOpenIds?.length && !scannerOpenId ? existingBot.ownerOpenIds : ownerOpenIds,
      defaultOrcaBot: defaultOrcaBot || existingBot?.defaultOrcaBot || defaults.defaultOrcaBot || '',
      useHomeChat: useHomeChat !== false,
      groupResponseMode: existingBot?.groupResponseMode ?? normalizeFeishuGroupResponseMode(defaults.groupResponseMode),
      groupReplyInThread: normalizeFeishuGroupReplyInThread(existingBot?.groupReplyInThread ?? defaults.groupReplyInThread),
      presentationMode: existingBot?.presentationMode ?? normalizeFeishuStepPushMode(defaults.presentationMode || DEFAULT_FEISHU_STEP_PUSH_MODE),
      stepCardPanels: existingBot?.stepCardPanels ?? DEFAULT_FEISHU_STEP_CARD_PANELS,
      needsYouSync: existingBot?.needsYouSync ?? (defaults.needsYouSync !== false),
      autoPushAsyncReplies: existingBot?.autoPushAsyncReplies !== false,
      customOverrides: Array.isArray(existingBot?.customOverrides) ? existingBot.customOverrides : [],
      enabled: true,
      createdAt: existingBot?.createdAt ?? new Date().toISOString(),
    };

    await this.#configStore.upsert(config);
    this.recordDiagnostic({
      level: 'info',
      botId,
      message: `${existingBot ? 'Updated existing' : 'QR onboarding succeeded for'} ${config.botName} (${domain}, allowlist: ${scannerOpenId ? 'scanner auto-added' : '*'})`,
    });

    await this.startBot(botId);
    this.#emitChange();
  }

  // ── Manual Credentials Onboarding ──────────────────────────────────────

  async addManualBot({
    appId,
    appSecret,
    domain = 'feishu',
    ownerOpenIds = ['*'],
    defaultOrcaBot = '',
    useHomeChat = true,
    groupResponseMode,
    groupReplyInThread,
    presentationMode,
    needsYouSync,
    autoPushAsyncReplies = true,
    allowedOutboundDirs,
    skipVerify = false,
  }) {
    const cleanAppId = String(appId ?? '').trim();
    const cleanAppSecret = String(appSecret ?? '').trim();
    if (!cleanAppId || !cleanAppSecret) {
      throw new Error('App ID 和 App Secret 均不能为空。');
    }

    const protection = await this.#credentials.protection();
    if (protection === 'unavailable') {
      throw new Error('当前环境缺少系统钥匙串支持（secrets.protection = unavailable），无法安全保存 App Secret。');
    }

    const normalizedDomain = normalizeDomain(domain);
    let verified = { name: null, openId: null, activated: null };
    if (!skipVerify) {
      verified = await atConnectionStage(
        'credential.verify',
        () => this.#verifyApp({ appId: cleanAppId, appSecret: cleanAppSecret, domain: normalizedDomain }),
      );
    }

    // Deduplicate by (appId, domain): update existing bot rather than creating a competing duplicate
    const existingBots = await this.#configStore.list();
    const existingBot = existingBots.find((b) => b.appId === cleanAppId && b.domain === normalizedDomain);
    const botId = existingBot?.id ?? `bot_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const secretRef = existingBot?.secretRef ?? secretKeyFor(botId);
    await this.#credentials.set(secretRef, cleanAppSecret);

    const defaults = this.#defaultSettingsProvider() ?? {};
    const customOverrides = new Set(Array.isArray(existingBot?.customOverrides) ? existingBot.customOverrides : []);
    if (groupResponseMode !== undefined) customOverrides.add('groupResponseMode');
    if (groupReplyInThread !== undefined) customOverrides.add('groupReplyInThread');
    if (presentationMode !== undefined) customOverrides.add('presentationMode');
    if (needsYouSync !== undefined) customOverrides.add('needsYouSync');

    const config = {
      ...(existingBot ?? {}),
      id: botId,
      appId: cleanAppId,
      secretRef,
      domain: normalizedDomain,
      botName: verified.name || existingBot?.botName || `Feishu Bot (${cleanAppId.slice(-4)})`,
      botOpenId: verified.openId ?? existingBot?.botOpenId ?? null,
      ownerOpenIds: normalizeOwnerOpenIds(ownerOpenIds),
      defaultOrcaBot: String(defaultOrcaBot || defaults.defaultOrcaBot || '').trim(),
      useHomeChat: useHomeChat !== false,
      groupResponseMode: normalizeFeishuGroupResponseMode(groupResponseMode ?? existingBot?.groupResponseMode ?? defaults.groupResponseMode),
      groupReplyInThread: normalizeFeishuGroupReplyInThread(groupReplyInThread ?? existingBot?.groupReplyInThread ?? defaults.groupReplyInThread),
      presentationMode: normalizeFeishuStepPushMode(presentationMode ?? existingBot?.presentationMode ?? defaults.presentationMode),
      stepCardPanels: existingBot?.stepCardPanels ?? DEFAULT_FEISHU_STEP_CARD_PANELS,
      needsYouSync: needsYouSync !== undefined ? Boolean(needsYouSync) : (existingBot?.needsYouSync ?? defaults.needsYouSync !== false),
      autoPushAsyncReplies: autoPushAsyncReplies !== false,
      ...(Array.isArray(allowedOutboundDirs)
        ? { allowedOutboundDirs: allowedOutboundDirs.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim()) }
        : {}),
      customOverrides: [...customOverrides],
      enabled: true,
      createdAt: existingBot?.createdAt ?? new Date().toISOString(),
    };

    await this.#configStore.upsert(config);
    this.recordDiagnostic({
      level: 'info',
      botId,
      message: `${existingBot ? 'Updated existing' : 'Added'} manual Feishu bot ${config.botName}`,
    });

    try {
      await this.startBot(botId);
    } catch {
      // Error is captured in #botErrors for UI display
    }
    this.#emitChange();
    return config;
  }

  // ── Bot Lifecycle & Config Updates ─────────────────────────────────────

  async startBot(botId) {
    // Cancel any pending retry timer and invalidate queued stale auto-reconnects immediately
    this.#cancelReconnect(botId, { bumpGeneration: true, resetAttempt: true });
    return this.#withBotLock(botId, () => this.#startBotUnlocked(botId, { isAutoReconnect: false }));
  }

  async #startBotUnlocked(botId, { expectedGeneration = null, isAutoReconnect = false } = {}) {
    if (this.#closed) return null;
    const rState = this.#getReconnectState(botId);
    if (isAutoReconnect) {
      if (rState.generation !== expectedGeneration) return null;
    } else {
      this.#clearRetryTimer(rState);
      this.#clearStableTimer(rState);
      rState.generation += 1;
      rState.attempt = 0;
      rState.lastErrorKey = null;
    }
    const generation = rState.generation;

    const config = await this.#configStore.get(botId);
    if (!config) {
      this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
      throw new Error(`Bot not found: ${botId}`);
    }

    let configChanged = false;
    if (config.enabled === false) {
      if (isAutoReconnect) {
        this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
        return null;
      }
      config.enabled = true;
      configChanged = true;
    }

    const existing = this.#runtimes.get(botId);
    if (existing) {
      await existing.stop().catch(() => {});
      if (this.#runtimes.get(botId) === existing) {
        this.#runtimes.delete(botId);
      }
    }

    const appSecret = await this.#credentials.get(config.secretRef);
    if (!appSecret) {
      if (configChanged) await this.#configStore.upsert(config);
      const err = { code: 'missing_credentials', message: '找不到保存在系统钥匙串中的 App Secret，请重新配置或扫码接入。' };
      this.#botErrors.set(botId, err);
      this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
      this.#emitChange();
      throw Object.assign(new Error(err.message), { code: 'missing_credentials' });
    }

    // Automatically populate botOpenId if missing so group @mention matching & self-message filtering stay accurate
    if (!config.botOpenId) {
      try {
        const verified = await this.#verifyApp({
          appId: config.appId,
          appSecret,
          domain: config.domain,
        });
        if (verified?.openId) {
          config.botOpenId = verified.openId;
          configChanged = true;
        }
        if (verified?.name && (!config.botName || config.botName.startsWith('Feishu Bot ('))) {
          config.botName = verified.name;
          configChanged = true;
        }
      } catch (error) {
        this.#logger?.warn?.(`[orca-feishu-im] unable to auto-populate botOpenId for ${botId}: ${error?.message}`);
      }
    }
    if (configChanged) {
      await this.#configStore.upsert(config);
    }

    if (this.#closed || rState.generation !== generation) return null;

    const defaults = this.#defaultSettingsProvider() ?? {};
    const effectiveBot = this.#effectiveDefaultOrcaBot(config);
    await this.reconcileStaleBindings(botId, effectiveBot, { includeManual: false });

    if (this.#closed || rState.generation !== generation) return null;

    const sessionStore = this.#sessionStoreFactory(botId);
    let runtime = null;
    runtime = this.#createRuntime({
      config,
      appSecret,
      sessionStore,
      globalDefaultOrcaBot: typeof defaults.defaultOrcaBot === 'string' ? defaults.defaultOrcaBot.trim() : '',
      cardRefreshIntervalMs: defaults.cardRefreshIntervalMs,
      onStatusChange: (status) => {
        if (this.#runtimes.get(botId) !== runtime || rState.generation !== generation) return;
        if (status?.ready && status?.feishuLongConnectionState === 'connected') {
          this.#armStableReset(botId, generation);
        } else if (status && !status.ready) {
          this.#clearStableTimer(rState);
        }
        this.#emitChange();
      },
      onDiagnostic: (entry) => this.recordDiagnostic(entry),
      onFatalError: (err) => {
        void this.#handleRuntimeFatalError(botId, runtime, generation, err).catch((handlerError) => {
          this.#logger?.error?.(`[orca-feishu-im] unhandled fatal error callback for ${botId}:`, handlerError);
        });
      },
      onPresentationModeChange: async (presentationMode) => {
        await this.updateBotConfig(botId, { presentationMode });
      },
      repair: {
        startFromChat: async ({ chatId, operatorOpenId, replyTo, args }) => (
          this.handleChatRepairCommand(botId, { chatId, operatorOpenId, replyTo, args })
        ),
      },
    });
    this.#runtimes.set(botId, runtime);

    try {
      await runtime.start();
      if (this.#closed || rState.generation !== generation) {
        await runtime.stop().catch(() => {});
        if (this.#runtimes.get(botId) === runtime) {
          this.#runtimes.delete(botId);
        }
        return null;
      }
      this.#botErrors.delete(botId);
      this.#clearRetryTimer(rState);
      if (rState.attempt > 0) {
        this.#armStableReset(botId, generation);
      } else {
        rState.lastErrorKey = null;
      }
      this.recordDiagnostic({
        level: 'info',
        botId,
        message: `Connected Feishu bot ${config.botName}${isAutoReconnect ? ' (auto-reconnected)' : ''}`,
      });
      this.#emitChange();
      return runtime.status;
    } catch (error) {
      if (this.#runtimes.get(botId) === runtime) {
        await runtime.stop({ preserveError: true }).catch(() => {});
        if (this.#runtimes.get(botId) === runtime) {
          this.#runtimes.delete(botId);
        }
      }
      if (this.#closed || rState.generation !== generation) {
        throw error;
      }
      const report = this.#diagnostics.report(error, { operation: 'connection.start', botId });
      this.#botErrors.set(botId, report.publicError);
      const classification = classifyConnectionError(error);
      if (classification.retryable && config.enabled !== false) {
        this.#scheduleReconnect(botId, generation, report.publicError, classification);
      } else {
        this.#recordDedupedErrorDiagnostic(botId, rState, report.publicError);
        this.#cancelReconnect(botId, { bumpGeneration: false, resetAttempt: true });
        this.#emitChange();
      }
      throw error;
    }
  }

  async stopBot(botId) {
    // Cancel pending reconnect timer and invalidate stale epochs immediately
    this.#cancelReconnect(botId, { bumpGeneration: true, resetAttempt: true });
    return this.#withBotLock(botId, async () => {
      this.#cancelReconnect(botId, { bumpGeneration: true, resetAttempt: true });
      const config = await this.#configStore.get(botId);
      if (config) {
        config.enabled = false;
        await this.#configStore.upsert(config);
      }
      const runtime = this.#runtimes.get(botId);
      if (runtime) {
        await runtime.stop();
        this.#runtimes.delete(botId);
      }
      this.#botErrors.delete(botId);
      this.recordDiagnostic({ level: 'info', botId, message: 'Stopped Feishu bot' });
      this.#emitChange();
    });
  }

  async reconnectBot(botId) {
    return this.startBot(botId);
  }

  async reconnectAll() {
    const bots = await this.#configStore.list();
    const results = [];
    for (const bot of bots) {
      if (bot.enabled === false) continue;
      try {
        await this.startBot(bot.id);
        results.push({ id: bot.id, ok: true });
      } catch (error) {
        results.push({ id: bot.id, ok: false, error: error?.message || 'failed' });
      }
    }
    return results;
  }

  async updateBotConfig(botId, patch = {}) {
    const config = await this.#configStore.get(botId);
    if (!config) throw new Error(`Bot not found: ${botId}`);

    const customOverrides = new Set(Array.isArray(config.customOverrides) ? config.customOverrides : []);
    if (patch.groupResponseMode !== undefined) customOverrides.add('groupResponseMode');
    if (patch.groupReplyInThread !== undefined) customOverrides.add('groupReplyInThread');
    if (patch.presentationMode !== undefined) customOverrides.add('presentationMode');
    if (typeof patch.needsYouSync === 'boolean') customOverrides.add('needsYouSync');

    const updated = {
      ...config,
      ...(patch.botName !== undefined ? { botName: String(patch.botName).trim() || config.botName } : {}),
      ...(patch.defaultOrcaBot !== undefined ? { defaultOrcaBot: String(patch.defaultOrcaBot).trim() } : {}),
      ...(typeof patch.useHomeChat === 'boolean' ? { useHomeChat: patch.useHomeChat } : {}),
      ...(patch.ownerOpenIds !== undefined ? { ownerOpenIds: normalizeOwnerOpenIds(patch.ownerOpenIds) } : {}),
      ...(patch.groupResponseMode !== undefined
        ? { groupResponseMode: normalizeFeishuGroupResponseMode(patch.groupResponseMode) }
        : {}),
      ...(patch.groupReplyInThread !== undefined
        ? { groupReplyInThread: normalizeFeishuGroupReplyInThread(patch.groupReplyInThread) }
        : {}),
      ...(patch.presentationMode !== undefined
        ? { presentationMode: normalizeFeishuStepPushMode(patch.presentationMode) }
        : {}),
      ...(patch.stepCardPanels !== undefined
        ? { stepCardPanels: normalizeFeishuStepCardPanels(patch.stepCardPanels) }
        : {}),
      ...(typeof patch.needsYouSync === 'boolean' ? { needsYouSync: patch.needsYouSync } : {}),
      ...(typeof patch.autoPushAsyncReplies === 'boolean' ? { autoPushAsyncReplies: patch.autoPushAsyncReplies } : {}),
      ...(Array.isArray(patch.allowedOutboundDirs)
        ? { allowedOutboundDirs: patch.allowedOutboundDirs.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim()) }
        : {}),
      customOverrides: [...customOverrides],
    };

    const prevDefaultBot = (config.defaultOrcaBot ?? '').trim();
    const nextDefaultBot = patch.defaultOrcaBot !== undefined
      ? String(patch.defaultOrcaBot).trim()
      : prevDefaultBot;

    await this.#configStore.upsert(updated);
    let resetSessionsCount = 0;
    if (patch.defaultOrcaBot !== undefined && nextDefaultBot !== prevDefaultBot) {
      const effectiveNextBot = this.#effectiveDefaultOrcaBot(updated);
      resetSessionsCount = await this.reconcileStaleBindings(botId, effectiveNextBot, {
        includeManual: true,
        clearWhenEmpty: true,
      });
    }

    const defaults = this.#defaultSettingsProvider() ?? {};
    const runtime = this.#runtimes.get(botId);
    runtime?.updateConfig({
      ...updated,
      globalDefaultOrcaBot: typeof defaults.defaultOrcaBot === 'string' ? defaults.defaultOrcaBot.trim() : '',
    });
    this.recordDiagnostic({
      level: 'info',
      botId,
      message: `Updated config for ${updated.botName}${nextDefaultBot !== prevDefaultBot ? ` (Orca Bot -> ${nextDefaultBot || 'auto'}, reset ${resetSessionsCount} session(s))` : ''}`,
    });
    this.#emitChange();
    return { ...updated, resetSessionsCount };
  }

  async applyGlobalSettings(settings = {}) {
    const globalBot = typeof settings.defaultOrcaBot === 'string' ? settings.defaultOrcaBot.trim() : '';
    const bots = await this.#configStore.list();
    for (const config of bots) {
      const overrides = new Set(Array.isArray(config.customOverrides) ? config.customOverrides : []);
      const runtimePatch = {};
      const persistedPatch = {};

      if (settings.cardRefreshIntervalMs !== undefined) {
        runtimePatch.cardRefreshIntervalMs = settings.cardRefreshIntervalMs;
      }
      if (settings.defaultOrcaBot !== undefined) {
        runtimePatch.globalDefaultOrcaBot = globalBot;
      }
      if (settings.presentationMode !== undefined && !overrides.has('presentationMode')) {
        const mode = normalizeFeishuStepPushMode(settings.presentationMode);
        if (config.presentationMode !== mode) {
          persistedPatch.presentationMode = mode;
        }
        runtimePatch.presentationMode = mode;
      }
      if (settings.groupResponseMode !== undefined && !overrides.has('groupResponseMode')) {
        const groupMode = normalizeFeishuGroupResponseMode(settings.groupResponseMode);
        if (config.groupResponseMode !== groupMode) {
          persistedPatch.groupResponseMode = groupMode;
        }
        runtimePatch.groupResponseMode = groupMode;
      }
      if (settings.groupReplyInThread !== undefined && !overrides.has('groupReplyInThread')) {
        const threadMode = normalizeFeishuGroupReplyInThread(settings.groupReplyInThread);
        if (config.groupReplyInThread !== threadMode) {
          persistedPatch.groupReplyInThread = threadMode;
        }
        runtimePatch.groupReplyInThread = threadMode;
      }
      if (typeof settings.needsYouSync === 'boolean' && !overrides.has('needsYouSync')) {
        if (config.needsYouSync !== settings.needsYouSync) {
          persistedPatch.needsYouSync = settings.needsYouSync;
        }
        runtimePatch.needsYouSync = settings.needsYouSync;
      }

      if (Object.keys(persistedPatch).length > 0) {
        await this.#configStore.upsert({ ...config, ...persistedPatch });
      }
      const runtime = this.#runtimes.get(config.id);
      if (runtime && Object.keys(runtimePatch).length > 0) {
        runtime.updateConfig(runtimePatch);
      }
      if (settings.defaultOrcaBot !== undefined && !(config.defaultOrcaBot ?? '').trim() && globalBot) {
        await this.reconcileStaleBindings(config.id, globalBot, { includeManual: false });
      }
    }
    this.#emitChange();
  }

  async removeBot(botId) {
    this.#cancelReconnect(botId, { bumpGeneration: true, resetAttempt: true });
    return this.#withBotLock(botId, async () => {
      this.#cancelReconnect(botId, { bumpGeneration: true, resetAttempt: true });
      const config = await this.#configStore.get(botId);
      const runtime = this.#runtimes.get(botId);
      if (runtime) {
        await runtime.stop().catch(() => {});
        this.#runtimes.delete(botId);
      }
      this.#appUpdates.get(botId)?.manager?.cancel?.();
      this.#appUpdates.delete(botId);
      this.#botErrors.delete(botId);
      this.#reconnectStates.delete(botId);

      if (config?.secretRef) {
        await this.#credentials.delete(config.secretRef).catch(() => {});
      }
      const sessionStore = this.#sessionStoreFactory(botId);
      await sessionStore.clearAll?.().catch(() => {});
      await this.#configStore.remove(botId);
      this.recordDiagnostic({ level: 'info', botId, message: `Removed Feishu bot ${config?.botName || botId}` });
      this.#emitChange();
    });
  }

  async testBotConnection(botId, text = '✅ Orca Bot 飞书连接器测试消息：长连接正常。') {
    const runtime = this.#runtimes.get(botId);
    if (!runtime) throw new Error('机器人尚未启动，请先连接后再测试。');
    const result = await runtime.sendConnectionTest(text);
    this.recordDiagnostic({ level: 'info', botId, message: `Connection test message sent (${result.target})` });
    return result;
  }

  // ── Active Outbound RPCs (`message.send` / `message.sendFile` / `message.sendImage`) ──

  async #resolveConnectedRuntimeForOutbound(botId, { chatId, openId, replyToMessageId } = {}) {
    const cleanBotId = typeof botId === 'string' ? botId.trim() : '';
    if (!cleanBotId) {
      throw Object.assign(new Error('botId 不能为空'), { code: 'invalid_params' });
    }
    const cleanChatId = typeof chatId === 'string' && chatId.trim() ? chatId.trim() : null;
    const cleanOpenId = typeof openId === 'string' && openId.trim() ? openId.trim() : null;
    const cleanReplyTo = typeof replyToMessageId === 'string' && replyToMessageId.trim() ? replyToMessageId.trim() : null;
    if (!cleanChatId && !cleanOpenId && !cleanReplyTo) {
      throw Object.assign(new Error('必须提供 chatId、openId 或 replyToMessageId'), { code: 'invalid_params' });
    }

    const config = await this.#configStore.get(cleanBotId);
    if (!config) {
      throw Object.assign(new Error(`找不到指定的飞书机器人：${cleanBotId}`), { code: 'bot_not_found' });
    }
    const runtime = this.#runtimes.get(cleanBotId);
    if (!runtime || !runtime.status?.ready) {
      throw Object.assign(new Error(`飞书机器人 ${config.botName || cleanBotId} 尚未连接`), { code: 'bot_not_connected' });
    }
    return { runtime, config, target: { chatId: cleanChatId, openId: cleanOpenId } };
  }

  async sendMessage({
    botId,
    chatId,
    openId,
    text,
    format = 'markdown',
    title = null,
    replyToMessageId = null,
    threadId = null,
    replyInThread = false,
  } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw Object.assign(new Error('消息文本 text 不能为空'), { code: 'invalid_params' });
    }
    const normalizedFormat = String(format ?? 'markdown').trim().toLowerCase();
    if (!['text', 'markdown', 'card'].includes(normalizedFormat)) {
      throw Object.assign(new Error(`不支持的 format：${format}（仅支持 text | markdown | card）`), { code: 'invalid_params' });
    }
    const { runtime, target } = await this.#resolveConnectedRuntimeForOutbound(botId, { chatId, openId, replyToMessageId });
    return runtime.sendDirectMessage(target, {
      text,
      format: normalizedFormat,
      title,
      replyToMessageId,
      threadId,
      replyInThread: Boolean(replyInThread),
    });
  }

  async sendFile({
    botId,
    chatId,
    openId,
    filePath,
    fileName = null,
    fileType = null,
    durationMs = null,
    replyToMessageId = null,
    threadId = null,
    replyInThread = false,
  } = {}) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw Object.assign(new Error('filePath 不能为空'), { code: 'invalid_params' });
    }
    const { runtime, config, target } = await this.#resolveConnectedRuntimeForOutbound(botId, { chatId, openId, replyToMessageId });
    return runtime.sendDirectFile(target, {
      filePath,
      fileName,
      fileType,
      durationMs,
      replyToMessageId,
      threadId,
      replyInThread: Boolean(replyInThread),
      allowedOutboundDirs: config.allowedOutboundDirs,
    });
  }

  async sendImage({
    botId,
    chatId,
    openId,
    imagePath,
    replyToMessageId = null,
    threadId = null,
    replyInThread = false,
  } = {}) {
    if (typeof imagePath !== 'string' || !imagePath.trim()) {
      throw Object.assign(new Error('imagePath 不能为空'), { code: 'invalid_params' });
    }
    const { runtime, config, target } = await this.#resolveConnectedRuntimeForOutbound(botId, { chatId, openId, replyToMessageId });
    return runtime.sendDirectImage(target, {
      imagePath,
      replyToMessageId,
      threadId,
      replyInThread: Boolean(replyInThread),
      allowedOutboundDirs: config.allowedOutboundDirs,
    });
  }

  // ── Repair & Group Permission Upgrade QR Flows ─────────────────────────

  async #verifyAppUpdateCredentials(config, result) {
    const returnedClientId = typeof result?.client_id === 'string' ? result.client_id.trim() : '';
    if (!returnedClientId || returnedClientId !== config.appId) {
      throw new Error(
        `授权返回的应用 App ID (${returnedClientId || 'unknown'}) 与当前机器人 (${config.appId}) 不匹配，已拒绝覆盖密钥。`,
      );
    }
    const brand = typeof result?.user_info?.tenant_brand === 'string'
      ? result.user_info.tenant_brand.trim().toLowerCase()
      : '';
    if (brand && brand !== config.domain) {
      throw new Error(
        `授权返回的平台区域 (${brand}) 与当前机器人 (${config.domain}) 不匹配，已拒绝覆盖密钥。`,
      );
    }
    if (!result?.client_secret) {
      throw new Error('授权未返回有效的 App Secret，已拒绝更新。');
    }
    const verified = await this.#verifyApp({
      appId: config.appId,
      appSecret: result.client_secret,
      domain: config.domain,
    });
    if (config.botOpenId && verified?.openId && verified.openId !== config.botOpenId) {
      throw new Error(
        `授权返回的机器人 Open ID (${verified.openId}) 与当前机器人 (${config.botOpenId}) 不匹配，已拒绝覆盖密钥。`,
      );
    }
    return verified;
  }

  async #runPostRepairProbe(botId, { chatId, operatorOpenId } = {}) {
    const runtime = this.#runtimes.get(botId);
    if (!runtime || typeof runtime.beginCardActionProbe !== 'function' || !operatorOpenId) return null;
    try {
      const probeResult = await runtime.beginCardActionProbe({ expectedOperatorOpenId: operatorOpenId });
      this.recordDiagnostic({ level: 'info', botId, message: `Card action callback probe verified (${probeResult.messageId})` });
      if (chatId) {
        await runtime.sendDirectText?.(chatId, '✅ 卡片按钮回调验证通过！权限与回调修复已完成。').catch(() => {});
      }
      this.#emitChange();
      return probeResult;
    } catch (error) {
      this.recordDiagnostic({ level: 'warn', botId, message: `Card action callback probe failed: ${error?.message || error}` });
      if (chatId) {
        await runtime.sendDirectText?.(
          chatId,
          `⚠️ 权限更新已保存并重连，但未在规定时间内收到测试卡片按钮回调（${error?.message || '超时'}）。你可以稍后发送 \`/repair verify\` 再次验证。`,
        ).catch(() => {});
      }
      this.#emitChange();
      return null;
    }
  }

  async startCallbackRepair(botId, { chatContext = null } = {}) {
    const config = await this.#configStore.get(botId);
    if (!config) throw new Error(`Bot not found: ${botId}`);
    this.#appUpdates.get(botId)?.manager?.cancel?.();

    const manager = new CallbackRepairManager({
      registerApp: this.#registerApp,
      appId: config.appId,
      domain: config.domain,
      diagnostics: this.#diagnostics,
      onCredentials: async (result) => {
        const verified = await this.#verifyAppUpdateCredentials(config, result);
        await this.#credentials.set(config.secretRef, result.client_secret);
        if (!config.botOpenId && verified?.openId) {
          await this.#configStore.upsert({ ...config, botOpenId: verified.openId });
        }
        await this.reconnectBot(botId);
        if (chatContext?.operatorOpenId) {
          void this.#runPostRepairProbe(botId, chatContext);
        }
      },
    });
    this.#appUpdates.set(botId, { kind: 'repair', manager, chatContext });
    const status = manager.start();
    this.recordDiagnostic({ level: 'info', botId, message: 'Started Feishu callback & scope repair QR' });
    this.#emitChange();
    return status;
  }

  async handleChatRepairCommand(botId, { chatId, operatorOpenId, replyTo, args = '' } = {}) {
    const runtime = this.#runtimes.get(botId);
    const sendText = async (text) => {
      if (runtime?.sendDirectText) {
        await runtime.sendDirectText(chatId, text, { replyTo });
      }
    };

    const sub = String(args ?? '').trim().toLowerCase();
    if (sub && !['qr', 'status', 'cancel', 'verify'].includes(sub)) {
      await sendText('用法：`/repair`、`/repair qr`、`/repair status`、`/repair cancel` 或 `/repair verify`');
      return;
    }

    if (sub === 'verify') {
      if (!operatorOpenId) {
        await sendText('无法识别你的 Open ID，无法发起按钮回调验证。');
        return;
      }
      await sendText('🧪 正在向你发送一张验证卡片，请点击卡片上的「完成验证」按钮以确认 `card.action.trigger` 回调正常…');
      await this.#runPostRepairProbe(botId, { chatId, operatorOpenId });
      return;
    }

    if (sub === 'cancel') {
      const existing = this.#appUpdates.get(botId);
      if (!existing || existing.kind !== 'repair') {
        await sendText('当前没有进行中的权限修复任务。');
        return;
      }
      this.cancelAppUpdate(botId);
      await sendText('已取消当前的权限与回调修复任务。');
      return;
    }

    if (sub === 'status') {
      const existing = this.#appUpdates.get(botId);
      if (!existing || existing.kind !== 'repair') {
        await sendText('当前没有进行中的修复任务。发送 `/repair` 启动新的授权链接，或发送 `/repair verify` 验证卡片按钮回调。');
        return;
      }
      const st = existing.manager.status();
      const rem = Number.isFinite(st.remainingSeconds) ? `（剩余 ${st.remainingSeconds}s）` : '';
      const errText = st.error?.message ? `\n错误：${st.error.message}` : '';
      await sendText(`当前修复任务状态：\`${st.state}\`${rem}${errText}\n可使用 \`/repair qr\` 获取二维码、\`/repair cancel\` 取消或 \`/repair verify\` 验证回调。`);
      return;
    }

    if (sub === 'qr') {
      const existing = this.#appUpdates.get(botId);
      const st = existing?.kind === 'repair' ? existing.manager.status() : null;
      if (!st?.qrCodeUrl || !REPAIR_ACTIVE_STATES.has(st.state)) {
        await sendText('当前没有等待扫码的修复链接，请先发送 `/repair` 生成新的授权链接。');
        return;
      }
      if (this.#renderQrPng && runtime?.sendDirectImage) {
        try {
          const png = await this.#renderQrPng(st.qrCodeUrl);
          await runtime.sendDirectImage(chatId, png, { replyTo });
          await sendText(`请使用飞书扫码完成权限与回调修复（剩余 ${st.remainingSeconds ?? '?'}s）。`);
          return;
        } catch {
          // fallback to link
        }
      }
      await sendText(`请打开以下飞书授权链接完成权限与回调修复：\n${st.qrCodeUrl}`);
      return;
    }

    // Default: start a fresh callback repair flow and wait briefly for QR/auth URL
    try {
      await this.startCallbackRepair(botId, {
        chatContext: { chatId, operatorOpenId },
      });
    } catch (error) {
      await sendText(`⚠️ 无法启动权限修复：${error?.message || '未知错误'}`);
      return;
    }

    const entry = this.#appUpdates.get(botId);
    const deadline = Date.now() + 8_000;
    let status = entry?.manager?.status?.() ?? null;
    while (status && !status.qrCodeUrl && REPAIR_ACTIVE_STATES.has(status.state) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      status = entry?.manager?.status?.() ?? null;
    }

    if (!status || !status.qrCodeUrl) {
      const errMsg = status?.error?.message || '未能及时获取飞书授权链接';
      await sendText(`⚠️ 修复初始化失败：${errMsg}。现有机器人连接不受影响，请稍后重试 \`/repair\`。`);
      return;
    }

    let qrSent = false;
    if (this.#renderQrPng && runtime?.sendDirectImage) {
      try {
        const png = await this.#renderQrPng(status.qrCodeUrl);
        await runtime.sendDirectImage(chatId, png, { replyTo });
        qrSent = true;
      } catch {
        // Fallback to URL text if im:resource isn't granted yet (common before repair!)
      }
    }

    const expiryNote = Number.isFinite(status.remainingSeconds) ? `（约 ${status.remainingSeconds}s 内有效）` : '';
    const lines = [
      `🔧 已生成飞书权限与卡片回调修复授权链接${expiryNote}：`,
      status.qrCodeUrl,
      qrSent ? '（也可直接扫描上方二维码）' : '（如缺少上传图片权限，可直接点击上方链接授权，或发送 `/repair qr` 重试生成二维码）',
      '授权并发布应用版本后，机器人将自动重连并向你发送一张验证卡片以确认回调生效。',
      '可用命令：`/repair status` 查看进度 · `/repair cancel` 取消 · `/repair verify` 手动验证按钮回调。',
    ];
    await sendText(lines.join('\n\n'));
  }

  async startGroupPermissionUpgrade(botId) {
    const config = await this.#configStore.get(botId);
    if (!config) throw new Error(`Bot not found: ${botId}`);
    this.#appUpdates.get(botId)?.manager?.cancel?.();

    const manager = new GroupMessagePermissionManager({
      registerApp: this.#registerApp,
      appId: config.appId,
      domain: config.domain,
      diagnostics: this.#diagnostics,
      onCredentials: async (result) => {
        const verified = await this.#verifyAppUpdateCredentials(config, result);
        await this.#credentials.set(config.secretRef, result.client_secret);
        if (!config.botOpenId && verified?.openId) {
          await this.#configStore.upsert({ ...config, botOpenId: verified.openId });
        }
        await this.updateBotConfig(botId, { groupResponseMode: 'all' });
        await this.reconnectBot(botId);
      },
    });
    this.#appUpdates.set(botId, { kind: 'group_permission', manager });
    const status = manager.start();
    this.recordDiagnostic({ level: 'info', botId, message: 'Started Feishu group message permission QR' });
    this.#emitChange();
    return status;
  }

  cancelAppUpdate(botId) {
    const entry = this.#appUpdates.get(botId);
    if (!entry) return null;
    const status = entry.manager.cancel();
    this.#appUpdates.delete(botId);
    this.#emitChange();
    return status;
  }

  // ── Session Management ─────────────────────────────────────────────────

  async listSessions(botId) {
    const bots = botId ? [await this.#configStore.get(botId)].filter(Boolean) : await this.#configStore.list();
    const out = [];
    for (const bot of bots) {
      const store = this.#sessionStoreFactory(bot.id);
      const entries = await store.listBindings();
      for (const entry of entries) {
        out.push({
          botId: bot.id,
          feishuBotName: bot.botName,
          ...entry,
        });
      }
    }
    return out;
  }

  async resetSession(botId, convKey) {
    const store = this.#sessionStoreFactory(botId);
    if (convKey) {
      await store.deleteBinding(convKey);
    } else {
      await store.clearAll();
    }
    this.recordDiagnostic({ level: 'info', botId, message: `Reset Feishu session binding (${convKey || 'all'})` });
    this.#emitChange();
  }
}

export default MultiBotOrcaFeishuController;
