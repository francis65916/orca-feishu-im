/**
 * Orca Plugin Host persistence adapters:
 *  - OrcaSecretsCredentialStore: stores App Secrets ONLY in `orca.secrets` (OS Keychain).
 *  - OrcaStorageConfigStore: stores non-secret multi-bot configs in `orca.storage`.
 *  - OrcaStorageSessionStore: stores Feishu chat -> Orca Bot chat mappings in `orca.storage`.
 */

const BOTS_STORAGE_KEY = 'feishu.bots.v1';
const MAX_STORED_CARD_CONTEXTS = 300;
export const MAX_STORED_SEEN_MESSAGES = 2_000;
export const SEEN_MESSAGE_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_STORED_INTERACTIONS = 200;
export const INTERACTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PENDING_CUSTOM_ANSWER_TTL_MS = 10 * 60 * 1000;
export const MAX_STORED_PENDING_CUSTOM_ANSWERS = 200;
export const MAX_STORED_WATCHES = 100;
export const MAX_STORED_DEFERRED = 100;
export const DEFAULT_DEFERRED_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_WATCH_TAIL_SIGNATURES = 100;
export const MAX_WATCH_DELIVERED_HASHES = 50;
export const WATCH_DELIVERED_HASH_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_WATCH_PUSHED_ITEMS = 100;

