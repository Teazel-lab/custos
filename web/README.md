# Custos website

Static site for [custosprotocol.com](https://custosprotocol.com). It talks to the live check API in the browser and asks the connected wallet to confirm `activate` or `report`. It has no backend and no keys.

Visitors must accept the [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy) on first visit (a site-wide modal; the acceptance record is kept in localStorage under `custos_terms_v1`), and wallet buttons stay disabled until they do. Using the website, API, hosted MCP server or npm package is acceptance of those terms.

Pages:

- `/` — hero, how a check works, use cases, a curl example, contract links, FAQ
- `/docs` — skill install, automatic pre-sign protection, MCP config, curl and fetch, verdict rules
- `/activate` — Agents: connect an injected wallet, read Agent ID, read `isProtected`, call `CustosHub.activate`
- `/scanner`: Check. The token scan (`GET /token/<chainId>/<address>`) and the registry lookup (`GET /report/<address>`) need no API key. The transaction form calls `POST /check` without a key, so the API refuses it with a `401`
- `/dashboard` — activations, connected agents, and check counts from `GET /stats`, refreshed each minute, no wallet
- `/wallet/<address>` — one wallet's audit trail: Agent ID and activation, every recorded API check (`GET /v1/wallets/<address>/checks`), flagged contracts (`GET /v1/wallets/<address>/verdicts`), and the on-chain `logCheck` count. Lookup by 0x address only, no wallet. Against an API without `/checks` the page says the check log did not load
- `/billing`: create or load an API account, pay for prepaid checks or a 30 day plan with USDC on Base (x402 version 2, an EIP-3009 signature, no gas), and manage API keys: add, rotate and revoke them. The page reads the code at the connected address on Base (`src/walletkind.ts`). USDC may refuse that signature from a smart wallet, which is a contract or has an EIP-7702 delegation, so a smart wallet pays with a normal USDC transfer that the user confirms in the wallet. Every other wallet can choose that too. A transfer that was sent before is claimed with its BaseScan link and what it paid for, which the page never guesses, because a claim is final. You can also sign in with a 6 digit email code, change or remove the email address (`src/emailmanager.ts`), sign out everywhere, and recover the account after a leak. With an email address on the account, those and a rotation of the primary key ask for a code first (`src/codestep.ts`). The API key and the sign in stay in memory. `src/billing.ts` has the recipient, token and network as constants and refuses to sign terms that differ
- `/connect`: the authorization page of the OAuth server behind the hosted MCP connector. An MCP client opens it with an OAuth request. The page confirms the client and its return address with the API before Approve or Cancel can go anywhere, takes an email code or a primary API key, and keeps both in memory. The email form (`src/signin.ts`) is the one of `/billing`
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

Deploy the API with migration `0003_oauth_and_email_auth.sql` before a website that has `/connect` and email sign in, and with `0004_direct_transfers.sql` before one that has USDC transfers on `/billing`. With an older API that page asks nobody to send a transfer. Key rotation, email changes, sign out everywhere and account recovery need `0005_account_security.sql` and the API with their routes before this website.

Do not put secrets in this app. Nothing here is secret.

**Deploy the website BEFORE the API.** The new `GET /stats` has no `verified.goal`, and the previous website's `/dashboard` fails without it. This website works with both API versions. Until the API is deployed, the Connected Agents list is shown as unavailable. Roll back in the opposite order: the API first.

Cloudflare Workers static assets, from `web/` after `npm run build`:

```bash
npx wrangler deploy
```

`wrangler.jsonc` serves files in `dist/` directly (`not_found_handling: none`), except `/_prerender/*`, which always runs the Worker first (`run_worker_first: ["/_prerender/*"]`) so the prerendered files are never served at their own URL (they get the 404 page). A request that matches no file runs `worker.ts`: a known client route (`/activate`, `/revoke/`, `/wallet/0x…`, `/agent/0x…?chain=`; route table in `src/routes.ts`) gets its shell with 200, so routes keep working on refresh. Trailing slashes are stripped the same way in the Worker and the client router (`normalizePath`), so `/docs//` is `/docs` in both. Any other page path gets `dist/_prerender/404.html` with a real **404** and `X-Robots-Tag: noindex`; the client then shows "Page not found" with a `noindex` meta. An address under `/wallet/` or `/agent/` that is not `0x` + 40 hex characters is a 404 too, because the client renders "Page not found" for it. A missing file-like path (`/assets/missing.js`) gets a plain-text 404, and a method other than GET or HEAD gets 405. The shell comes from the `ASSETS` binding, so the `_headers` rules (CSP included) stay on worker responses; the plain-text 404 and 405 are built in the Worker and carry the same headers (`SECURITY_HEADERS` in `worker.ts`, checked against `public/_headers` by `test/seo.test.ts`). `public/robots.txt` and `public/sitemap.xml` (public pages only, canonical `https://custosprotocol.com` URLs) are plain static files; `test/seo.test.ts` checks them against `src/routes.ts`. `public/_headers` sets a content security policy, `nosniff`, and `frame-ancestors: none`. Fonts and the hero image are bundled with the site. Plus Jakarta Sans comes from `@fontsource`. The owl is `src/assets/owl-hero.webp` with a JPEG fallback.

Cloudflare Pages, same build output:

```bash
npx wrangler pages deploy dist --project-name custos-web
```

Pages serves the SPA fallback when the project has no `404.html`, and it does not run `worker.ts`, so unknown paths there return 200. Workers is the target that returns real 404s.

## SEO, analytics and motion

- **Head per route.** `src/routes.ts` holds the title and description of each page; `src/head.ts` updates `<title>`, the description, `<link rel="canonical">`, `og:url`, and the Open Graph and Twitter title and description on every navigation. Address pages use the lowercase address path, without the query, as canonical. A missing page gets `Page not found — Custos`, `<meta name="robots" content="noindex">`, and no canonical. `index.html` carries the home page values plus `og:image` (`public/og.png`, 1200×630) with its width, height and alt text.
- **Structured data and CSP.** The landing page FAQ and its `FAQPage` JSON-LD are both built from `src/faq.ts`, so the text always matches. The JSON-LD is a `<script type="application/ld+json">` that the build puts in the `<head>` of `index.html` (so readers without JavaScript see it), and no other page's HTML. The client removes it on route change away from the landing page and adds it back after a client-side navigation to it. A script element whose type is not a JavaScript MIME type is a data block: the HTML spec stops processing it before the CSP inline-script check, and browsers never execute it, so `script-src 'self'` does not block it and no `'unsafe-inline'` or hash is needed. Search engines that render JavaScript read it the same way they read the FAQ itself.
- **Readable without JavaScript.** The site is a client-rendered SPA, so `vite.config.ts` (`custos-prerender`) adds static content for crawlers and agents that do not run scripts. `index.html` gets the landing page's `<noscript>` block (site summary, links to the main pages, the landing copy and the FAQ) in place of `<!-- prerender:noscript -->`; it serves `/`. `dist/_prerender/app.html` is the shell for `/wallet/0x…` and `/agent/0x…`: a neutral `<noscript>` (site summary and links), with the title, description, canonical, `og:url` and Open Graph / Twitter text of that address written into the head by the Worker (`rewriteHead` in `src/headhtml.ts`, the same code the build uses, from `metaForPath`). `dist/_prerender/404.html` serves unknown pages: "Page not found" `<noscript>`, no canonical or `og:url`, and `<meta name="robots" content="noindex">`. After the build, every other public page gets `dist/_prerender/<page>.html`: the built `index.html` with that page's title, description, canonical, Open Graph and Twitter tags, and a `<noscript>` block with the page's own content (`/terms` and `/privacy` carry the full legal text). The content lives in `src/prerender.ts` and is quoted from the existing copy; `test/prerender.test.ts` checks every string against the sources. `worker.ts` serves `/docs` and `/docs/` the file at `/_prerender/docs` (extensionless, so `auto-trailing-slash` answers 200, not a redirect) and falls back to the shell if that is not a 200 or 304. The scripts are the same as `index.html`, so the app boots unchanged into `#app`; browsers with JavaScript never render `<noscript>`, and it holds only headings, paragraphs, lists and links, so the CSP needs no change.
- **robots.txt.** `User-agent: *` plus an explicit `Allow: /` group for each AI crawler in `AI_CRAWLERS` (`src/routes.ts`), each with `Disallow: /_prerender/`, the sitemap, and a comment pointing to `llms.txt`.
- **security.txt.** `public/.well-known/security.txt` (RFC 9116) and an identical copy at `public/security.txt` are plain static files, served as `text/plain` before the Worker runs. Renew `Expires` in both, and in `test/securitytxt.test.ts`, before 31 December 2027.
- **Analytics.** Cloudflare Web Analytics (cookie-free, aggregate page visits). `vite.config.ts` puts the beacon in place of `<!-- cf-web-analytics -->` in `index.html` at build time from `VITE_CF_ANALYTICS_TOKEN` (`src/analytics.ts`). Unset uses the production token; `VITE_CF_ANALYTICS_TOKEN= npm run build` leaves the beacon out entirely. The beacon is an external script that the CSP already allows.
- **Motion.** The landing page only, and only without `prefers-reduced-motion: reduce`, dynamically imports `src/motion.ts` (Lenis smooth scroll and GSAP reveals of below-the-fold sections, triggered by an IntersectionObserver). Other routes never download it. It pauses while the terms modal is open, routes `/#how` anchor scrolling through Lenis, and is torn down in the landing page cleanup.

Point `custosprotocol.com` and `www.custosprotocol.com` at that deployment. The API already allows both origins.

## Mainnet

`CHAINS[56].hub` is `0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945` and `CHAINS[56].registry` is `0x062D0452187094C1B2dd546B6a793A50eBDBfd06`. Agent ID reads use `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` (`balanceOf`, `handleOf`). Those hub and registry addresses also appear on testnet, in different roles, because the deployer nonce matches.

## Look

The site is black and white, with white line drawings on the black. The styles are in `src/styles.css`. Colour is for three things only:

- The Custos eye (`logoMark` in `src/dom.ts`, `public/favicon.svg`) keeps its own gradient, `#ff4d5e` to `#ff9a5a`.
- The logos of the chains are the official files in their own colours. A chosen chain gets a thick white edge on dark grey, not a white fill, because some logos are white.
- The three lights of a Mac window say the verdict: green for safe, yellow for warn, red for danger. A `.verdict` panel is a window with one light on. What a light says is always in words too.

The drawings are original SVG files in `src/assets/doodles`, listed in `src/doodles.ts`: a one-wheeled robot agent, the scams that Custos catches, and one drawing per page (`PAGE_DOODLES`). Use `doodle(name)` to place one. They go in empty space, never behind text. `specks.svg` is the chalk dust and `rule.svg` the hand-drawn line between sections.

Code blocks are Mac terminal windows: use `terminal(title, code)` from `src/dom.ts`, with the shell or the file name as the title.

In the hero, the robot is about to sign and the owl (`src/assets/owl-white.webp`) watches from a terminal that is real text (`heroTerminal` in `src/pages.ts`), so it stays sharp and needs no new picture when the text changes. `public/og.png` shows the same scene for link previews.
