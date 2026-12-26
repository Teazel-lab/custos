# custos-transaction-guard

A skill that adds a Custos pre-sign check in front of the Binance Agentic Wallet (`baw`) CLI. See `SKILL.md` for the
agent instructions.

Using Custos means accepting the Custos Terms of Use: https://custosprotocol.com/terms

## Files

| File | Purpose |
| --- | --- |
| `SKILL.md` | The skill the agent loads. |
| `scripts/custos-guard.mjs` | Optional helper. Turns a high-level action (send, swap, approve, x402, tx, nft, erc1155) into Custos API calls and prints `allow` / `warn` / `block` / `unchecked`. |
| `scripts/custos-guard.test.mjs` | Tests for the helper (`node:test`, no network: they use a local fake API). |

## The helper script

- Needs Node 18 or newer. No dependencies, no install step, no root access.
- Calls only `POST https://api.custosprotocol.com/check` and `GET https://api.custosprotocol.com/token/{chainId}/{address}`.
  `CUSTOS_API_URL` overrides the base URL.
- Does not send a Custos API key yet. The API requires one for `POST /check`, so transaction checks from the helper come
  back as `unchecked`. Token scans need no key. `SKILL.md` shows how to run a check with a key.
- Never runs `baw`, never signs, never sends a transaction, and refuses any flag that looks like a private key, seed
  phrase, mnemonic, keystore, or pairing code.
- Exit codes: `0` allow (full coverage only), `2` warn (including partial coverage), `3` block (any `danger`), `1`
  unchecked (check failed or input rejected), `4` unchecked (chain not covered by Custos).
- x402 entries are read with `--accept-file <path>` or `--accept-file -` (stdin), never from the command line.
  Never echoes an unknown argument back.

```bash
node scripts/custos-guard.mjs send --chain 56 --from <wallet> --recipient <recipient> --token native --amount 0.02
```

## Tests

```bash
node --test scripts/*.test.mjs
```