function sanitizeJsonInner(value, ancestors) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') {
    return undefined;
  }
  if (type !== 'object') return undefined;

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return null;
  }
  if (value instanceof Error) {
    return {
      name: typeof value.name === 'string' && value.name ? value.name : 'Error',
      message: typeof value.message === 'string' ? value.message : String(value.message ?? ''),
    };
  }

  if (ancestors.has(value)) return null;
  ancestors.add(value);
  try {
    if (value instanceof Set) {
      const out = [];
      for (const item of value) {
        const clean = sanitizeJsonInner(item, ancestors);
        out.push(clean === undefined ? null : clean);
      }
      return out;
    }
    if (value instanceof Map) {
      const out = {};
      for (const [k, v] of value.entries()) {
        if (typeof k !== 'string' && typeof k !== 'number') continue;
        const key = String(k);
        if (key === '__proto__') continue;
        const clean = sanitizeJsonInner(v, ancestors);
        if (clean !== undefined) out[key] = clean;
      }
      return out;
    }
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const clean = sanitizeJsonInner(value[i], ancestors);
        out[i] = clean === undefined ? null : clean;
      }
      return out;
    }
    if (typeof value.toJSON === 'function') {
      const jsonified = value.toJSON();
      if (jsonified !== value) {
        return sanitizeJsonInner(jsonified, ancestors);
      }
    }
    const out = {};
    for (const key of Object.keys(value)) {
      if (key === '__proto__') continue;
      const clean = sanitizeJsonInner(value[key], ancestors);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Recursively normalize any JS value into a strict Orca `JsonValue`
 * (`string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }`)
 * so `undefined` properties, `NaN`, `Infinity`, `Symbol`, `Function`, `Map`, `Set`,
 * `BigInt`, typed arrays, or circular references can never reach `orca.storage.set`
 * and trigger host Zod `value: Invalid input` rejections.
 */
export function sanitizeJsonValue(value) {
  const sanitized = sanitizeJsonInner(value, new Set());
  return sanitized === undefined ? null : sanitized;
}

async function writeStorageJson(orca, key, value) {
  const cleanKey = String(key ?? '').trim();
  if (!cleanKey) {
    throw new TypeError('Storage key must be a non-empty string');
  }
  await orca.storage.set(cleanKey, sanitizeJsonValue(value));
}

function pruneWatchRecord(record, { now = Date.now() } = {}) {
  if (!record || typeof record !== 'object' || typeof record.convKey !== 'string' || !record.convKey.trim()) {
    return null;
  }
  const tailSignatures = Array.isArray(record.tailSignatures)
    ? record.tailSignatures.filter((s) => typeof s === 'string').slice(-MAX_WATCH_TAIL_SIGNATURES)
    : [];
  const rawHashes = Array.isArray(record.recentDeliveredHashes) ? record.recentDeliveredHashes : [];
  const seenHashes = new Map();
  for (const item of rawHashes) {
    const hash = typeof item === 'string' ? item : (typeof item?.hash === 'string' ? item.hash : null);
    const at = typeof item === 'string' ? now : Number(item?.at ?? now);
    if (!hash || !Number.isFinite(at)) continue;
    if (now - at > WATCH_DELIVERED_HASH_TTL_MS) continue;
    seenHashes.delete(hash);
    seenHashes.set(hash, at);
  }
  while (seenHashes.size > MAX_WATCH_DELIVERED_HASHES) {
    seenHashes.delete(seenHashes.keys().next().value);
  }
  const recentDeliveredHashes = [...seenHashes.entries()].map(([hash, at]) => ({ hash, at }));

  const rawItems = Array.isArray(record.lastPushedItemEvents) ? record.lastPushedItemEvents : [];
  const itemSet = new Set();
  for (const key of rawItems) {
    if (typeof key === 'string' && key.trim()) itemSet.add(key.trim());
  }
  const lastPushedItemEvents = [...itemSet].slice(-MAX_WATCH_PUSHED_ITEMS);

  return {
    convKey: record.convKey.trim(),
    botName: typeof record.botName === 'string' ? record.botName : '',
    chatId: typeof record.chatId === 'string' ? record.chatId : null,
    isHomeChat: Boolean(record.isHomeChat),
    target: record.target && typeof record.target === 'object'
      ? {
          chatId: record.target.chatId ?? null,
          chatType: record.target.chatType ?? null,
          threadId: record.target.threadId ?? null,
          senderOpenId: record.target.senderOpenId ?? null,
          ...(typeof record.target.replyToMessageId === 'string' && record.target.replyToMessageId.trim()
            ? { replyToMessageId: record.target.replyToMessageId.trim() }
            : {}),
        }
      : { chatId: null, chatType: null, threadId: null, senderOpenId: null },
    enabled: Boolean(record.enabled),
    explicit: Boolean(record.explicit),
    seeded: Boolean(record.seeded),
    tailSignatures,
    recentDeliveredHashes,
    lastPushedItemEvents,
    updatedAt: Number.isFinite(Number(record.updatedAt)) ? Number(record.updatedAt) : now,
  };
}

function pruneDeferredEntries(entries, { now = Date.now(), maxEntries = MAX_STORED_DEFERRED } = {}) {
  if (!Array.isArray(entries)) return [];
  const byId = new Map();
  for (const item of entries) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) continue;
    const createdAt = Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : now;
    const expiresAt = Number.isFinite(Number(item.expiresAt))
      ? Number(item.expiresAt)
      : createdAt + DEFAULT_DEFERRED_TTL_MS;
    if (now > expiresAt) continue;
    byId.set(item.id.trim(), {
      id: item.id.trim(),
      convKey: typeof item.convKey === 'string' ? item.convKey : '',
      botName: typeof item.botName === 'string' ? item.botName : '',
      chatId: typeof item.chatId === 'string' ? item.chatId : null,
      target: item.target && typeof item.target === 'object'
        ? {
            chatId: item.target.chatId ?? null,
            chatType: item.target.chatType ?? null,
            threadId: item.target.threadId ?? null,
            senderOpenId: item.target.senderOpenId ?? null,
          }
        : { chatId: null, chatType: null, threadId: null, senderOpenId: null },
      replyToMessageId: typeof item.replyToMessageId === 'string' ? item.replyToMessageId : null,
      threadId: typeof item.threadId === 'string' ? item.threadId : null,
      replyInThread: Boolean(item.replyInThread),
      prompt: typeof item.prompt === 'string' ? item.prompt : '',
      baselineTailSignatures: Array.isArray(item.baselineTailSignatures)
        ? item.baselineTailSignatures.filter((s) => typeof s === 'string').slice(-MAX_WATCH_TAIL_SIGNATURES)
        : [],
      lastAnchoredTail: Array.isArray(item.lastAnchoredTail)
        ? item.lastAnchoredTail.filter((s) => typeof s === 'string').slice(-MAX_WATCH_TAIL_SIGNATURES)
        : [],
      partialDeliveredHash: typeof item.partialDeliveredHash === 'string' ? item.partialDeliveredHash : null,
      createdAt,
      expiresAt,
    });
  }
  const list = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  if (list.length > maxEntries) {
    return list.slice(list.length - maxEntries);
  }
  return list;
}

