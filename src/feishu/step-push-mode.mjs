// Presentation & step-push mode helpers adapted from xmanrui/dsh-im (MIT).

export const FEISHU_STEP_PUSH_MODES = Object.freeze({
  STREAMING_CARD: 'streaming_card',
  STEP_PUSH: 'step_push',
  POST: 'post',
  LIVE_COT: 'live_cot',
});

export const DEFAULT_FEISHU_STEP_PUSH_MODE = FEISHU_STEP_PUSH_MODES.STREAMING_CARD;

export const DEFAULT_FEISHU_STEP_CARD_PANELS = Object.freeze({
  thinkingExpanded: false,
  toolsExpanded: true,
});

export function normalizeFeishuStepCardPanels(value) {
  return Object.freeze({
    thinkingExpanded: typeof value?.thinkingExpanded === 'boolean'
      ? value.thinkingExpanded
      : DEFAULT_FEISHU_STEP_CARD_PANELS.thinkingExpanded,
    toolsExpanded: typeof value?.toolsExpanded === 'boolean'
      ? value.toolsExpanded
      : DEFAULT_FEISHU_STEP_CARD_PANELS.toolsExpanded,
  });
}

export function isFeishuStepCardPanels(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((key) => key === 'thinkingExpanded' || key === 'toolsExpanded')
    && typeof value.thinkingExpanded === 'boolean'
    && typeof value.toolsExpanded === 'boolean';
}

export function normalizeFeishuStepPushMode(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase().replaceAll('-', '_') : '';
  if (normalized === FEISHU_STEP_PUSH_MODES.STREAMING_CARD || normalized === 'streaming') {
    return FEISHU_STEP_PUSH_MODES.STREAMING_CARD;
  }
  if (normalized === FEISHU_STEP_PUSH_MODES.STEP_PUSH || normalized === 'step') {
    return FEISHU_STEP_PUSH_MODES.STEP_PUSH;
  }
  if (normalized === FEISHU_STEP_PUSH_MODES.LIVE_COT || normalized === 'cot') {
    return FEISHU_STEP_PUSH_MODES.LIVE_COT;
  }
  if (normalized === FEISHU_STEP_PUSH_MODES.POST) {
    return FEISHU_STEP_PUSH_MODES.POST;
  }
  return DEFAULT_FEISHU_STEP_PUSH_MODE;
}

export function isFeishuStepPushMode(value) {
  return value === FEISHU_STEP_PUSH_MODES.STREAMING_CARD
    || value === FEISHU_STEP_PUSH_MODES.STEP_PUSH
    || value === FEISHU_STEP_PUSH_MODES.POST
    || value === FEISHU_STEP_PUSH_MODES.LIVE_COT;
}
