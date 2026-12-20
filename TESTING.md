# PQC Checker — Validation Guide

How to load the extension and confirm its verdicts against a known-good set of sites.

## Load the unpacked extension

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select this folder.
4. Pin the extension so its badge is visible in the toolbar.

Requires **Chrome 116+** (see `minimum_chrome_version` in `manifest.json`). ML-KEM is
negotiated by default in Chrome 131+; older Chrome (124–130) used the Kyber draft instead,
and Chrome < 124 offers no post-quantum group at all.

## Ground truth: Chrome DevTools

The extension reads the same value Chrome surfaces in DevTools, so this is the authoritative
cross-check:

1. Open the site you want to verify.
2. Right-click → **Inspect** → **Security** tab.
3. Under *Connection*, read **Key exchange group**.

| DevTools shows | Meaning | Extension should show |
| --- | --- | --- |
| `X25519MLKEM768` | Post-quantum hybrid (ML-KEM-768 + X25519) | **PQ** badge / green "Post-Quantum Protected" |
| `X25519Kyber768Draft00` | Post-quantum (obsolete Kyber draft) | **PQ** badge (regex matches `KYBER`) |
| `X25519`, `P-256`, `P-384` | Classical only | **!** badge / amber "Classical TLS Only" |
| *(nothing reported)* | Resumed TLS session | **?** badge / "PQC Status Unknown" |

The extension's detection (`shared.js`) matches `ML-KEM`, `MLKEM`, and `KYBER` case-insensitively,
covering both the standardized group and the legacy draft name.

## Test matrix

Run these in both modes (see below). Expected values are as of **Dec 2026** and can drift —
always confirm against DevTools.

| URL | Expected | Expected group | Notes |
| --- | --- | --- | --- |
| `https://pq.cloudflareresearch.com/` | **Post-quantum** | `X25519MLKEM768` | Cloudflare's own test page; hybrid on by default |
| `https://cloudflare.com/` | **Post-quantum** | `X25519MLKEM768` | All Cloudflare-served domains negotiate the hybrid |
| `https://www.google.com/` | **Post-quantum** (verify) | `X25519MLKEM768` | Google enabled ML-KEM on its properties by default |
| `https://example.com` | **Post-quantum** | `X25519MLKEM768` | Now behind Cloudflare — a *positive* control, not classical |
| `https://github.com/` | **Classical** (verify) | `X25519` | Reported not to negotiate ML-KEM as of Dec 2026 |

For a reliable **classical** control, open DevTools → Security and confirm the site shows a
classical group first. Roughly 4 in 10 top sites are still classical (smaller self-hosted sites
on older OpenSSL especially), so a classical site is easy to find — just don't assume; check it.

## Manual scan

1. Open a site and click **Scan Page** in the popup.
2. The page reloads; the popup shows **Protocol / Key Exchange Group / Key Exchange / Cipher**
   for the main document, then the **Origins** list for every subresource host.
3. Confirm the main document's group matches DevTools' Security tab.

Manual scan reloads the tab and disables the HTTP cache so subresources go over the wire, but it
does **not** force a fresh TLS handshake — a resumed connection may report no group (→ "unknown").

## Auto mode

1. Toggle **Auto mode** on and grant the `webNavigation` / `notifications` prompt.
2. Open a few sites. The badge updates per-tab: `PQ` (green), `!` (amber), `?` (grey).
3. For a classical site (e.g. `github.com`), expect one desktop notification per host per session.
4. Toggle Auto mode off; badges clear and the listeners are torn down.

Auto mode briefly attaches to the tab that navigated to a new origin, triggers one same-origin
request in the page, and reads its TLS metadata from the DevTools Protocol — it never reloads the page.

## Known caveats

- **TLS session resumption** → Chrome reports an empty `keyExchangeGroup` (no fresh handshake), so
  the result is "unknown", never a false "classic".
- **HTTP/3 (QUIC)** → regular HTTP/3 connections *do* report `keyExchangeGroup` (Chromium negotiates
  `X25519MLKEM768` over HTTP/3 too), so a post-quantum site loaded over h3 still shows **PQ**. The
  only difference is that `securityDetails.protocol` reads `QUIC` instead of `TLS 1.3`, and the popup
  labels it "QUIC (HTTP/3)". The known ML-KEM-over-QUIC gap is WebTransport only, which this
  extension doesn't use.
- **Enterprise policy** → the `PostQuantumKeyAgreementEnabled` policy (available through Chrome 145)
  can disable ML-KEM, making every site report classical.
- **MITM / TLS-inspecting proxy or antivirus** → terminates the connection; the extension reports
  the proxy's group, not the origin's.

## Quick smoke test

1. Load the extension, open `https://pq.cloudflareresearch.com/`, click **Scan Page**.
2. Expect: green **Post-Quantum Protected**, group `X25519MLKEM768`, protocol `TLS 1.3` (or `QUIC` over HTTP/3).
3. Open `https://github.com/`, confirm DevTools shows a classical group, click **Scan Page**.
4. Expect: amber **Classical TLS Only**, group `X25519`.