function pruneInteractionState(raw, {
  now = Date.now(),
  ttlMs = INTERACTION_TTL_MS,
  maxEntries = MAX_STORED_INTERACTIONS,
} = {}) {
  const rawInteractions = raw?.interactions && typeof raw.interactions === 'object' && !Array.isArray(raw.interactions)
    ? raw.interactions
    : {};
  const validInteractions = [];
  for (const [id, record] of Object.entries(rawInteractions)) {
    if (!record || typeof record !== 'object') continue;
    const updatedAt = Number.isFinite(Number(record.updatedAt ?? record.createdAt))
      ? Number(record.updatedAt ?? record.createdAt)
      : now;
    if (ttlMs > 0 && now - updatedAt > ttlMs) continue;
    if (record.completed === true || record.answered === true) continue;
    const cleanRecord = sanitizeJsonValue(record);
    if (!cleanRecord || typeof cleanRecord !== 'object' || Array.isArray(cleanRecord)) continue;
    validInteractions.push([id, { ...cleanRecord, id, updatedAt }]);
  }
  validInteractions.sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
  const kept = validInteractions.length > maxEntries
    ? validInteractions.slice(validInteractions.length - maxEntries)
    : validInteractions;
  const interactions = Object.fromEntries(kept);

  const rawCustom = raw?.pendingCustomAnswers && typeof raw.pendingCustomAnswers === 'object' && !Array.isArray(raw.pendingCustomAnswers)
    ? raw.pendingCustomAnswers
    : {};
  const validCustom = [];
  for (const [convKey, entry] of Object.entries(rawCustom)) {
    if (!entry || typeof entry !== 'object' || !entry.interactionId) continue;
    if (!interactions[entry.interactionId]) continue;
    const createdAt = Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : now;
    const expiresAt = Number.isFinite(Number(entry.expiresAt))
      ? Number(entry.expiresAt)
      : createdAt + PENDING_CUSTOM_ANSWER_TTL_MS;
    if (now >= expiresAt) continue;
    if (ttlMs > 0 && now - createdAt > ttlMs) continue;
    validCustom.push([convKey, {
      interactionId: String(entry.interactionId),
      questionIndex: Number(entry.questionIndex) || 0,
      createdAt,
      expiresAt,
    }]);
  }
  validCustom.sort((a, b) => (a[1].createdAt ?? 0) - (b[1].createdAt ?? 0));
  const keptCustom = validCustom.length > MAX_STORED_PENDING_CUSTOM_ANSWERS
    ? validCustom.slice(validCustom.length - MAX_STORED_PENDING_CUSTOM_ANSWERS)
    : validCustom;
  const pendingCustomAnswers = Object.fromEntries(keptCustom);

  return { interactions, pendingCustomAnswers };
}

function pruneSeenMessageEntries(entries, { now = Date.now(), ttlMs = SEEN_MESSAGE_TTL_MS, maxEntries = MAX_STORED_SEEN_MESSAGES } = {}) {
  if (!Array.isArray(entries)) return [];
  const map = new Map();
  for (const item of entries) {
    let id = null;
    let ts = null;
    if (Array.isArray(item) && item.length >= 2) {
      id = typeof item[0] === 'string' && item[0].trim() ? item[0].trim() : null;
      ts = Number(item[1]);
    } else if (typeof item === 'string' && item.trim()) {
      id = item.trim();
      ts = now;
    }
    if (!id || !Number.isFinite(ts)) continue;
    if (ttlMs > 0 && now - ts > ttlMs) continue;
    if (map.has(id)) map.delete(id);
    map.set(id, ts);
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  return [...map.entries()];
}

function stripSecretFields(record) {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record };
  delete copy.appSecret;
  delete copy.clientSecret;
  delete copy.client_secret;
  delete copy.secret;
  return copy;
}

