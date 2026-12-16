# Custos website

Static site for [custosprotocol.com](https://custosprotocol.com). It talks to the live check API in the browser and asks the connected wallet to confirm `activate` or `report`. It has no backend and no keys.

Visitors must accept the [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy) on first visit (a site-wide modal; the acceptance record is kept in localStorage under `custos_terms_v1`), and wallet buttons stay disabled until they do. Using the website, API, hosted MCP server or npm package is acceptance of those terms.

Pages:

- `/` — hero, how a check works, use cases, a curl example, contract links
- `/docs` — skill install, automatic pre-sign protection, MCP config, curl and fetch, verdict rules
- `/activate` — Agents: connect an injected wallet, read Agent ID, read `isProtected`, call `CustosHub.activate`
- `/scanner` — Check: `POST /check` and `GET /report/<address>`
- `/dashboard` — activations, connected agents, and check counts from `GET /stats`, refreshed each minute, no wallet
- `/wallet/<address>` — one wallet's audit trail: Agent ID and activation, every recorded API check (`GET /v1/wallets/<address>/checks`), flagged contracts (`GET /v1/wallets/<address>/verdicts`), and the on-chain `logCheck` count. Lookup by 0x address only, no wallet. Against an API without `/checks` the page says the check log did not load
- `/report` — Agent ID holders call `CustosRegistry.report`

Wallet access is the browser extension already installed (MetaMask, Binance Wallet, or any other EIP-6963 / `window.ethereum` provider). There is no QR-code login and no seed phrase field. A transaction is sent only after the matching button click, and the wallet still has to confirm it.

Addresses live in `src/config.ts`. Chain 56 and chain 97 hub and registry are filled in. Base stays empty. Activate and report send a transaction only after the button click, and the wallet still confirms it.

## Run

```bash
cd web
npm install
npm test
npm run typecheck
npm run dev
```

Dev server: `http://localhost:5173`. The API allows that origin.

`npm run build` typechecks and writes `dist/`.

## Deploy

Do not put secrets in this app. Nothing here is secret.

**Deploy the website BEFORE the API.** The new `GET /stats` has no `verified.goal`, and the previous website's `/dashboard` fails without it. This website works with both API versions. Until the API is deployed, the Connected Agents list is shown as unavailable. Roll back in the opposite order: the API first.

Cloudflare Workers static assets, from `web/` after `npm run build`:

```bash
npx wrangler deploy
```

`wrangler.jsonc` serves `dist/` and falls unknown paths back to `index.html`, so `/activate` and the other routes keep working on refresh. `public/_headers` sets a content security policy, `nosniff`, and `frame-ancestors: none`. Fonts and the hero image are bundled with the site. Plus Jakarta Sans comes from `@fontsource`. The owl is `src/assets/owl-hero.webp` with a JPEG fallback.

Cloudflare Pages, same build output:

```bash
npx wrangler pages deploy dist --project-name custos-web
```

Pages serves the SPA fallback when the project has no `404.html`. Workers uses `not_found_handling`.

Point `custosprotocol.com` and `www.custosprotocol.com` at that deployment. The API already allows both origins.

## Mainnet

`CHAINS[56].hub` is `0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945` and `CHAINS[56].registry` is `0x062D0452187094C1B2dd546B6a793A50eBDBfd06`. Agent ID reads use `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` (`balanceOf`, `handleOf`). Those hub and registry addresses also appear on testnet, in different roles, because the deployer nonce matches.
