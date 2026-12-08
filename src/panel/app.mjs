/**
 * Orca Sidebar HTML Panel client for `feishu-im`.
 *
 * ZERO external network requests: communicates exclusively with the local
 * trusted-worker via `window.orca.plugin.request` / `window.orca.plugin.on`
 * and renders Feishu onboarding QR codes locally using bundled `qrcode`.
 */

import QRCode from 'qrcode';

const orca = window.orca;

let currentState = null;
let sessionsCache = [];
let selectedSettingsBotId = null;
let settingsDirty = false;
let overviewRenderDeferred = false;
let confirmRemoveBotId = null;
let qrPollTimer = null;
let pollingRegId = null;
let updateQrPollTimer = null;
let lastRenderedQrUrl = null;
let lastRenderedUpdateQrUrl = null;
let toastTimer = null;

const $ = (id) => document.getElementById(id);

function showToast(message, durationMs = 3200) {
  const el = $('toast');
  if (!el) return;
  el.textContent = String(message ?? '');
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function phaseLabel(phase) {
  const map = {
    connected: '已连接',
    connecting: '连接中',
    reconnecting: '重连中',
    error: '错误',
    paused: '已停止',
    idle: '未启动',
  };
  return map[phase] ?? phase;
}

function qrStateLabel(state) {
  const map = {
    idle: '空闲',
    starting: '正在申请二维码…',
    qr_ready: '等待扫码',
    polling: '等待手机确认…',
    slow_down: '等待确认…',
    domain_switched: '已切换国际区，继续等待…',
    saving: '授权成功，正在保存并连接…',
    succeeded: '接入成功！',
    expired: '二维码已过期',
    cancelled: '已取消',
    error: '接入失败',
  };
  return map[state] ?? state;
}

async function rpc(name, input = {}) {
  return orca.plugin.request(name, input);
}

function populateOrcaBotSelect(selectEl, orcaBots, selectedValue) {
  if (!selectEl) return;
  const bots = Array.isArray(orcaBots) ? orcaBots : [];
  const options = ['<option value="">自动选择可用 Orca Bot</option>'];
  for (const bot of bots) {
    const label = `${bot.name}${bot.agent ? ` (${bot.agent})` : ''}${bot.paused ? ' [已暂停]' : ''}`;
    options.push(`<option value="${escapeHtml(bot.name)}">${escapeHtml(label)}</option>`);
  }
  if (selectedValue && !bots.some((b) => b.name === selectedValue)) {
    options.push(`<option value="${escapeHtml(selectedValue)}">${escapeHtml(selectedValue)}</option>`);
  }
  selectEl.innerHTML = options.join('');
  selectEl.value = selectedValue ?? '';
}

async function renderQrCanvas(canvas, url) {
  if (!canvas || !url) return;
  await QRCode.toCanvas(canvas, url, {
    width: canvas.width || 220,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

function renderOverview(state) {
  const { summary, bots = [], orcaBots = [], orcaBotsError, secretsProtection } = state;

  $('kpi-connected').textContent = String(summary?.connected ?? 0);
  $('kpi-total').textContent = String(summary?.total ?? 0);
  $('kpi-orca-bots').textContent = String(orcaBots.length);

  const dot = $('brand-dot');
  dot.classList.remove('ok', 'warn', 'err');
  if (summary?.total > 0 && summary?.connected === summary?.total) dot.classList.add('ok');
  else if (summary?.error > 0) dot.classList.add('err');
  else if (summary?.connected > 0) dot.classList.add('warn');

  $('summary-subtitle').textContent = summary?.total > 0
    ? `${summary.connected}/${summary.total} 飞书机器人在线`
    : 'Orca Bots 长连接桥接';

  $('secrets-banner').classList.toggle('hidden', secretsProtection !== 'unavailable');

  const errEl = $('orca-bots-error');
  if (orcaBotsError) {
    errEl.textContent = `无法读取 Orca Bot 列表：${orcaBotsError}`;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  const listEl = $('bot-list');
  const emptyEl = $('empty-bots');
  if (bots.length === 0) {
    overviewRenderDeferred = false;
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  // Avoid tearing down an open/focused Orca Bot <select> dropdown while the user is picking.
  const activeEl = document.activeElement;
  if (activeEl instanceof HTMLSelectElement && activeEl.classList.contains('js-bot-orca-picker') && listEl.contains(activeEl)) {
    overviewRenderDeferred = true;
    return;
  }
  overviewRenderDeferred = false;

  listEl.innerHTML = bots.map((bot) => {
    const hasConfiguredInList = Boolean(bot.defaultOrcaBot) && orcaBots.some((ob) => ob.name === bot.defaultOrcaBot);
    const botSelectOptions = [
      `<option value="" ${!bot.defaultOrcaBot ? 'selected' : ''}>自动选择 Orca Bot</option>`,
      ...orcaBots.map((ob) => (
        `<option value="${escapeHtml(ob.name)}" ${ob.name === bot.defaultOrcaBot ? 'selected' : ''}>${escapeHtml(ob.name)}${ob.agent ? ` (${escapeHtml(ob.agent)})` : ''}</option>`
      )),
      ...(bot.defaultOrcaBot && !hasConfiguredInList
        ? [`<option value="${escapeHtml(bot.defaultOrcaBot)}" selected>${escapeHtml(bot.defaultOrcaBot)}</option>`]
        : []),
    ].join('');

    const isConfirmingRemove = confirmRemoveBotId === bot.id;
    const errorHtml = bot.error?.message
      ? `<div class="alert alert-danger">${escapeHtml(bot.error.message)}</div>`
      : '';
    const effectiveTarget = bot.defaultOrcaBot
      ? bot.defaultOrcaBot
      : (bot.effectiveOrcaBot ? `${bot.effectiveOrcaBot}（全局默认）` : (orcaBots[0]?.name ? `${orcaBots[0].name}（自动首选）` : '自动选择'));

    return `
      <div class="bot-card" data-bot-id="${escapeHtml(bot.id)}">
        <div class="bot-header">
          <span class="bot-name">${escapeHtml(bot.name)}</span>
          <span class="badge ${escapeHtml(bot.phase)}">${escapeHtml(phaseLabel(bot.phase))}</span>
        </div>
        <div class="bot-meta">
          <span class="mono">${escapeHtml(bot.appIdMasked)}</span>
          <span>${bot.domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}</span>
          <span>当前路由：<strong>${escapeHtml(effectiveTarget)}</strong></span>
          <span>收 ${bot.connection?.messagesReceived ?? 0} / 回 ${bot.connection?.messagesReplied ?? 0}</span>
        </div>
        <div class="form-group">
          <label>绑定 Orca Bot</label>
          <select class="input js-bot-orca-picker" data-bot-id="${escapeHtml(bot.id)}">
            ${botSelectOptions}
          </select>
        </div>
        ${errorHtml}
        <div class="row-actions">
          ${bot.connected
            ? `<button class="btn btn-secondary btn-sm js-bot-stop" data-bot-id="${escapeHtml(bot.id)}" type="button">停止</button>`
            : `<button class="btn btn-primary btn-sm js-bot-start" data-bot-id="${escapeHtml(bot.id)}" type="button">启动</button>`}
          <button class="btn btn-secondary btn-sm js-bot-reconnect" data-bot-id="${escapeHtml(bot.id)}" type="button">重连</button>
          <button class="btn btn-ghost btn-sm js-bot-test" data-bot-id="${escapeHtml(bot.id)}" type="button" ${bot.connected ? '' : 'disabled'}>发测试消息</button>
          ${isConfirmingRemove
            ? `<button class="btn btn-danger btn-sm js-bot-remove-confirm" data-bot-id="${escapeHtml(bot.id)}" type="button">确认删除</button>
               <button class="btn btn-ghost btn-sm js-bot-remove-cancel" type="button">取消</button>`
            : `<button class="btn btn-danger btn-sm js-bot-remove" data-bot-id="${escapeHtml(bot.id)}" type="button">移除</button>`}
        </div>
      </div>
    `;
  }).join('');
}

async function renderQrState(reg) {
  const stage = $('qr-stage');
  const cancelBtn = $('btn-qr-cancel');
  const startBtn = $('btn-qr-start');
  const errEl = $('qr-error');

  if (!reg || reg.state === 'idle') {
    stage.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    stopQrPolling();
    return;
  }

  stage.classList.remove('hidden');
  const active = ['starting', 'qr_ready', 'polling', 'slow_down', 'domain_switched', 'saving'].includes(reg.state);
  cancelBtn.classList.toggle('hidden', !active);
  startBtn.disabled = active;

  $('qr-status-badge').textContent = qrStateLabel(reg.state);
  $('qr-status-badge').className = `badge ${reg.state === 'succeeded' ? 'connected' : reg.state === 'error' || reg.state === 'expired' ? 'error' : 'connecting'}`;
  $('qr-countdown').textContent = Number.isFinite(reg.remainingSeconds) && active
    ? `剩余 ${reg.remainingSeconds}s`
    : '';

  if (reg.qrCodeUrl && reg.qrCodeUrl !== lastRenderedQrUrl) {
    lastRenderedQrUrl = reg.qrCodeUrl;
    await renderQrCanvas($('qr-canvas'), reg.qrCodeUrl).catch(() => {});
  }

  if (reg.error?.message) {
    errEl.textContent = reg.error.message;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  if (active) startQrPolling(reg.id);
  else {
    stopQrPolling();
    if (reg.state === 'succeeded') {
      showToast('🎉 飞书机器人扫码接入成功并已启动！');
    }
  }
}

function startQrPolling(regId) {
  if (qrPollTimer && pollingRegId === regId) return;
  stopQrPolling();
  pollingRegId = regId;
  qrPollTimer = setInterval(async () => {
    try {
      const status = await rpc('qr.status', { id: regId });
      if (pollingRegId !== regId) return;
      if (status) await renderQrState(status);
      if (status?.state === 'succeeded') {
        await refreshAll();
      }
    } catch {
      stopQrPolling();
    }
  }, 1200);
}

function stopQrPolling() {
  if (qrPollTimer) {
    clearInterval(qrPollTimer);
    qrPollTimer = null;
  }
  pollingRegId = null;
}

async function renderSettings(state) {
  const bots = state.bots ?? [];
  const orcaBots = state.orcaBots ?? [];
  const emptyEl = $('settings-empty');
  const editorEl = $('settings-editor');

  if (bots.length === 0) {
    settingsDirty = false;
    emptyEl.classList.remove('hidden');
    editorEl.classList.add('hidden');
    return;
  }
  emptyEl.classList.add('hidden');
  editorEl.classList.remove('hidden');

  if (!selectedSettingsBotId || !bots.some((b) => b.id === selectedSettingsBotId)) {
    selectedSettingsBotId = bots[0].id;
    settingsDirty = false;
  }

  const selectEl = $('cfg-bot-select');
  selectEl.innerHTML = bots.map((b) => (
    `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)} (${escapeHtml(b.appIdMasked)})</option>`
  )).join('');
  selectEl.value = selectedSettingsBotId;

  const bot = bots.find((b) => b.id === selectedSettingsBotId);
  if (!bot) return;

  // Never clobber unsaved user edits in Settings when background `state.changed` arrives.
  if (!settingsDirty) {
    populateOrcaBotSelect($('cfg-orca-bot'), orcaBots, bot.defaultOrcaBot);
    $('cfg-allowlist').value = (bot.ownerOpenIds ?? ['*']).join(', ');
    $('cfg-group-mode').value = bot.groupResponseMode || 'mention';
    const groupThreadEl = $('cfg-group-reply-in-thread');
    if (groupThreadEl) {
      groupThreadEl.value = bot.groupReplyInThread === 'topic_only' ? 'topic_only' : 'always';
    }
    $('cfg-presentation').value = bot.presentationMode || 'streaming_card';
    $('cfg-home-chat').checked = bot.useHomeChat !== false;
    $('cfg-needs-you').checked = bot.needsYouSync !== false;
    $('cfg-tools-expanded').checked = bot.stepCardPanels?.toolsExpanded !== false;
    $('cfg-thinking-expanded').checked = bot.stepCardPanels?.thinkingExpanded === true;
  }

  // Render active or failed/expired repair / group permission QR stage
  const upd = bot.appUpdate;
  const updStage = $('update-qr-stage');
  const updErrEl = $('update-qr-error');
  const updActive = upd && ['starting', 'qr_ready', 'polling', 'slow_down', 'domain_switched', 'saving'].includes(upd.state);
  const updFailed = upd && ['error', 'expired'].includes(upd.state);
  if (updActive || updFailed) {
    updStage.classList.remove('hidden');
    const kindLabel = upd.kind === 'group_permission' ? '群权限升级' : '权限与回调修复';
    $('update-qr-badge').textContent = `${kindLabel}：${qrStateLabel(upd.state)}`;
    $('update-qr-badge').className = `badge ${updFailed ? 'error' : 'connecting'}`;
    $('update-qr-countdown').textContent = updActive && Number.isFinite(upd.remainingSeconds) ? `剩余 ${upd.remainingSeconds}s` : '';
    if (upd.qrCodeUrl && upd.qrCodeUrl !== lastRenderedUpdateQrUrl) {
      lastRenderedUpdateQrUrl = upd.qrCodeUrl;
      await renderQrCanvas($('update-qr-canvas'), upd.qrCodeUrl).catch(() => {});
    }
    if (updErrEl) {
      if (updFailed) {
        const msg = upd.error?.message || (upd.state === 'expired' ? '授权二维码已过期' : '授权失败');
        updErrEl.textContent = `${msg}。请重新点击上方按钮生成新的授权二维码重试。`;
        updErrEl.classList.remove('hidden');
      } else {
        updErrEl.classList.add('hidden');
      }
    }
    if (updActive) startUpdateQrPolling();
    else stopUpdateQrPolling();
  } else {
    updStage.classList.add('hidden');
    if (updErrEl) updErrEl.classList.add('hidden');
    stopUpdateQrPolling();
  }
}

function startUpdateQrPolling() {
  if (updateQrPollTimer) return;
  updateQrPollTimer = setInterval(() => {
    void refreshStateOnly();
  }, 1500);
}

function stopUpdateQrPolling() {
  if (updateQrPollTimer) {
    clearInterval(updateQrPollTimer);
    updateQrPollTimer = null;
  }
}

function renderSessions(sessions) {
  const listEl = $('session-list');
  const emptyEl = $('empty-sessions');
  if (!Array.isArray(sessions) || sessions.length === 0) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');
  listEl.innerHTML = sessions.map((s) => `
    <div class="session-item">
      <div class="session-info">
        <strong>${escapeHtml(s.botName || 'Auto Bot')} · ${escapeHtml(s.title || 'Home')}</strong>
        <span class="muted mono">${escapeHtml(s.convKey)}</span>
        <span class="muted mono">${s.chatId ? `chat: ${escapeHtml(s.chatId.slice(0, 14))}…` : 'pending new chat'}</span>
      </div>
      <button class="btn btn-ghost btn-sm js-session-reset" data-bot-id="${escapeHtml(s.botId)}" data-conv-key="${escapeHtml(s.convKey)}" type="button">重置</button>
    </div>
  `).join('');
}

function renderDiagnostics(entries) {
  const listEl = $('diag-list');
  const emptyEl = $('empty-diag');
  if (!Array.isArray(entries) || entries.length === 0) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');
  listEl.innerHTML = entries.map((d) => {
    const time = d.at ? new Date(d.at).toLocaleTimeString() : '';
    return `
      <div class="diag-row ${escapeHtml(d.level || 'info')}">
        <span>${escapeHtml(d.message)}</span>
        <span class="muted mono">${escapeHtml(time)}${d.botId ? ` · ${escapeHtml(d.botId)}` : ''}</span>
      </div>
    `;
  }).join('');
}

async function applyState(state) {
  if (!state) return;
  currentState = state;
  renderOverview(state);
  populateOrcaBotSelect($('qr-orca-bot'), state.orcaBots, $('qr-orca-bot').value || state.settings?.defaultOrcaBot || '');
  populateOrcaBotSelect($('manual-orca-bot'), state.orcaBots, $('manual-orca-bot').value || state.settings?.defaultOrcaBot || '');
  await renderQrState(state.registration);
  await renderSettings(state);
  renderDiagnostics(state.diagnostics);
}

async function refreshStateOnly() {
  const state = await rpc('state.get');
  await applyState(state);
}

async function refreshAll() {
  await rpc('orca.bots.list').catch(() => {});
  const [state, sess] = await Promise.all([
    rpc('state.get'),
    rpc('sessions.list').catch(() => ({ sessions: [] })),
  ]);
  sessionsCache = sess?.sessions ?? [];
  await applyState(state);
  renderSessions(sessionsCache);
}

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'diagnostics') {
    void rpc('sessions.list').then((res) => {
      sessionsCache = res?.sessions ?? [];
      renderSessions(sessionsCache);
    }).catch(() => {});
  }
}

function bindEvents() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btn-refresh').addEventListener('click', async () => {
    try {
      await refreshAll();
      showToast('已刷新状态与 Orca Bots 列表');
    } catch (error) {
      showToast(`刷新失败：${error?.message || error}`);
    }
  });

  $('empty-go-qr').addEventListener('click', () => switchTab('qr'));
  $('empty-go-manual').addEventListener('click', () => switchTab('manual'));

  // Dynamic bot card actions (delegated)
  $('bot-list').addEventListener('click', async (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    const botId = target.dataset.botId;

    if (target.classList.contains('js-bot-start') && botId) {
      showToast('正在启动连接…');
      try {
        const next = await rpc('bot.start', { botId });
        await applyState(next);
        showToast('已启动飞书机器人');
      } catch (err) {
        showToast(`启动失败：${err?.message || err}`);
      }
    } else if (target.classList.contains('js-bot-stop') && botId) {
      try {
        const next = await rpc('bot.stop', { botId });
        await applyState(next);
        showToast('已停止机器人');
      } catch (err) {
        showToast(`停止失败：${err?.message || err}`);
      }
    } else if (target.classList.contains('js-bot-reconnect') && botId) {
      showToast('正在重连…');
      try {
        const next = await rpc('bot.reconnect', { botId });
        await applyState(next);
        showToast('已重新连接机器人');
      } catch (err) {
        showToast(`重连失败：${err?.message || err}`);
      }
    } else if (target.classList.contains('js-bot-test') && botId) {
      try {
        await rpc('bot.test', { botId });
        showToast('✅ 测试消息已发送至飞书');
      } catch (err) {
        showToast(`测试失败：${err?.message || err}`);
      }
    } else if (target.classList.contains('js-bot-remove') && botId) {
      confirmRemoveBotId = botId;
      renderOverview(currentState);
    } else if (target.classList.contains('js-bot-remove-cancel')) {
      confirmRemoveBotId = null;
      renderOverview(currentState);
    } else if (target.classList.contains('js-bot-remove-confirm') && botId) {
      confirmRemoveBotId = null;
      try {
        const next = await rpc('bot.remove', { botId });
        await applyState(next);
        showToast('已移除飞书机器人');
      } catch (err) {
        showToast(`移除失败：${err?.message || err}`);
      }
    }
  });

  $('bot-list').addEventListener('focusout', (e) => {
    const target = e.target;
    if (overviewRenderDeferred && target instanceof HTMLSelectElement && target.classList.contains('js-bot-orca-picker')) {
      overviewRenderDeferred = false;
      if (currentState) renderOverview(currentState);
    }
  });

  $('bot-list').addEventListener('change', async (e) => {
    const target = e.target;
    if (!(target instanceof HTMLSelectElement) || !target.classList.contains('js-bot-orca-picker')) return;
    const botId = target.dataset.botId;
    if (!botId) return;
    target.blur();
    try {
      const state = await rpc('bot.update', { botId, patch: { defaultOrcaBot: target.value } });
      await applyState(state);
      const sess = await rpc('sessions.list').catch(() => null);
      if (sess?.sessions) {
        sessionsCache = sess.sessions;
        renderSessions(sessionsCache);
      }
      const resetNote = state?.resetSessionsCount > 0
        ? `（已重置 ${state.resetSessionsCount} 条旧会话映射）`
        : '';
      showToast(`已切换绑定 Orca Bot：${target.value || '自动'}${resetNote}`);
    } catch (err) {
      showToast(`切换失败：${err?.message || err}`);
    }
  });

  // QR Onboarding
  $('btn-qr-start').addEventListener('click', async () => {
    lastRenderedQrUrl = null;
    try {
      const status = await rpc('qr.start', {
        defaultOrcaBot: $('qr-orca-bot').value,
        domain: $('qr-domain').value,
        useHomeChat: $('qr-home-chat').checked,
      });
      await renderQrState(status);
    } catch (error) {
      showToast(`无法发起扫码接入：${error?.message || error}`);
    }
  });

  $('btn-qr-cancel').addEventListener('click', async () => {
    try {
      const status = await rpc('qr.cancel', { id: currentState?.registration?.id ?? pollingRegId });
      await renderQrState(status);
      showToast('已取消扫码接入');
    } catch (error) {
      showToast(`取消扫码失败：${error?.message || error}`);
    }
  });

  // Manual Credentials Form
  $('manual-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = $('btn-manual-submit');
    submitBtn.disabled = true;
    try {
      const res = await rpc('bot.addManual', {
        appId: $('manual-app-id').value.trim(),
        appSecret: $('manual-app-secret').value.trim(),
        domain: $('manual-domain').value,
        ownerOpenIds: $('manual-allowlist').value,
        defaultOrcaBot: $('manual-orca-bot').value,
        useHomeChat: $('manual-home-chat').checked,
      });
      $('manual-app-secret').value = '';
      if (res?.state) await applyState(res.state);
      showToast('✅ 凭据验证通过并已保存至系统钥匙串');
      switchTab('overview');
    } catch (error) {
      showToast(`连接失败：${error?.message || error}`);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Access Control & Presentation Settings
  $('cfg-bot-select').addEventListener('change', () => {
    selectedSettingsBotId = $('cfg-bot-select').value;
    settingsDirty = false;
    void renderSettings(currentState);
  });

  for (const fieldId of [
    'cfg-orca-bot',
    'cfg-allowlist',
    'cfg-group-mode',
    'cfg-group-reply-in-thread',
    'cfg-presentation',
    'cfg-home-chat',
    'cfg-needs-you',
    'cfg-tools-expanded',
    'cfg-thinking-expanded',
  ]) {
    const el = $(fieldId);
    if (!el) continue;
    el.addEventListener('input', () => { settingsDirty = true; });
    el.addEventListener('change', () => { settingsDirty = true; });
  }

  $('btn-cfg-save').addEventListener('click', async () => {
    if (!selectedSettingsBotId) return;
    try {
      const nextState = await rpc('bot.update', {
        botId: selectedSettingsBotId,
        patch: {
          defaultOrcaBot: $('cfg-orca-bot').value,
          ownerOpenIds: $('cfg-allowlist').value,
          groupResponseMode: $('cfg-group-mode').value,
          groupReplyInThread: $('cfg-group-reply-in-thread')?.value || 'always',
          presentationMode: $('cfg-presentation').value,
          useHomeChat: $('cfg-home-chat').checked,
          needsYouSync: $('cfg-needs-you').checked,
          stepCardPanels: {
            toolsExpanded: $('cfg-tools-expanded').checked,
            thinkingExpanded: $('cfg-thinking-expanded').checked,
          },
        },
      });
      settingsDirty = false;
      await applyState(nextState);
      const sess = await rpc('sessions.list').catch(() => null);
      if (sess?.sessions) {
        sessionsCache = sess.sessions;
        renderSessions(sessionsCache);
      }
      const resetNote = nextState?.resetSessionsCount > 0
        ? `（已重置 ${nextState.resetSessionsCount} 条旧会话映射）`
        : '';
      showToast(`✅ 配置已保存并实时生效${resetNote}`);
    } catch (error) {
      showToast(`保存失败：${error?.message || error}`);
    }
  });

  $('btn-cfg-repair').addEventListener('click', async () => {
    if (!selectedSettingsBotId) return;
    lastRenderedUpdateQrUrl = null;
    try {
      await rpc('bot.repair.start', { botId: selectedSettingsBotId });
      await refreshStateOnly();
      showToast('已生成权限与回调修复二维码，请扫码确认');
    } catch (error) {
      showToast(`无法发起修复：${error?.message || error}`);
    }
  });

  $('btn-cfg-group-perm').addEventListener('click', async () => {
    if (!selectedSettingsBotId) return;
    lastRenderedUpdateQrUrl = null;
    try {
      await rpc('bot.groupPerm.start', { botId: selectedSettingsBotId });
      await refreshStateOnly();
      showToast('已生成全群消息权限升级二维码，请扫码确认');
    } catch (error) {
      showToast(`无法发起升级：${error?.message || error}`);
    }
  });

  $('btn-update-qr-cancel').addEventListener('click', async () => {
    if (!selectedSettingsBotId) return;
    await rpc('bot.appUpdate.cancel', { botId: selectedSettingsBotId }).catch(() => {});
    await refreshStateOnly();
  });

  // Sessions & Diagnostics
  $('btn-sessions-refresh').addEventListener('click', async () => {
    const res = await rpc('sessions.list').catch(() => ({ sessions: [] }));
    sessionsCache = res?.sessions ?? [];
    renderSessions(sessionsCache);
  });

  $('session-list').addEventListener('click', async (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement) || !target.classList.contains('js-session-reset')) return;
    const { botId, convKey } = target.dataset;
    if (!botId) return;
    const res = await rpc('sessions.reset', { botId, convKey }).catch(() => null);
    if (res?.sessions) {
      sessionsCache = res.sessions;
      renderSessions(sessionsCache);
      showToast('已重置该飞书会话绑定');
    }
  });

  $('btn-diag-clear').addEventListener('click', async () => {
    await rpc('diagnostics.clear').catch(() => {});
    renderDiagnostics([]);
  });
}

async function boot() {
  bindEvents();
  if (orca?.plugin?.on) {
    orca.plugin.on('state.changed', (nextState) => {
      void applyState(nextState);
    });
  }
  if (orca?.on) {
    orca.on('theme', () => {
      // CSS variables update automatically on <html>
    });
  }
  await refreshAll().catch((err) => {
    showToast(`初始化失败：${err?.message || err}`);
  });
}

void boot();