export class OrcaSecretsCredentialStore {
  #orca;
  #logger;

  constructor(orca, { logger = console } = {}) {
    if (!orca?.secrets) throw new TypeError('Orca secrets API is required');
    this.#orca = orca;
    this.#logger = logger;
  }

  async protection() {
    if (typeof this.#orca.host?.call !== 'function' || this.#orca.host?.has?.('secrets.protection') === false) {
      this.#logger?.warn?.('[orca-feishu-im] secrets.protection host RPC is unavailable; failing closed.');
      return 'unavailable';
    }
    try {
      const res = await this.#orca.host.call('secrets.protection');
      if (res?.status === 'os-keyring') return 'os-keyring';
      if (res?.status === 'unavailable') return 'unavailable';
      this.#logger?.warn?.(`[orca-feishu-im] unexpected secrets.protection response: ${JSON.stringify(res)}`);
      return 'unavailable';
    } catch (error) {
      this.#logger?.error?.(`[orca-feishu-im] secrets.protection RPC failed; failing closed: ${error?.message || error}`);
      return 'unavailable';
    }
  }

  async get(key) {
    const val = await this.#orca.secrets.get(String(key));
    return typeof val === 'string' && val.length > 0 ? val : null;
  }

  async set(key, value) {
    const cleanKey = String(key ?? '').trim();
    if (!cleanKey) {
      throw new TypeError('Secret key must be a non-empty string');
    }
    if (typeof value !== 'string' || !value) {
      throw new TypeError('Secret value must be a non-empty string');
    }
    const status = await this.protection();
    if (status === 'unavailable') {
      throw Object.assign(
        new Error('OS Keychain protection is unavailable; refusing to persist App Secret insecurely.'),
        { code: 'secrets_unavailable' },
      );
    }
    await this.#orca.secrets.set(cleanKey, value);
  }

  async delete(key) {
    await this.#orca.secrets.delete(String(key));
  }
}

export class OrcaStorageConfigStore {
  #orca;
  #writeChain = Promise.resolve();

  constructor(orca) {
    if (!orca?.storage) throw new TypeError('Orca storage API is required');
    this.#orca = orca;
  }

  async #readAll() {
    const raw = await this.#orca.storage.get(BOTS_STORAGE_KEY);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
      .map(stripSecretFields);
  }

  async #writeAll(list) {
    const sanitized = list.map((item) => sanitizeJsonValue(stripSecretFields(item)));
    await writeStorageJson(this.#orca, BOTS_STORAGE_KEY, sanitized);
  }

  #serialized(fn) {
    const run = this.#writeChain.then(fn, fn);
    this.#writeChain = run.catch(() => undefined);
    return run;
  }

  async list() {
    return this.#readAll();
  }

  async get(botId) {
    const all = await this.#readAll();
    return all.find((item) => item.id === botId) ?? null;
  }

  async upsert(config) {
    return this.#serialized(async () => {
      const sanitized = sanitizeJsonValue(stripSecretFields(config));
      const all = await this.#readAll();
      const idx = all.findIndex((item) => item.id === sanitized.id);
      if (idx >= 0) all[idx] = sanitized;
      else all.push(sanitized);
      await this.#writeAll(all);
      return sanitized;
    });
  }

  async remove(botId) {
    return this.#serialized(async () => {
      const all = await this.#readAll();
      const next = all.filter((item) => item.id !== botId);
      await this.#writeAll(next);
    });
  }
}

function normalizeBindingRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const clean = sanitizeJsonValue(record);
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return null;
  const revision = Number.isInteger(clean.revision) && clean.revision >= 0 ? clean.revision : 0;
  return { ...clean, revision };
}

export class OrcaStorageSessionStore {
  #orca;
  #storageKey;
  #dedupStorageKey;
  #syncStorageKey;
  #interactionsStorageKey;
  #writeChain = Promise.resolve();
  #dedupWriteChain = Promise.resolve();
  #syncWriteChain = Promise.resolve();
  #interactionsWriteChain = Promise.resolve();

