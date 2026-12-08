import { createHash } from 'node:crypto';

import {
  createDeliveryReceipt,
  trackOutboundArtifactProviderPromise,
} from '../shared/semantic.mjs';
import { t } from '../shared/i18n.mjs';
import {
  FEISHU_MAX_FILE_BYTES,
  FEISHU_MAX_IMAGE_BYTES,
  resolveFeishuFileType,
} from '../shared/outbound-path.mjs';
import {
  degradeExcessMarkdownTables,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_TABLE_LIMIT,
  formatConnectingThinkingText,
  isCardRateLimitError,
  isCardTableLimitError,
  isReplyInThreadUnsupportedError,
  splitMarkdownByJsonBytes,
  splitMarkdownByTableLimit,
  STEP_STREAM_CARD_MAX_TABLES,
  truncateMarkdownByJsonBytes,
} from './feishu-cards.mjs';
import { FlushController } from './flush-controller.mjs';
import { formatFeishuCardMarkdown, isEmailAuditError, maskEmailsForFeishu } from './message-utils.mjs';

const STREAM_ELEMENT_ID = 'stream_md';
const STREAM_STOP_ELEMENT_ID = 'stream_stop_row';
const DEFAULT_INITIAL_TEXT = formatConnectingThinkingText();
const MAX_STREAM_JSON_BYTES = FEISHU_CARD_MAX_BYTES;
const DEFAULT_STREAM_FLUSH_INTERVAL_MS = 600;
const DEFAULT_STREAM_MAX_BACKOFF_MS = 4_000;
const DEFAULT_FINAL_MAX_RETRIES = 3;
const DEFAULT_FINAL_RETRY_BASE_MS = 500;
const MAX_OPERATION_TIMEOUT_MS = 120_000;
const CARD_OPERATION_TIMEOUT_MS = 15_000;
const COT_API = '/open-apis/im/v1/message_cot';

const FILE_DELIVERY_ERRORS = new Map([
  [99991672, ['artifact-permission-required', 'Feishu file delivery requires the im:resource permission.']],
  [234006, ['artifact-too-large', 'The result file exceeds Feishu\'s size limit.']],
  [234010, ['artifact-empty', 'Feishu does not accept empty files.']],
  [230017, ['artifact-provider-rejected', 'Feishu rejected the uploaded file ownership.']],
  [230020, ['artifact-rate-limited', 'Feishu temporarily rate-limited file delivery.']],
  [230049, ['artifact-delivery-uncertain', 'Feishu could not confirm the file message result.']],
  [230055, ['artifact-provider-rejected', 'Feishu rejected the file message type.']],
]);

function assertApiSuccess(operation, response) {
  if (response?.code && response.code !== 0) {
    throw new Error(`${operation} failed: ${response.msg || response.code}`);
  }
  return response;
}

function providerErrorCode(cause) {
  const pending = [cause];
  const seen = new Set();
  let fallback;
  while (pending.length > 0) {
    const value = pending.shift();
    if (!value || seen.has(value)) continue;
    if (typeof value === 'object') seen.add(value);
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    const code = Number(value?.code);
    if (Number.isFinite(code) && code !== 0) {
      if (FILE_DELIVERY_ERRORS.has(code)) return code;
      fallback ??= code;
    }
    pending.push(value?.response?.data, value?.data, value?.error, value?.cause);
  }
  return fallback;
}

function fileDeliveryError(stage, cause, providerCode, { uncertain = false } = {}) {
  const explicitCode = providerCode === undefined || providerCode === null
    ? undefined
    : Number(providerCode);
  const code = Number.isFinite(explicitCode) && explicitCode !== 0
    ? explicitCode
    : providerErrorCode(cause);
  const fallback = Number.isFinite(code)
    ? ['artifact-provider-rejected', `Feishu rejected file ${stage}.`]
    : uncertain
      ? ['artifact-delivery-uncertain', 'Feishu could not confirm the file message result.']
      : ['artifact-provider-failed', `Feishu file ${stage} failed.`];
  const [errorCode, message] = FILE_DELIVERY_ERRORS.get(code) ?? fallback;
  const error = new Error(message, { cause });
  error.code = errorCode;
  if (Number.isFinite(code)) error.providerCode = code;
  return error;
}

function boundedOperationTimeout(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_OPERATION_TIMEOUT_MS) {
    throw new TypeError(`${name} must be an integer between 1 and ${MAX_OPERATION_TIMEOUT_MS}`);
  }
  return value;
}

