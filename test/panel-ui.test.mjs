import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

/**
 * Verifies panel UI safeguards (P1-9 & P2-5) against the bundled/source panel module
 * and HTML template without requiring a browser runtime.
 */
describe('Panel UI safeguards (P1-9 & P2-5)', () => {
  test('panel/index.html contains update-qr-error alert container and cfg-group-reply-in-thread toggle', async () => {
    const html = await readFile(new URL('../panel/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="update-qr-error"/);
    assert.match(html, /id="cfg-group-reply-in-thread"/);
    assert.match(html, /<option value="always">/);
    assert.match(html, /<option value="topic_only">/);
  });

  test('src/panel/app.mjs guards dirty settings, focused dropdown, error toasts, qr polling regId, repair QR errors, and fallback option', async () => {
    const src = await readFile(new URL('../src/panel/app.mjs', import.meta.url), 'utf8');

    // P1-9: settingsDirty protection on state.changed
    assert.match(src, /let settingsDirty = false/);
    assert.match(src, /if \(!settingsDirty\)/);

    // P1-9: focused .js-bot-orca-picker deferral
    assert.match(src, /overviewRenderDeferred/);
    assert.match(src, /document\.activeElement/);
    assert.match(src, /js-bot-orca-picker/);

    // P1-9: bot.stop / bot.remove / qr.cancel wrapped in try/catch (no trailing unconditional success toast)
    assert.doesNotMatch(src, /rpc\('bot\.stop'[^;]*\.catch\([^;]*;\s*showToast\('已停止/);
    assert.doesNotMatch(src, /rpc\('bot\.remove'[^;]*\.catch\([^;]*;\s*showToast\('已移除/);
    assert.doesNotMatch(src, /rpc\('qr\.cancel'[^;]*\.catch\([^;]*;\s*showToast\('已取消/);

    // P1-9: pollingRegId tracked and restarted on new regId
    assert.match(src, /let pollingRegId = null/);
    assert.match(src, /if \(qrPollTimer && pollingRegId === regId\) return;/);

    // P1-9: repair/upgrade QR keeps stage visible on error/expired and renders update-qr-error
    assert.match(src, /const updFailed = upd && \['error', 'expired'\]\.includes\(upd\.state\)/);
    assert.match(src, /update-qr-error/);

    // P2-5: Overview dropdown includes fallback option for bot.defaultOrcaBot when not in orcaBots
    assert.match(src, /hasConfiguredInList/);

    // Item 12: groupReplyInThread wired in renderSettings, dirty guard, and bot.update save patch
    assert.match(src, /cfg-group-reply-in-thread/);
    assert.match(src, /groupReplyInThread:/);
  });

  test('bundled panel/app.js runtime protects dirty settings, preserves error toasts, renders fallback option, and shows repair QR error', async () => {
    const listenersByEl = new Map();
    const elements = new Map();

    class FakeClassList {
      #set = new Set();
      add(...cls) { cls.forEach((c) => this.#set.add(c)); }
      remove(...cls) { cls.forEach((c) => this.#set.delete(c)); }
      toggle(c, force) {
        if (force === undefined) {
          if (this.#set.has(c)) this.#set.delete(c);
          else this.#set.add(c);
        } else if (force) this.#set.add(c);
        else this.#set.delete(c);
      }
      contains(c) { return this.#set.has(c); }
    }

    class FakeElement {
      constructor(id = '') {
        this.id = id;
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.textContent = '';
        this.innerHTML = '';
        this.className = '';
        this.dataset = {};
        this.classList = new FakeClassList();
        this.width = 220;
      }
      addEventListener(type, fn) {
        const key = `${this.id}:${type}`;
        if (!listenersByEl.has(key)) listenersByEl.set(key, []);
        listenersByEl.get(key).push(fn);
      }
      dispatch(type, event = {}) {
        const key = `${this.id}:${type}`;
        return Promise.all((listenersByEl.get(key) ?? []).map((fn) => fn(event)));
      }
      contains() { return false; }
      blur() {}
    }

    class FakeSelect extends FakeElement {}

    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, new FakeElement(id));
      return elements.get(id);
    };

    const panelHandlers = new Map();
    const updateCalls = [];
    let stateResponse = {
      secretsProtection: 'os-keyring',
      summary: { total: 1, connected: 1, error: 0 },
      orcaBots: [], // empty before discovery to test P2-5 fallback option!
      settings: { defaultOrcaBot: '' },
      bots: [{
        id: 'bot_1',
        name: '测试机器人',
        appIdMasked: 'cli_1234••••5678',
        domain: 'feishu',
        phase: 'connected',
        connected: true,
        defaultOrcaBot: '小狐妹',
        effectiveOrcaBot: '小狐妹',
        ownerOpenIds: ['ou_old'],
        groupResponseMode: 'mention',
        groupReplyInThread: 'always',
        presentationMode: 'streaming_card',
        useHomeChat: true,
        needsYouSync: true,
        stepCardPanels: { toolsExpanded: true, thinkingExpanded: false },
        connection: { messagesReceived: 1, messagesReplied: 1 },
        appUpdate: {
          kind: 'repair',
          state: 'error',
          error: { message: '扫码授权已拒绝' },
        },
      }],
      diagnostics: [],
    };

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevHTMLSelect = globalThis.HTMLSelectElement;

    globalThis.HTMLElement = FakeElement;
    globalThis.HTMLSelectElement = FakeSelect;
    globalThis.document = {
      activeElement: null,
      getElementById: (id) => getEl(id),
      querySelectorAll: () => [],
    };
    globalThis.window = {
      orca: {
        on: () => {},
        plugin: {
          on: (event, fn) => { panelHandlers.set(event, fn); },
          request: async (name, input) => {
            if (name === 'orca.bots.list') return { bots: [] };
            if (name === 'state.get') return structuredClone(stateResponse);
            if (name === 'sessions.list') return { sessions: [] };
            if (name === 'bot.update') {
              updateCalls.push(input);
              stateResponse = structuredClone(stateResponse);
              if (input?.patch?.groupReplyInThread) {
                stateResponse.bots[0].groupReplyInThread = input.patch.groupReplyInThread;
              }
              return structuredClone(stateResponse);
            }
            if (name === 'bot.stop') throw new Error('stop RPC failed');
            return {};
          },
        },
      },
    };

    try {
      await import('../panel/app.js');
      await new Promise((r) => setTimeout(r, 30));

      // P2-5: Overview bot dropdown contains fallback <option value="小狐妹" selected>
      assert.match(getEl('bot-list').innerHTML, /<option value="小狐妹" selected>小狐妹<\/option>/);

      // P1-9: Repair QR error keeps update-qr-stage visible with error message
      assert.equal(getEl('update-qr-stage').classList.contains('hidden'), false);
      assert.match(getEl('update-qr-error').textContent, /扫码授权已拒绝/);

      // P1-9: Unsaved edit in Settings (including groupReplyInThread!) is NOT overwritten by state.changed
      assert.equal(getEl('cfg-group-reply-in-thread').value, 'always');
      getEl('cfg-allowlist').value = 'ou_edited_unsaved';
      await getEl('cfg-allowlist').dispatch('input');
      getEl('cfg-group-reply-in-thread').value = 'topic_only';
      await getEl('cfg-group-reply-in-thread').dispatch('change');
      await panelHandlers.get('state.changed')(structuredClone(stateResponse));
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(getEl('cfg-allowlist').value, 'ou_edited_unsaved');
      assert.equal(getEl('cfg-group-reply-in-thread').value, 'topic_only');

      // Item 12: Saving settings sends groupReplyInThread in bot.update RPC and updates cleanly
      await getEl('btn-cfg-save').dispatch('click');
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(updateCalls.length, 1);
      assert.equal(updateCalls[0].botId, 'bot_1');
      assert.equal(updateCalls[0].patch.groupReplyInThread, 'topic_only');
      assert.equal(getEl('cfg-group-reply-in-thread').value, 'topic_only');

      // P1-9: bot.stop RPC failure shows error toast (NOT overwritten by "已停止机器人")
      const stopBtn = new FakeElement('stop-btn');
      stopBtn.classList.add('js-bot-stop');
      stopBtn.dataset.botId = 'bot_1';
      await getEl('bot-list').dispatch('click', { target: stopBtn });
      await new Promise((r) => setTimeout(r, 15));
      assert.match(getEl('toast').textContent, /停止失败：stop RPC failed/);
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
      globalThis.HTMLSelectElement = prevHTMLSelect;
    }
  });
});
