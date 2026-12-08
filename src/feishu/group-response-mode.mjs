export const FEISHU_GROUP_RESPONSE_MODES = Object.freeze({
  MENTION: 'mention',
  ALL: 'all',
});

export const FEISHU_GROUP_REPLY_IN_THREAD = Object.freeze({
  ALWAYS: 'always',
  TOPIC_ONLY: 'topic_only',
});

export function normalizeFeishuGroupResponseMode(value) {
  return value === FEISHU_GROUP_RESPONSE_MODES.ALL
    ? FEISHU_GROUP_RESPONSE_MODES.ALL
    : FEISHU_GROUP_RESPONSE_MODES.MENTION;
}

export function isFeishuGroupResponseMode(value) {
  return value === FEISHU_GROUP_RESPONSE_MODES.MENTION
    || value === FEISHU_GROUP_RESPONSE_MODES.ALL;
}

export function normalizeFeishuGroupReplyInThread(value) {
  if (value === false || value === FEISHU_GROUP_REPLY_IN_THREAD.TOPIC_ONLY) {
    return FEISHU_GROUP_REPLY_IN_THREAD.TOPIC_ONLY;
  }
  if (typeof value === 'string' && value.trim().toLowerCase() === FEISHU_GROUP_REPLY_IN_THREAD.TOPIC_ONLY) {
    return FEISHU_GROUP_REPLY_IN_THREAD.TOPIC_ONLY;
  }
  return FEISHU_GROUP_REPLY_IN_THREAD.ALWAYS;
}

export function isFeishuGroupReplyInThread(value) {
  return value === FEISHU_GROUP_REPLY_IN_THREAD.ALWAYS
    || value === FEISHU_GROUP_REPLY_IN_THREAD.TOPIC_ONLY;
}
