/**
 * Persistent Feishu WebSocket runtime adapted from xmanrui/dsh-im (MIT) for Orca Bots.
 * Owns one @larksuiteoapi/node-sdk Client + patched WSClient + EventDispatcher + OrcaFeishuBridge.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { atConnectionStage, createConnectionDiagnostics } from '../shared/connection-error.mjs';
import { t } from '../shared/i18n.mjs';
import {
  assertSafeOutboundFilePath,
  isFeishuSupportedImageExt,
  resolveFeishuFileType,
} from '../shared/outbound-path.mjs';
import {
  createLarkSdkLogger,
  registerKnownSecret,
  unregisterKnownSecret,
} from '../shared/redaction.mjs';
import { OrcaFeishuBridge } from './bridge.mjs';
import {
  cardActionProbeCard,
  degradeAllTablesInCardJson,
  degradeExcessMarkdownTables,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_TABLE_LIMIT,
  formatConnectingThinkingText,
  isCardTableLimitError,
  splitMarkdownByJsonBytes,
  splitMarkdownByTableLimit,
} from './feishu-cards.mjs';
import { VerifiedFeishuChannel } from './feishu-channel.mjs';
import {
  FEISHU_GROUP_REPLY_IN_THREAD,
  normalizeFeishuGroupReplyInThread,
  normalizeFeishuGroupResponseMode,
} from './group-response-mode.mjs';
import { formatFeishuCardMarkdown, isEmailAuditError, maskEmailsForFeishu, splitText } from './message-utils.mjs';
import { feishuSlashManifest, normalizeSlashPanelConfig } from './slash-command-panel.mjs';
import { syncSlashCommands } from './slash-command-registry.mjs';
import { normalizeFeishuStepCardPanels, normalizeFeishuStepPushMode } from './step-push-mode.mjs';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MULTIPART_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_INBOUND_DEBOUNCE_MS = 500;
const REUSABLE_WS_STATES = new Set(['connected', 'connecting', 'reconnecting']);

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function extractEventAppId(event) {
  return nonEmpty(event?.app_id) ?? nonEmpty(event?.header?.app_id);
}

function strictCardOperatorOpenId(event) {
  return nonEmpty(event?.operator?.open_id)
    ?? nonEmpty(event?.operator?.operator_id?.open_id);
}

function websocketState(wsClient, fallback) {
  try {
    const state = wsClient?.getConnectionStatus?.()?.state;
    return typeof state === 'string' && state ? state : fallback;
  } catch {
    return fallback;
  }
}

function httpInstanceWithTimeout(httpInstance, timeoutMs) {
  if (!httpInstance || typeof httpInstance.request !== 'function') return undefined;
  const withTimeout = (options) => {
    const headers = options?.headers ?? {};
    const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
    const url = typeof options?.url === 'string' ? options.url : '';
    const isMultipart = String(contentType).toLowerCase().includes('multipart/form-data')
      || url.includes('/open-apis/im/v1/files')
      || url.includes('/open-apis/im/v1/images');
    const effectiveTimeout = isMultipart ? Math.max(timeoutMs, MULTIPART_UPLOAD_TIMEOUT_MS) : timeoutMs;
    return { ...(options ?? {}), timeout: options?.timeout ?? effectiveTimeout };
  };
  return {
    request: (options) => httpInstance.request(withTimeout(options)),
    get: (url, options) => httpInstance.get(url, withTimeout(options)),
    delete: (url, options) => httpInstance.delete(url, withTimeout(options)),
    head: (url, options) => httpInstance.head(url, withTimeout(options)),
    options: (url, options) => httpInstance.options(url, withTimeout(options)),
    post: (url, data, options) => httpInstance.post(url, data, withTimeout(options)),
    put: (url, data, options) => httpInstance.put(url, data, withTimeout(options)),
    patch: (url, data, options) => httpInstance.patch(url, data, withTimeout(options)),
  };
}

function normalizeDirectTarget(target) {
  if (typeof target === 'string' && target.trim()) {
    return { receiveId: target.trim(), receiveIdType: 'chat_id' };
  }
  if (target && typeof target === 'object') {
    const chatId = nonEmpty(target.chatId);
    const openId = nonEmpty(target.openId);
    if (chatId) return { receiveId: chatId, receiveIdType: 'chat_id' };
    if (openId) return { receiveId: openId, receiveIdType: 'open_id' };
  }
  throw Object.assign(new Error('必须指定有效的 chatId 或 openId 目标'), { code: 'invalid_params' });
}

export function createBridgeStatus({ allowedSenderCount = 1 } = {}) {
  return {
    startedAt: null,
    ready: false,
    feishuLongConnectionState: 'idle',
    harnessReachable: false,
    messagesReceived: 0,
    messagesReplied: 0,
    messagesRejected: 0,
    reactionsAdded: 0,
    reactionsRemoved: 0,
    streamResponses: 0,
    streamUpdates: 0,
    streamFallbacks: 0,
    cardActionsReceived: 0,
    cardActionProbesVerified: 0,
    lastMessageAt: null,
    lastReplyAt: null,
    lastRejectedAt: null,
    lastCardActionAt: null,
    lastError: null,
    error: null,
    allowedSenderCount,
    slashCommandRegistration: 'idle',
    slashCommandsRegistered: 0,
    slashCommandsExisting: 0,
    slashCommandsFailed: 0,
    slashCommandsError: null,
  };
}

export class FeishuRuntime {
  #lark;
  #botId;
  #appId;
  #appSecret;
  #domain;
  #botOpenId;
  #ownerOpenIds;
  #defaultOrcaBot;
  #globalDefaultOrcaBot;
  #useHomeChat;
  #groupResponseMode;
  #groupReplyInThread;
  #presentationMode;
  #stepCardPanels;
  #needsYouSync;
  #autoPushAsyncReplies;
  #allowedOutboundDirs;
  #cardRefreshIntervalMs;
  #harness;
  #state;
  #repair;
  #onPresentationModeChange;
  #replyTimeoutMs;
  #connectTimeoutMs;
  #requestTimeoutMs;
  #inboundDebounceMs;
  #slashCommands;
  #slashPanel;
  #logger;
  #diagnostics;
  #onStatusChange;
  #onDiagnostic;
  #onFatalError;

  #client = null;
  #channel = null;
  #bridge = null;
  #wsClient = null;
  #starting = null;
  #stopping = null;
  #abortController = null;
  #secretRegistered = false;
  #pendingCardActionProbes = new Map();
  #status;

  constructor({
    lark,
    botId,
    appId,
    appSecret,
    domain = 'feishu',
    botOpenId = null,
    ownerOpenIds = ['*'],
    defaultOrcaBot = '',
    globalDefaultOrcaBot = '',
    useHomeChat = true,
    groupResponseMode = 'mention',
    groupReplyInThread = FEISHU_GROUP_REPLY_IN_THREAD.ALWAYS,
    presentationMode = 'streaming_card',
    stepCardPanels,
    needsYouSync = true,
    autoPushAsyncReplies = true,
    allowedOutboundDirs = null,
    cardRefreshIntervalMs = 1_500,
    harness,
    state,
    repair = null,
    onPresentationModeChange = null,
    replyTimeoutMs = 300_000,
    connectTimeoutMs = 15_000,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    inboundDebounceMs = DEFAULT_INBOUND_DEBOUNCE_MS,
    slashCommands = true,
    slashPanel = null,
    logger = console,
    onStatusChange = () => {},
    onDiagnostic = () => {},
    onFatalError = () => {},
  }) {
    if (!lark) throw new Error('FeishuRuntime requires the Feishu SDK');
    if (!appId || !appSecret) throw new Error('FeishuRuntime requires appId and appSecret');
    if (!harness) throw new Error('FeishuRuntime requires an OrcaBotHarnessClient');
    if (!state) throw new Error('FeishuRuntime requires a session state store');

    const normalizedOwners = [...new Set(
      (Array.isArray(ownerOpenIds) ? ownerOpenIds : [ownerOpenIds])
        .map((v) => nonEmpty(v))
        .filter(Boolean),
    )];
    if (normalizedOwners.length === 0) normalizedOwners.push('*');

    this.#lark = lark;
    this.#botId = nonEmpty(botId) ?? 'default';
    this.#appId = appId;
    this.#appSecret = appSecret;
    this.#domain = domain === 'lark' ? 'lark' : 'feishu';
    this.#botOpenId = nonEmpty(botOpenId);
    this.#ownerOpenIds = normalizedOwners;
    this.#defaultOrcaBot = nonEmpty(defaultOrcaBot) ?? '';
    this.#globalDefaultOrcaBot = nonEmpty(globalDefaultOrcaBot) ?? '';
    this.#useHomeChat = useHomeChat !== false;
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(groupResponseMode);
    this.#groupReplyInThread = normalizeFeishuGroupReplyInThread(groupReplyInThread);
    this.#presentationMode = normalizeFeishuStepPushMode(presentationMode);
    this.#stepCardPanels = normalizeFeishuStepCardPanels(stepCardPanels);
    this.#needsYouSync = needsYouSync !== false;
    this.#autoPushAsyncReplies = autoPushAsyncReplies !== false;
    this.#allowedOutboundDirs = Array.isArray(allowedOutboundDirs) && allowedOutboundDirs.length > 0
      ? [...allowedOutboundDirs]
      : null;
    this.#cardRefreshIntervalMs = Math.max(500, Number(cardRefreshIntervalMs) || 1_500);
    this.#harness = harness;
    this.#state = state;
    this.#repair = repair;
    this.#onPresentationModeChange = typeof onPresentationModeChange === 'function' ? onPresentationModeChange : null;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#inboundDebounceMs = Math.max(0, Number(inboundDebounceMs ?? DEFAULT_INBOUND_DEBOUNCE_MS));
    this.#slashCommands = slashCommands !== false;
    this.#slashPanel = normalizeSlashPanelConfig(slashPanel);
    this.#logger = logger;
    this.#diagnostics = createConnectionDiagnostics({ channel: 'feishu', logger });
    this.#onStatusChange = onStatusChange;
    this.#onDiagnostic = onDiagnostic;
    this.#onFatalError = typeof onFatalError === 'function' ? onFatalError : () => {};
    this.#status = createBridgeStatus({ allowedSenderCount: normalizedOwners.length });
  }

  get status() {
    return structuredClone(this.#status);
  }

  get bridge() {
    return this.#bridge;
  }

  updateConfig(patch = {}) {
    if (patch.botOpenId !== undefined) {
      this.#botOpenId = nonEmpty(patch.botOpenId);
      this.#bridge?.setBotOpenId?.(this.#botOpenId);
    }
    if (patch.ownerOpenIds) {
      const normalized = [...new Set(patch.ownerOpenIds.map((v) => nonEmpty(v)).filter(Boolean))];
      this.#ownerOpenIds = normalized.length > 0 ? normalized : ['*'];
      this.#status.allowedSenderCount = this.#ownerOpenIds.length;
      this.#bridge?.setAllowedSenderOpenIds(this.#ownerOpenIds);
    }
    if (patch.defaultOrcaBot !== undefined) {
      this.#defaultOrcaBot = nonEmpty(patch.defaultOrcaBot) ?? '';
      this.#bridge?.setDefaultOrcaBot(this.#defaultOrcaBot);
    }
    if (patch.globalDefaultOrcaBot !== undefined) {
      this.#globalDefaultOrcaBot = nonEmpty(patch.globalDefaultOrcaBot) ?? '';
      this.#bridge?.setGlobalDefaultOrcaBot(this.#globalDefaultOrcaBot);
    }
    if (typeof patch.useHomeChat === 'boolean') {
      this.#useHomeChat = patch.useHomeChat;
      this.#bridge?.setUseHomeChat(patch.useHomeChat);
    }
    if (patch.groupResponseMode !== undefined) {
      this.#groupResponseMode = normalizeFeishuGroupResponseMode(patch.groupResponseMode);
      this.#bridge?.setGroupResponseMode(this.#groupResponseMode);
    }
    if (patch.groupReplyInThread !== undefined) {
      this.#groupReplyInThread = normalizeFeishuGroupReplyInThread(patch.groupReplyInThread);
      this.#bridge?.setGroupReplyInThread?.(this.#groupReplyInThread);
    }
    if (patch.presentationMode !== undefined) {
      this.#presentationMode = normalizeFeishuStepPushMode(patch.presentationMode);
      this.#bridge?.setPresentationMode(this.#presentationMode);
    }
    if (patch.stepCardPanels !== undefined) {
      this.#stepCardPanels = normalizeFeishuStepCardPanels(patch.stepCardPanels);
      this.#bridge?.setStepCardPanels(this.#stepCardPanels);
    }
    if (typeof patch.needsYouSync === 'boolean') {
      this.#needsYouSync = patch.needsYouSync;
      this.#bridge?.setNeedsYouSync(patch.needsYouSync);
    }
    if (typeof patch.autoPushAsyncReplies === 'boolean') {
      this.#autoPushAsyncReplies = patch.autoPushAsyncReplies;
      this.#bridge?.setAutoPushAsyncReplies?.(patch.autoPushAsyncReplies);
    }
    if (patch.allowedOutboundDirs !== undefined) {
      this.#allowedOutboundDirs = Array.isArray(patch.allowedOutboundDirs) && patch.allowedOutboundDirs.length > 0
        ? [...patch.allowedOutboundDirs]
        : null;
      this.#bridge?.setAllowedOutboundDirs?.(this.#allowedOutboundDirs);
    }
    if (patch.cardRefreshIntervalMs !== undefined) {
      this.#cardRefreshIntervalMs = Math.max(500, Number(patch.cardRefreshIntervalMs) || 1_500);
      this.#bridge?.setCardRefreshIntervalMs(this.#cardRefreshIntervalMs);
    }
  }

  async start() {
    while (true) {
      while (this.#stopping) await this.#stopping;
      if (this.#starting) return this.#starting;

      const wsClient = this.#wsClient;
      if (wsClient) {
        const state = websocketState(wsClient, this.#status.feishuLongConnectionState);
        if (REUSABLE_WS_STATES.has(state)) return this.status;
        await this.stop({ preserveError: state === 'failed' });
        continue;
      }
      if (this.#client || this.#bridge || this.#abortController) {
        await this.stop({ preserveError: this.#status.feishuLongConnectionState === 'failed' });
        continue;
      }
      break;
    }

    let starting;
    starting = this.#start().finally(() => {
      if (this.#starting === starting) this.#starting = null;
    });
    this.#starting = starting;
    return starting;
  }

  async #start() {
    const abortController = new AbortController();
    this.#abortController = abortController;
    const { signal } = abortController;
    const abortError = () => signal.reason ?? new DOMException('Feishu runtime stopped', 'AbortError');
    const isCurrentStart = () => !signal.aborted && this.#abortController === abortController;
    const assertCurrentStart = () => {
      if (!isCurrentStart()) throw abortError();
    };

    this.#status.startedAt = new Date().toISOString();
    this.#status.feishuLongConnectionState = 'connecting';
    this.#status.lastError = null;
    this.#status.error = null;
    this.#diagnostics.clear();
    this.#onStatusChange(this.status);

    try {
      await atConnectionStage('harness.check', () => this.#harness.ensureRunning({ signal }));
      assertCurrentStart();
      this.#status.harnessReachable = true;

      if (!this.#secretRegistered) {
        registerKnownSecret(this.#appSecret);
        this.#secretRegistered = true;
      }

      const sdkDomain = this.#domain === 'lark' ? this.#lark.Domain.Lark : this.#lark.Domain.Feishu;
      const sdkLogger = createLarkSdkLogger(this.#logger, {
        getExtraSecrets: () => [this.#appSecret],
      });
      const larkConfig = {
        appId: this.#appId,
        appSecret: this.#appSecret,
        domain: sdkDomain,
        logger: sdkLogger,
      };
      const httpInstance = httpInstanceWithTimeout(this.#lark.defaultHttpInstance, this.#requestTimeoutMs);
      if (httpInstance) larkConfig.httpInstance = httpInstance;

      const client = new this.#lark.Client(larkConfig);
      this.#client = client;

      const channel = new VerifiedFeishuChannel({
        client,
        initialText: formatConnectingThinkingText(this.#defaultOrcaBot || this.#globalDefaultOrcaBot),
      });
      this.#channel = channel;

      const bridge = new OrcaFeishuBridge({
        client,
        channel,
        harness: this.#harness,
        state: this.#state,
        status: this.#status,
        allowedSenderOpenIds: new Set(this.#ownerOpenIds),
        botId: this.#botId,
        botOpenId: this.#botOpenId,
        defaultOrcaBot: this.#defaultOrcaBot,
        globalDefaultOrcaBot: this.#globalDefaultOrcaBot,
        useHomeChat: this.#useHomeChat,
        groupResponseMode: this.#groupResponseMode,
        groupReplyInThread: this.#groupReplyInThread,
        presentationMode: this.#presentationMode,
        stepCardPanels: this.#stepCardPanels,
        needsYouSync: this.#needsYouSync,
        autoPushAsyncReplies: this.#autoPushAsyncReplies,
        allowedOutboundDirs: this.#allowedOutboundDirs,
        cardRefreshIntervalMs: this.#cardRefreshIntervalMs,
        replyTimeoutMs: this.#replyTimeoutMs,
        inboundDebounceMs: this.#inboundDebounceMs,
        repair: this.#repair,
        onPresentationModeChange: this.#onPresentationModeChange,
        signal,
        logger: this.#logger,
        onDiagnostic: this.#onDiagnostic,
      });
      this.#bridge = bridge;
      await bridge.init().catch(() => {});
      assertCurrentStart();

      const dispatcher = new this.#lark.EventDispatcher({ logger: sdkLogger }).register({
        'im.message.receive_v1': (event) => {
          if (!isCurrentStart()) return;
          const eventAppId = extractEventAppId(event);
          if (eventAppId && this.#appId && eventAppId !== this.#appId) {
            this.#logger?.warn?.(`[orca-feishu-im] dropped im.message.receive_v1 with mismatched app_id (${eventAppId} !== ${this.#appId})`);
            try {
              this.#onDiagnostic({
                level: 'warn',
                botId: this.#botId,
                at: Date.now(),
                message: `Dropped inbound message with mismatched app_id (${eventAppId})`,
              });
            } catch {
              // ignore diagnostic sink errors
            }
            return;
          }
          void Promise.resolve()
            .then(() => bridge.accept(event))
            .catch((error) => {
              this.#logger?.error?.('[orca-feishu-im] unhandled inbound accept error:', error);
            });
        },
        'im.message.reaction.created_v1': () => undefined,
        'im.message.reaction.deleted_v1': () => undefined,
        'card.action.trigger': (event) => {
          if (!isCurrentStart()) return undefined;
          try {
            const eventAppId = extractEventAppId(event);
            if (eventAppId && this.#appId && eventAppId !== this.#appId) {
              this.#logger?.warn?.(`[orca-feishu-im] rejected card.action.trigger with mismatched app_id (${eventAppId} !== ${this.#appId})`);
              try {
                this.#onDiagnostic({
                  level: 'warn',
                  botId: this.#botId,
                  at: Date.now(),
                  message: `Rejected card action with mismatched app_id (${eventAppId})`,
                });
              } catch {
                // ignore diagnostic sink errors
              }
              return { toast: { type: 'error', content: '应用标识不匹配' } };
            }

            this.#status.cardActionsReceived += 1;
            this.#status.lastCardActionAt = new Date().toISOString();

            if (this.#consumeCardActionProbe(event)) {
              return { toast: { type: 'success', content: '回调验证成功' } };
            }

            // Fail-closed authorization BEFORE dedup so unauthorized clicks never consume a dedup key
            if (!bridge.isAuthorizedCardAction(event)) {
              this.#status.messagesRejected = (this.#status.messagesRejected ?? 0) + 1;
              this.#status.lastRejectedAt = new Date().toISOString();
              try {
                this.#onDiagnostic({
                  level: 'warn',
                  botId: this.#botId,
                  at: Date.now(),
                  message: 'Rejected unauthorized Feishu card action',
                });
              } catch {
                // ignore diagnostic sink errors
              }
              return { toast: { type: 'error', content: '无权操作此卡片' } };
            }

            if (bridge.isDuplicateCardAction(event, { record: true })) {
              return { toast: { type: 'info', content: '已收到，请勿重复点击' } };
            }

            void Promise.resolve()
              .then(() => bridge.onCardAction(event, { skipDedup: true }))
              .catch((error) => {
                this.#logger?.error?.('[orca-feishu-im] unhandled card action error:', error);
              });
            return { toast: { type: 'info', content: '收到，处理中…' } };
          } catch (error) {
            this.#logger?.error?.('[orca-feishu-im] card.action.trigger handler error:', error);
            return { toast: { type: 'error', content: '操作处理失败，请稍后重试' } };
          }
        },
      });

      let settleReady;
      let settleError;
      let startSettled = false;
      const ready = new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => settleError(abortError());
        const settle = (cb, val) => {
          if (settled) return;
          settled = true;
          startSettled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          cb(val);
        };
        const timer = setTimeout(() => {
          settle(reject, new Error(`Feishu WebSocket handshake timed out after ${this.#connectTimeoutMs}ms`));
        }, this.#connectTimeoutMs);
        settleReady = () => settle(resolve);
        settleError = (err) => settle(reject, err);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      void ready.catch(() => undefined);

      const wsClient = new this.#lark.WSClient({
        ...larkConfig,
        loggerLevel: this.#lark.LoggerLevel?.info ?? 2,
        handshakeTimeoutMs: this.#connectTimeoutMs,
        onReady: () => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'connected';
          this.#status.ready = true;
          this.#status.lastError = null;
          this.#status.error = null;
          this.#diagnostics.clear();
          this.#onStatusChange(this.status);
          settleReady();
        },
        onError: (error) => {
          if (!isCurrentStart()) return;
          const wasRunning = startSettled;
          this.#status.feishuLongConnectionState = 'failed';
          this.#status.ready = false;
          this.#status.error = this.#diagnostics.report(error, {
            operation: 'connection.monitor',
            botId: this.#botId,
          }).publicError;
          this.#status.lastError = this.#status.error.message;
          this.#onStatusChange(this.status);
          settleError(error);
          if (wasRunning) {
            try {
              this.#onFatalError(error);
            } catch {
              // ignore fatal error handler failures
            }
          }
        },
        onReconnecting: () => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'reconnecting';
          this.#status.ready = false;
          this.#onStatusChange(this.status);
        },
        onReconnected: () => {
          if (!isCurrentStart()) return;
          this.#status.feishuLongConnectionState = 'connected';
          this.#status.ready = true;
          this.#status.lastError = null;
          this.#status.error = null;
          this.#diagnostics.clear();
          this.#onStatusChange(this.status);
        },
      });
      this.#wsClient = wsClient;

      const wsStarted = Promise.resolve()
        .then(() => wsClient.start({ eventDispatcher: dispatcher }))
        .catch((error) => {
          settleError(error);
          throw error;
        });

      await Promise.all([wsStarted, ready]);
      assertCurrentStart();

      // Best-effort async native "/" slash command sync
      if (this.#slashCommands && httpInstance) {
        void this.#syncSlashCommands(httpInstance, isCurrentStart, signal);
      }

      return this.status;
    } catch (error) {
      if (signal.aborted) throw error;
      this.#status.ready = false;
      this.#status.feishuLongConnectionState = 'failed';
      this.#status.error = this.#diagnostics.report(error, {
        operation: 'connection.start',
        botId: this.#botId,
      }).publicError;
      this.#status.lastError = this.#status.error.message;
      await this.#cleanup({ preserveError: true, abortController });
      this.#onStatusChange(this.status);
      throw error;
    }
  }

  async #syncSlashCommands(httpInstance, isCurrentStart, signal) {
    this.#status.slashCommandRegistration = 'registering';
    this.#onStatusChange(this.status);
    try {
      const result = await syncSlashCommands({
        appId: this.#appId,
        appSecret: this.#appSecret,
        domain: this.#domain,
        httpInstance,
        signal,
        manifest: feishuSlashManifest(),
        config: this.#slashPanel,
      });
      if (!isCurrentStart()) return;
      this.#status.slashCommandRegistration = 'done';
      this.#status.slashCommandsRegistered = result.created.length;
      this.#status.slashCommandsExisting = result.existing.length;
      this.#status.slashCommandsFailed = result.failed.length;
      this.#status.slashCommandsError = result.failed.length > 0
        ? result.failed.map((f) => `/${f.command}: ${f.error?.message ?? String(f.error)}`).join('; ')
        : null;
      this.#onDiagnostic({
        level: result.failed.length > 0 ? 'warn' : 'info',
        botId: this.#botId,
        message: result.failed.length > 0
          ? `Slash commands synced with ${result.failed.length} failure(s): ${this.#status.slashCommandsError}`
          : `Slash commands synced (${result.created.length} created, ${result.existing.length} existing)`,
      });
      this.#onStatusChange(this.status);
    } catch (error) {
      if (!isCurrentStart()) return;
      this.#status.slashCommandRegistration = 'failed';
      this.#status.slashCommandsError = error?.message ?? String(error);
      this.#onDiagnostic({
        level: 'warn',
        botId: this.#botId,
        message: `Slash command sync failed: ${this.#status.slashCommandsError}`,
      });
      this.#onStatusChange(this.status);
    }
  }

  async sendDirectText(chatId, text, { replyTo, replyInThread = false } = {}) {
    if (!this.#client) {
      throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'bot_not_connected' });
    }
    const content = JSON.stringify({ text: String(text ?? '') });
    const res = replyTo
      ? await this.#client.im.v1.message.reply({
          path: { message_id: replyTo },
          data: {
            msg_type: 'text',
            content,
            ...(replyInThread ? { reply_in_thread: true } : {}),
          },
        })
      : await this.#client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: chatId, msg_type: 'text', content },
        });
    if (res?.code && res.code !== 0) {
      throw new Error(`Feishu text send failed: ${res.msg || res.code}`);
    }
    return res?.data?.message_id ?? null;
  }

  async sendDirectMessage(target, {
    text,
    format = 'markdown',
    title = null,
    replyToMessageId = null,
    threadId = null,
    replyInThread = false,
  } = {}) {
    if (!this.#client || !this.#status.ready) {
      throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'bot_not_connected' });
    }
    const bodyText = typeof text === 'string' ? text : '';
    if (!bodyText.trim()) {
      throw Object.assign(new Error('消息内容不能为空'), { code: 'invalid_params' });
    }
    const normalizedFormat = ['text', 'markdown', 'card'].includes(String(format ?? 'markdown').toLowerCase())
      ? String(format ?? 'markdown').toLowerCase()
      : 'markdown';
    const replyTo = nonEmpty(replyToMessageId);
    const inThread = Boolean(replyInThread || (replyTo && nonEmpty(threadId)));
    const { receiveId, receiveIdType } = replyTo
      ? { receiveId: null, receiveIdType: 'chat_id' }
      : normalizeDirectTarget(target);

    const sendRaw = async (msgType, payload) => {
      const res = replyTo
        ? await this.#client.im.v1.message.reply({
            path: { message_id: replyTo },
            data: {
              msg_type: msgType,
              content: payload,
              ...(inThread ? { reply_in_thread: true } : {}),
            },
          })
        : await this.#client.im.v1.message.create({
            params: { receive_id_type: receiveIdType },
            data: { receive_id: receiveId, msg_type: msgType, content: payload },
          });
      if (res?.code && res.code !== 0) {
        throw Object.assign(new Error(`Feishu ${msgType} send failed: ${res.msg || res.code}`), { response: { data: res } });
      }
      return res?.data?.message_id ?? null;
    };

    const messageIds = [];
    if (normalizedFormat === 'text') {
      const chunks = splitText(bodyText, 8000);
      for (const chunk of chunks) {
        const content = JSON.stringify({ text: chunk });
        let msgId;
        try {
          msgId = await sendRaw('text', content);
        } catch (error) {
          if (isEmailAuditError(error)) {
            const masked = maskEmailsForFeishu(chunk);
            if (masked !== chunk) {
              msgId = await sendRaw('text', JSON.stringify({ text: masked }));
            } else {
              throw error;
            }
          } else {
            throw error;
          }
        }
        if (msgId) messageIds.push(msgId);
      }
      return {
        messageId: messageIds[0] ?? null,
        messageIds,
        format: 'text',
      };
    }

    // `markdown` / `card`: exact UTF-8 JSON byte chunking + table limit 3 + 230099/11310 fallback
    const buildCard = (chunk) => JSON.stringify({
      schema: '2.0',
      ...(title ? { header: { title: { tag: 'plain_text', content: String(title) }, template: 'blue' } } : {}),
      body: { elements: [{ tag: 'markdown', content: chunk }] },
    });
    const measureCard = (chunk) => Buffer.byteLength(buildCard(chunk), 'utf8');
    const formattedBody = formatFeishuCardMarkdown(bodyText);
    const tableParts = splitMarkdownByTableLimit(formattedBody, FEISHU_CARD_TABLE_LIMIT);
    for (const part of tableParts) {
      const safePart = degradeExcessMarkdownTables(part, FEISHU_CARD_TABLE_LIMIT);
      const chunks = splitMarkdownByJsonBytes(safePart, FEISHU_CARD_MAX_BYTES, measureCard);
      for (const chunk of chunks) {
        let payload = buildCard(chunk);
        let retriedTable = false;
        let retriedEmail = false;
        let msgId = null;
        while (true) {
          try {
            msgId = await sendRaw('interactive', payload);
            break;
          } catch (error) {
            if (!retriedTable && isCardTableLimitError(error)) {
              const degraded = degradeAllTablesInCardJson(payload);
              if (degraded !== payload) {
                retriedTable = true;
                payload = degraded;
                continue;
              }
            }
            if (!retriedEmail && isEmailAuditError(error)) {
              const masked = maskEmailsForFeishu(payload);
              if (masked !== payload) {
                retriedEmail = true;
                payload = masked;
                continue;
              }
            }
            throw error;
          }
        }
        if (msgId) messageIds.push(msgId);
      }
    }

    return {
      messageId: messageIds[0] ?? null,
      messageIds,
      format: normalizedFormat,
    };
  }

  async sendDirectFile(target, {
    filePath,
    fileName = null,
    fileType = null,
    durationMs = null,
    replyToMessageId = null,
    threadId = null,
    replyInThread = false,
    allowedOutboundDirs = null,
  } = {}) {
    if (!this.#client || !this.#channel || !this.#status.ready) {
      throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'bot_not_connected' });
    }
    const replyTo = nonEmpty(replyToMessageId);
    const inThread = Boolean(replyInThread || (replyTo && nonEmpty(threadId)));
    const { receiveId, receiveIdType } = replyTo
      ? { receiveId: '', receiveIdType: 'chat_id' }
      : normalizeDirectTarget(target);

    const info = await assertSafeOutboundFilePath(filePath, {
      kind: 'file',
      allowedDirs: allowedOutboundDirs ?? this.#allowedOutboundDirs,
    });
    const resolvedName = nonEmpty(fileName) ?? info.fileName;
    const resolvedType = resolveFeishuFileType(resolvedName, fileType);
    const bytes = await readFile(info.realPath);

    const receipt = await this.#channel.sendFile(receiveId, {
      artifactId: `file_${randomUUID().slice(0, 12)}`,
      deliveryKey: `file_${randomUUID()}`,
      fileName: resolvedName,
      fileType: resolvedType,
      durationMs,
      bytes,
    }, {
      receiveIdType,
      replyTo: replyTo ?? undefined,
      replyInThread: inThread,
      fileType: resolvedType,
      durationMs,
      signal: this.#abortController?.signal,
    });

    return {
      messageId: receipt.messageId ?? receipt.providerMessageIds?.[0] ?? null,
      fileKey: receipt.fileKey ?? receipt.resourceKey ?? null,
      fileName: resolvedName,
      bytes: bytes.length,
      fileType: receipt.fileType ?? resolvedType,
    };
  }

  async sendDirectImage(target, imageInputOrOptions, legacyOptions = {}) {
    // Legacy signature used by /repair QR flow: sendDirectImage(chatId, pngBuffer, { replyTo })
    if (Buffer.isBuffer(imageInputOrOptions)) {
      if (!this.#client) {
        throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'bot_not_connected' });
      }
      const replyTo = legacyOptions?.replyTo;
      const uploaded = await this.#client.im.v1.image.create({
        data: {
          image_type: 'message',
          image: imageInputOrOptions,
        },
      });
      const imageKey = uploaded?.image_key ?? uploaded?.data?.image_key;
      if (!imageKey) {
        throw new Error(`Feishu image upload failed: ${uploaded?.msg || uploaded?.code || 'no image_key'}`);
      }
      const content = JSON.stringify({ image_key: imageKey });
      const res = replyTo
        ? await this.#client.im.v1.message.reply({
            path: { message_id: replyTo },
            data: { msg_type: 'image', content },
          })
        : await this.#client.im.v1.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: target, msg_type: 'image', content },
          });
      if (res?.code && res.code !== 0) {
        throw new Error(`Feishu image send failed: ${res.msg || res.code}`);
      }
      return res?.data?.message_id ?? null;
    }

    // Phase 2 structured signature: sendDirectImage(target, { imagePath, replyToMessageId, threadId, replyInThread, allowedOutboundDirs })
    if (!this.#client || !this.#channel || !this.#status.ready) {
      throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'bot_not_connected' });
    }
    const opts = imageInputOrOptions && typeof imageInputOrOptions === 'object' ? imageInputOrOptions : {};
    const replyTo = nonEmpty(opts.replyToMessageId);
    const inThread = Boolean(opts.replyInThread || (replyTo && nonEmpty(opts.threadId)));
    const { receiveId, receiveIdType } = replyTo
      ? { receiveId: '', receiveIdType: 'chat_id' }
      : normalizeDirectTarget(target);

    const info = await assertSafeOutboundFilePath(opts.imagePath, {
      kind: 'image',
      allowedDirs: opts.allowedOutboundDirs ?? this.#allowedOutboundDirs,
    });
    if (!isFeishuSupportedImageExt(info.fileName)) {
      throw Object.assign(
        new Error(`飞书图片接口不支持该图片格式（${info.ext || info.fileName}），请使用 message.sendFile 发送。`),
        { code: 'unsupported_image_format' },
      );
    }
    const bytes = await readFile(info.realPath);
    const receipt = await this.#channel.sendImage(receiveId, {
      artifactId: `img_${randomUUID().slice(0, 12)}`,
      deliveryKey: `img_${randomUUID()}`,
      fileName: info.fileName,
      bytes,
    }, {
      receiveIdType,
      replyTo: replyTo ?? undefined,
      replyInThread: inThread,
      signal: this.#abortController?.signal,
    });

    return {
      messageId: receipt.messageId ?? receipt.providerMessageIds?.[0] ?? null,
      imageKey: receipt.imageKey ?? receipt.resourceKey ?? null,
      fileName: info.fileName,
      bytes: bytes.length,
      fileType: 'image',
    };
  }

  async sendConnectionTest(text) {
    if (!this.#status.ready || !this.#client) {
      throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'test-target-unavailable' });
    }
    const ownerOpenId = this.#ownerOpenIds.find((v) => v !== '*');
    if (ownerOpenId) {
      const res = await this.#client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: ownerOpenId, msg_type: 'text', content: JSON.stringify({ text }) },
      });
      if (res?.code && res.code !== 0) {
        throw new Error(`Feishu test send failed: ${res.msg || res.code}`);
      }
      return { sent: true, target: ownerOpenId };
    }

    // Group safety: when ownerOpenIds is ['*'], NEVER blindly send test messages
    // into a group chat. Only send to a remembered private (p2p) chat target.
    const privateTarget = typeof this.#state.getLastPrivateTarget === 'function'
      ? await this.#state.getLastPrivateTarget()
      : await (async () => {
        const last = await this.#state.getLastTarget?.();
        return last?.chatType === 'p2p' ? last : null;
      })();

    if (privateTarget?.chatId) {
      const res = await this.#client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: privateTarget.chatId, msg_type: 'text', content: JSON.stringify({ text }) },
      });
      if (res?.code && res.code !== 0) {
        throw new Error(`Feishu test send failed: ${res.msg || res.code}`);
      }
      return { sent: true, target: privateTarget.chatId };
    }
    throw Object.assign(
      new Error('暂无私聊测试目标（为避免打扰群成员，不会向群聊发送测试消息）。请先私聊机器人发送任意消息，或在配置中填写 Owner Open ID。'),
      { code: 'test-target-unavailable' },
    );
  }

  async beginCardActionProbe({ expectedOperatorOpenId, timeoutMs = 90_000 } = {}) {
    if (!this.#status.ready || !this.#client) {
      throw Object.assign(new Error('飞书机器人尚未连接'), { code: 'card_action_probe_unavailable' });
    }
    const operatorOpenId = nonEmpty(expectedOperatorOpenId);
    if (!operatorOpenId || operatorOpenId === '*') {
      throw new TypeError('A precise Feishu operator open_id is required');
    }
    const nonce = randomUUID().replaceAll('-', '');
    const res = await this.#client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: operatorOpenId,
        msg_type: 'interactive',
        content: cardActionProbeCard(nonce),
      },
    });
    if (res?.code && res.code !== 0) {
      throw Object.assign(new Error(`无法发送测试卡片：${res.msg || res.code}`), { code: 'card_action_probe_send_failed' });
    }
    const messageId = nonEmpty(res?.data?.message_id);
    if (!messageId) {
      throw Object.assign(new Error('飞书未返回测试卡片的 message_id'), { code: 'card_action_probe_send_failed' });
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pendingCardActionProbes.delete(messageId);
        reject(Object.assign(new Error('等待测试卡片按钮回调超时'), { code: 'card_action_probe_timeout' }));
      }, timeoutMs);
      timeout.unref?.();
      this.#pendingCardActionProbes.set(messageId, {
        messageId,
        nonce,
        expectedOperatorOpenId: operatorOpenId,
        timeout,
        resolve,
        reject,
      });
    });
  }

  #consumeCardActionProbe(event) {
    if (!event || typeof event !== 'object') return false;
    const messageId = nonEmpty(event?.context?.open_message_id);
    if (!messageId) return false;
    const probe = this.#pendingCardActionProbes.get(messageId);
    if (!probe) return false;
    const value = event?.action?.value;
    const action = value && typeof value === 'object' ? value.action : null;
    const operatorOpenId = strictCardOperatorOpenId(event);
    if (action !== `repair_verify:${probe.nonce}` || operatorOpenId !== probe.expectedOperatorOpenId) {
      return false;
    }
    clearTimeout(probe.timeout);
    this.#pendingCardActionProbes.delete(messageId);
    this.#status.cardActionProbesVerified += 1;
    probe.resolve({ verified: true, messageId, operatorOpenId });
    return true;
  }

  stop(options = {}) {
    if (this.#stopping) return this.#stopping;
    let stopping;
    stopping = this.#stop(options).finally(() => {
      if (this.#stopping === stopping) this.#stopping = null;
    });
    this.#stopping = stopping;
    return stopping;
  }

  async #stop({ preserveError = false } = {}) {
    const abortController = this.#abortController;
    if (this.#abortController === abortController) this.#abortController = null;
    abortController?.abort(new DOMException('Feishu runtime stopped', 'AbortError'));
    const starting = this.#starting;
    if (starting) await starting.catch(() => undefined);
    return this.#cleanup({ preserveError, abortController });
  }

  async #cleanup({ preserveError = false, abortController } = {}) {
    const error = preserveError ? this.#status.lastError : null;
    const diagnostic = preserveError ? this.#status.error : null;
    if (this.#abortController === abortController) this.#abortController = null;
    abortController?.abort(new DOMException('Feishu runtime stopped', 'AbortError'));

    for (const probe of this.#pendingCardActionProbes.values()) {
      clearTimeout(probe.timeout);
      probe.reject(Object.assign(new Error('飞书运行时已停止'), { code: 'abort' }));
    }
    this.#pendingCardActionProbes.clear();

    this.#status.ready = false;
    const wsClient = this.#wsClient;
    this.#wsClient = null;
    try {
      wsClient?.close?.({ force: true });
    } catch {
      // ignore close errors
    }

    const bridge = this.#bridge;
    this.#bridge = null;
    if (bridge) {
      let timer;
      try {
        await Promise.race([
          bridge.waitForIdle(),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      await bridge.dispose?.().catch(() => {});
    }

    this.#channel = null;
    this.#client = null;
    if (this.#secretRegistered) {
      unregisterKnownSecret(this.#appSecret);
      this.#secretRegistered = false;
    }
    this.#status.feishuLongConnectionState = preserveError ? 'failed' : 'idle';
    this.#status.slashCommandRegistration = 'idle';
    this.#status.error = diagnostic;
    this.#status.lastError = error;
    if (!preserveError) this.#diagnostics.clear();
    this.#onStatusChange(this.status);
    return this.status;
  }
}

export default FeishuRuntime;
