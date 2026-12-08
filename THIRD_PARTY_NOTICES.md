# Third-Party Notices

This project incorporates and adapts code from open-source projects under their respective licenses.

## xmanrui/dsh-im

- **Repository**: https://github.com/xmanrui/dsh-im
- **License**: MIT License
- **Copyright**: Copyright (c) 2026 xmanrui

The Feishu/Lark channel core modules in `src/feishu/` and supporting shared utilities in `src/shared/` are derived from and adapted from `xmanrui/dsh-im`, including:

- `src/feishu/lark-sdk-handshake-patch.mjs` (adapted from `plugin-src/host/lark-sdk-handshake-patch.mjs`)
- `src/feishu/registration-manager.mjs` (adapted from `src/channels/feishu/registration-manager.mjs`)
- `src/feishu/feishu-app.mjs` (adapted from `src/channels/feishu/feishu-app.mjs`)
- `src/feishu/feishu-channel.mjs` (adapted from `src/channels/feishu/feishu-channel.mjs`)
- `src/feishu/feishu-cards.mjs` (adapted from `src/channels/feishu/feishu-cards.mjs`)
- `src/feishu/live-cot.mjs` (adapted from `src/channels/feishu/live-cot.mjs`)
- `src/feishu/step-push-mode.mjs` (adapted from `src/channels/feishu/step-push-mode.mjs`)
- `src/feishu/group-message-permission-manager.mjs` (adapted from `src/channels/feishu/group-message-permission-manager.mjs`)
- `src/feishu/group-response-mode.mjs` (adapted from `src/channels/feishu/group-response-mode.mjs`)
- `src/feishu/message-utils.mjs` (adapted from `src/channels/feishu/message-utils.mjs`)
- `src/feishu/merge-forward.mjs` (adapted from `src/channels/feishu/merge-forward.mjs`)
- `src/feishu/resource-download.mjs` (adapted from `src/channels/feishu/resource-download.mjs`)
- `src/feishu/repair-manager.mjs` (adapted from `src/channels/feishu/repair-manager.mjs`)
- `src/feishu/slash-command-panel.mjs` (adapted from `src/channels/feishu/slash-command-panel.mjs`)
- `src/feishu/slash-command-registry.mjs` (adapted from `src/channels/feishu/slash-command-registry.mjs`)
- `src/feishu/feishu-runtime.mjs` (adapted from `src/channels/feishu/feishu-runtime.mjs`)
- `src/feishu/bridge.mjs` (adapted from `src/channels/feishu/bridge.mjs` for Orca Bots)
- `src/feishu/multi-bot-controller.mjs` (adapted from `src/channels/feishu/multi-bot-controller.mjs` for Orca Bots)
- `src/shared/connection-error.mjs`, `src/shared/image-prompt.mjs`, `src/shared/i18n.mjs`, `src/shared/semantic.mjs`

```text
MIT License

Copyright (c) 2026 xmanrui

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Design Pattern Attribution

- `src/feishu/flush-controller.mjs` adapts the coalescing `FlushController` and Feishu card rate-limit/table-limit error handling patterns inspired by `larksuite/openclaw-lark`.

## Bundled npm Dependencies

`dist/worker.mjs` and `panel/app.js` are self-contained bundles built with `esbuild` (MIT License, dev/build-time only). They bundle the following direct npm dependencies and their permissive transitive dependencies (license headers preserved at end-of-file where present):

- `@larksuiteoapi/node-sdk` `1.73.0` (MIT License) — Official Feishu/Lark Open Platform Node.js SDK
  - Key bundled transitive dependencies include `axios` (MIT), `ws` (MIT), `form-data` (MIT), `mime-types` / `mime-db` (MIT), `https-proxy-agent` (MIT), `protobufjs` & `@protobufjs/*` (BSD-3-Clause), `qs` (BSD-3-Clause), and `long` (Apache-2.0)
- `qrcode` `1.5.4` (MIT License) — Local QR code generation for onboarding inside the isolated Orca panel and `/repair` QR responses
  - Bundled transitive dependencies: `dijkstrajs` (MIT) and `pngjs` (MIT, worker bundle only)