  constructor(orca, botId) {
    if (!orca?.storage) throw new TypeError('Orca storage API is required');
    this.#orca = orca;
    const safeBotId = String(botId || 'default');
    this.#storageKey = `feishu.sessions.${safeBotId}.v1`;
    this.#dedupStorageKey = `feishu.dedup.${safeBotId}.v1`;
    this.#syncStorageKey = `feishu.sync.${safeBotId}.v1`;
    this.#interactionsStorageKey = `feishu.interactions.${safeBotId}.v1`;
  }

  async #readState() {
    const raw = await this.#orca.storage.get(this.#storageKey);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { bindings: {}, targets: {}, cardContexts: {}, lastTarget: null };
    }
    return {
      bindings: raw.bindings && typeof raw.bindings === 'object' ? { ...raw.bindings } : {},
      targets: raw.targets && typeof raw.targets === 'object' ? { ...raw.targets } : {},
      cardContexts: raw.cardContexts && typeof raw.cardContexts === 'object' ? { ...raw.cardContexts } : {},
      lastTarget: raw.lastTarget ?? null,
    };
  }

  #serialized(fn) {
    const run = this.#writeChain.then(fn, fn);
    this.#writeChain = run.catch(() => undefined);
    return run;
  }

  #serializedDedup(fn) {
    const run = this.#dedupWriteChain.then(fn, fn);
    this.#dedupWriteChain = run.catch(() => undefined);
    return run;
  }

  #serializedSync(fn) {
    const run = this.#syncWriteChain.then(fn, fn);
    this.#syncWriteChain = run.catch(() => undefined);
    return run;
  }

  #serializedInteractions(fn) {
    const run = this.#interactionsWriteChain.then(fn, fn);
    this.#interactionsWriteChain = run.catch(() => undefined);
    return run;
  }

  async #readSyncStateRaw({ now = Date.now() } = {}) {
    const raw = await this.#orca.storage.get(this.#syncStorageKey);
    const watchesObj = raw?.watches && typeof raw.watches === 'object' && !Array.isArray(raw.watches)
      ? raw.watches
      : {};
    const validWatches = [];
    for (const [convKey, value] of Object.entries(watchesObj)) {
      const pruned = pruneWatchRecord({ ...value, convKey }, { now });
      if (pruned) validWatches.push([convKey, pruned]);
    }
    if (validWatches.length > MAX_STORED_WATCHES) {
      validWatches.sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
      validWatches.splice(0, validWatches.length - MAX_STORED_WATCHES);
    }
    return {
      watches: Object.fromEntries(validWatches),
      deferred: pruneDeferredEntries(raw?.deferred, { now }),
    };
  }

  async loadSyncState({ now = Date.now() } = {}) {
    return this.#readSyncStateRaw({ now });
  }

  async saveSyncState({ watches = {}, deferred = [] } = {}, { now = Date.now() } = {}) {
    return this.#serializedSync(async () => {
      const validWatches = [];
      for (const [convKey, value] of Object.entries(watches ?? {})) {
        const pruned = pruneWatchRecord({ ...value, convKey }, { now });
        if (pruned) validWatches.push([convKey, pruned]);
      }
      if (validWatches.length > MAX_STORED_WATCHES) {
        validWatches.sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
        validWatches.splice(0, validWatches.length - MAX_STORED_WATCHES);
      }
      const next = {
        version: 1,
        updatedAt: now,
        watches: Object.fromEntries(validWatches),
        deferred: pruneDeferredEntries(deferred, { now }),
      };
      await writeStorageJson(this.#orca, this.#syncStorageKey, next);
      return { watches: next.watches, deferred: next.deferred };
    });
  }

  async upsertWatch(convKey, watchRecord, { now = Date.now() } = {}) {
    return this.#serializedSync(async () => {
      const state = await this.#readSyncStateRaw({ now });
      const pruned = pruneWatchRecord({ ...watchRecord, convKey, updatedAt: now }, { now });
      if (!pruned) return null;
      state.watches[convKey] = pruned;
      const entries = Object.entries(state.watches);
      if (entries.length > MAX_STORED_WATCHES) {
        entries.sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
        for (let i = 0; i < entries.length - MAX_STORED_WATCHES; i += 1) {
          delete state.watches[entries[i][0]];
        }
      }
      await writeStorageJson(this.#orca, this.#syncStorageKey, {
        version: 1,
        updatedAt: now,
        watches: state.watches,
        deferred: state.deferred,
      });
      return pruned;
    });
  }

  async deleteWatch(convKey, { now = Date.now() } = {}) {
    return this.#serializedSync(async () => {
      const state = await this.#readSyncStateRaw({ now });
      delete state.watches[convKey];
      await writeStorageJson(this.#orca, this.#syncStorageKey, {
        version: 1,
        updatedAt: now,
        watches: state.watches,
        deferred: state.deferred,
      });
    });
  }

  async putDeferred(record, { now = Date.now() } = {}) {
    return this.#serializedSync(async () => {
      const state = await this.#readSyncStateRaw({ now });
      const nextDeferred = pruneDeferredEntries([...state.deferred, record], { now });
      await writeStorageJson(this.#orca, this.#syncStorageKey, {
        version: 1,
        updatedAt: now,
        watches: state.watches,
        deferred: nextDeferred,
      });
      return nextDeferred.find((item) => item.id === record.id) ?? null;
    });
  }

  async removeDeferred(id, { now = Date.now() } = {}) {
    return this.#serializedSync(async () => {
      const state = await this.#readSyncStateRaw({ now });
      const nextDeferred = state.deferred.filter((item) => item.id !== id);
      await writeStorageJson(this.#orca, this.#syncStorageKey, {
        version: 1,
        updatedAt: now,
        watches: state.watches,
        deferred: nextDeferred,
      });
      return nextDeferred.length;
    });
  }

  async loadInteractions({
    now = Date.now(),
    ttlMs = INTERACTION_TTL_MS,
    maxEntries = MAX_STORED_INTERACTIONS,
  } = {}) {
    const raw = await this.#orca.storage.get(this.#interactionsStorageKey);
    return pruneInteractionState(raw, { now, ttlMs, maxEntries });
  }

  async saveInteraction(record, {
    now = Date.now(),
    ttlMs = INTERACTION_TTL_MS,
    maxEntries = MAX_STORED_INTERACTIONS,
  } = {}) {
    if (!record?.id) return null;
    return this.#serializedInteractions(async () => {
      const current = pruneInteractionState(
        await this.#orca.storage.get(this.#interactionsStorageKey),
        { now, ttlMs, maxEntries },
      );
      if (record.completed === true || record.answered === true) {
        delete current.interactions[record.id];
      } else {
        current.interactions[record.id] = { ...record, updatedAt: now };
      }
      const next = pruneInteractionState(current, { now, ttlMs, maxEntries });
      await writeStorageJson(this.#orca, this.#interactionsStorageKey, {
        version: 1,
        updatedAt: now,
        ...next,
      });
      return next.interactions[record.id] ?? null;
    });
  }

  async deleteInteraction(interactionId, {
    now = Date.now(),
    ttlMs = INTERACTION_TTL_MS,
    maxEntries = MAX_STORED_INTERACTIONS,
  } = {}) {
    if (!interactionId) return;
    return this.#serializedInteractions(async () => {
      const current = pruneInteractionState(
        await this.#orca.storage.get(this.#interactionsStorageKey),
        { now, ttlMs, maxEntries },
      );
      delete current.interactions[interactionId];
      for (const [convKey, entry] of Object.entries(current.pendingCustomAnswers)) {
        if (entry?.interactionId === interactionId) {
          delete current.pendingCustomAnswers[convKey];
        }
      }
      await writeStorageJson(this.#orca, this.#interactionsStorageKey, {
        version: 1,
        updatedAt: now,
        ...current,
      });
    });
  }

  async savePendingCustomAnswer(convKey, entry, {
    now = Date.now(),
    ttlMs = INTERACTION_TTL_MS,
    maxEntries = MAX_STORED_INTERACTIONS,
  } = {}) {
    if (!convKey) return;
    return this.#serializedInteractions(async () => {
      const current = pruneInteractionState(
        await this.#orca.storage.get(this.#interactionsStorageKey),
        { now, ttlMs, maxEntries },
      );
      if (entry && entry.interactionId) {
        const createdAt = Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : now;
        const expiresAt = Number.isFinite(Number(entry.expiresAt))
          ? Number(entry.expiresAt)
          : createdAt + PENDING_CUSTOM_ANSWER_TTL_MS;
        current.pendingCustomAnswers[convKey] = {
          interactionId: String(entry.interactionId),
          questionIndex: Number(entry.questionIndex) || 0,
          createdAt,
          expiresAt,
        };
      } else {
        delete current.pendingCustomAnswers[convKey];
      }
      const next = pruneInteractionState(current, { now, ttlMs, maxEntries });
      await writeStorageJson(this.#orca, this.#interactionsStorageKey, {
        version: 1,
        updatedAt: now,
        ...next,
      });
    });
  }

  async loadSeenMessageIds({ now = Date.now(), ttlMs = SEEN_MESSAGE_TTL_MS, maxEntries = MAX_STORED_SEEN_MESSAGES } = {}) {
    const raw = await this.#orca.storage.get(this.#dedupStorageKey);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : []);
    return pruneSeenMessageEntries(list, { now, ttlMs, maxEntries });
  }

  async saveSeenMessageIds(entries, { now = Date.now(), ttlMs = SEEN_MESSAGE_TTL_MS, maxEntries = MAX_STORED_SEEN_MESSAGES } = {}) {
    return this.#serializedDedup(async () => {
      const pruned = pruneSeenMessageEntries(entries, { now, ttlMs, maxEntries });
      await writeStorageJson(this.#orca, this.#dedupStorageKey, {
        version: 1,
        updatedAt: now,
        entries: pruned,
      });
      return pruned.length;
    });
  }

  async getBinding(convKey) {
    const state = await this.#readState();
    return normalizeBindingRecord(state.bindings[convKey]);
  }

  async setBinding(convKey, binding) {
    return this.#serialized(async () => {
      const state = await this.#readState();
      const prev = normalizeBindingRecord(state.bindings[convKey]);
      const nextRevision = (prev?.revision ?? 0) + 1;
      const cleanBinding = binding && typeof binding === 'object' && !Array.isArray(binding)
        ? sanitizeJsonValue(binding)
        : {};
      state.bindings[convKey] = {
        ...cleanBinding,
        revision: nextRevision,
        updatedAt: Date.now(),
      };
      await writeStorageJson(this.#orca, this.#storageKey, state);
      return state.bindings[convKey];
    });
  }

  /**
   * Compare-and-swap binding update guarded by monotonic `revision`.
   * - `expectedRevision === null | undefined`: succeeds only when no binding exists yet.
   * - Otherwise: succeeds only when the stored binding exists and has `revision === expectedRevision`.
   */
  async setBindingIfRevision(convKey, patch, expectedRevision) {
    return this.#serialized(async () => {
      const state = await this.#readState();
      const current = normalizeBindingRecord(state.bindings[convKey]);
      const currentRevision = current ? current.revision : null;
      const expected = expectedRevision === undefined ? null : expectedRevision;
      if (currentRevision !== expected) {
        return {
          updated: false,
          binding: current,
          revision: currentRevision,
        };
      }
      const nextRevision = (currentRevision ?? 0) + 1;
      const cleanPatch = patch && typeof patch === 'object' && !Array.isArray(patch)
        ? sanitizeJsonValue(patch)
        : {};
      const nextBinding = {
        ...(current ?? {}),
        ...cleanPatch,
        revision: nextRevision,
        updatedAt: Date.now(),
      };
      state.bindings[convKey] = nextBinding;
      await writeStorageJson(this.#orca, this.#storageKey, state);
      return {
        updated: true,
        binding: nextBinding,
        revision: nextRevision,
      };
    });
  }

  async deleteBinding(convKey) {
    return this.#serialized(async () => {
      const state = await this.#readState();
      delete state.bindings[convKey];
      await writeStorageJson(this.#orca, this.#storageKey, state);
    });
  }

  async listBindings() {
    const state = await this.#readState();
    return Object.entries(state.bindings).map(([convKey, value]) => ({
      convKey,
      ...normalizeBindingRecord(value),
    }));
  }

  async rememberTarget(convKey, target) {
    return this.#serialized(async () => {
      const state = await this.#readState();
      const cleanTarget = target && typeof target === 'object' && !Array.isArray(target)
        ? sanitizeJsonValue(target)
        : {};
      const record = {
        ...cleanTarget,
        chatId: cleanTarget.chatId ?? null,
        chatType: cleanTarget.chatType ?? null,
        threadId: cleanTarget.threadId ?? null,
        senderOpenId: cleanTarget.senderOpenId ?? null,
        convKey: String(convKey),
        updatedAt: Date.now(),
      };
      state.targets[convKey] = record;
      state.lastTarget = record;
      await writeStorageJson(this.#orca, this.#storageKey, state);
    });
  }

  async getLastTarget() {
    const state = await this.#readState();
    return state.lastTarget;
  }

  async getLastPrivateTarget() {
    const state = await this.#readState();
    if (state.lastTarget?.chatType === 'p2p' && state.lastTarget?.chatId) {
      return state.lastTarget;
    }
    let best = null;
    for (const target of Object.values(state.targets)) {
      if (target?.chatType === 'p2p' && target?.chatId) {
        if (!best || (target.updatedAt ?? 0) > (best.updatedAt ?? 0)) {
          best = target;
        }
      }
    }
    return best;
  }

  async rememberCardContext(messageId, context) {
    if (typeof messageId !== 'string' || !messageId.trim() || !context?.convKey) return;
    return this.#serialized(async () => {
      const state = await this.#readState();
      state.cardContexts[messageId] = {
        convKey: context.convKey,
        chatId: context.chatId ?? null,
        chatType: context.chatType ?? null,
        threadId: context.threadId ?? null,
        updatedAt: Date.now(),
      };
      const keys = Object.keys(state.cardContexts);
      if (keys.length > MAX_STORED_CARD_CONTEXTS) {
        const sorted = keys.sort((a, b) => (state.cardContexts[a]?.updatedAt ?? 0) - (state.cardContexts[b]?.updatedAt ?? 0));
        const removeCount = keys.length - MAX_STORED_CARD_CONTEXTS;
        for (let i = 0; i < removeCount; i += 1) {
          delete state.cardContexts[sorted[i]];
        }
      }
      await writeStorageJson(this.#orca, this.#storageKey, state);
    });
  }

  async getCardContext(messageId) {
    if (typeof messageId !== 'string' || !messageId.trim()) return null;
    const state = await this.#readState();
    return state.cardContexts[messageId] ?? null;
  }

  async findConvKeyByChatId(chatId, operatorOpenId) {
    const state = await this.#readState();
    if (chatId) {
      // Match chatId in remembered targets FIRST so group/topic clicks are never
      // hijacked by the operator's personal `p2p:<open_id>` binding.
      let matchedKey = null;
      let matchedUpdatedAt = -1;
      for (const [key, target] of Object.entries(state.targets)) {
        if (target?.chatId === chatId) {
          const ts = Number(target.updatedAt ?? 0);
          if (ts >= matchedUpdatedAt) {
            matchedUpdatedAt = ts;
            matchedKey = key;
          }
        }
      }
      if (matchedKey) return matchedKey;
      if (state.bindings[`group:${chatId}`]) return `group:${chatId}`;
      return null;
    }
    if (operatorOpenId && state.bindings[`p2p:${operatorOpenId}`]) {
      return `p2p:${operatorOpenId}`;
    }
    return null;
  }

  async clearAll() {
    await Promise.all([
      this.#serialized(async () => {
        await this.#orca.storage.delete(this.#storageKey);
      }),
      this.#serializedDedup(async () => {
        await this.#orca.storage.delete(this.#dedupStorageKey);
      }),
      this.#serializedSync(async () => {
        await this.#orca.storage.delete(this.#syncStorageKey);
      }),
      this.#serializedInteractions(async () => {
        await this.#orca.storage.delete(this.#interactionsStorageKey);
      }),
    ]);
  }
}