function abortReason(signal) {
  return signal?.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function operationTimeout(stage) {
  const error = new Error(`Feishu ${stage} timed out.`);
  error.code = 'provider-timeout';
  return error;
}

// Bound the caller's wait even when the SDK does not honor cancellation.
export function waitForFeishuOperation(operation, { signal, timeoutMs, stage = 'request' }) {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const operationSignal = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      operationSignal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(
      reject,
      signal?.aborted ? abortReason(signal) : operationTimeout(stage),
    );
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    operationSignal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve().then(() => {
      operationSignal.throwIfAborted();
      return operation(operationSignal);
    }).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
    if (operationSignal.aborted) onAbort();
  });
}

function waitForFileOperation(operation, { stage, ...options }) {
  return waitForFeishuOperation(operation, { ...options, stage: `file ${stage}` });
}

function deliveryUuid(file, chatId, messageType) {
  const seed = `${file.deliveryKey}\u0000${chatId}`;
  const digest = createHash('sha256')
    .update(messageType === 'file' ? seed : `${seed}\u0000${messageType}`)
    .digest('hex')
    .slice(0, 40);
  return `orcaim_${digest}`;
}

function summaryOf(text) {
  const summary = String(text ?? '').replace(/\s+/g, ' ').trim();
  return summary.length <= 50 ? summary : `${streamTextPrefix(summary, 49)}…`;
}

function streamTextPrefix(text, maxChars) {
  let end = Math.min(text.length, maxChars);
  // Keep a UTF-16 surrogate pair together when the limit lands inside an emoji.
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
  return text.slice(0, end);
}

function measureStreamCardJsonBytes(content) {
  const cardPayloadBytes = Buffer.byteLength(
    JSON.stringify(streamingCard(String(content ?? ''))),
    'utf8',
  );
  const elementPayloadBytes = Buffer.byteLength(
    JSON.stringify({
      content: String(content ?? ''),
      sequence: 999999,
      uuid: 'content_card_000000000000000000000000_999999',
    }),
    'utf8',
  );
  return Math.max(cardPayloadBytes, elementPayloadBytes);
}

function streamPreview(text, maxBytes = MAX_STREAM_JSON_BYTES) {
  const formatted = formatFeishuCardMarkdown(String(text ?? ''));
  const tableLimited = splitMarkdownByTableLimit(formatted, STEP_STREAM_CARD_MAX_TABLES);
  const candidate = degradeExcessMarkdownTables(tableLimited[0] ?? '', FEISHU_CARD_TABLE_LIMIT);
  const hasOverflowTables = tableLimited.length > 1;
  const notice = `\n\n${t('内容较长，生成完成后将分段发送完整回答。')}`;
  if (measureStreamCardJsonBytes(candidate) > maxBytes) {
    return truncateMarkdownByJsonBytes(candidate, maxBytes, {
      measureBytes: measureStreamCardJsonBytes,
      suffix: notice,
    });
  }
  if (hasOverflowTables) {
    const withNotice = candidate + notice;
    return measureStreamCardJsonBytes(withNotice) <= maxBytes
      ? withNotice
      : truncateMarkdownByJsonBytes(candidate, maxBytes, {
          measureBytes: measureStreamCardJsonBytes,
          suffix: notice,
        });
  }
  return candidate;
}

export function splitStreamContent(text, maxBytes = MAX_STREAM_JSON_BYTES) {
  const formatted = formatFeishuCardMarkdown(String(text ?? ''));
  const tableParts = splitMarkdownByTableLimit(formatted, STEP_STREAM_CARD_MAX_TABLES);
  const chunks = [];
  for (const part of tableParts) {
    const safePart = degradeExcessMarkdownTables(part, FEISHU_CARD_TABLE_LIMIT);
    const byteChunks = splitMarkdownByJsonBytes(safePart, maxBytes, measureStreamCardJsonBytes);
    for (const chunk of byteChunks) {
      if (chunk) chunks.push(chunk);
    }
  }
  return chunks.length > 0 ? chunks : [''];
}

function streamingCard(initialText, { stopAction = null, summary = null } = {}) {
  const elements = [{
    tag: 'markdown',
    element_id: STREAM_ELEMENT_ID,
    content: initialText,
  }];
  if (typeof stopAction === 'string' && stopAction.trim()) {
    elements.push({
      tag: 'column_set',
      element_id: STREAM_STOP_ELEMENT_ID,
      flex_mode: 'none',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '⏹ 终止' },
          type: 'danger',
          width: 'fill',
          behaviors: [{ type: 'callback', value: { action: stopAction.trim() } }],
        }],
      }],
    });
  }
  const summaryText = (typeof summary === 'string' && summary.trim())
    ? summary.trim()
    : t('正在生成…');
  return {
    schema: '2.0',
    config: {
      streaming_mode: true,
      summary: { content: summaryText },
      streaming_config: {
        print_frequency_ms: { default: 70 },
        print_step: { default: 1 },
        print_strategy: 'fast',
      },
    },
    body: {
      elements,
    },
  };
}

