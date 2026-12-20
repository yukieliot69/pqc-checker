# PQC Checker

**Post Quantum Cryptography (PQC) Checker** — a Chrome extension that inspects the TLS handshake of the page you're viewing and tells you whether it negotiated **post-quantum** key exchange (ML-KEM) or is still on **classical** cryptography.

- 🟢 **PQ** — post-quantum key exchange (e.g. `X25519MLKEM768`)
- 🟠 **!** — classical TLS only (e.g. `X25519`, P-256, P-384)
- ⚪ **?** — status unknown (resumed session, or a page Chrome won't let us inspect)

## Screenshots

**Post-quantum secured** — negotiated `X25519MLKEM768`:

![Post-quantum secured](screenshot/post-quantum-secure.jpg)

**Classical TLS only** — negotiated `X25519`, no PQC:

![Classical TLS only](screenshot/classical-tls-only.jpg)

## Why it matters

A connection is only post-quantum when **both** the browser and the server agree on a quantum-resistant key exchange. Browsers have offered ML-KEM by default since Chrome 131 (Firefox 132, Safari 26), but a site is only protected if its *server* also negotiates it.

The concern is **"harvest now, decrypt later"**: traffic recorded today can be decrypted once a sufficiently powerful quantum computer exists. PQC Checker makes that risk visible at a glance — for the main page *and* every third-party origin it loads.

## Features

- **Scan Page** — reloads the current tab (with cache bypass) and reports the negotiated protocol, key-exchange group, key exchange, and cipher for the main document, plus every subresource origin.
- **Auto mode** *(optional, off by default)* — checks each site you open automatically and badges the tab. No clicks required.
- **Alert** *(optional)* — shows a desktop notification when a site negotiates only classical TLS.
- **Per-origin breakdown** — lists every origin a page talks to and its group, so you can spot a classical third party even when the top-level site is fine.
- **Local-only** — everything runs in your browser. No data is sent anywhere.

## How it works

The extension reads the TLS key-exchange group through the Chrome DevTools Protocol (`Network.responseReceived` → `securityDetails.keyExchangeGroup`). It attaches to the tab briefly, reads one response, then detaches.

Group detection in `shared.js`:

- contains `ML-KEM` / `MLKEM` / `KYBER` → **post-quantum**
- any other reported group (e.g. `X25519`) → **classical**
- nothing reported (e.g. resumed session) → **unknown**

## Install

### Chrome Web Store

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/post-quantum-cryptography/oignlnnkepbkpfeoajoodmjadeifphop)

### From source (developer mode)

1. Clone this repository or download the source.
2. Open `chrome://extensions` and enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the project folder.
4. Pin the extension to the toolbar.

Requires **Chrome 116+**.

## Permissions

The extension is built to request as little as possible, and Auto mode / Alert are **off by default**.

| Permission | Type | Why it's needed |
| --- | --- | --- |
| `debugger` | required | Reads the TLS key-exchange group via the DevTools Protocol. It attaches for under a second, reads one response, and detaches — it never reads page content or modifies anything. |
| `activeTab` | required | Reads the current tab's URL, granted only when you click the extension. |
| `storage` | required | Remembers your settings and caches results for the session. |
| `webNavigation` | optional | Auto mode: notices when you navigate to a new page. Requested only when you enable Auto mode. |
| `notifications` | optional | Alert: shows a desktop notification for non-post-quantum sites. Requested only when you enable Auto mode. |

There are **no host permissions** and **no `tabs` permission**.

## Privacy

- All detection happens locally in your browser.
- No telemetry, no analytics, no requests to the extension author.
- Results are cached in `chrome.storage.session` and cleared when the browser closes.

## Development

See [TESTING.md](TESTING.md) for how to load and validate the extension against known post-quantum and classical sites.

## License

[MIT](LICENSE) © 2026 Yuki Eliot