export class VerifiedFeishuChannel {
  #client;
  #initialText;
  #cardOperationTimeoutMs;
  #fileUploadTimeoutMs;
  #fileMessageTimeoutMs;
  #streamFlushIntervalMs;
  #streamMaxBackoffMs;
  #finalMaxRetries;
  #finalRetryBaseMs;
  #now;
  #setTimeoutFn;
  #clearTimeoutFn;

  constructor({
    client,
    initialText,
    cardOperationTimeoutMs = CARD_OPERATION_TIMEOUT_MS,
    fileUploadTimeoutMs = MAX_OPERATION_TIMEOUT_MS,
    fileMessageTimeoutMs = MAX_OPERATION_TIMEOUT_MS,
    streamFlushIntervalMs = DEFAULT_STREAM_FLUSH_INTERVAL_MS,
    streamMaxBackoffMs = DEFAULT_STREAM_MAX_BACKOFF_MS,
    finalMaxRetries = DEFAULT_FINAL_MAX_RETRIES,
    finalRetryBaseMs = DEFAULT_FINAL_RETRY_BASE_MS,
    now,
    setTimeoutFn,
    clearTimeoutFn,
  }) {
    this.#client = client;
    this.#cardOperationTimeoutMs = boundedOperationTimeout(cardOperationTimeoutMs, 'cardOperationTimeoutMs');
    this.#initialText = String(initialText ?? t(DEFAULT_INITIAL_TEXT)) || '…';
    this.#fileUploadTimeoutMs = boundedOperationTimeout(fileUploadTimeoutMs, 'fileUploadTimeoutMs');
    this.#fileMessageTimeoutMs = boundedOperationTimeout(fileMessageTimeoutMs, 'fileMessageTimeoutMs');
    this.#streamFlushIntervalMs = Math.max(0, Number(streamFlushIntervalMs ?? DEFAULT_STREAM_FLUSH_INTERVAL_MS));
    this.#streamMaxBackoffMs = Math.max(this.#streamFlushIntervalMs, Number(streamMaxBackoffMs ?? DEFAULT_STREAM_MAX_BACKOFF_MS));
    this.#finalMaxRetries = Math.max(0, Math.round(Number(finalMaxRetries ?? DEFAULT_FINAL_MAX_RETRIES)));
    this.#finalRetryBaseMs = Math.max(1, Number(finalRetryBaseMs ?? DEFAULT_FINAL_RETRY_BASE_MS));
    this.#now = typeof now === 'function' ? now : undefined;
    this.#setTimeoutFn = typeof setTimeoutFn === 'function' ? setTimeoutFn : undefined;
    this.#clearTimeoutFn = typeof clearTimeoutFn === 'function' ? clearTimeoutFn : undefined;
  }

  async stream(chatId, input, options = {}) {
    if (typeof input?.markdown !== 'function') {
      throw new Error('Feishu stream requires a markdown producer');
    }

    const cards = [];
    const answerCards = new Set();
    const signal = options.signal;
    let activeCard = null;
    let rotating = false;
    let awaitingPresentation = false;
    let skipFinalFlush = false;
    let writeQueue = Promise.resolve();
    const enqueue = (job) => {
      const run = writeQueue.then(job, job);
      writeQueue = run.catch(() => undefined);
      return run;
    };

    const turnInitialText = (typeof options.initialText === 'string' && options.initialText.trim())
      ? options.initialText.trim()
      : this.#initialText;

    const ensureActiveCard = async () => {
      if (!rotating) return activeCard;
      activeCard = await this.#createStreamCard(chatId, options);
      activeView = turnInitialText;
      activeTextPrefix = null;
      cards.push(activeCard);
      rotating = false;
      return activeCard;
    };

    let lastContent = turnInitialText;
    let lastContentIsTransient = true;
    let activeView = lastContent;
    let activeTextPrefix = null;
    let frozenContent = null;

    const flushController = new FlushController({
      minIntervalMs: this.#streamFlushIntervalMs,
      maxBackoffMs: this.#streamMaxBackoffMs,
      finalMaxRetries: this.#finalMaxRetries,
      finalRetryBaseMs: this.#finalRetryBaseMs,
      isRateLimitError: isCardRateLimitError,
      now: this.#now,
      setTimeoutFn: this.#setTimeoutFn,
      clearTimeoutFn: this.#clearTimeoutFn,
      onIntermediateError: (err, { rateLimited, nextIntervalMs }) => {
        if (rateLimited) {
          console.warn(
            `[orca-feishu-im] Feishu stream card rate-limited (230020); backing off to ${nextIntervalMs}ms without aborting stream`,
          );
        } else {
          console.warn('[orca-feishu-im] transient stream preview update failed:', err?.message || err);
        }
      },
      flush: async (job, { isFinal }) => {
        if (signal?.aborted) return;
        if (job.kind === 'preview') {
          if (awaitingPresentation) return;
          const card = await ensureActiveCard();
          await this.#updateStreamCard(card, job.preview, signal);
          return;
        }
        if (job.kind === 'answer') {
          answerCards.add(job.card);
          await this.#updateStreamCard(job.card, job.content, signal);
          return;
        }
        if (job.kind === 'finish') {
          await this.#finishStreamCard(job.card, signal);
          return;
        }
        if (isFinal && job.kind === 'final_chunks') {
          for (const [index, chunk] of job.chunks.entries()) {
            const card = index === 0
              ? await ensureActiveCard()
              : await this.#createStreamCard(chatId, options);
            if (index > 0) cards.push(card);
            answerCards.add(card);
            await this.#updateStreamCard(card, chunk, signal);
            await this.#finishStreamCard(card, signal);
          }
        }
      },
    });

    const writeAnswer = async (card, content) => {
      answerCards.add(card);
      await flushController.flushFinal({ kind: 'answer', card, content });
    };

    try {
      activeCard = await this.#createStreamCard(chatId, options);
      cards.push(activeCard);

      const applyFrozenDedup = (next) => {
        if (frozenContent === null || !next.startsWith(frozenContent)) return next;
        const rest = next.slice(frozenContent.length);
        return rest.trim().length > 0 ? rest : '';
      };
      const shownPrefixOf = (text) => {
        const notice = `\n\n${t('内容较长，生成完成后将分段发送完整回答。')}`;
        return measureStreamCardJsonBytes(text) <= MAX_STREAM_JSON_BYTES
          ? text
          : truncateMarkdownByJsonBytes(text, MAX_STREAM_JSON_BYTES, {
              measureBytes: measureStreamCardJsonBytes,
              suffix: notice,
            }).slice(0, -notice.length);
      };
      const controller = {
        get messageId() {
          return activeCard.messageId;
        },
        get rotated() {
          return rotating;
        },
        skipFinalCard: () => {
          skipFinalFlush = true;
        },
        interactionPresented: () => {
          awaitingPresentation = false;
        },
        rotate: () => enqueue(async () => {
          if (rotating) return;
          rotating = true;
          awaitingPresentation = true;
          flushController.clearPending();
          await flushController.waitForInFlight();
          flushController.clearPending();
          const shownPrefix = shownPrefixOf(activeView);
          try {
            await this.#updateStreamCard(
              activeCard,
              `${streamPreview(shownPrefix)}\n\n${t('⤵️ 最终结果见下方')}`,
              signal,
            );
            if (activeTextPrefix !== null) frozenContent = activeTextPrefix;
            await this.#finishStreamCard(activeCard, signal);
          } catch (error) {
            console.warn('[orca-feishu-im] unable to finalize the superseded stream card:', error.message);
          }
        }),
        setContent: (content, { transient = false, final = false } = {}) => enqueue(async () => {
          const next = String(content ?? '') || '…';
          lastContent = next;
          lastContentIsTransient = transient;
          const visible = transient ? next : applyFrozenDedup(next);
          if (visible === '') return;
          if (awaitingPresentation) return;
          const preview = streamPreview(visible);
          activeView = visible;
          const previousPrefix = frozenContent !== null && next.startsWith(frozenContent)
            ? frozenContent
            : '';
          activeTextPrefix = transient ? null : previousPrefix + shownPrefixOf(visible);
          if (final) {
            const card = await ensureActiveCard();
            await writeAnswer(card, preview);
          } else {
            flushController.schedule({ kind: 'preview', preview });
          }
        }),
      };

      await input.markdown(controller);
      await enqueue(async () => {
        awaitingPresentation = false;
        if (skipFinalFlush && rotating) {
          await flushController.waitForInFlight();
          return;
        }
        const finalView = (lastContentIsTransient ? lastContent : applyFrozenDedup(lastContent))
          || lastContent;
        const chunks = splitStreamContent(finalView);
        const finalCardOpts = { ...options, stopAction: null };
        for (const [index, chunk] of chunks.entries()) {
          const card = index === 0
            ? await ensureActiveCard()
            : await this.#createStreamCard(chatId, finalCardOpts);
          if (index > 0) cards.push(card);
          await writeAnswer(card, chunk);
          await flushController.flushFinal({ kind: 'finish', card });
        }
      });
      return {
        messageId: cards[0].messageId,
        providerMessageIds: cards.map((card) => card.messageId),
      };
    } catch (error) {
      flushController.cancel();
      // Only a confirmed recall makes it safe to resend a possibly visible
      // answer. Placeholder-only failures can still use the text fallback.
      const recalls = await Promise.all(cards.map(async (card) => (
        await this.#recall(card.messageId) || !answerCards.has(card)
      )));
      if (recalls.some((recalled) => !recalled)) {
        const uncertain = new Error('Feishu could not confirm the streaming answer or recall.', { cause: error });
        uncertain.code = 'channel-delivery-uncertain';
        uncertain.deliveryOutcome = 'unknown';
        throw uncertain;
      }
      throw error;
    } finally {
      flushController.dispose();
    }
  }

  async uploadImage(bytes, { signal } = {}) {
    signal?.throwIfAborted();
    if (!Buffer.isBuffer(bytes)) {
      throw new TypeError('Image bytes Buffer is required');
    }
    if (bytes.length === 0) {
      throw Object.assign(new Error('飞书不支持上传 0 字节空图片。'), { code: 'file_empty' });
    }
    if (bytes.length > FEISHU_MAX_IMAGE_BYTES) {
      throw Object.assign(
        new Error(`图片大小超过飞书 10 MiB 上限（${Math.round((bytes.length / (1024 * 1024)) * 10) / 10} MiB）。`),
        { code: 'file_too_large' },
      );
    }
    let uploaded;
    try {
      uploaded = await waitForFileOperation((operationSignal) => {
        operationSignal.throwIfAborted();
        return this.#client.im.v1.image.create({
          data: {
            image_type: 'message',
            image: bytes,
          },
        });
      }, {
        signal,
        timeoutMs: this.#fileUploadTimeoutMs,
        stage: 'upload',
      });
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw fileDeliveryError('upload', error);
    }
    const imageKey = uploaded?.image_key ?? uploaded?.data?.image_key;
    if (typeof imageKey !== 'string' || !imageKey) {
      throw fileDeliveryError('upload', undefined, uploaded?.code);
    }
    return imageKey;
  }

  async sendFile(chatId, file, {
    receiveIdType = 'chat_id',
    replyTo,
    signal,
    replyInThread = false,
    onReplyThreadId,
    fileType,
    durationMs,
  } = {}) {
    return this.#sendArtifact(chatId, file, {
      receiveIdType,
      replyTo,
      signal,
      replyInThread,
      onReplyThreadId,
      fileType,
      durationMs,
      messageType: 'file',
      presentation: 'feishu-file',
    });
  }

  async sendImage(chatId, file, {
    receiveIdType = 'chat_id',
    replyTo,
    signal,
    replyInThread = false,
    onReplyThreadId,
  } = {}) {
    return this.#sendArtifact(chatId, file, {
      receiveIdType,
      replyTo,
      signal,
      replyInThread,
      onReplyThreadId,
      messageType: 'image',
      presentation: 'feishu-image',
    });
  }

  /** Open one native Feishu thinking-process message. */
  async createCot(chatId, { replyTo, hidden = false } = {}) {
    const response = assertApiSuccess('Feishu message_cot.create', await this.#client.request({
      method: 'POST',
      url: `${COT_API}?receive_id_type=chat_id`,
      data: {
        receive_id: chatId,
        ...(replyTo ? { origin_message_id: replyTo } : {}),
        cot_hidden: hidden === true,
        enable_badge: false,
        update_feed_rank: false,
      },
    }));
    const cotId = response?.data?.cot_id;
    const messageId = response?.data?.message_id;
    if (!cotId || !messageId) {
      throw new Error('Feishu message_cot.create returned no cot_id/message_id');
    }
    return { cotId, messageId };
  }

  /** Append ordered AG-UI events to one native thinking process. */
  async writeCotEvents(handle, events) {
    assertApiSuccess('Feishu message_cot.write', await this.#client.request({
      method: 'PUT',
      url: COT_API,
      data: {
        events,
        message_id: handle.messageId,
        cot_id: handle.cotId,
      },
    }));
  }

  async #sendArtifact(chatId, file, {
    receiveIdType = 'chat_id',
    replyTo,
    signal,
    replyInThread = false,
    onReplyThreadId,
    fileType,
    durationMs,
    messageType,
    presentation,
  }) {
    signal?.throwIfAborted();
    if (!replyTo && (typeof chatId !== 'string' || !chatId)) throw new TypeError('chatId is required');
    if (!file || typeof file !== 'object'
      || typeof file.artifactId !== 'string' || !file.artifactId
      || typeof file.deliveryKey !== 'string' || !file.deliveryKey
      || typeof file.fileName !== 'string' || !file.fileName
      || !Buffer.isBuffer(file.bytes)) {
      throw new TypeError('A materialized result file is required');
    }
    if (file.bytes.length === 0) {
      throw Object.assign(new Error('飞书不支持发送 0 字节空文件。'), { code: 'file_empty' });
    }
    const maxBytes = messageType === 'image' ? FEISHU_MAX_IMAGE_BYTES : FEISHU_MAX_FILE_BYTES;
    if (file.bytes.length > maxBytes) {
      const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
      const actualMb = Math.round((file.bytes.length / (1024 * 1024)) * 10) / 10;
      throw Object.assign(
        new Error(`${messageType === 'image' ? '图片' : '文件'}大小 ${actualMb} MiB 超过飞书上限（${limitMb} MiB）。`),
        { code: 'file_too_large' },
      );
    }

    const resolvedFileType = messageType === 'image'
      ? 'image'
      : resolveFeishuFileType(file.fileName, fileType ?? file.fileType);
    const parsedDuration = Number(durationMs ?? file.durationMs);
    const includeDuration = (resolvedFileType === 'mp4' || resolvedFileType === 'opus')
      && Number.isFinite(parsedDuration)
      && parsedDuration > 0;
    const normalizedReceiveIdType = receiveIdType === 'open_id' ? 'open_id' : 'chat_id';

    let uploaded;
    try {
      uploaded = await waitForFileOperation((operationSignal) => {
        operationSignal.throwIfAborted();
        const pending = messageType === 'image'
          ? this.#client.im.v1.image.create({
              data: {
                image_type: 'message',
                image: file.bytes,
              },
            })
          : this.#client.im.v1.file.create({
              data: {
                file_type: resolvedFileType,
                file_name: file.fileName,
                ...(includeDuration ? { duration: Math.round(parsedDuration) } : {}),
                file: file.bytes,
              },
            });
        trackOutboundArtifactProviderPromise(file, pending);
        return pending;
      }, {
        signal,
        timeoutMs: this.#fileUploadTimeoutMs,
        stage: 'upload',
      });
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw fileDeliveryError('upload', error);
    }
    signal?.throwIfAborted();
    const resourceKey = messageType === 'image'
      ? uploaded?.image_key ?? uploaded?.data?.image_key
      : uploaded?.file_key ?? uploaded?.data?.file_key;
    if (typeof resourceKey !== 'string' || !resourceKey) {
      throw fileDeliveryError('upload', undefined, uploaded?.code);
    }

    const uuid = deliveryUuid(file, chatId || replyTo, messageType);
    const content = JSON.stringify(messageType === 'image'
      ? { image_key: resourceKey }
      : { file_key: resourceKey });
    let effectiveReplyInThread = replyInThread === true;
    let retriedWithoutThread = false;
    const send = (inThread) => {
      const request = replyTo
        ? {
            path: { message_id: replyTo },
            data: {
              msg_type: messageType,
              content,
              uuid,
              ...(inThread ? { reply_in_thread: true } : {}),
            },
          }
        : {
            params: { receive_id_type: normalizedReceiveIdType },
            data: { receive_id: chatId, msg_type: messageType, content, uuid },
          };
      const pending = replyTo
        ? this.#client.im.v1.message.reply(request)
        : this.#client.im.v1.message.create(request);
      trackOutboundArtifactProviderPromise(file, pending);
      return pending;
    };

    let response;
    try {
      response = await waitForFileOperation(async (operationSignal) => {
        operationSignal.throwIfAborted();
        const attemptSend = async () => {
          while (true) {
            try {
              const res = await send(effectiveReplyInThread);
              if (
                replyTo
                && effectiveReplyInThread
                && !retriedWithoutThread
                && Number.isFinite(Number(res?.code))
                && Number(res.code) !== 0
                && isReplyInThreadUnsupportedError(res)
              ) {
                retriedWithoutThread = true;
                effectiveReplyInThread = false;
                continue;
              }
              return res;
            } catch (error) {
              if (
                replyTo
                && effectiveReplyInThread
                && !retriedWithoutThread
                && isReplyInThreadUnsupportedError(error)
              ) {
                retriedWithoutThread = true;
                effectiveReplyInThread = false;
                continue;
              }
              throw error;
            }
          }
        };

        let result;
        try {
          result = await attemptSend();
        } catch (error) {
          if (providerErrorCode(error) !== 230049) throw error;
          result = { code: 230049 };
        }
        operationSignal.throwIfAborted();

        // Feishu documents 230049 as an uncertain asynchronous send result.
        // Reuse the same resource key and UUID once so the provider can deduplicate.
        if (Number(result?.code) === 230049) {
          result = await attemptSend();
          operationSignal.throwIfAborted();
        }
        return result;
      }, {
        signal,
        timeoutMs: this.#fileMessageTimeoutMs,
        stage: 'message send',
      });
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw fileDeliveryError('message send', error, undefined, { uncertain: true });
    }
    if (Number.isFinite(Number(response?.code)) && Number(response.code) !== 0) {
      throw fileDeliveryError('message send', undefined, response.code, { uncertain: true });
    }
    const messageId = response?.data?.message_id;
    if (typeof messageId !== 'string' || !messageId) {
      throw fileDeliveryError('message send', undefined, undefined, { uncertain: true });
    }
    if (replyTo && typeof onReplyThreadId === 'function') {
      if (retriedWithoutThread) {
        await onReplyThreadId(null, { messageId, fallbackNonThread: true });
      } else if (effectiveReplyInThread) {
        // The reply itself opens the topic, and the response reports its
        // thread_id only sometimes (a direct-chat topic comes back without one).
        // Hand over what we have and let the bridge read it back when missing.
        const threadId = response?.data?.thread_id;
        await onReplyThreadId(typeof threadId === 'string' && threadId ? threadId : null, {
          messageId,
          fallbackNonThread: false,
        });
      }
    }
    const receipt = createDeliveryReceipt({
      deliveryId: file.deliveryKey,
      presentation,
      providerMessageIds: [messageId],
      artifacts: [{
        artifactId: file.artifactId,
        outcome: 'sent',
      }],
    });
    return {
      ...receipt,
      messageId,
      resourceKey,
      ...(messageType === 'image' ? { imageKey: resourceKey } : { fileKey: resourceKey }),
      fileName: file.fileName,
      bytes: file.bytes.length,
      fileType: resolvedFileType,
    };
  }

  #cardOperation(operation, stage, signal) {
    // Bound SDK waits so a silent request cannot block progress or text fallback.
    return waitForFeishuOperation(operation, { timeoutMs: this.#cardOperationTimeoutMs, stage, signal });
  }

  async #createStreamCard(chatId, options = {}) {
    const rawInitial = (typeof options.initialText === 'string' && options.initialText.trim())
      ? options.initialText.trim()
      : this.#initialText;
    const content = streamPreview(rawInitial);
    const stopAction = typeof options.stopAction === 'string' && options.stopAction.trim()
      ? options.stopAction.trim()
      : null;
    const summary = typeof options.summary === 'string' && options.summary.trim()
      ? options.summary.trim()
      : null;
    const response = assertApiSuccess('Feishu card.create', await this.#cardOperation(() => this.#client.cardkit.v1.card.create({
      data: {
        type: 'card_json',
        data: JSON.stringify(streamingCard(content, { stopAction, summary })),
      },
    }), 'card.create', options.signal));
    const cardId = response?.data?.card_id;
    if (!cardId) throw new Error('Feishu card.create returned no card_id');
    const messageId = await this.#sendCard(chatId, cardId, options);
    const card = { cardId, messageId, content, sequence: 0, hasStopButton: Boolean(stopAction) };
    if (typeof options.onCardCreated === 'function') {
      await Promise.resolve(options.onCardCreated(card)).catch(() => {});
    }
    return card;
  }

  async #updateStreamCard(card, content, signal) {
    let effectiveContent = card.degradeAllTables
      ? degradeExcessMarkdownTables(content, 0)
      : content;
    if (card.maskEmails) {
      effectiveContent = maskEmailsForFeishu(effectiveContent);
    }
    if (effectiveContent === card.content) return;
    const sendContent = async (body) => {
      const response = await this.#cardOperation(() => this.#client.cardkit.v1.cardElement.content({
        path: { card_id: card.cardId, element_id: STREAM_ELEMENT_ID },
        data: {
          content: body,
          sequence: ++card.sequence,
          uuid: `content_${card.cardId}_${card.sequence}`,
        },
      }), 'cardElement.content', signal);
      return assertApiSuccess('Feishu cardElement.content', response);
    };

    let currentBody = effectiveContent;
    let retriedTable = false;
    let retriedEmail = false;
    while (true) {
      try {
        await sendContent(currentBody);
        card.content = currentBody;
        return;
      } catch (error) {
        if (!retriedTable && isCardTableLimitError(error)) {
          const degraded = degradeExcessMarkdownTables(currentBody, 0);
          if (degraded !== currentBody) {
            retriedTable = true;
            card.degradeAllTables = true;
            currentBody = degraded;
            continue;
          }
        }
        if (!retriedEmail && isEmailAuditError(error)) {
          const masked = maskEmailsForFeishu(currentBody);
          if (masked !== currentBody) {
            retriedEmail = true;
            card.maskEmails = true;
            currentBody = masked;
            continue;
          }
        }
        throw error;
      }
    }
  }

  async #finishStreamCard(card, signal) {
    if (card.hasStopButton && typeof this.#client?.cardkit?.v1?.cardElement?.delete === 'function') {
      card.hasStopButton = false;
      try {
        await this.#cardOperation(() => this.#client.cardkit.v1.cardElement.delete({
          path: { card_id: card.cardId, element_id: STREAM_STOP_ELEMENT_ID },
          data: {
            sequence: ++card.sequence,
            uuid: `delstop_${card.cardId}_${card.sequence}`,
          },
        }), 'cardElement.delete', signal);
      } catch {
        // Best-effort cleanup of the stop button; never block finishing the card
      }
    }
    const sendSettings = async (summaryText) => {
      const response = await this.#cardOperation(() => this.#client.cardkit.v1.card.settings({
        path: { card_id: card.cardId },
        data: {
          settings: JSON.stringify({
            config: {
              streaming_mode: false,
              summary: { content: summaryText || t('回答完成') },
            },
          }),
          sequence: ++card.sequence,
          uuid: `settings_${card.cardId}_${card.sequence}`,
        },
      }), 'card.settings', signal);
      return assertApiSuccess('Feishu card.settings', response);
    };

    const rawSummary = summaryOf(card.content) || t('回答完成');
    try {
      await sendSettings(rawSummary);
    } catch (error) {
      if (isEmailAuditError(error)) {
        const maskedSummary = maskEmailsForFeishu(rawSummary);
        if (maskedSummary !== rawSummary) {
          await sendSettings(maskedSummary);
          return;
        }
      }
      throw error;
    }
  }

  async #sendCard(chatId, cardId, options = {}) {
    const replyTo = options.replyTo;
    let effectiveReplyInThread = typeof options.getReplyInThread === 'function'
      ? options.getReplyInThread() === true
      : options.replyInThread === true;
    let retriedWithoutThread = false;
    const content = JSON.stringify({ type: 'card', data: { card_id: cardId } });

    const sendOnce = async (inThread) => {
      let request;
      try {
        return await this.#cardOperation(() => {
          request = Promise.resolve(replyTo
            ? this.#client.im.v1.message.reply({
              path: { message_id: replyTo },
              data: {
                msg_type: 'interactive',
                content,
                ...(inThread ? { reply_in_thread: true } : {}),
              },
            })
            : this.#client.im.v1.message.create({
              params: { receive_id_type: 'chat_id' },
              data: { receive_id: chatId, msg_type: 'interactive', content },
            }));
          return request;
        }, 'card message send', options.signal);
      } catch (error) {
        if (request && (error?.code === 'provider-timeout' || options.signal?.aborted)) {
          void request.then((late) => {
            if (late?.code === 0 && late.data?.message_id) {
              return this.#recall(late.data.message_id, 'late streaming placeholder');
            }
          }, () => undefined);
        }
        throw error;
      }
    };

    let response;
    while (true) {
      try {
        response = await sendOnce(effectiveReplyInThread);
        if (response?.code && response.code !== 0) {
          if (replyTo && effectiveReplyInThread && !retriedWithoutThread && isReplyInThreadUnsupportedError(response)) {
            retriedWithoutThread = true;
            effectiveReplyInThread = false;
            continue;
          }
          assertApiSuccess('Feishu message send', response);
        }
        break;
      } catch (error) {
        if (replyTo && effectiveReplyInThread && !retriedWithoutThread && isReplyInThreadUnsupportedError(error)) {
          retriedWithoutThread = true;
          effectiveReplyInThread = false;
          continue;
        }
        throw error;
      }
    }

    assertApiSuccess('Feishu message send', response);
    const messageId = response?.data?.message_id;
    if (!messageId) throw new Error('Feishu message send returned no message_id');
    if (replyTo && typeof options.onReplyThreadId === 'function') {
      if (retriedWithoutThread) {
        await options.onReplyThreadId(null, { messageId, fallbackNonThread: true });
      } else if (effectiveReplyInThread) {
        const threadId = response?.data?.thread_id;
        await options.onReplyThreadId(typeof threadId === 'string' && threadId ? threadId : null, {
          messageId,
          fallbackNonThread: false,
        });
      }
    }
    return messageId;
  }

  async #recall(messageId, label = 'streaming card') {
    try {
      const response = await this.#cardOperation(() => this.#client.im.v1.message.delete({
        path: { message_id: messageId },
      }), 'card message delete');
      assertApiSuccess('Feishu message delete', response);
      // Missing/malformed success cannot prove a message disappeared.
      return response?.code === 0;
    } catch (error) {
      console.warn('[bridge] unable to recall message:', label, error.message);
      return false;
    }
  }

  async addReaction(messageId, emojiType) {
    const response = assertApiSuccess('Feishu reaction.create', await this.#client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    }));
    const reactionId = response?.data?.reaction_id;
    if (!reactionId) throw new Error('Feishu reaction.create returned no reaction_id');
    return reactionId;
  }

  /** Delete one previously sent message (step-push heartbeat cleanup). */
  async recallMessage(messageId) {
    return this.#recall(messageId, 'thinking status heartbeat');
  }

  async removeReaction(messageId, reactionId) {
    assertApiSuccess('Feishu reaction.delete', await this.#client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    }));
  }
}
