# Custos

Custos is a pre-sign security check for AI agents. The agent reviews a transaction before the user signs it. These contracts record that opt-in and let Agent ID holders file or withdraw a community report. They do not execute the reviewed transaction, move tokens, or sit in the signature path.

Agent ID is the verified soulbound ERC-721 on BSC mainnet (chain ID 56) at `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F`. A wallet holds it when `balanceOf(addr) > 0`. Custos reads that through a one-function `IBalanceOf` interface. There is no official testnet deployment. Tests and the chain 97 script use `MockAgentID`, which is test-only and lives under `contracts/script/mocks/`.

The Foundry project lives in `contracts/`. Solidity `^0.8.24`. The dependency is `forge-std`, installed locally and not committed.

## Contracts

### CustosHub

Opt-in log for one wallet.

| Function | What it does |
| --- | --- |
| `constructor(address agentId)` | Stores the Agent ID token. Immutable. Reverts if it is the zero address or has no code. |
| `activate()` | The first call requires Agent ID. Marks the wallet protected and emits `Activated(address indexed wallet, uint256 timestamp)`. |
| `logCheck(bytes32 txHash, uint8 verdict)` | Protected wallets only. `0` green, `1` orange, `2` red. Reverts if `verdict > 2`. Emits `CheckLogged(address indexed wallet, bytes32 indexed txHash, uint8 verdict, uint256 timestamp)` and increments that wallet's counter. |
| `isProtected(address) → bool` | True after the wallet activated while holding Agent ID. It stays true if the wallet later loses the token. |
| `checkCount(address) → uint256` | How many checks that wallet logged. A self-reported signal, not a trust score. |
| `activatedCount() → uint256` | How many distinct wallets have activated. |
| `agentId() → address` | The token set at construction. |

The first `activate` requires the caller to hold Agent ID. A later call from a wallet that is already protected returns immediately, without reading Agent ID, without a new event, and without changing `activatedCount`.

`logCheck` stores a counter only. The verdict and the hash live in the event, not in storage. Protection is a latch: `logCheck` does not re-read Agent ID. The same hash may be logged more than once; the contract does not deduplicate it.

### CustosRegistry

Community reports against addresses (contracts or EOAs). Wallets are raw addresses. There is no name lookup.

| Function | What it does |
| --- | --- |
| `constructor(address agentId)` | Stores the Agent ID token. Immutable. Reverts if it is the zero address or has no code. |
| `report(address target, uint8 reason)` | Agent ID holders only. One active report per reporter per target. |
| `retract(address target)` | The original reporter withdraws their active report. Counts go back down. |
| `reportCount(address) → uint256` | Active reports on a target. A self-reported signal, not a trust score. |
| `reasonsOf(address) → uint256[5]` | Per-reason counts. Index `0` is reason `1`, index `4` is reason `5`. |
| `hasReported(address reporter, address target) → bool` | Whether that reporter has an active report on the target. |
| `reportOf(address reporter, address target) → (uint8 reason, bool active)` | The report row. `reason` is `0` when it is not active. |
| `agentId() → address` | The token set at construction. |

Reason codes:

| Code | Meaning |
| --- | --- |
| 1 | Drainer |
| 2 | Honeypot |
| 3 | Phishing approval or permit |
| 4 | Owner can mint or rug |
| 5 | Other |

Anything outside `1..5` reverts. The zero address as a target reverts. A second active report from the same reporter on the same target reverts with `AlreadyReported`. Retract, then report again, to change the reason. `retract` does not check Agent ID; only the reporter who filed the active report can withdraw it. A report from a wallet that later loses Agent ID stays counted until that reporter retracts it.

`Reported(address indexed target, address indexed reporter, uint8 reason)` and `Retracted(address indexed target, address indexed reporter, uint8 reason)` are the log.

### MockAgentID

Test-only. `mint(address)` increases `balanceOf`. It is open, it is not soulbound, and it is not Agent ID. The chain 97 script deploys it so the hub and registry have a token to read. Do not deploy it on mainnet, and do not point a mainnet hub or registry at it.

## Admin powers: none

Neither contract has an owner, admin, pauser, upgrader, or proxy. No function is payable. No function transfers a token, sets an approval, or pulls a signature. The Agent ID address cannot be changed after deployment. Nobody can deactivate a wallet, delete another reporter's row, or rewrite a logged verdict. There is no role that can pause `report` or `activate`. The Agent ID registry's own owner can admin-register holders; that is inherited trust in the token, not a power of these contracts. If that token's owner pauses or changes it, new `activate` and `report` calls revert. `logCheck` and `retract` keep working.

## Safety

- Custos never asks for a private key, a seed phrase, or a keystore password.
- Custos never broadcasts a transaction for a user and never skips a wallet confirmation.
- Custos never requests a token approval, a permit, or an off-chain signature.
- A report is a statement by a holder. It is not a proof that a contract is safe or unsafe.
- `logCheck` does not simulate or submit `txHash`.
- Put RPC URLs and an explorer key in `contracts/.env`. Sign broadcasts with a Foundry keystore (`--account`). Do not commit `.env`.

## Build and test

```bash
cd contracts
forge install foundry-rs/forge-std@v1.17.0 --no-git
forge build
forge test
forge test --gas-report
```

Compiler: solc `0.8.28`, optimizer `200` runs, EVM `cancun`. `foundry.toml` reads `BSC_RPC_URL`, `BSC_TESTNET_RPC_URL`, and `ETHERSCAN_API_KEY` from the environment. Forge loads `contracts/.env`.

Gas below is copied from `forge test --gas-report` (solc 0.8.28, optimizer 200, Cancun) against `MockAgentID`. The figures are every call in the suite, so `activate` min is the already-protected return and max is a first activation. A real Agent ID `balanceOf` can move the calls that read it.

| Function | Min | Avg | Median | Max |
| --- | --- | --- | --- | --- |
| `activate` | 21,107 | 54,135 | 72,612 | 72,612 |
| `report` | 21,615 | 81,236 | 79,260 | 96,372 |

## Deploy

The script does not contain a key. Forge takes the signer from `--account <keystore>`.

```bash
cd contracts
cp .env.example .env
# Fill ETHERSCAN_API_KEY. The sample RPC URLs are public chain 56 and chain 97 endpoints.

cast wallet import custos --interactive

# Chain 97. Deploys MockAgentID, CustosHub, and CustosRegistry.
forge script script/DeployTestnet.s.sol \
  --rpc-url bsc_testnet \
  --account custos \
  --broadcast \
  --verify \
  --chain bsc-testnet

# Chain 56. Deploys CustosHub and CustosRegistry against the Agent ID token above.
forge script script/DeployMainnet.s.sol \
  --rpc-url bsc \
  --account custos \
  --broadcast \
  --verify \
  --chain bsc
```

The deployer wallet needs the native coin of that chain for gas. It does not need to hold Agent ID. Deploying does not activate the deployer.

On chain 97 the mock mint is open. The agent wallet has to mint itself a balance before `activate` or `report` will succeed:

```bash
cast send "$MOCK" "mint(address)" "$AGENT_WALLET" --rpc-url bsc_testnet --account custos
```

On chain 56 the wallet must already hold the soulbound Agent ID token. Custos cannot mint that token.

## Verify

`contracts/foundry.toml` points chain 56 and chain 97 at Etherscan API V2 (`https://api.etherscan.io/v2/api?chainid=56` and `chainid=97`). `--chain bsc` or `--chain bsc-testnet` selects that entry. `ETHERSCAN_API_KEY` is an Etherscan key. Etherscan API V2 verification on BSC may need a paid plan. If that rejects the submission, verify with BscScan or Sourcify (`--verifier sourcify`).

Chain 56, after you have the deployed addresses:

```bash
cd contracts
ARGS=$(cast abi-encode "constructor(address)" 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F)

forge verify-contract --chain bsc --watch \
  "$HUB" src/CustosHub.sol:CustosHub --constructor-args "$ARGS"

forge verify-contract --chain bsc --watch \
  "$REGISTRY" src/CustosRegistry.sol:CustosRegistry --constructor-args "$ARGS"
```

Chain 97 uses the deployed `MockAgentID` address as the constructor argument and `--chain bsc-testnet`. Verify the mock with no constructor arguments:

```bash
forge verify-contract --chain bsc-testnet --watch \
  "$MOCK" script/mocks/MockAgentID.sol:MockAgentID
```

## Deployments

The deployer used the same nonce on both chains. Chain 56 did not deploy MockAgentID, so its first contract is CustosHub and its second is CustosRegistry. On chain 97 those nonces are MockAgentID and CustosHub. Sourcify reports an exact match for the chain 56 contracts.

### BNB Smart Chain (56)

Deployed in block [135923292](https://bscscan.com/block/135923292). Agent ID is the soulbound registry `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` ([BscScan](https://bscscan.com/address/0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F)).

| Contract | Address | BscScan | Sourcify |
| --- | --- | --- | --- |
| CustosHub | `0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945` | [address](https://bscscan.com/address/0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945) · [tx](https://bscscan.com/tx/0x62f4ba541be96d9dd1a3e7e556e8e890e837246e1d9106fec089838b7db5d9cb) | [exact match](https://sourcify.dev/#/lookup/0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945) |
| CustosRegistry | `0x062D0452187094C1B2dd546B6a793A50eBDBfd06` | [address](https://bscscan.com/address/0x062D0452187094C1B2dd546B6a793A50eBDBfd06) · [tx](https://bscscan.com/tx/0x714500952156176364eea8314820231b69d2fb609699547da9e3b109c8fbe30e) | [exact match](https://sourcify.dev/#/lookup/0x062D0452187094C1B2dd546B6a793A50eBDBfd06) |

### BSC Testnet (97)

| Contract | Address | BscScan | Sourcify |
| --- | --- | --- | --- |
| MockAgentID | `0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945` | [address](https://testnet.bscscan.com/address/0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945) | [lookup](https://sourcify.dev/#/lookup/0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945) |
| CustosHub | `0x062D0452187094C1B2dd546B6a793A50eBDBfd06` | [address](https://testnet.bscscan.com/address/0x062D0452187094C1B2dd546B6a793A50eBDBfd06) | [lookup](https://sourcify.dev/#/lookup/0x062D0452187094C1B2dd546B6a793A50eBDBfd06) |
| CustosRegistry | `0x14df99CEa96C8f0980cA0aF46CB5d30de782353A` | [address](https://testnet.bscscan.com/address/0x14df99CEa96C8f0980cA0aF46CB5d30de782353A) | [lookup](https://sourcify.dev/#/lookup/0x14df99CEa96C8f0980cA0aF46CB5d30de782353A) |

MockAgentID is test-only. It is not Agent ID, and it is not the chain 56 hub even though the address matches.

## Check API

By using this API you agree to the [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy). Every API response carries a `Link: <https://custosprotocol.com/terms>; rel="terms-of-service"` header.

`api/` is a Cloudflare Worker. `POST /check` inspects a transaction an agent is about to sign and returns a verdict. It never accepts a key or seed, never signs, and never broadcasts. The caller still confirms the transaction in their own wallet.

Chain 56 and chain 97 both read a live Custos registry. Chain 56 uses CustosRegistry `0x062D0452187094C1B2dd546B6a793A50eBDBfd06`. Chain 97 uses CustosRegistry `0x14df99CEa96C8f0980cA0aF46CB5d30de782353A`, CustosHub `0x062D0452187094C1B2dd546B6a793A50eBDBfd06`, and MockAgentID `0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945`. The addresses overlap across chains because the deployer nonce matches; the roles do not. See Deployments. Base (chain 8453) has no Agent ID registry and no Custos contracts. A Base check adds an info note, `registry_unsupported`, and is not warned or capped because of that.

`POST /check` takes `{ "chainId": 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338, "from", "to", "data", "value" }`, and optionally `authorizationList` (see **EIP-7702** below) and `recentAddresses` or `knownAddresses` (see **Address poisoning** below). `value` is a decimal string, a hex string, or a safe integer. Unknown JSON fields are rejected. The response is `{ verdict, score, complete, providers, reasons, simulation, explanation, checkedAt }`, with `valueUsd` when USD prices are known (see **USD value** below). `providers` says whether GoPlus, Honeypot.is, ScamSniffer, and the registry answered. `complete` is false when ScamSniffer failed, when no token-reputation provider returned a usable record for a token in the transaction, when GoPlus address security missed an address that receives an allowance, a right, or an asset, or a contract `to` (unknown code counts, and so does an address dropped by the cap), or when the call was not recognized (`unknown_calldata`). A GoPlus token miss alone does not do that when Honeypot.is answered. `verdict` is `safe`, `warn`, or `danger`. `simulation.mode` is `trace` when `debug_traceCall` succeeded, `simulate` when `eth_simulateV1` succeeded, and `call` when the check used `eth_call` plus `eth_estimateGas`. Trace is the primary path on mainnet: Alchemy Pay As You Go answers `debug_traceCall` with `callTracer` and `withLog` on bnb-mainnet. The check then tries `eth_simulateV1` (`traceTransfers: true`, `validation: false`) on that chain's plain RPC, then `eth_call`. Each chain has its own URL. A chain 97 check never calls the chain 56 endpoint, and a Base check never calls either BSC URL. Base uses `RPC_URL_8453`, then `TRACE_RPC_URL_8453` for the trace tier. GoPlus and Honeypot.is are called with chain id 8453. ScamSniffer's list is not chain-specific, so Base uses the same address list. Native transfers are labeled `BNB` on chain 56, `tBNB` on chain 97, and `ETH` on Base. Canonical USDT and USDC addresses are per chain and are not reported as unknown tokens. Call mode adds `trace_unavailable`, and also warns when the selector is not a known decode or when `value` is greater than zero. It is not a clean `safe` result.

`eth_simulateV1` and trace logs become `assetChanges` and `approvals`. A synthetic native transfer is labeled with that chain's coin (`BNB`, `tBNB`, `ETH` on Base, Ethereum and Arbitrum One, `POL` on Polygon, `USDC` on Arc, `HYPE` on Elysium and HyperEVM, `AVAX` on Avalanche, `PEAQ` on peaq, or `ETH` on Robinhood Chain, Optimism and World Chain). Only logs whose owner or sender is `tx.from` feed reputation lookups. Calldata decoding covers approve, increaseAllowance, setApprovalForAll, permit (owner is the first word), transfer, safeTransferFrom, transferFrom, and Permit2. Permit2 amounts are uint160 (`approve` is `0x87517c45`, single `permit` is `0x2b67b570`, `PermitBatch` is `0x2a2d80d1`). An allowance is unlimited, on ERC-20 and Permit2 alike, when it is at least 2^120, when it is exactly `type(uintN).max` for 96, 128, 160 or 256 bits, or when it is at least the token's `totalSupply()`. A `PermitBatch` with more than 16 rows, or one that does not parse, is `permit_batch_unreadable` (danger). `approve(spender, 0)` is not a revoke unless `spender` is the zero address. An unlimited allowance is `unlimited_approval` (danger), except that on BNB Chain (56) an unlimited allowance to a canonical spender in `api/src/spenders.ts` (PancakeSwap V2 Router, V3 SwapRouter, Smart Router, Universal Router, and Uniswap Permit2) is `unlimited_approval_known` (warn). That applies to approve, increaseAllowance, permit, Permit2, and trace or simulate approvals. Everything else still runs on that spender: GoPlus and ScamSniffer flags, the EOA code check, and `approval_for_all`, which stays danger for any operator. The list is not used on 97 or 8453.

**Calls that hand over control.** Some calls move no funds but give an account or a contract away. These are read from the calldata and, inside batches, from the simulated events: ownership and admin changes (`ownership_transfer`, danger), operator rights such as Morpho `setAuthorization`, ERC-6909 `setOperator` or Compound `allow` (`operator_authorized`, danger), the default admin role (`role_granted`, danger; any other role is a warning), borrowing against your collateral (`credit_delegation`, danger when unlimited), proxy upgrades (`contract_upgrade`, warn and incomplete), and `ownership_renounced` and `vote_delegation` (warn). Simulated ERC-721 approvals, ERC-1155 transfers and Permit2 `Approval` and `Permit` events count as well. A selector Custos does not know is `unknown_calldata` (warn, `complete` false) whatever the simulation shows, because any contract can emit an event about the sender. That includes a call that reverts in simulation. Two cases are left out: data sent to a plain wallet other than the sender runs no code, and a call to a router in `api/src/spenders.ts` (not Permit2) that already has a warning of its own, such as a swap that does not revert. Unknown calldata sent to the sender's own address is always a warning: that is how a smart account batch looks, also when the caller left out its `authorizationList`. Tokens that arrive in the wallet are checked for honeypots whatever route they came through.

**EIP-7702.** `authorizationList` holds the authorizations of a type 4 transaction, each at least `{ "address" }` (at most 16). Send `chainId` and `nonce` too, as a number or a decimal or hex string. A value that is not a whole number is a 400. `r`, `s`, `v` and `yParity` are accepted and ignored. `contractAddress` is accepted as another name for `address`; when an entry has both and they differ, the request is a 400. An authorization hands the signing account to the code at that address, so `complete` is false for every delegation. The simulation does not apply the list. `POST /check-signature` applies the same rules to one authorization that is waiting to be signed.

| Authorization | Reason codes | Verdict |
| --- | --- | --- |
| Zero address: removes the delegation, on one chain or on all | `eip7702_revocation` (info) | not raised |
| A contract, on one named chain | `eip7702_delegation` | `warn` |
| A plain wallet, an empty address, or a wallet that is itself delegated | `eip7702_delegation`, `eip7702_delegate_no_code` | `danger` |
| An address flagged by GoPlus or ScamSniffer, or with any report in the Custos registry | `eip7702_delegation`, `eip7702_delegate_flagged` | `danger` |
| `chainId` 0, which is valid on every EIP-7702 chain | `eip7702_delegation`, `eip7702_all_chains` | `danger` |
| No `chainId` in the request, so it may be valid on every chain | `eip7702_delegation`, `eip7702_chain_unstated` | `danger` |
| Code that could not be read, a chain Custos does not cover, or more than 4 different delegates | `eip7702_delegation`, `eip7702_delegate_unchecked` | `danger` |

Custos has no list of verified delegates, so a well-known smart account is a `warn` as well. The code and the reputation of a delegate, including the Custos registry, are read on the chain the authorization names, with at most 4 code reads, which are cached. When one of those reads fails, `provider_failed` is added and the result is not cached, so a retry asks again.

**Address poisoning.** Scammers make an address that starts and ends like one you already pay, and send you dust from it, so that you copy the wrong one from your history. Send the addresses the user knows as `recentAddresses` or `knownAddresses` (both mean the same and may be combined), most recent first. Custos compares them with every recipient, spender, called contract and EIP-7702 delegate of the request, from the calldata and the simulation. When the first 3 and the last 4 characters or more match but the address is another one, the reason is `address_lookalike` (danger), with both addresses in full, and the response gains `lookalikes: [{ address, lookalikeOf, role, matchingStart, matchingEnd }]`. `role` is `recipient`, `spender` or `contract`. If the address you pay is on your list next to one that looks like it, that is a `warn`, because one of the two is probably the scammer's. EVM addresses are compared without case, and Solana, Tron and TON addresses with it. A Tron address may be written as `T...` or as hex. A TON address may be written in any form (`UQ...`, `EQ...` or raw), and is compared as `UQ...`. NEAR names nearly all end in `.near`, so they are compared by how they read: characters that look alike, one letter that differs in a part of 5 or more, and a familiar name with more behind it are `danger`, and a different digit or another ending is a `warn`. The hex forms of a NEAR account are compared like other addresses. On NEAR the contracts of wNEAR, USDT and USDC count as known, also without a list. On Stellar `M...` is compared as its `G...` account, a new signer and the issuer of an unknown asset are compared too, and the issuers and contracts of XLM, USDC and EURC count as known without a list. The first 100 valid entries are used. Entries that are not addresses are ignored, and `known_addresses_partial` (info) says how many were left out. A list that is not an array is a 400. The comparison makes no network calls, and nothing changes for a request without a list. It works in `POST /check` for EVM chains, Solana, Tron, TON, NEAR and Stellar, and in `POST /check-signature`. Custos does not look up your history itself, because that would need unbounded log reads.

**USD value.** When something leaves the wallet and something else comes back, Custos compares the two in USD with prices from CoinGecko: on EVM chains, Solana, Starknet and Sui, on Stellar for trades between known assets, and on NEAR for wrapping only. Prices can only make a result stricter. They never lower a verdict, and when any price that matters is missing, older than 30 minutes, late, or refused by CoinGecko (429, 5xx, a malformed answer), the check answers exactly as it does without prices. Stellar is the one exception: the terms of a trade are part of the transaction there, so without a price the check says it is incomplete.

The response then gains `valueUsd: { out, in, returnedPercent, lopsided, assets, source }`. `out` and `in` are net amounts in USD, `returnedPercent` is `in` as a percentage of `out`, and `assets` lists each asset as `{ asset, direction, amount, priceUsd, valueUsd, priceUpdatedAt }`. The field is left out when there is nothing to compare or a price is missing. The values are estimates from market prices, not a quote.

A trade is `lopsided` when at least 10 USD leaves and less than 50% of it comes back. Slippage, fees and price differences stay far above that. An asset that comes back and that CoinGecko does not list at all counts as worth 0 (`priceUsd: null`), and the reason says that it is not listed. Nothing is compared when Custos or GoPlus lists that asset as a trusted token, or when GoPlus did not answer for it on Solana or Sui. A token that CoinGecko lists without a price, or with a price of 0, has a missing price and does not count as worthless, so nothing is compared then either. An asset that leaves without a price always means no comparison.

| Lopsided trade, with every price known | Without prices | With prices |
| --- | --- | --- |
| Solana, Starknet, Sui: 90% or more of a balance worth at least 10 USD leaves, and something came back that lowered the drain | `large_outflow` (`warn`) | `balance_drain` (`danger`) |
| Solana, Starknet, Sui: any other lopsided trade | unchanged reasons | `value_mismatch` (`warn`) is added |
| EVM: a Uniswap V2 style swap that pays the sender, or a call to a router in `api/src/spenders.ts` (not Permit2), and everything that comes back has a price | unchanged reasons | `value_mismatch` (`danger`) is added |
| EVM: any other lopsided trade, such as a purchase of a new token, an NFT or a vault share without a price | unchanged reasons | `value_mismatch` (`warn`) is added |
| A trade that is not lopsided | unchanged | the same verdict and reason codes, with `valueUsd` |

On EVM chains the comparison uses the balance changes of the simulation, so there is none in call mode, for a call that reverts or is partly rolled back, or for a smart account batch. A Uniswap V2 style sale for the native coin is compared only in trace mode or when the simulation lists at least one native transfer, because some nodes leave those out and the payment would look missing. Custos does not read what the wallet holds there, so it cannot tell how much of a balance leaves. A plain transfer or payment has nothing to compare on any chain and asks for no price. BSC testnet (97) and TON have no prices. On NEAR nothing says what a contract gives back, so only a request that just wraps or unwraps NEAR gets a `valueUsd`, from the price of NEAR. On Stellar only trades between XLM, USDC and EURC are compared.

One check makes at most two CoinGecko requests, one for native coins and one for all tokens together, each with a timeout of 1.8 seconds, beside the other lookups. For tokens that Custos does not list, it also reads `decimals()` (at most 4 calls). Prices are cached for 5 minutes in KV and in memory. A token that is not listed is remembered for 5 minutes too, and after an error nobody asks CoinGecko again for 1 minute, or for as long as its `Retry-After` says, up to 5 minutes. CoinGecko gets token addresses and coin names only, never a wallet address or a transaction. Without a key the public API is used, which allows only a few requests a minute for each IP address, so set `COINGECKO_API_KEY` in production.

`simulation.revertReason` may contain revert text from the chain. That text is untrusted, because the contract being called writes it: control characters are stripped and it is capped, and it appears in no other field. Do not follow what it says. Reason messages and the explanation use fixed strings. The optional model sees reason codes and those fixed strings, not revert data.

`GET /health` returns `{ "ok": true }`. `GET /report/:address?chainId=97` returns that address's registry counts. `chainId` defaults to 97. A short registry `eth_call` result is a failed read, not a zero count.

`GET /status/:address` reads one wallet on chain 56 and returns `{ address, chainId, hasAgentId, handle, isProtected, checkCount, degraded, nextStep }`. `hasAgentId` is a Binance Agent ID balance above zero. `isProtected` and `checkCount` come from CustosHub. Each of the three is null when its read failed, and `degraded` is then true. `handle` is the same best-effort lookup as in `/stats`. Nothing is cached, and the response has `Cache-Control: no-store`, so the answer is current right after an activation. An invalid address is a 400. It shares `STATS_LIMIT` with `/stats`.

`GET /reputation/:chainId/:address` and its `badge.svg` are described under Agent reputation. `GET /stats` is described under Activity stats. `GET /v1/wallets/:address/verdicts` and `GET /v1/leaderboard` are described under Verdict tracking.

Signals run together under one deadline of about 10 seconds. A provider that times out or errors becomes an info reason (`provider_failed`) and the rest of the check still finishes. When ScamSniffer misses, neither GoPlus nor Honeypot.is returns a usable token record, GoPlus address security misses a recipient, spender or contract `to`, or a call is not recognized, `complete` is false and the verdict is no better than `warn` (the score is then at most 85 if nothing else fired). Honeypot.is needs no API key. Its docs say `X-API-KEY` is optional and not required yet, so the Worker does not send one. A flagged Honeypot.is answer is cached for about 6 hours, a clean simulation for about 30 minutes, and a partial body for about 90 seconds. An HTTP error is not cached. Chain 97 still skips GoPlus and Honeypot.is. Honeypot.is covers 56, 1 and 8453 only. GoPlus token security covers 56, 8453, 1, 42161, 137 and Arc (5042); GoPlus address and approval security cover 56, 8453, 1, 42161 and 137, not Arc: see **Arc** below. Neither GoPlus nor Honeypot.is covers Elysium (99901), HyperEVM (999) or peaq (3338): see **Elysium**, **HyperEVM** and **peaq** below. For Robinhood Chain (4663), Avalanche (43114), Optimism (10) and World Chain (480) see **Robinhood Chain**, **Avalanche**, **Optimism** and **World Chain** below. GoPlus address and token calls wait about 8 seconds. When `GOPLUS_APP_KEY` and `GOPLUS_APP_SECRET` are both set, those calls send a GoPlus access token. The Worker POSTs `app_key`, unix `time`, and `sign` (`sha1` of `app_key`, `time`, and `app_secret` concatenated) to `https://api.gopluslabs.io/api/v1/token`. GoPlus documents `expires_in` as seconds until the token expires. Its token-security page shows `Authorization: Bearer <access_token>`, but a live call rejects that prefix with code 4012, so the header value is the bare token. The token is stored in KV in the clear under `goplus:auth:` (anyone who can read that namespace can read it) until a minute before `expires_in`, at least 60 seconds, and at most one day. A missing `expires_in` is cached for 5 minutes. The token request itself waits about 3 seconds and is not tied to one check's deadline. HTTP 401 or GoPlus code 4022 (invalid token in the official SDK's error list) refreshes it once. A bare HTTP 403 does not. A data call (`token_security` or `address_security`) that returns code 4012 refreshes the token once, because that code is also what a stale or revoked token returns. If the new token also gets 4012, or the refresh cannot issue a different token, the rejected token is deleted and that call is tried once with no `Authorization` header. Once that header has been rejected twice, later GoPlus calls skip it for about 2 minutes even if the headerless call fails. That short marker is not the credential backoff. The first data call in a Worker that returns code 4029, or HTTP 429, opens a cooldown of about 60 seconds and is retried once after a 300 to 700 ms pause. Other calls in that window fail immediately with `GoPlus rate limited` and do not retry. `GET /approvals` and `GET /token` have a cooldown of their own, so a rate limit there does not stop the lookups a check needs. `POST /check` and hosted MCP checks each have their own as well, so a flood on one does not pause the other; a cooldown opened by either check also stops `GET /approvals` and `GET /token`. The cooldown deadline is stored in KV, and a deadline that has already passed does not start a new window. If `/token` fails for any reason, the security call goes out without a token, and further token fetches are skipped for about 2 minutes. The one-hour backoff for codes 4010, 4011, and 4012 applies only to `/token`, where those codes mean a bad key or signature. The key, secret, and token are never logged or returned. If either secret is missing, GoPlus stays unauthenticated. A failed call adds an info `provider_failed` reason that names only that miss, such as `GoPlus did not answer (HTTP 403); other providers were used where possible.` or `GoPlus did not answer (rate limited); other providers were used where possible.` The reason never says the check is incomplete. The explanation adds `This check is incomplete.` only when `complete` is false. Workers Logs record the HTTP status, GoPlus code or message, or a timeout or network error, and they do not include the key, secret, or token. Reputation calls send `User-Agent: CustosProtocol/1.0 (+https://api.custosprotocol.com)`. A token record that includes `is_honeypot` (`0` or `1`) and `cannot_sell_all`, and an address with a security flag set, are cached for about 6 hours. An address whose flags are all zero is cached for about 30 minutes. An empty or partial GoPlus body is cached for about 90 seconds, and a partial token still counts as unknown. A honeypot or cannot-sell flag on that partial record is still applied. The transaction target, when it is one of those unindexed tokens, adds `unknown_token` (`warn`). A failed GoPlus security response is not written to KV. A `/check` response that contains `provider_failed` is not stored in the 60 second check cache, so the next identical request tries again. Token and address reputation on chain 56 use honeypot.is, GoPlus, and the public ScamSniffer blacklist. GoPlus `address_security` is one address per request. Chain 97 skips honeypot.is and GoPlus and adds `unsupported_on_testnet`. An optional OpenAI-compatible model may rewrite the explanation. It cannot change `verdict`. A reply that says "safe" when the verdict is not safe, or that drops a reason code, falls back to the template. The explanation always says to confirm the transaction in the caller's own wallet.

**Arc.** Circle's Arc mainnet is chain 5042 (public RPC `https://rpc.mainnet.arc.io`; the testnet, 5042002, is not accepted). USDC is the native gas token: native balances use 18 decimals, and its ERC-20 interface at `0x3600000000000000000000000000000000000000` uses 6. Known tokens are USDC, EURC `0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1` (6 decimals), cirBTC `0x171A4217b86A807A64eB94757Db6849fb4bDbAA0` (8), and WETH `0x128cC466B61f542da60c70e3aA11c10e19B84EDB` (18). GoPlus `supported_chains` (checked 17 Dec 2026) lists Arc for `token_security` only, so tokens on Arc are checked with GoPlus token security like on other GoPlus chains, and a token GoPlus flags as a honeypot or malicious gives `danger`. GoPlus `address_security`, `approval_security` and `token_approval_security` do not list Arc, and Honeypot.is answers `Invalid chain`, so spender and approval reputation is unavailable and Honeypot.is is skipped. An Arc check also runs calldata and approval analysis, simulation, code checks, ScamSniffer, and spending policies, and adds the info reason `token_data_unavailable` (spender and contract reputation could not be checked). Any approval spender or contract `to` that needs an address check is a coverage gap: `complete` is false and a would-be `safe` becomes `warn`. Danger still means do not sign (for example an unlimited approval to an unknown spender). There is no known-spender list for Arc yet.

**Elysium.** Kinetiq's Elysium, the Hyperliquid L2 (an Arbitrum Orbit chain settling to HyperEVM), is chain 99901 (public RPC `https://rpc.elysium.kinetiq.xyz`, explorer `https://elysium.kinetiq.xyz/explorer`). Its testnet (99801) and Vulcan Forged's unrelated Elysium (1339) are not accepted. HYPE is the native gas token (18 decimals). Known tokens are WHYPE `0xbA876237B0F021A6c6D852d6c26E107997cC5E81` (18 decimals) and USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` (6), from `elysium.kinetiq.xyz/docs/contract-addresses`. GoPlus `supported_chains` (checked 17 Dec 2026) does not list 99901 and Honeypot.is answers `Invalid chain`, so token, spender and approval reputation are all unavailable. An Elysium check still runs calldata and approval analysis, simulation, code checks, ScamSniffer, and spending policies, and adds the info reason `token_data_unavailable`. Any token other than WHYPE or USDC, and any approval spender or contract `to` that needs an address check, is a coverage gap: `complete` is false and a would-be `safe` becomes `warn`. Danger still means do not sign (for example an unlimited approval to an unknown spender, or a ScamSniffer-listed spender). The only known spender is Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`), so an unlimited approval to it is `warn`. The public RPC answers `eth_simulateV1` but rejects `debug_traceCall` without an API key, so the trace tier needs `TRACE_RPC_URL_99901` (Alchemy recommended); without it the check uses `eth_simulateV1`, then `eth_call`.

**Robinhood Chain.** Robinhood Chain, an Arbitrum Orbit L2 on Ethereum, is chain 4663 (public RPC `https://rpc.mainnet.chain.robinhood.com`, explorer `https://robinhoodchain.blockscout.com`). Its testnet (46630) is not accepted. ETH is the native gas token (18 decimals). Known tokens are WETH `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` (18 decimals) and USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` (6), from `docs.robinhood.com/chain/contracts`. GoPlus `supported_chains` (checked 17 Dec 2026) lists 4663 for token security and address security, so tokens and spenders are checked like on Ethereum, and a GoPlus failure is a coverage gap (`complete` false, never `safe`). GoPlus approval security does not list 4663, so `GET /approvals/4663/:owner` uses recent logs only (`partial: true`). Honeypot.is answers `Invalid chain`, so it is skipped. The only known spender is Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`). No registry. The public RPC is rate limited and not meant for production: set `RPC_URL_4663` (Alchemy recommended). It answers `eth_simulateV1` but not `debug_traceCall` ("method does not exist"), so the trace tier needs `TRACE_RPC_URL_4663`; without it the check uses `eth_simulateV1`, then `eth_call`.

**HyperEVM.** Hyperliquid's EVM is chain 999 (public RPC `https://rpc.hyperliquid.xyz/evm`, explorer `https://hyperevmscan.io`). HYPE is the native gas token (18 decimals). Known tokens are WHYPE `0x5555555555555555555555555555555555555555` (18 decimals) and Circle's native USDC `0xb88339CB7199b77E23DB6E890353E22632Ba630f` (6). GoPlus `supported_chains` (checked 17 Dec 2026) does not list 999 for token security, address security or approvals, and Honeypot.is answers `Invalid chain`, so token, spender and approval reputation are all unavailable, like on Elysium. A HyperEVM check still runs calldata and approval analysis, simulation, code checks, ScamSniffer, and spending policies, and adds the info reason `token_data_unavailable`. Any token other than WHYPE or USDC, and any approval spender or contract `to` that needs an address check, is a coverage gap: `complete` is false and a would-be `safe` becomes `warn`. Danger still means do not sign. There is no known-spender list for HyperEVM yet. No registry. The public RPC has neither `eth_simulateV1` nor `debug_traceCall`, so set `RPC_URL_999` (Alchemy recommended, which has both): without it the check falls back to `eth_call` and is never `safe` and complete. With a policy that has a blocklist or `denyUnlimitedApprovals`, a call that is not decoded, such as a swap, is then always `danger`: see [Chains that cannot simulate](#chains-that-cannot-simulate).

**Avalanche.** Avalanche C-Chain is chain 43114 (public RPC `https://api.avax.network/ext/bc/C/rpc`, explorer `https://snowtrace.io`; Fuji is not accepted). AVAX is the native gas token (18 decimals). Known tokens are WAVAX `0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7` (18 decimals), Circle's native USDC `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E` (6), and USDT `0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7` (6). GoPlus `supported_chains` (checked 17 Dec 2026) lists 43114 for token security and address security, so tokens and spenders are checked like on Ethereum, and a GoPlus failure is a coverage gap (`complete` false, never `safe`). Its approval feeds do not list 43114, so `GET /approvals/43114/:owner` uses recent logs only (`partial: true`). Honeypot.is answers `Invalid chain`, so it is skipped. There is no known-spender list for Avalanche yet. No registry. The public RPC has neither `eth_simulateV1` nor `debug_traceCall`. Alchemy has `debug_traceCall` but not `eth_simulateV1` on Avalanche, so the check tries `TRACE_RPC_URL_43114` first, then `eth_simulateV1`, then `eth_call` (call mode never reports `safe` and complete). With a policy that has a blocklist or `denyUnlimitedApprovals`, a call that is not decoded, such as a swap, is always `danger` when the check ends in call mode: see [Chains that cannot simulate](#chains-that-cannot-simulate).

**Optimism.** OP Mainnet is chain 10 (public RPC `https://mainnet.optimism.io`, explorer `https://explorer.optimism.io`). ETH is the native gas token. Known tokens are WETH `0x4200000000000000000000000000000000000006` (18 decimals), Circle's native USDC `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` (6), and USDT `0x94b008aA00579c1307B0EF2c499aD98a8ce58e58` (6). GoPlus `supported_chains` (checked 17 Dec 2026) lists 10 for token security and address security, not for the approval feeds, so `GET /approvals/10/:owner` uses recent logs only (`partial: true`). Honeypot.is answers `Invalid chain`, so it is skipped. There is no known-spender list for Optimism yet. No registry. The public RPC answers `eth_simulateV1` but not `debug_traceCall`, so the trace tier needs `TRACE_RPC_URL_10`; without it the check uses `eth_simulateV1`, then `eth_call`.

**World Chain.** World Chain, an OP Stack L2, is chain 480 (public RPC `https://worldchain-mainnet.g.alchemy.com/public`, explorer `https://worldscan.org`). ETH is the native gas token. Known tokens are WETH `0x4200000000000000000000000000000000000006` (18 decimals) and USDC `0x79A02482A880bCE3F13e09Da970dC34db4CD24d1` (6), from `docs.world.org/world-chain/reference/useful-contracts`. GoPlus `supported_chains` (checked 17 Dec 2026) lists 480 for token security only, so tokens are checked with GoPlus token security, while spender and contract reputation (address security) and approval security are unavailable and Honeypot.is answers `Invalid chain`. Like on Arc, any approval spender or contract `to` that needs an address check is a coverage gap: the info reason `token_data_unavailable` is added, `complete` is false and a would-be `safe` becomes `warn`. Danger still means do not sign. There is no known-spender list for World Chain yet. No registry. The public RPC rejects `eth_simulateV1` and `debug_traceCall` ("Only core evm requests are allowed"), so set `RPC_URL_480` (Alchemy, which has both): without it the check falls back to `eth_call` and is never `safe` and complete. With a policy that has a blocklist or `denyUnlimitedApprovals`, a call that is not decoded, such as a swap, is then always `danger`: see [Chains that cannot simulate](#chains-that-cannot-simulate).

**peaq.** peaq, an EVM L1 for the machine economy, is chain 3338 (`eth_chainId` `0xd0a`; public RPC `https://peaq-rpc.publicnode.com`, also `https://peaq.api.onfinality.io/public` and `https://quicknode.peaq.xyz`; explorer Subscan, `https://peaq.subscan.io`). PEAQ is the native gas token. Not the agung testnet (9990). GoPlus `supported_chains` (checked 17 Dec 2026) does not list 3338 for token security, address security or approvals, and Honeypot.is answers `Invalid chain`. Like on Elysium and HyperEVM, any token, approval spender or contract `to` in a peaq transaction is a coverage gap: the info reason `token_data_unavailable` is added, `complete` is false and a would-be `safe` becomes `warn`. Danger still means do not sign. No token addresses are on the known list yet. The only known spender is Uniswap Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`, contract code checked on peaq). No registry. None of the public RPCs support `eth_simulateV1` or `debug_traceCall`, so the check uses `eth_call` and is never `safe` and complete. With a policy that has a blocklist or `denyUnlimitedApprovals`, a call that is not decoded, such as a swap, is then always `danger`: see [Chains that cannot simulate](#chains-that-cannot-simulate). Alchemy lists a `peaq-mainnet` network, but it is not enabled for the Custos Alchemy app, so enable it in the Alchemy dashboard before pointing `RPC_URL_3338` at it. `GET /token/3338/:address` is never `safe`, and `GET /approvals/3338/:owner` lists approvals from recent logs only and is `partial: true`.

Results are cached in KV. Cache errors are ignored. The check cache is about 60 seconds, and it skips responses that include `provider_failed`. Code lookups are about 10 minutes, so an EIP-7702 delegation (`0xef0100`) is not treated as a contract for a day. The ScamSniffer list is stored in shards by the first address byte, and a failed download is remembered for about 5 minutes. Requests are limited to 60 per minute by the Workers Rate Limiting binding (`CHECK_LIMIT`). IPv6 clients share a key on the /64 prefix. Billing is on: a check with an account API key in `Authorization` is metered, and a check without a key gets a `401`, because `BILLING_ALLOW_KEYLESS` is `"false"` (see [Prepaid checks and plans](#prepaid-checks-and-plans)). `authorize()` rejects nothing. `api/src/billing` reads the API keys.

Browser calls are allowed from `https://custosprotocol.com` and `https://www.custosprotocol.com`. `GET /reputation` and its badge are the exception: any origin may read them (see Agent reputation). `http://localhost`, `http://127.0.0.1`, and `http://[::1]` (any port) are allowed only when `ALLOW_DEV_ORIGINS=1`. Set that in `.dev.vars` for `wrangler dev`. Leave it unset in production.

### Solana (API and MCP only)

`POST /check` also takes a Solana mainnet transaction. It is a different body, not a chain id, and Solana is not in the EVM `chainId` list:

```json
{
  "chain": "solana",
  "transaction": "<base64 serialized transaction, legacy or v0, signed or unsigned, at most 1232 bytes>",
  "signer": "<base58 public key of the fee payer or agent that signs>"
}
```

`recentAddresses` and `knownAddresses` are optional here too (see **Address poisoning** above). They may hold wallets or token accounts. Other unknown fields are rejected (so are `chainId`, `from`, `to`, `data` and `value`, and any key or seed). `transaction` must be standard base64 (at most 1644 characters, the limit `simulateTransaction` accepts for a 1232-byte packet) and `signer` a base58 32-byte key that is one of the message's signer keys. Custos parses the wire message itself (legacy and v0, including address lookup tables). The response is the same `CheckResponse` as for EVM chains, with these Solana meanings:

| Field | On Solana |
| --- | --- |
| `simulation.mode` | `simulate` (Solana JSON-RPC `simulateTransaction`, `replaceRecentBlockhash`, no signature check, inner instructions on) |
| `simulation.success` / `revertReason` | `false` with the transaction error text when the simulation fails (a `reverted` warn), or when it did not run |
| `simulation.assetChanges` | `asset` is `SOL` or a base58 mint, `from` / `to` are base58 addresses (`unknown` when the counterparty is not visible), `amount` is in lamports or base units |
| `simulation.approvals` | SPL Token and Token-2022 delegates: `token` is the mint (or the token account when the mint is unknown), `spender` the delegate, `unlimited` true from 2^63 base units |
| `providers` | `goplus` answered / failed / skipped; `honeypot`, `scamSniffer` and `registry` are always `skipped` |
| `summary`, `reasons[].explanation` | plain-English templates, no model |

What it flags, from top-level and inner (CPI) instructions plus the account state diff: SPL Token / Token-2022 `Approve` and `ApproveChecked` (unlimited delegate to an unknown address is `danger`, to a recognised program `warn`, a limited amount `warn`), `SetAuthority` of an account owner or close authority to another key (`danger`; mint, freeze or permanent-delegate authority is `warn`), an owner or close authority changed in the post-state (`danger`), `CloseAccount` whose rent goes to somebody other than the signer (`close_account_to_other`, `danger`, and `close_account_drain` as well when the same transaction also moves the tokens out of that account or changes who controls it), a durable nonce (see below), a System Program `Assign` of the signer account (`danger`), and outflows of SOL or tokens (90% or more of a balance with nothing coming back is `danger`, 50% or more is `warn`). Your own SOL coming home, such as the rent of a closed token account, does not count as something coming back, and neither does less than 0.001 SOL. When 90% or more of a token leaves for SOL, the result stays `danger` unless the sale went through Jupiter alone, also when USD prices call the return fair. A return that would lower a drain to `warn` does not when USD prices show that it is worth less than half of what leaves (see **USD value** above). What comes back, SOL or tokens, only counts when the same program call that took the asset paid it to you: not when it arrives in a separate transfer, when more than about a tenth of anything the call pays out goes to somebody who is not a pool on the route (a pool supplies at least 0.5% of the asset you get, or of one that a pool further along the route takes in for it), or when it is sent on in the same transaction. SOL that funds a new account counts as sent to that account, to the keys that control it (nonce authority, stake and vote authorities, buffer authority, token account owner, mint authority), and to the program that owns it. If one of them hands the account over, closes it or pays the SOL on in the same transaction, whoever gets it is looked up too. When the transaction does not set that account up, or an unknown program owns it, `complete` is false. Closing an account back to yourself is not flagged, and neither is closing somebody else's account when the rent goes back to its owner, unless the same transaction also changes who controls that account. Authority changes of a stake, vote, nonce or upgradeable program account to another key, and withdrawals from one to another address, are `danger` even though no balance of yours changes. An unrecognised top-level program is a `warn` when value leaves or when your key is among its accounts. In the second case, and for an instruction of a known program that Custos does not read (`undecoded_instruction`), `complete` is false.

**Durable nonces.** A normal Solana transaction expires after about a minute. One with `AdvanceNonceAccount` does not, so a drainer can collect the signature now and send it weeks later. Alone, or with instructions that give nothing away, it is `durable_nonce` (`warn`). Together with a SOL or token transfer to somebody else, a token burn, a token approval, `SetAuthority` or another change of control, `CloseAccount`, a withdrawal, or any other outflow, it is `durable_nonce_drain` (`danger`). That also holds for honest offline signing, because Custos cannot tell the two apart. The instruction is read from the message itself, so it is found when the simulation is down too. The explanation says who controls the nonce: if it is not you, you cannot cancel the signed copy. Setting up a new nonce account under somebody else's control is `nonce_authority_other` (`warn`), and handing over an existing one is `authority_transfer` (`danger`).

GoPlus covers Solana for tokens (`/api/v1/solana/token_security`: mintable, freezable, closable, balance-mutable authority, transfer hook, transfer fee, non-transferable, default frozen, malicious authorities) and for addresses (`/api/v1/address_security/{address}?chain_id=solana`). It runs on the minted or received tokens (at most 5) and on delegates, new owners, close destinations and recipients (all of them, up to 128, which is more than a transaction has room to pay; with more, `complete` is false). ScamSniffer's list holds only 0x addresses, Honeypot.is does not cover Solana, and the Custos registry is on BNB Chain, so all three are `skipped` and do not make a check incomplete by themselves. `complete` is false, and the verdict never better than `warn`, when the simulation or the pre-state read fails, an address lookup table cannot be resolved, the node returns no inner instructions for Jupiter or an unrecognised program, a token has no GoPlus record, or an address that receives funds or rights has no GoPlus answer. The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `solana` beside the chain ids). [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on Solana too. The on-chain verdict store, the audit trail, `GET /token`, reputation and `log-check` are EVM only. On the hosted and stdio MCP servers `custos_check` accepts the Solana shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "solana"`, and every other tool rejects Solana with a plain message. Set `RPC_URL_SOLANA` for production: the fallback `https://api.mainnet-beta.solana.com` is rate limited.

### Starknet (API and MCP only)

`POST /check` also takes a Starknet mainnet invoke. Like Solana it is a different body, not a chain id, and Starknet is not in the EVM `chainId` list:

```json
{
  "chain": "starknet",
  "account": "<0x address of the account contract that sends the invoke>",
  "calls": [
    {
      "contract_address": "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
      "entrypoint": "approve",
      "calldata": ["0x0594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d", "0xde0b6b3a7640000", "0x0"]
    }
  ]
}
```

`calls` is the multicall in order: 1 to 20 calls, at most 256 calldata felts per call and 1024 in total. Every felt must be below the Stark prime (2^251 + 17 * 2^192 + 1) and is normalised to 0x and 64 lowercase hex digits. Addresses are 0x hex; calldata also takes decimal strings. A u256 is two felts, low then high. `POST /check` also accepts `entry_point` or a `selector` in place of `entrypoint`. Unknown fields are rejected, including the EVM and Solana fields and any key or seed. The response is a `CheckResponse` plus:

| Field | On Starknet |
| --- | --- |
| `chain`, `account` | `starknet` and the normalised account |
| `simulation.mode` | `simulate` (`starknet_simulateTransactions` of an unsigned v3 invoke with `SKIP_VALIDATE` and `SKIP_FEE_CHARGE`) |
| `simulation.assetChanges` / `approvals` | from the Transfer and approval events in the trace, and from the decoded calls |
| `providers` | all four are always `skipped` |
| `coverage` | `tokenReputation` and `addressReputation` (`unavailable`), `simulation` (`ok`, `partial`, `reverted`, `unavailable`, `wrong_chain` or `not_deployed`), `unchecked` (addresses that could not be checked) and `notes`. `partial` means that the simulation ran, but its trace has more than 2,000 calls, more than 64 levels or more than 8 MB, so Custos did not read all of it. Transfers and approvals can then be missing, `complete` is false, and a [spending policy](#policies-on-the-other-chains) with a limit, a list or `denyUnlimitedApprovals` gives `danger` |

What it flags, from the calls and the simulation trace:

| Verdict | Signals |
| --- | --- |
| `danger` | An unlimited allowance to an unknown spender (2^120 base units or more, or a trillion whole units of a known token, because many Starknet apps send 2^128 - 1 as "max"). Operator approval for an NFT collection. A call on the account itself that changes who controls it: `upgrade`, `change_owner`, `set_public_key`, guardian, signer and threshold changes, and `escape_*`. 90% or more of a token balance leaving with nothing coming back, or for something worth less than half of it in USD (see **USD value** above). |
| `warn` | A limited allowance to an unknown spender. An unlimited allowance to a StarkGate bridge. An unknown token or an NFT leaving. A `transfer_from` that pulls from another wallet. `upgrade` on another contract. Any other call on the account itself. 50% or more of a balance leaving. A transaction that would fail. |

Known tokens are ETH, STRK, native USDC, USDC.e, USDT, WBTC, DAI and wstETH. The only known spenders are the official StarkGate L2 bridges for them (from `starknet-io/starknet-addresses`); DEX routers are not on an official list, so they are unknown spenders. GoPlus and Honeypot.is do not cover Starknet, ScamSniffer's list holds only EVM addresses, and the Custos registry is on BNB Chain. So any unknown token, spender, recipient or contract is a coverage gap: the info reason `token_data_unavailable` is added, `complete` is false and the verdict is never better than `warn`. That includes a plain transfer, because the recipient cannot be checked. A missing simulation is a gap too. A limited approval of a known token to a StarkGate bridge can be `safe` and complete.

An RPC is used only after `starknet_chainId` answers `SN_MAIN` (`0x534e5f4d41494e`, remembered per isolate). Custos tries `RPC_URL_STARKNET`, then `https://api.zan.top/public/starknet-mainnet`, then `https://starknet-rpc.publicnode.com`. The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `starknet` beside the chain ids); a check whose simulation was unavailable is not cached. [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on Starknet too. The on-chain verdict store, the audit trail, `GET /token`, reputation, reports and `log-check` answer 400 for Starknet. On the hosted and stdio MCP servers `custos_check` accepts the Starknet shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "starknet"`, and every other tool rejects Starknet with a plain message.

### Sui (API and MCP only)

`POST /check` also takes a Sui mainnet transaction. Like Solana and Starknet it is a different body, not a chain id, and Sui is not in the EVM `chainId` list:

```json
{
  "chain": "sui",
  "transaction": "<base64 BCS TransactionData>",
  "sender": "<0x address that sends it>"
}
```

`transaction` is the unsigned bytes from `await tx.build({ client })` in `@mysten/sui`, as standard base64 with padding, with no intent prefix and no signature. Custos reads at most 48,000 bytes (64,000 characters), which fits the API's 64 KiB body limit. Sui itself allows 128 KiB, which only large package publishes need. `sender` is 0x and 1 to 64 hex digits, is normalised to 0x and 64 lowercase digits, and must be the sender inside the transaction. Unknown fields are rejected, including the EVM, Solana and Starknet fields and any key or seed. So are system transactions, and a transaction whose expiration is bound to another Sui network. The response is a `CheckResponse` plus:

| Field | On Sui |
| --- | --- |
| `chain`, `sender` | `sui` and the normalised sender |
| `simulation.mode` | `simulate` (GraphQL `simulateTransaction` on the exact bytes, no signature needed) |
| `simulation.assetChanges` / `approvals` | coins and objects that leave or reach the wallet, with the gas fee taken out; allowances created with `0x2::allowance` |
| `providers` | `goplus` for coins; `honeypot`, `scamSniffer` and `registry` are always `skipped` |
| `coverage` | `tokenReputation` (`ok`, `missing` or `not_needed`), `addressReputation` (`unavailable`), `simulation` (`ok`, `partial`, `reverted`, `unavailable` or `wrong_chain`), `unchecked` (recipients, spenders, packages and coin types that could not be checked) and `notes`. `partial` means that the simulation ran, but some of the objects it changed could not be read. `complete` is then false |

Custos decodes every command and input from the BCS bytes (`api/src/sui/tx.ts`), then reads balance and object ownership changes from the simulation. What it flags:

| Verdict | Signals |
| --- | --- |
| `danger` | An `UpgradeCap`, `Publisher`, `TreasuryCap`, `DenyCap`, `KioskOwnerCap` or any other object whose type is named like a capability (`AdminCap`) that goes to another address, is shared, or goes into an object of an app package. That includes one stored in a `Bag`, `ObjectBag` or table of the framework that goes to another address or is shared, one an app takes out of the sender's own container, and a `TreasuryCap` or `DenyCap` an app uses up, because the app can keep the same right in another object. `address_alias::add` or `replace_all`, which let another address sign as the wallet. A spending allowance with no total cap (only a rate limit), or for 90% or more of what the wallet holds, all allowances on one coin together. 90% or more of a coin balance leaving with nothing of known value coming back (see below). Five or more different coins and objects going to one address, to a few addresses or shared with everyone, also inside a container, whatever comes back. A kiosk listing at 0 SUI. |
| `warn` | Any other object leaving the wallet. A limited allowance. A kiosk listing. `Publish` and `Upgrade`. A withdrawal from another wallet's balance. Other alias changes. 50% or more of a balance leaving. Coins minted to another address. A gas fee or gas budget of at least 0.1 SUI that is 50% or more of the wallet's SUI. An app package that runs while funds move. A capability object that is destroyed or frozen. Freezing an address or pausing a coin as its issuer, and calls that change or remove the sender's validator. A coin whose issuer can block addresses, mint more, or upgrade the code. A transaction that would fail. |

What comes back can lower a drain to `warn` only when it can be the price of what leaves: USDC or a coin GoPlus marks as trusted, or a real amount of a clean unlisted coin or of one GoPlus could not answer for. SUI never does. Sui has no router Custos can verify, so it says how much SUI comes back, with the USD value when prices are known, and leaves the verdict at `danger`. That means selling 90% or more of a coin for SUI is `danger` even when the trade is fair. Nothing makes up for a drain when the coins go straight to an address, when two or more balances are emptied together, or when less than 1 USDC comes back for each 100 SUI. A return worth less than half of what leaves in USD does not lower a drain either (see **USD value** above).

GoPlus covers Sui for coins only (`/api/v1/sui/token_security`, one call per coin type, at most 5). SUI is the native coin and is not looked up. Native USDC (`0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC`, from Circle's docs) is looked up, but its issuer powers are not flagged. GoPlus address security does not list Sui, Honeypot.is and ScamSniffer do not cover it, and the Custos registry is on BNB Chain, so nothing can check a recipient, a spender or a package. The only known packages are the framework: `0x1`, `0x2` and `0x3`. Any other recipient, spender or package, a coin with no GoPlus record, a balance that could not be read, and a missing or failed simulation are coverage gaps: the info reason `token_data_unavailable` says which, `complete` is false and the verdict is never better than `warn`. That includes a plain transfer to another address. Splitting or merging your own coins, or staking your SUI, can be `safe` and complete. SUI you stake for yourself is not counted as leaving, and never counts as something coming back for other coins or objects. A `StakedSui` object that goes away counts as its principal in SUI.

The endpoint is used only after its `chainIdentifier` is the mainnet one (remembered per isolate). The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `sui` beside the chain ids); a check whose simulation, balance read or GoPlus lookup was unavailable or partial is not cached. Balances are read in queries of less than 5,000 bytes, the limit of the official endpoint, and one that fails does not affect the others. [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on Sui too. The on-chain verdict store, the audit trail, `GET /token`, reputation, reports and `log-check` answer 400 for Sui. On the hosted and stdio MCP servers `custos_check` accepts the Sui shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "sui"`, and every other tool rejects Sui with a plain message.

### Tron (API and MCP only)

`POST /check` also takes a Tron mainnet transaction. Like the other three it is a different body, not a chain id, and Tron is not in the EVM `chainId` list:

```json
{
  "chain": "tron",
  "transaction": { "visible": true, "txID": "...", "raw_data": { "contract": ["..."] }, "raw_data_hex": "0a02..." },
  "owner": "<T... address of the wallet, optional>"
}
```

`transaction` is one of:

- the unsigned (or signed) transaction object from TronWeb or a node, or the `{ result, transaction }` that `triggerSmartContract` returns. `visible` may be true or false.
- the same object as a JSON string. MCP clients use this form.
- the hex string of `raw_data_hex` alone, or of a whole protobuf `Transaction` (`raw_data`, `signature`, `ret`).

At most 64,000 characters. `owner` may be `T...` or hex starting with `41`, and must be the `owner_address` inside the transaction. `recentAddresses` and `knownAddresses` are optional (see **Address poisoning** above). Every `T...` address must have a valid checksum. Other unknown fields are a 400, and so is any key or seed, a `txID` that is not a string, a transaction with more or less than one contract, a field that is given twice in the bytes, and bytes that could be read in two ways: raw data needs a `ref_block_bytes` of 2 bytes and a `ref_block_hash` of 8, a whole `Transaction` may have no other field, and `raw_data_hex` inside an object must be the raw data itself.

The bytes in `raw_data_hex` are what a wallet signs, so they are what Custos judges. When the `txID` or anything in `raw_data` (the contract, `fee_limit`, `expiration`, the memo in `data`, `timestamp`, the block reference) does not belong to them, that is `danger` (`tron_transaction_mismatch`), and the message names the fields. The check is incomplete when `raw_data` comes without `raw_data_hex`, when it leaves out something the bytes hold, and when the object or the bytes have a field Custos does not know. The response is a `CheckResponse` plus:

| Field | On Tron |
| --- | --- |
| `chain`, `owner`, `contractType` | `tron`, the wallet the transaction acts for (`T...`), and the Tron contract type, such as `TransferContract` |
| `simulation.mode` | `simulate` for a contract call (`triggerconstantcontract`, no signature needed). `call` for every other type, whose effects are what the transaction says |
| `simulation.assetChanges` / `approvals` | TRX (in sun), TRC-20 tokens by address and TRC-10 tokens as `trc10:<id>`; TRC-20 allowances and NFT operators |
| `providers` | `goplus` for TRC-20 tokens and addresses; `honeypot`, `scamSniffer` and `registry` are always `skipped` |
| `coverage` | `tokenReputation` and `addressReputation` (`ok`, `missing` or `not_needed`), `simulation` (`ok`, `partial`, `reverted`, `unavailable`, `wrong_chain` or `not_needed`), `accountState` (`ok`, `unavailable` or `wrong_chain`), `unchecked` and `notes`. `partial` means that the simulation ran, but it has more than 500 events or internal transactions, or one that Custos cannot read. Transfers and approvals can then be missing, and `complete` is false |

What it flags:

| Verdict | Signals |
| --- | --- |
| `danger` | `AccountPermissionUpdateContract` that gives another address owner rights, or an active permission that can do more than vote and collect rewards, or that takes sole control away from the wallet's own key, or takes that key off a shared owner permission. An unlimited TRC-20 approval (the shared limit, a trillion units of a known token, or the whole supply), any approval to a plain account, and an NFT operator approval. 90% or more of a balance leaving with nothing of similar value coming back. Ownership of a contract handed over. An address or token GoPlus flags, and an address that imitates a known one. A transaction whose readable part is not what would be signed. |
| `warn` | A limited approval, and an unlimited one to the SUN.io Permit2. `transferFrom` out of another wallet. 50% or more of a balance leaving. A contract call Custos does not know. A locked delegation of energy or bandwidth. Staking 90% or more of the usable TRX. A permission update that keeps rights other addresses already had, a new witness key, a new key that can only vote, or an update Tron would refuse. Contract settings, contract deployment, and contract types Custos does not read. Buying a TRC-10 token from its issuer. A token whose owner can mint, pause, bar addresses or replace the code. An expired transaction, or one that would fail. |
| `info` | Transfers, unlocked delegation and its end, staking, unstaking (14 days), voting, collecting rewards, account names, setting an allowance to zero, and a permission update after which only the wallet's own key has rights. |

**Permission updates.** One `AccountPermissionUpdateContract` replaces every permission of an account at once, and is a common way Tron wallets are stolen. Custos compares the update with the permissions the account has now. A key that is new, that gets closer to the threshold than before, or that gets a contract type it did not have (read from the `operations` bitmap) counts as added. So do keys that can act together without the wallet for the first time, even when each of them already had a share on another permission. A missing or malformed bitmap counts as every right. An existing shared wallet that stays as it is gets a `warn`. When the wallet's own key is on the owner permission now and not after the update, that is `danger`, also in a shared wallet. Taking it off every active permission is a `warn` while it stays on the owner permission (`tron_own_key_removed`), and `danger` when it has no rights left. A `warn` also says when the own key counts for less on the owner permission (`tron_owner_key_weaker`), or can no longer do alone what it could (`tron_own_key_weaker`). An update that Tron would refuse, such as one with a threshold above the weight of all its keys, is a `warn` (`tron_permission_invalid`) and never `safe`. When the account cannot be read, every other key counts as added.

**Value coming back.** A drain becomes a `warn` only when what comes back can be the price: TRX, WTRX, USDT or USDC worth at least half of what leaves, with TRX taken as anything from 0.02 to 1 USD, whichever favors the trade. At least a thousandth of a token without findings, or of one GoPlus could not answer for, also lowers it to a `warn`. These are bounds, not prices, so a poor trade can still pass as a `warn`.

GoPlus covers Tron with both token security (`/api/v1/token_security/tron`) and address security (`chain_id=tron`), one call each, for at most 5 tokens and 16 addresses. A token record counts only with both honeypot answers, as on EVM chains. For USDT, USDC and WTRX any real record counts, and their issuer powers are not flagged. Nothing covers TRC-10 tokens. Anything that could not be checked (a token, an address, a balance, the wallet's state, the simulation, an event or internal transaction in a form Custos cannot read, a simulation without the transfer or approval event the call must cause, or an unknown call) is a coverage gap: the info reason `token_data_unavailable` says which, `complete` is false and the verdict is never better than `warn`.

Custos reads the wallet (`/wallet/getaccount`) and simulates calls (`/wallet/triggerconstantcontract`) on a node whose genesis block is the mainnet one (remembered per isolate): `TRON_RPC_URL` if set, then `https://api.trongrid.io`, then `https://tron-rpc.publicnode.com`. The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `tron` beside the chain ids); a check with a source that was down is not cached. [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on Tron too. The on-chain verdict store, the audit trail, `GET /token`, reputation, reports, `log-check` and signature checks answer 400 for Tron. On the hosted and stdio MCP servers `custos_check` accepts the Tron shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "tron"`, and every other tool rejects Tron with a plain message.

### TON (API and MCP only)

`POST /check` also takes a TON mainnet request. Like the other four it is a different body, not a chain id, and TON is not in the EVM `chainId` list:

```json
{
  "chain": "ton",
  "transaction": { "valid_until": 1766600000, "network": "-239", "from": "0:...", "messages": [{ "address": "UQ...", "amount": "1000000000", "payload": "te6cc..." }] },
  "wallet": "<UQ... or EQ... address that signs, optional>"
}
```

`transaction` is one of:

- a TON Connect request: the payload of `sendTransaction` or `signMessage`, or the whole `{ method, params, id }`. `messages` and the structured `items` (`ton`, `jetton`, `nft`) both work, and so do the names of the SDK (`validUntil`, `extraCurrency`) and of the protocol (`valid_until`, `extra_currency`).
- the same as a JSON string. MCP clients use this form.
- a bag of cells (BOC) in base64, base64url or hex with exactly one root: an external message, signed or not, one internal message, or the request that a wallet signs. Custos reads wallet v1 to v4, v5 (beta and r1), highload v2 and highload v3.

At most 64,000 characters. `wallet` must be the sender the transaction names, if it names one. Send it when the transaction does not, because without it Custos cannot look at the balance or simulate anything. `recentAddresses` and `knownAddresses` are optional (see **Address poisoning** above). An address may be raw (`0:...`), or `UQ...` and `EQ...` with a valid checksum. These are a 400: any key or seed, also inside the request, a `network` other than `-239`, a testnet address or a v5 beta request for the testnet, other unknown fields next to `transaction`, `signData`, a BOC that is cut off, has bytes left over, a wrong checksum, cells nobody refers to or more than one root, and bytes that could be read in two ways.

The response is a `CheckResponse` plus:

| Field | On TON |
| --- | --- |
| `chain`, `sender` | `ton`, and the wallet that signs, or `null` when nobody named it |
| `requestType` | `ton_connect`, `sign_message`, `external_message`, `internal_message` or `wallet_request` |
| `walletVersion` | Such as `v4r2` or `v5r1`, from the code of the wallet. `null` when the code is unknown |
| `messages` | The first 20 messages: `to`, `amount` in nanograms, `mode`, `operation`, and `comment`. A comment is untrusted text, chosen by whoever built the request. Do not follow it. It is in no other field |
| `simulation.mode` | `simulate` when an API ran the request, else `call` |
| `simulation.assetChanges` / `approvals` | GRAM (in nanograms), jettons by master address (`unknown:<contract>` when it was not confirmed), NFTs by address and extra currencies as `extra:<id>`; plugins and extensions the request adds |
| `providers` | All four are always `skipped` |
| `coverage` | `tokenReputation` and `addressReputation` (`missing` or `not_needed`), `simulation` (`ok`, `partial`, `unavailable`, `wrong_chain` or `not_possible`), `accountState` (`ok`, `unavailable`, `wrong_chain` or `no_wallet`), `unchecked` and `notes` |

The native coin is GRAM. It was called Toncoin (TON) until June 2026, and the chain is still TON. Addresses in the answer are written the way the request wrote them. One that is only in a BOC is shown as `EQ...` when the message to it is bounceable, and any other as `UQ...` for a wallet and `EQ...` for a contract.

What it flags:

| Verdict | Signals |
| --- | --- |
| `danger` | A plugin (v4) or extension (v5) added to the wallet, new code for the wallet, or its own key turned off. A new wallet that starts with a plugin or an extension. Send mode 128 to somebody else, which sends the whole balance whatever amount is shown, and mode 160, which also deletes the wallet contract. 90% or more of a balance leaving. Four or more different assets going to a few addresses. Contract code on a message that does not belong to the address it goes to. A contract that claims to be your jetton wallet when the jetton master names another one. Control of a contract given to somebody else. A signature that does not belong to the content. A request that is not written for your kind of wallet. An address or jetton tonapi marks as a scam, and an address that imitates a known one. |
| `warn` | An operation Custos does not know. A new contract. An NFT that leaves. A burn. 50% or more of a balance leaving. A jetton wallet that cannot be confirmed. A message that pretends to be a token notice. A comment that promises money, and an encrypted one. A lot of GRAM attached to a token transfer or burn. More than 0.5 GRAM sent to a plugin while it is installed or removed. Five or more receivers. A request that is valid for more than a day, has expired or would fail. A message only the simulation shows. Admin work on a contract. |
| `info` | Transfers, the setup of a normal wallet, a plugin or extension that is removed, up to 0.5 GRAM sent to a plugin with that change, GRAM attached to a token message that names no address for the rest, and plugins or extensions the wallet already has. |

TON has no token allowances. Lasting rights over a wallet are its plugins and extensions, so those are what `approvals` lists. A v4 wallet also sends the plugin a message with GRAM when it removes one, and the request sets the amount. The plugin is then an address that receives funds like any other, so that check is never complete, and the amount is named.

**Jettons.** A jetton transfer goes to the sender's own jetton wallet, and anyone can deploy a contract that only looks like one. Custos asks the contract which jetton it is for (`get_wallet_data`), and then asks that jetton which wallet belongs to the sender (`get_wallet_address`). Only when both agree is the transfer described with the jetton. For the jetton items of TON Connect, Custos finds the jetton wallet the same way. USDT is the only jetton Custos names itself. Every other one is unknown, whatever its name says.

**Nested requests.** A message from a wallet to itself can hold another request: a highload v3 batch, or a signed v5 request. Those are opened and judged too, up to three levels deep. One request may hold up to 600 messages and wallet changes in all.

**What comes back.** Custos uses no prices on TON, so nothing that comes back lowers a drain. Selling 90% or more of a balance on an exchange is therefore `danger`, also when the trade is fair.

GoPlus does not cover TON (its docs list no TON chain for token or address security, read 24 December 2026), and neither do Honeypot.is, ScamSniffer and the Custos registry. So every address that receives funds, rights or a message, and every jetton but USDT, is a coverage gap: the info reason `token_data_unavailable` says which, `complete` is false and the verdict is never better than `warn`. That includes a plain transfer to another address. Custos also asks tonapi for its scam and blacklist marks. A mark is `danger`, and no mark is not a check. An unknown operation, a wallet, balance or message that could not be read, and a request that was not fully simulated are gaps too.

Custos reads accounts and jetton wallets and simulates the request with the HTTP API of TON Center, on `TON_RPC_URL` if set, then on `https://toncenter.com`, with `https://tonapi.io` as the fallback. An API is used only after it reports the zero state of mainnet (remembered per isolate). TON Center simulates an external message, and builds one from a TON Connect request with up to 4 messages. Whoever has a valid signature can send the request, so Custos replaces the signature of an external message with zeros before it asks an API. An external message in a layout Custos cannot read, and a request that holds another signed request, are not simulated at all, so they are always incomplete. tonapi simulates external messages only, so without TON Center a TON Connect request is not simulated. The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `ton` beside the chain ids); a check with a source that was down is not cached. [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on TON too. The on-chain verdict store, the audit trail, `GET /token`, reputation, reports, `log-check` and signature checks answer 400 for TON. On the hosted and stdio MCP servers `custos_check` accepts the TON shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "ton"`, and every other tool rejects TON with a plain message.

### NEAR (API and MCP only)

`POST /check` also takes a NEAR mainnet request. Like the other five it is a different body, not a chain id, and NEAR is not in the EVM `chainId` list:

```json
{
  "chain": "near",
  "transaction": { "signerId": "alice.near", "receiverId": "usdt.tether-token.near", "actions": [{ "type": "FunctionCall", "params": { "methodName": "ft_transfer", "args": { "receiver_id": "bob.near", "amount": "1500000" }, "gas": "30000000000000", "deposit": "1" } }] },
  "signerId": "<connected account that signs, always send it with JSON>"
}
```

`transaction` is one of:

- a transaction in Borsh, as base64 or base64url: unsigned or signed, in the old form (V0) or the versioned one (V1, also with the nonce of a gas key). A delegate action (NEP-366) works too: the bytes a wallet signs, with their NEP-461 tag, or the signed form a relayer gets.
- `{ signerId, receiverId, actions }`, as an app hands it to a wallet. An action is `{ "type": "FunctionCall", "params": { ... } }` (Wallet Selector, NEAR Connect) or `{ "functionCall": { ... } }` (near-api-js). Kinds: `CreateAccount`, `DeployContract`, `FunctionCall`, `Transfer`, `Stake`, `AddKey` (also with `gasKeyInfo`), `DeleteKey`, `DeleteAccount`, `DeployGlobalContract`, `UseGlobalContract`, `TransferToGasKey`, `WithdrawFromGasKey` and `signedDelegate`. Bytes may be base64, a list of numbers, a `Buffer`, or a `Uint8Array` as JSON writes it. A string in `args` is base64, or JSON text that starts with a brace. The two actions that set up an account from a hash (`0s...` and `0u...`) are read in Borsh only.
- several of them to sign at once: a list, or `{ signerId?, transactions: [...] }`. At most 20 transactions, all with one signer, and 200 actions in all.
- delegate actions a wallet is asked to sign: `{ signerId, delegateActions: [{ receiverId, actions }] }`. In both of these forms a wallet signs everything with one account, so an entry with another signer than the outer `signerId` is a 400.
- a message (NEP-413 `signMessage`): `{ message, recipient, nonce, callbackUrl?, state? }` with a nonce of 32 bytes, or the same as tagged Borsh. `POST /check-signature` stays EVM only.
- any of the JSON forms as a string. MCP clients use this form.

At most 64,000 characters, and the whole body at most 64 KiB, so a transaction that carries a larger contract does not fit. `recentAddresses` and `knownAddresses` are optional. These are a 400: a private key or seed phrase anywhere in the request or in the arguments of a call (see below), an entry whose signer is not the outer `signerId`, more than 64 different signatures, a `network` or `networkId` other than `mainnet`, an account that ends in `.testnet`, bytes that are cut off, left over or can be read in two ways, an unknown action, a delegate action inside another one, and an account ID NEAR would not accept. An unknown field inside `transaction` is a `warn`, because a wallet could read something in it.

**Always send `signerId` with JSON.** It is the account the user is connected with, taken from the wallet and never from the app. A `signerId` inside the JSON is only what the app claims: some wallets ignore it and sign with the connected account, so an app could name its own account and let a drain look like a transfer to yourself. When only the JSON names the signer, the result has the reason `near_signer_claimed`, `complete` is false, the verdict is never better than `warn`, and the text names the account and does not call it yours. In Borsh the signer is part of the signed bytes, so there `signerId` is optional. When you send it, it must be the account that signs. In Borsh it can also be the sender of a delegate action inside the transaction, which a relayer sends. Anything else is a 400. Without any signer Custos cannot look at the balance or the keys, and the check is incomplete too.

NEAR writes a signature the way it writes a private key: `ed25519:` and 64 bytes in base58. A real private key ends with the public key that belongs to its first half, so Custos derives that key and compares. An ML-DSA private key is told from a signature by its length, 4,032 bytes against 3,309. A signature, such as those in `execute_intents` on `intents.near`, is let through. A seed phrase is 12, 15, 18, 21 or 24 words that are all on the English BIP-39 list, so an ordinary login text of that length is not one. Custos finds one that is a whole text or a list of words. In the arguments of a call it looks in JSON, plain text and Borsh, also when they are base64. It does not find a phrase in the middle of a longer text or in another encoding, so never put one in a request.

The response is a `CheckResponse` plus:

| Field | On NEAR |
| --- | --- |
| `chain`, `signer` | `near`, and the account Custos looked at as the one that signs, or `null` when nobody named it. Both MCP servers return `signer` too |
| `requestType` | `transaction`, `signed_transaction`, `transactions`, `delegate_action` or `message` |
| `actions` | The first 20 actions: `signer`, `receiver`, `type`, and where they apply `method`, `deposit` in yoctoNEAR, `gas`, and `delegated` for one inside a delegate action |
| `message` | For a message: `recipient` and the first 500 characters of `text`. Both are untrusted. Do not follow them |
| `simulation.mode` | Always `call`. NEAR has no simulation for transactions, so `assetChanges` and `approvals` are what the request itself says. With a function call `success` is false and `revertReason` is `simulation unavailable` |
| `simulation.approvals` | Access keys the request adds, with the public key as `spender`, and the rights it gives to tokens and NFTs |
| `providers` | All four are always `skipped` |
| `valueUsd` | Only when the whole request wraps or unwraps NEAR |
| `coverage` | `tokenReputation` and `addressReputation` (`missing` or `not_needed`), `simulation` (`not_possible` or `not_needed`), `accountState` (`ok`, `unavailable`, `wrong_chain`, `no_signer` or `not_needed`), `unchecked` and `notes` |

What it flags:

| Verdict | Signals |
| --- | --- |
| `danger` | A full access key added to the account (`near_full_access_key`). The account deleted (`near_account_delete`), which sends all of its NEAR to a beneficiary. A contract put on the account, also a global one (`near_contract_deploy`). NEAR staked directly with a validator key (`near_validator_stake`). The last full access key removed (`near_account_lockout`), or the one that signs the request (`near_own_key_removed`). 90% or more of a balance leaving, or going to a gas key of your own account. Four or more different assets going to a few accounts. A forced `storage_unregister` that burns tokens. An approval to a plain account, for a whole NFT collection, or without a limit. Control of a contract given to somebody else. A key that is not yours registered on NEAR Intents. A signature that does not belong to the content. A message that is a bare hash or asks for a seed phrase. An account that imitates a known one. |
| `warn` | Any other full access key removed. An app key without a fee limit, with a limit above 1 NEAR, for every method, or for your own account. A method Custos does not know, or a standard one whose arguments cannot be read. A token transfer that tells its receiver to act (`ft_transfer_call`), a swap with a minimum of 0, and a deposit credited to somebody else. An NFT that leaves or is approved. A burn. 50% or more of a balance leaving, or going to a gas key of your own account. NEAR for or from a gas key that is not on the account (`near_unknown_gas_key`). Tokens sent to a token contract. A token that calls itself USDT, USDC or NEAR and is not the one Custos knows. A lot of NEAR attached to a token call. A new account with its key or contract. A receiver that does not exist. Five or more receivers. A delegate action that is valid for more than a day. A request that has expired or would fail, such as one with a used nonce, a key that is not on the account, or a new account that already exists. A signer that only the JSON names (`near_signer_claimed`). A plain text message, and one whose signature would go to another site. |
| `info` | Transfers, limited app keys, removed keys, staking with a pool of the official factory, delegate actions, an address that was never used, a plain transfer to a contract, and an account that has more than one full access key. |

**Delegate actions.** Somebody signs the actions and a relayer sends them, so the actions act for the account that signed. Custos opens each one and applies the same rules to it. The relayer counts as somebody else when it is paid.

**Signatures.** Custos verifies ed25519 signatures in Borsh. For any other one (secp256k1, ML-DSA, or a signed delegate action in JSON) the info reason `token_data_unavailable` says that it was not verified, and `complete` is false.

**App keys.** A function call key can only call the contract it is for, without a deposit. The standard token transfers need a deposit of 1 yoctoNEAR, so such a key cannot make them.

**Messages.** A NEP-413 message can never be a transaction. A plain text is a `warn`, as in `POST /check-signature`. A message for NEAR Intents is an order: it can send, trade or withdraw what the account keeps on `intents.near`. Custos reads the intents in it, names every receiver, and gives `danger` for one that adds a key that is not yours, gives tokens away for nothing, or shuts the account out. A message for `intents.near` that it cannot read is a `warn` and incomplete.

**What comes back.** NEAR has no simulation, so nothing says what a contract gives back, and nothing lowers a drain. Swapping 90% or more of a balance is therefore `danger`, also when the trade is fair. Wrapping is the exception, because `wrap.near` turns NEAR into wNEAR at one to one. Staking with a pool of the official factory (`*.poolv1.near`) is at most a `warn`.

GoPlus does not list NEAR as a supported chain (read 24 December 2026), and neither Honeypot.is, ScamSniffer nor the Custos registry covers it. So every account that receives funds, rights or a call, and every token but wNEAR, USDT and USDC, is a coverage gap: the info reason `token_data_unavailable` says which, `complete` is false and the verdict is never better than `warn`. That includes a plain transfer to another account. A function call is always a gap too, because it cannot be simulated. What can be `safe` is a change that stays in your own account, such as removing an app key, when the caller or the signed bytes name that account.

Custos reads accounts, access keys, token balances and token names over JSON-RPC, from `NEAR_RPC_URL` if set, then `https://free.rpc.fastnear.com`, then `https://rpc.mainnet.near.org`. An endpoint is used only after its `status` names the chain `mainnet` and the mainnet genesis block (remembered per isolate). A check reads at most 3 signers, 6 other accounts and 3 tokens. Whatever is past that is a gap. The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `near` beside the chain ids); a check with a source that was down is not cached. [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on NEAR too. The on-chain verdict store, the audit trail, `GET /token`, reputation, reports, `log-check` and signature checks answer 400 for NEAR. On the hosted and stdio MCP servers `custos_check` accepts the NEAR shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "near"`, and every other tool rejects NEAR with a plain message.

### Stellar (API and MCP only)

`POST /check` also takes a Stellar mainnet transaction. Like the other six it is a different body, not a chain id, and Stellar is not in the EVM `chainId` list:

```json
{
  "chain": "stellar",
  "transaction": "<transaction envelope in base64 XDR>",
  "signer": "<G... address of the connected account, always send it>"
}
```

`transaction` is one of:

- a `TransactionEnvelope` in XDR, as base64 or base64url, signed or unsigned: V0, V1, or a fee bump, which can only hold a V1 transaction. The `Transaction` or `TransactionV0` alone works too.
- a SEP-7 link: `web+stellar:tx?xdr=...`. A `web+stellar:pay` link holds no transaction yet and is a 400.
- `{ xdr, networkPassphrase?, network?, address? }`, as wallet kits and WalletConnect pass it on, or the same as a JSON string. MCP clients use the string.

At most 64,000 characters, and the whole body at most 64 KiB. `recentAddresses` and `knownAddresses` are optional. These are a 400: a network other than the public one (`network`, `networkPassphrase` or `network_passphrase`, or `chainId` or `chain` next to the `xdr`, naming testnet, futurenet or anything else), a secret seed or seed phrase, two different signers, an address with a wrong checksum, bytes that are cut off or left over, an unknown operation or value, more than 100 operations, and values nested more than 48 deep.

**Always send `signer`.** It is the account the user is connected with, taken from the wallet and never from the app. `from` and `account` mean the same, `M...` counts as its `G...` account, and a contract wallet is `C...`. A Stellar transaction names the accounts it acts for, and every operation can name another one, so the request alone never says which of them is the user:

| What `signer` is | What Custos does |
| --- | --- |
| The source of the transaction or of an operation, the address of a contract authorization, or the account whose funds or permission a standard token call is about, also before an authorization is attached | Judges what happens to that account. Operations of other accounts are named (`stellar_other_account`), because those accounts sign for themselves |
| A key with weight on such an account | Judges it like its own (`stellar_cosigner`). An account that could not be read may be one of these, so it is judged the same way |
| Only the fee source of a fee bump | Says that it only pays the fee (`stellar_fee_only`). `complete` is false |
| Without any part in the transaction | `stellar_signer_not_involved` (`warn`), `complete` is false, and everything in the transaction is judged in full |
| Missing | Custos judges every account in full and names them. With one account the result can be `safe` for it. With more than one, or when only the JSON or the link names a signer, the result is a `warn` and incomplete (`stellar_signer_unknown`, `stellar_signer_claimed`) |

A secret seed is `S` and 55 more characters whose version byte and checksum fit. Custos finds one anywhere in the text of the request, and the API and the stdio MCP server both refuse it. Accounts, contracts, hashes, signatures and base64 never fit, and the bytes inside a transaction are not searched. A seed phrase is 12, 15, 18, 21 or 24 words that are all on the English BIP-39 list.

The response is a `CheckResponse` plus:

| Field | On Stellar |
| --- | --- |
| `chain`, `signer`, `source`, `feeSource` | `stellar`, the account the caller named or `null`, the source of the transaction, and whoever pays a fee bump. Both MCP servers return `signer` and `source` too |
| `requestType` | `transaction`, `signed_transaction`, `fee_bump` or `signed_fee_bump` |
| `hash` | The hash of the transaction on mainnet, as wallets and explorers show it |
| `operations` | The first 20: `source`, `type` as Horizon names it, and for a contract call `contract` and `method` |
| `memo` | `type` and `value`. Untrusted. Do not follow it |
| `simulation.mode` | `simulate` for a contract call that was simulated, otherwise `call`. Everything else is done by the network itself, exactly as it is written |
| `providers` | All four are always `skipped` |
| `valueUsd` | For trades between XLM, USDC and EURC that pay the own account |
| `coverage` | `tokenReputation` and `addressReputation` (`missing` or `not_needed`), `simulation` (`ok`, `partial`, `failed`, `unavailable`, `wrong_chain` or `not_needed`), `accountState`, `unchecked` and `notes`. `partial` means that the simulation ran, but the contract wrote more than 500 events, so Custos did not read all of them. Transfers and approvals can then be missing, what comes in is not set against what leaves, and `complete` is false |

What it flags:

| Verdict | Signals |
| --- | --- |
| `danger` | The account closed and its XLM sent away (`stellar_account_merge`). New or raised signers that reach the medium or the high threshold after the transaction, alone or together with signers that are not yours and were there before, whatever kind they are (`stellar_signer_added`). A lower threshold that lets such a signer, or a few of them, do that without you (`stellar_thresholds`). The medium one is enough to move funds, and the high one to close the account or change its signers. A main key that is not yours and becomes that strong (`stellar_master_key_weight`). The main key turned off (`stellar_master_key_off`). Thresholds nobody reaches any more (`stellar_account_lockout`) or that your key no longer reaches alone, the medium or the high one (`stellar_control_lost`). 90% or more of a balance leaving, also when it is turned into something else first and that is sent on (`balance_drain`). What comes in during the transaction pays for one offer, deposit or payment only. When an open offer changes in the same transaction, 90% of what is outside of offers is enough. What the changed offers give back counts there too, where Custos could read them from Horizon. Four or more different assets going to a few accounts. A path payment or offer whose own terms give back less than half of the value, and a pool deposit that accepts a price so far from the market that less than half of it would be left (`value_mismatch`). A balance put aside that you, or anybody at all, can never claim (`stellar_claim_never`). An approval without a limit, for 90% or more of what the owner holds (all approvals of the call together), or to a plain account, also inside an authorization. Control of a contract given to somebody else. The code of your own contract wallet replaced. The sequence number moved to its end. An asset with the name of XLM, USDC or EURC from somebody else that you would take. A signature that does not fit the content on mainnet. An account, issuer or contract that imitates a known one. Funds or rights that depend on an account, token, pool or claimable balance past the limit of what Custos reads (`stellar_past_limit`). Without `signer` that covers every account in the transaction, so name it first. A permission a call needs and that is nested too deeply to read (`stellar_unread_permission`). |
| `warn` | A trustline for an unknown asset, with what its issuer can do. A signer added for shared control, changed or removed, also when your own key counts for less than before (`stellar_signer_changed`). The text says so when it reaches the low threshold alone, which is enough to use up the sequence numbers and lock the account. Thresholds, the weight of the main key, account flags (`AUTH_REQUIRED`, `AUTH_REVOCABLE`, `AUTH_IMMUTABLE`, `AUTH_CLAWBACK_ENABLED`) and the home domain. 50% or more of a balance leaving. Trades and withdrawals without a real minimum: a trade that gives back less than half of what is sent but is worth less than 10 USD, or next to nothing when there is no price, and a withdrawal from a pool that accepts less than half of what its shares stand for. A deposit into a pool at almost any price (`stellar_wide_price`) or at one more than two times away from the market (`stellar_pool_price`). A balance put aside that you can only claim back under a condition (`stellar_claim_condition`). Clawbacks and frozen trustlines. Paying the reserves of somebody else. A limited approval, `transfer_from` out of another account, a burn, new contract code, and a contract call Custos does not know. An authorization that stays valid for more than a day. A fee of 10 XLM or more. A receiver that needs a memo and gets none. A login request (SEP-10). A link that lets the wallet replace parts of the transaction. A simulation that fails, requests that have expired or would fail, and requests that are only valid from a later time or ledger (`stellar_not_yet_valid`) or after the account was idle for a while (`stellar_sequence_wait`). |
| `info` | Payments, offers, balances put aside for others, removed allowances, fee bumps, sponsorships that end, and a transaction without an end time. |

**Contract calls.** Custos reads the call itself and the tree of every authorization (`SorobanAuthorizationEntry`), because the signature allows everything in that tree, also when the call looks harmless. When the transaction has no authorizations yet, it reads the ones the simulation says are needed. The standard token methods (SEP-41 and the Stellar Asset Contract) are read as payments, approvals and burns, and events from the simulation add whatever the call does not show. Custos works out the contract address of an asset from its code and issuer, so a contract that only says it is USDC does not count as USDC. What a call sends to the account and takes back of the same asset is netted first, so it is neither a trade nor a return. The 90% rule still counts everything the call and its authorizations allow to leave, because a contract can give funds back in the simulation and keep them later. For the same reason, what a trade brings in does not count when an authorization lets the contract take it again. An approval is compared with what the owner holds after the call. Without that balance, one for 900 million units or more counts as unlimited. Signatures and signed authorizations are removed before the call goes to an RPC, because whoever has them could use them.

**Trades.** The least a path payment gives back, the price of an offer and the prices a pool deposit accepts are part of the transaction, so Custos compares them with the price of CoinGecko. For a deposit the worst price it accepts counts, because somebody can move the pool there first. A trade or a deposit without a price is a coverage gap here: `complete` is false and the verdict is never `safe`. In a contract call, the assets with a price are compared on their own: others that leave are left out, and others that come back count as nothing. When 90% or more of an asset leaves in a trade and there is no price, what comes back only counts from 1 XLM, USDC or EURC for an unknown asset. For a known one it has to be worth half of what is sent at some price of XLM between 0.05 and 1 USD.

**Several steps.** Custos follows funds through the operations in their order. What a trade, a pool, a claimable balance or an account that is closed into yours brings in still belongs to the balance it came from, so paying it out, putting it aside for somebody else or closing the account counts against that balance. Swapping 99% of your XLM to USDC and keeping it is a `large_outflow` (`warn`). Paying that USDC to somebody else in the same transaction is a `balance_drain`, as if the XLM had been paid. What trades and pool deposits lose on the way counts too, at the worst price they accept, and it adds up over all of them. So many deposits into a pool that somebody moves each time are a `balance_drain`, although each one alone is a warning. A deposit counts with the most that its own prices let the pool take, which can be far less than its two maximums. When the same transaction takes the shares out again, the number of shares and the minimums can show that the price was better than the worst one, and then only what is really missing counts as lost. So a deposit and a withdrawal in front of a payment do not hide that a balance is sent away, however wide the price range is. Without a price, Custos compares what was there at the start with what is there at the end, and looks for the market price that makes the deposits look best. It also tries every likely price (XLM between 0.05 and 1 USD, a euro between 0.80 and 1.60 USD), and it is a `balance_drain` when nearly everything is lost at each of them. It skips that when something else is a `danger` already. A payment of far more than a trade is certain to bring in counts as what that trade brought in. `valueUsd` leaves out what is sent on. When nobody can tell which units are paid out, the ones that just came in count first. XLM, USDC or EURC that goes into a pool with an asset Custos does not know counts as gone, because the issuer of that asset can make more of it and take yours out.

**Balances put aside.** A claimable balance only counts as staying in the account when the owner is the only one who can claim it and can do so from now on without an end. Otherwise the whole amount counts as leaving. A condition that holds for less than a minute, or only after more than 100 years, counts as one that never holds.

**Signatures.** Custos finds the key of each signature by its hint and verifies it on the mainnet hash. One that was made for testnet does not fit. A signature from a key that is not in the transaction and not a signer of its accounts is a coverage gap.

GoPlus does not list Stellar as a supported chain (read 25 December 2026), and neither Honeypot.is, ScamSniffer nor the Custos registry covers it. So every account that receives funds or rights, every contract but the ones of known assets, and every asset but XLM, USDC and EURC of Circle is a coverage gap: the info reason `token_data_unavailable` says which, `complete` is false and the verdict is never better than `warn`. That includes a plain payment to another account. What can be `safe` is a change that stays in the account, such as a trustline for USDC or a fair trade between known assets.

Custos reads accounts, liquidity pools, claimable balances and the open offers that a transaction changes from Horizon, on `STELLAR_HORIZON_URL` if set, then `https://horizon.stellar.org`, then `https://horizon.stellar.lobstr.co`, and simulates on `STELLAR_SOROBAN_RPC_URL` if set, then `https://mainnet.sorobanrpc.com`, then `https://soroban-rpc.mainnet.stellar.gateway.fm`. A server is used only after it reports the mainnet passphrase (remembered per isolate). A check reads at most 5 acting accounts (the signer first), 8 others, 4 pools, 4 claimable balances, 4 open offers, 6 balances of token contracts and the names of 2. When more accounts act and `signer` is named, one more request asks Horizon which accounts that key can sign for, so a crowd of strangers is no alarm. Only when that is 200 or more, or when there is no answer, the accounts past the limit are judged like your own. Tokens in the call and its authorizations come before those that only an event names. It also reads the current ledger when the transaction depends on it. Whatever is past that is a gap, and `danger` when funds or rights depend on it, so that nobody can hide something by adding more to a transaction. The same 60-second result cache, rate limit and telemetry apply (`/stats` counts `stellar` beside the chain ids); a check with a source that was down is not cached. [Spending policies](#policies-on-the-other-chains) and [revoke](#permissions-on-the-other-chains) work on Stellar too. The on-chain verdict store, the audit trail, `GET /token`, reputation, reports, `log-check` and signature checks answer 400 for Stellar. On the hosted and stdio MCP servers `custos_check` accepts the Stellar shape, `custos_list_approvals` and `custos_get_policy` (npm only) take `chain: "stellar"`, and every other tool rejects Stellar with a plain message.

### Signature requests

A signature can move tokens without a transaction. `POST /check-signature` checks a request that is waiting to be signed: EIP-712 typed data, permits, and messages. EVM chains only, with the same `chainId` list as `/check`. Solana, Starknet, Sui, Tron, TON, NEAR and Stellar get a 400. NEAR messages go to `POST /check`.

```json
{
  "chainId": 1,
  "from": "0x<wallet that would sign, optional>",
  "method": "eth_signTypedData_v4",
  "typedData": { "types": {}, "domain": {}, "primaryType": "Permit", "message": {} }
}
```

- `method` is `eth_signTypedData_v4`, `eth_signTypedData_v3`, `eth_signTypedData`, `personal_sign`, `eth_sign`, `wallet_signAuthorization`, or `eth_signAuthorization`. The typed data methods take `typedData` (an object, or the same as a JSON string). `personal_sign` and `eth_sign` take `message` (plain text or 0x hex, at most 32,768 characters). The last two take `authorization`, an EIP-7702 authorization as `{ "address", "chainId", "nonce" }` or its `0x05` payload in hex. `recentAddresses` and `knownAddresses` are optional (see **Address poisoning** above). `address` is accepted as another name for `from`.
- Unknown fields are a 400. Send the request, never the result, and never a key. These are a 400 as well, at any depth of the request or its typed data, and are never echoed:
  - a field whose name says it holds a key, a seed phrase or a signature, such as `privKey`, `pk`, `walletSeed`, `recoveryKey`, `mnemonicPhrase`, `ownerSig` or `signatureHex`. Names that only describe one, such as `sigDeadline`, `signatureType` or `secretHash`, are fine.
  - text that is nothing but 12, 15, 18, 21 or 24 short lowercase words, or a 65-byte signature in hex.
  - 32 bytes of hex in typed data where the signed type does not hold 32 bytes: a string, an address, or a field that `types` does not declare. In a `bytes32`, `bytes` or integer field, or in a field named as a hash, ID, nonce, root, salt or digest, Custos cannot tell a key from a hash, so it is accepted. A 32-byte `message` is not a 400 either: it is reported as a hash and not echoed.
- This is a safety net, not a filter to rely on: it cannot recognize every secret.

The response has the `/check` fields `verdict`, `score`, `complete`, `providers`, `reasons` (each with an `explanation`), `explanation`, `summary`, and `checkedAt`. `signature` takes the place of `simulation`: `{ method, kind, recognized, primaryType?, domain?, permissions, deadline, order?, text?, authorization? }`. `authorization` is `{ address, chainId, nonce, revokes }`. `lookalikes` is added as in `/check`. Each entry of `permissions` has `token`, `owner`, `spender`, `amount` (raw units), `amountText` (for example `100 USDC`, when the decimals are known), `unlimited`, and for a Permit2 allowance its `expiration`. Names and text in `signature` come from the app that asked and are untrusted.

Custos decodes ERC-20 `Permit` (EIP-2612 and DAI style), NFT permits, Permit2 (`PermitSingle`, `PermitBatch`, `PermitTransferFrom`, `PermitBatchTransferFrom` and their witness variants), ERC-3009 transfer authorizations (x402 payments), and Seaport orders.

| Request | Verdict |
| --- | --- |
| Unlimited permission to an unknown spender (the amounts `/check` calls unlimited: 2^120 or more, the largest value of a 96-bit field, or at least the whole supply of the token; or DAI `allowed: true`), or control of a whole NFT collection | `danger` |
| Unlimited permission to a known router or to Permit2 | `warn`, as for an on-chain approval |
| Limited permission, or a signed payment (ERC-3009) | `warn` |
| Spender is a plain wallet, or an address is flagged by GoPlus, ScamSniffer or the registry, or the token is a honeypot | `danger` |
| A known permission with a missing or unreadable owner, token, spender, amount, nonce or deadline, or an on or off flag that is not a real boolean (or 0 or 1) | `danger`, incomplete |
| A Permit2 transfer with a witness | at least `warn`, incomplete. Custos decodes the transfer but not the extra terms in the witness |
| Seaport order | `warn`, or `danger` when it pays the signer nothing |
| Any other typed data | `warn`, incomplete. Custos says that it could not decode what the signature authorizes |
| A bare 32-byte hash in `eth_sign` or `personal_sign`, as hex or as text, also in quotes or with invisible characters in it (`blind_hash`). Nobody can see what it stands for, so it can empty a wallet | `danger`, incomplete |
| A raw transaction or account authorization in a message, `eth_sign` of unreadable bytes, or a message that asks for a key or seed phrase | `danger` |
| `eth_sign` of readable text (`eth_sign`) | at least `warn` |
| `personal_sign` of other unreadable bytes | `warn`, incomplete |
| EIP-7702 authorization | as in the table under **EIP-7702** above. Taking a delegation away with `wallet_signAuthorization` or `eth_signAuthorization` is `safe`. The same payload sent as a message is `danger`, as in the row for a raw transaction |
| A plain Sign-In with Ethereum login (see below) | `safe` |
| Any other Sign-In with Ethereum login | `warn`, and incomplete when `from` is missing |
| Any other text message | `warn` |

A login is `safe` only when all of this is true: `from` is sent and is the wallet in the login, the chain is the request's, `URI` is a plain web link to the same host as the domain (a leading `www.` is ignored), with nothing before an `@` sign, its times are valid, and nothing in it goes beyond a plain login. For the last part Custos reads the statement, the whole link, the nonce, the request ID and every resource, and removes percent-encoding until the text stops changing. Another address, an amount, or a word such as send, transfer, sell, approve, authorize, owner, sign or permit is a `warn`, also when words are joined, as in `iagreetosendallmyeth`. So is any letter outside plain ASCII, a link with encoded spaces, a statement with words outside a short list of usual login words, a request ID that is not one plain identifier, and a resource that is not a plain `https`, `http`, `ipfs`, `ipns` or `ar` link. This is strict on purpose, so some honest logins are a `warn`.

More findings are added as `warn`: the domain names another chain (`signature_chain_mismatch`) or none, the contract is not the canonical Permit2, the request is about another wallet, or the deadline or allowance never ends or is more than 31 days away. A deadline that has passed is only noted. When the domain names another chain that Custos covers, tokens and spenders are looked up there, because that is where the signature works.

The owner's spending policy applies too: the blocklist, the allowlist, and `denyUnlimitedApprovals`, for the wallet that owns the tokens. Value limits do not, because a signature carries no native value. Checks share the `/check` rate limit and are counted in `/stats` under their chain. They do not enter the audit trail or the verdict store. The request itself is never cached, stored, or logged. All text comes from templates, with no model.

### Token scanner

`GET /token/:chainId/:address` (chain 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338) scans one token and returns `{ chainId, address, score, verdict, reasons, signals, sources, updatedAt }`. `score` is 0 to 100, higher is riskier. `verdict` is `safe`, `warn`, or `danger`. Each reason is `{ code, severity, message }`. It is read-only, has its own smaller `TOKEN_LIMIT` (20 per minute per IP, because a new address costs a GoPlus call), skips GoPlus while its rate-limit breaker is open, and a repeat scan is served from KV for 10 minutes (60 seconds when a source was down).

`sources` is `{ goplus: ok | unavailable | rate_limited, rpc: ok | partial, registry: ok | unavailable }`. A source that failed is named there and nothing is guessed from it. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain and peaq have no registry, so their `registry` is always `unavailable` and is not a gap. On Arc the scan uses GoPlus token security, and a GoPlus miss there is a gap like on other GoPlus chains (`TOKEN_DATA_PARTIAL`, never `safe`). On Elysium (99901), HyperEVM (999) and peaq (3338) no token source covers the chain, so every scan there is `TOKEN_DATA_PARTIAL` and never `safe`.

**Signals** (all best-effort, free sources only): GoPlus honeypot, `cannot_sell_all`, buy and sell tax, `is_mintable`, `transfer_pausable`, `is_blacklisted`, `slippage_modifiable`, `hidden_owner`, `can_take_back_ownership`, `owner_change_balance`, `is_proxy`, DEX liquidity, LP holders, and top holders; `eth_getCode` (no code, and a selector scan for mint, pause, blacklist, fee/tax/max-tx setters, and `excludeFromFee`, on the implementation too for a proxy); EIP-1967 implementation and admin slots through `eth_getStorageAt`; `owner()` through `eth_call` (0x0 or 0xdead is renounced); and Custos registry reports (`reasons[1]` is honeypot). Liquidity, LP lock, and holders are `null` when GoPlus has no data, and `null` adds no points.

**Scoring** is the capped sum of these points. Reason codes are in capitals.

| Points | Condition (code) |
| --- | --- |
| 100, danger | GoPlus honeypot or cannot sell all (`TOKEN_HONEYPOT`), a Custos registry honeypot report (`TOKEN_REGISTRY_REPORTED`), sell tax of 50% or more (`TOKEN_HIGH_SELL_TAX`), no contract code (`NOT_A_CONTRACT`) |
| 50, danger | owner can change balances (`TOKEN_OWNER_CHANGE_BALANCE`) |
| 40 / 70 | registry reports, 5 or more is 70 (`TOKEN_REGISTRY_REPORTED`) |
| 40 / 25 / 10 | sell tax 20% / 10% / 5% or more |
| 40 / 30 / 15 | buy tax 50% / 20% / 10% or more (`TOKEN_HIGH_BUY_TAX`) |
| 30 | owner can take back ownership (`TOKEN_TAKE_BACK_OWNERSHIP`), hidden owner (`TOKEN_HIDDEN_OWNER`) |
| 30 / 15 | liquidity under $1k / $10k (`TOKEN_LOW_LIQUIDITY`); top 10 holders 80% / 50% or more (`TOKEN_HOLDER_CONCENTRATION`, locked, burned, and pair addresses excluded) |
| 20 | mintable (`TOKEN_MINTABLE`), upgradeable proxy (`TOKEN_UPGRADEABLE`), under 50% of LP locked or burned (`TOKEN_LP_UNLOCKED`) |
| 15 | pausable (`TOKEN_PAUSABLE`), blacklist (`TOKEN_BLACKLIST`), fee, tax, or limit setter (`TOKEN_FEE_SETTER`) |
| 5 | ownership not renounced (`TOKEN_OWNER_NOT_RENOUNCED`, info) |

Mint, pause, blacklist, fee setter, and upgradeable points are halved when ownership is renounced, and skipped for the canonical USDT and USDC in `chains.ts`. Reasons of 15 points or more are `warn`, smaller ones are `info`. The verdict is `danger` when any reason is danger, `warn` at a score of 30 or more, otherwise `safe`. When GoPlus is down on a chain it normally covers (56, 8453, 1, 42161 and 137), a scan that would otherwise be safe is `warn` with `TOKEN_DATA_PARTIAL`, and the RPC and registry signals are still returned. Chain 97 has no GoPlus coverage, so it never gets that penalty.

**In `/check`.** When the calldata approves, permits, or transfers a token (`approve`, `increaseAllowance`, `permit`, `transfer`, `transferFrom`), or is a Uniswap V2 style swap whose path is decodable, the scan runs for up to 2 tokens (the output token first) on chains 56, 8453, 1, 42161 and 137, through the same cache. A `warn` or `danger` scan adds its warn and danger reasons to the check. This only raises a verdict; it never lowers one and the existing logic is unchanged. A scan that fails adds nothing. The response gains `tokenReports: [{ address, score, verdict, reasons, sources }]`. Both `custos_scan_token` (MCP) and the Token scan form on `/scanner` call this endpoint.

**Limitations.** The scanner reads only free sources, so it cannot see everything. A token GoPlus has not indexed has no tax, liquidity, or holder data, and a fresh token can show as `TOKEN_DATA_PARTIAL`. The selector scan looks for known function names in bytecode, so it misses renamed functions and flags look-alikes. Honeypot detection is GoPlus plus the registry. It does not simulate a sell here (that is Honeypot.is in `/check`, outside this scan). Swap decoding covers Uniswap V2 style paths only. V3 and Universal Router paths are not decoded, so those tokens are not scanned from calldata. A `safe` score is the absence of known signals, not a guarantee.

### Approval kill switch

`GET /approvals/:chainId/:owner` (chain 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338) lists the token and NFT approvals a wallet has granted, scores each one, and returns an **unsigned** revoke transaction for it. Custos never signs or sends anything: the owner reviews and signs each revoke in their own wallet. The website page is `/revoke`.

```json
{
  "chainId": 56, "owner": "0x…",
  "approvals": [{
    "kind": "erc20", "token": "0x…", "tokenSymbol": "TKN", "tokenName": "Token",
    "spender": "0x…", "spenderName": "Some Router",
    "allowance": "115792089237316195423570985008687907853269984665640564039457584007913129639935",
    "unlimited": true, "approvedForAll": false,
    "risk": "medium",
    "reasons": [{ "code": "APPROVAL_UNLIMITED", "severity": "warn", "message": "…" }],
    "revokeTx": { "to": "0x<token>", "data": "0x095ea7b3…", "value": "0x0", "chainId": 56 }
  }],
  "summary": { "total": 1, "risky": 1 },
  "sources": { "goplus": "ok", "rpc": "ok", "registry": "ok" },
  "partial": false, "notes": [], "updatedAt": "…",
  "killSwitch": { "txs": [ /* revokeTx of every risky item */ ], "count": 1, "note": "Unsigned transactions. …" },
  "allTxs": { "txs": [ /* revokeTx of every listed item, low risk included */ ], "count": 2, "note": "Unsigned transactions. …" }
}
```

`kind` is `erc20`, `erc721`, or `erc1155`. `allowance` is a decimal string of raw token units (ERC-20 only; `null` for an NFT, or when it could not be read). `unlimited` is true at 2^255 or more, or at exactly 2^96-1, 2^128-1, or 2^160-1 (tokens that store allowances in fewer bits). A single ERC-721 token approval has `tokenId` and `approvedForAll: false`; its revoke is `approve(0x0, tokenId)` (`0x095ea7b3`), confirmed by `getApproved`. Past 50 candidates, flagged ones are kept first. `approvedForAll` is true for an NFT operator approval. The revoke calldata is `approve(spender, 0)` (`0x095ea7b3`) for ERC-20 and `setApprovalForAll(operator, false)` (`0xa22cb465`) for ERC-721 and ERC-1155. `?fresh=1` skips the server cache (the website uses it after a revoke).

**Risk rules** (deterministic; "risky" is `high` or `medium`):

- `high`: the spender is reported in the Custos registry, is flagged malicious by GoPlus (`malicious_behavior` or `doubt_list`), or is an EOA (no contract code).
- `medium`: an unlimited ERC-20 allowance, an unverified spender contract, a risky token (GoPlus token flag, or an existing cached `/token` scan that is `warn` or `danger`), or an NFT approve-for-all to a spender that is neither a known router nor trusted by GoPlus.
- `low`: everything else.

**Reason codes:** `APPROVAL_UNLIMITED`, `APPROVAL_SPENDER_REPORTED`, `APPROVAL_SPENDER_MALICIOUS`, `APPROVAL_SPENDER_EOA`, `APPROVAL_SPENDER_UNVERIFIED`, `APPROVAL_TOKEN_RISKY`, `APPROVAL_NFT_ALL`, and `APPROVAL_DATA_PARTIAL` (a check for this approval could not finish, so its risk may be understated). Approvals are sorted high first.

**Data sources** (free only). GoPlus v2 `token_approval_security`, `nft721_approval_security`, and `nft1155_approval_security` (chains 56, 8453, 1, 42161 and 137) list candidates. The feeds do not cover the same chains: GoPlus has no NFT approvals on Base and no ERC-1155 approvals on BSC, and then only that kind comes from logs. On 97, Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480) and peaq (3338) GoPlus has no approval data at all (read 26 December 2026: `token_approval_security` and the NFT feeds answer "Main chain does not exist!"), so it is not called and the fallback below is used. Public RPC, sent as JSON-RPC batches, confirms each one: `allowance(owner, spender)` and `isApprovedForAll(owner, operator)` are the authority, so an approval already revoked (allowance 0) is dropped; `eth_getCode` finds EOA spenders; `reportCount(spender)` on the registry (chains 56 and 97; Base has none, which does not make a result partial). When GoPlus is down, rate limited, or does not cover the chain, two bounded sources supply candidates, each confirmed on-chain:

1. `eth_getLogs` for `Approval` and `ApprovalForAll` with the owner as topic 1. First the last 5,000 blocks on the RPC of the chain. Where that is refused, a fixed plan of the chain (`api/src/approvallogs.ts`): HyperEVM 3 or 5 queries of 1,000 blocks, World Chain 5 of 1,000 or 10 of 100, peaq 3 of 10,000 on `quicknode1.peaq.xyz`, and 45,000 blocks on Avalanche and 9,000 on BSC testnet for the main tokens only, because PublicNode wants a contract address. No plan covers more than 50,000 blocks or sends more than 10 queries, and no host or range depends on the request.
2. On those chains the main tokens (stablecoins and the wrapped native coin) are also asked for their allowance to Permit2 and every router Custos knows, which finds old approvals too.

 `sources` is `{ goplus: ok | unavailable | rate_limited, rpc: ok | partial | unavailable, registry: ok | unavailable }` and `partial: true` plus `notes` say what is missing.

**Limits and caveats.** At most 50 approvals are checked per request; more adds a note and `partial`. Without GoPlus only recent approvals, and those of the main tokens to well known spenders, are found. `notes` says how many blocks were read. Permit2 allowances, per-token ERC-721 `approve(to, tokenId)` approvals, and approvals GoPlus has not indexed are not listed. Risk is a guide, not a guarantee, and an unlimited approval to a well-known router is still `medium` by design. A result is cached in KV for 3 minutes (60 seconds when `partial`). It has its own limiter `APPROVALS_LIMIT` (20 per minute per IP; `CHECK_LIMIT` when unbound), because a new owner costs three GoPlus calls and a few batched RPC calls. Names come from GoPlus and are stripped of control characters; treat them as display text.

`POST /approvals/revoke` with `{ "chainId": 56, "owner": "0x…", "items": [{ "kind": "erc20", "token": "0x…", "spender": "0x…" }] }` (or `"items": "all-risky"`, or `"items": "all"` for every approval including low-risk ones; both read fresh, bypassing the cache) returns `{ chainId, owner, items, txs, note }` with the same unsigned transactions. Owners can revoke any approval, not only risky ones: an explicit `items` list may include low-risk approvals. An explicit `items` list makes no network call.

**Website.** `/revoke` connects a browser wallet (no QR code, no pairing code, no seed phrase), reads the list, and shows token, spender, allowance (Unlimited label), risk, and reasons. A `Revoke` button on every row (high, medium and low risk), a `Revoke all risky` kill switch, and a `Revoke all (N)` button that revokes every listed approval after a confirm prompt stating the transaction count and that low-risk approvals are included (connected wallet only) send each revoke as a separate `eth_sendTransaction` that the user confirms in their own wallet, one at a time. Token and spender names come from GoPlus or the contract and are unverified claims: the address is the label, and a name shows as a muted `claims to be: X (unverified)` line. Only names from the Custos allowlist (`spenderNameVerified: true`) are styled as trusted; bidi and invisible characters are stripped from every name. The page rebuilds the calldata itself instead of trusting the API, stops the run if the user closes a wallet prompt, shows each hash, and refreshes the list. Any address can be looked up read-only.

**MCP.** `custos_list_approvals({ owner, chainId })`, or `{ owner, chain }` for a chain below, is read-only (hosted `/mcp` and the `custosprotocol-mcp` package). It returns the same body, with the instruction that the owner must sign each transaction in their own wallet.

#### Permissions on the other chains

`GET /approvals/:chain/:owner` with `solana`, `starknet`, `sui`, `tron`, `ton`, `near` or `stellar` lists what others may do with a wallet there. Not every chain has allowances, so each lists what it has:

| Chain | Listed | Read from | Revoked with |
| --- | --- | --- | --- |
| Solana | Delegates of SPL Token and Token-2022 accounts | `getTokenAccountsByOwner` on `RPC_URL_SOLANA` or the public RPC | SPL `Revoke` |
| Tron | TRC-20 allowances, at most 16 | Candidates from TronScan, or from the last 200 transactions of the wallet on TronGrid. The amount from `allowance()` of the token | `approve(spender, 0)` |
| NEAR | Access keys | `view_access_key_list` | `DeleteKey`, for function call keys only |
| Stellar | Extra signers, and trustlines without a balance or offers | Horizon | `SetOptions` with a signer weight of 0, `ChangeTrust` with a limit of 0 |
| Starknet | ERC-20 allowances and NFT operators | `starknet_getEvents` by owner in at most 3 pages, then `allowance` and `is_approved_for_all` on the contract | `approve(spender, 0)`, `set_approval_for_all(operator, false)` |
| Sui | Allowances of `0x2::allowance`, by the `AllowanceCap` objects of the wallet | Sui GraphQL | `0x2::allowance::revoke` |
| TON | Plugins (wallet v4) and extensions (wallet v5) | The state of the wallet contract | A wallet request that removes it |

What a chain does not have is said in `model`: Sui coins are objects and only leave with a transaction, apart from allowances, and jettons and NFTs on TON have no allowances at all. SOL, TRX and XLM have none either. Allowances inside Soroban tokens expire on their own, and no node lists them. Starknet tokens that do not name the owner in their events (USDC.e and WBTC) are asked about the spenders found on other tokens and the StarkGate bridges.

```json
{
  "chain": "near", "owner": "alice.near", "model": "On NEAR an app can hold an access key …",
  "approvals": [{
    "id": "key:ed25519:…", "kind": "access_key", "token": null, "spender": "ed25519:…", "spenderName": "app.near",
    "scope": "Calls play on app.near, with up to 0.25 NEAR for fees", "amount": "250000000000000000000000", "unlimited": false,
    "risk": "low", "reasons": [], "revoke": { "type": "near_delete_key", "account": "alice.near", "publicKey": "ed25519:…" }
  }],
  "summary": { "total": 1, "risky": 0 }, "sources": { "node": "ok", "goplus": "not_covered" }, "partial": false, "notes": [], "updatedAt": "…",
  "killSwitch": { "ids": [], "count": 0 }, "all": { "ids": ["key:ed25519:…"], "count": 1 }
}
```

`kind` is `token_delegate`, `allowance`, `nft_operator`, `access_key`, `full_access_key`, `signer`, `trustline`, `plugin` or `extension`. `revoke` is null when Custos does not offer to take it away, and `note` says why: a full access key on NEAR (without the last one the account is lost), and anything on Stellar that the key of the wallet cannot sign alone. High risk: GoPlus flags the delegate or spender (Solana and Tron), it is an ordinary wallet, a signer can pay from the account alone, or an extension controls a TON wallet. Medium: no real limit, an NFT operator, a TON plugin, a co-signer, or more than one full access key. When no node answers, `sources.node` is `unavailable` and the empty list says nothing.

`POST /approvals/revoke` with `{ "chain": "near", "owner": "alice.near", "items": ["<id>", …] }` (or `"all"`, `"all-risky"`) reads the list again and returns `{ chain, owner, params, revokes: [{ id, revoke, tx }], note }`. `params` holds what only the network knows (a block hash, a sequence number, a seqno), so sign soon: a Solana block hash lasts about a minute and a Tron transaction 5. `tx` is the unsigned transaction: base64 on Solana, a TronWeb object, XDR on Stellar, `calls` on Starknet, transaction data as JSON on Sui, and actions on NEAR. Signers on Stellar are never part of `all`.

On Tron the fee limit is at most 100 TRX for USDT, USDC and WTRX, and 20 TRX for any other token, because the contract of an unknown token can use up the whole limit. What is not needed is not taken.

On `/revoke` the page first compares the action with what the row shows: the kind, the token, and the spender, key or signer. SPL `Revoke` names only the token account, and the Sui call only the allowance, so there it compares those. It then builds the same transaction again from the row and `params`, and asks the wallet only when both are equal. Closing a wallet prompt stops a run, also when the wallet only says something like "Approval Denied" or "Transaction rejected". A failure of the chain does not stop it. A run also stops before the next prompt when you pick another chain, list another wallet or leave the page. The wallet signs and sends: through the Wallet Standard on Solana and Sui, TronLink, the injected wallets of NEAR Connect, and `window.starknet_*`. Freighter only signs, so the page hands the signed transaction to `horizon.stellar.org` itself. The Custos servers never see a signed transaction. **TON:** TON Connect has no request that removes a plugin or an extension, so the page shows the request and its hash for a command line tool that holds the wallet key, next to the advice to use the wallet app.

### Verdict tracking

Custos records which contracts an activated wallet's checks flagged, so a third party can read them. Both endpoints are keyless and `GET` only. They share `STATS_LIMIT` with `/stats` and `/status` (60 a minute per IP), write nothing to KV, and send `Cache-Control: no-store`. Browser calls follow the origin rule above, so other sites must call them from a server. The internal verdict `warn` is `WARN` here and `danger` is `BLOCK`.

`GET /v1/wallets/:address/verdicts`

```json
{
  "wallet": "0x...",
  "isProtected": true,
  "hasAgentId": true,
  "handle": "teazel.ai",
  "checkCount": 3,
  "uniqueCount": 1,
  "warnBlockCount": 1,
  "capped": false,
  "verdicts": [{ "target": "0x...", "chainId": 56, "verdict": "BLOCK", "timestamp": "2026-12-03T00:00:00.000Z" }]
}
```

- `verdicts` is oldest first. `uniqueCount` and `warnBlockCount` are always equal, because only WARN and BLOCK are stored.
- `checkCount` is the wallet's `checkCount` on CustosHub (its own on-chain `logCheck` calls), read live and null when the read failed. Individual `CheckLogged` events are not indexed.
- `isProtected` and `hasAgentId` are read live from chain 56 and are null when the read failed. `handle` is best effort, third-party text, and can be null. Entries were recorded while the wallet was activated, and they are returned whatever `isProtected` is now. Check it for eligibility, and retry on null.
- A valid address without verdicts is a 200 with an empty list. An invalid address is a 400, and a rate-limited call is a 429. If the stored record cannot be read, the answer is a 502, never an empty list. Do not score a 502 as zero.

`GET /v1/leaderboard?limit=50`

```json
{ "updatedAt": "2026-12-03T00:00:00.000Z", "entries": [{ "wallet": "0x...", "handle": "teazel.ai", "warnBlockCount": 12, "lastVerdictAt": "2026-12-03T00:00:00.000Z" }] }
```

- Most targets first, then the earliest `lastVerdictAt`, then the address. `limit` is 1 to 50 and defaults to 50. Anything else is a 400. An empty board is `{ "updatedAt": null, "entries": [] }`.
- `handle` comes from the stored `/stats` body, so there is no RPC call. It is null until the cron has resolved that wallet.

**What counts.** A `POST /check` or a hosted `custos_check` call, cached answers included, adds an entry only when all of these hold:

1. The verdict is `warn` or `danger`.
2. The chain is 56, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338. Testnet does not count.
3. `from` and `to` are valid and different addresses.
4. `from` is activated: `isProtected` is true on CustosHub on chain 56, whichever chain the check is on. An isolate keeps a true answer for 10 minutes and any other for 1 minute, so checks in the first minute after an activation may not count.
5. `to` has contract code on that chain. An EOA and an EIP-7702 delegation do not count. A known contract is remembered for 1 hour.
6. This (wallet, chain, target) is not stored yet. The first record is never changed, so a later BLOCK does not replace a WARN.

A failed read in 4 or 5 does not count. Recording runs after the response and cannot change it. Only the wallet, target, chain, verdict, and time of the check are stored.

**What it does not prove.**

- `from` is not authenticated. Anyone can submit a check that names another activated wallet, which adds to that wallet's count and can use up the shared limits below.
- The verdict is about the transaction, not only `to`. An unlimited approval of a legitimate token to an unknown spender is a BLOCK with that token as the target. On BNB Chain, Ethereum, Arbitrum One and Polygon, the same approval to a canonical router or Permit2 (`unlimited_approval_known`) is a WARN. A check that is incomplete because a provider failed is a WARN. This includes running out of KV writes: a ScamSniffer list refresh then fails, `scamHits` reports the failure, and `applyReputationCap` turns `safe` into `warn`. Verdict writes usually fail at the same time, but some false WARNs could still be stored. A high count is not proof of that many malicious contracts, so make.fun should review the targets before paying a reward.

**Limits.** 500 targets per wallet (`capped` is then true), 300 wallets, and 20000 targets over all wallets, which is about 1.6 MB. What does not fit is dropped. Nothing is evicted.

**Storage and races.** Everything is in one key, `verdicts:v1`. A key per wallet would need a second write per hit for the leaderboard, and another for the daily counter. An isolate waits 1.5 seconds and writes the hits that arrived together at once, which also respects the limit of one write per second per key. KV has no compare-and-set, and a read can be about 60 seconds old, so writes from two isolates can overwrite each other. The record is read again before each write, and an isolate carries its own hits of the last 2 minutes into its next write with their original times. A hit that is still lost is added by the next check of that target at least 2 minutes later, with the time of that check, so it loses its place in time. A hit is also lost when a write fails. New hits can take about a minute to show in another location. Deleting the key starts again, but an isolate that wrote in the last 2 minutes can bring those hits back. A corrupt record is neither served nor overwritten.

**KV writes of this feature.**

- Steady state: at most one write per new (wallet, chain, target), so tens a day.
- Worst case for this feature: about 200 a day (`DAILY_WRITE_CAP` in `api/src/verdicts.ts`). The totals below are for the Free limit of 1000 and leave out `/check`'s own writes and the ScamSniffer list refreshes:
  - Quiet day: about 570 + 200 = 770. The 570 is the cron with about 96 body writes, plus at most 72 for the client list.
  - Busy day: about 570 + 192 + 200 = 960. Checks change `usage`, so the cron can write the body on all 288 runs instead of about 96.
  - Busy day during a `/stats` backfill: about 1160, over the limit. The state is then also written on every run, about 192 more.
- The counter is stored inside the same record, so it costs nothing. After the cap, new targets are dropped until the next UTC day and are recorded when they are checked again. The cap is shared by all wallets.
- The cap is exact within an isolate. Over isolates it is a sum that a race can undercount, so it can be passed. The overshoot is about the staleness window divided by the write spacing, for each active isolate: 60 s / 1.5 s = about 40 writes times the number of isolates writing at the same time. That is an estimate and not a bound: an isolate whose count was overwritten and that never writes again is not counted at all, and short-lived isolates can add up. One isolate never makes more than 200 attempts a day. It is not a hard account-wide guarantee. That would need a Durable Object.
- Safe checks, testnet, duplicates, wallets that are not activated, targets without code, and reads of both endpoints: 0.
- Repeats: after the first record, a repeat of the same (wallet, chain, target) makes no KV access for this feature, but only in the same isolate and for at most 2 minutes (`RECENT_MS`). `seen` holds at most 5000 entries (`MAX_SEEN`), so a busy isolate can forget a target sooner. That normally costs only an extra read, but the isolate also stops carrying that hit into its next write. After that, or in another isolate, a repeat costs one read of `verdicts:v1` and still 0 writes if the target is there. This is by design, so that lost hits repair themselves. The activation and code lookups can add reads when their own in-memory answers have expired.

**These numbers leave out what `/check` itself writes.** One uncached check of a new target makes about 8 KV writes for provider caches, code, and counters. On top of that, a check that finds `scam:ready` expired refreshes the ScamSniffer list (`scamHits` in `api/src/reputation.ts`). A refresh makes one write per distinct first address byte (up to 256) plus one for `scam:ready`, so up to 257. The list expires after 6 hours (`SCAM_TTL`, 21600 s), so regular traffic causes about 4 refreshes a day, or up to about 1028 writes. Refreshes have no lock, so isolates that refresh at the same moment each pay for one. With regular check traffic, the Worker's existing KV usage can therefore already exceed the Workers Free limit of 1000 writes a day, before this feature writes anything. No number of checks is sure to fit in what the totals above leave. After the limit, KV writes fail until the daily reset, verdict writes included. **Workers Paid is a requirement for running the contest, not a safety margin.** The cap of 200 a day is this feature's own ceiling only. It does not keep the Worker within the plan.

**Known limitations.**

- **Seed `verdicts:v1` before the bounty.** A null read is treated as an empty record. KV also caches a missing key for a short time, so a location that looked before the first write can still read null and briefly overwrite the first hits. Write a valid empty record in advance, and only while the key does not exist, because this replaces what is there: `npx wrangler kv key put --binding CACHE --remote verdicts:v1 '{"updatedAt":null,"day":"","writers":{},"wallets":{}}'`. Wait a few minutes before the start.
- **CPU at the 20000-target cap is not measured on Workers Free**, which allows 10 ms per request. Local only, with Node 24 on an Apple M3 and a synthetic record of 19999 targets (1.57 MB): a read-modify-write took a median of 3.7 ms (5.7 ms at most), and a leaderboard read 2.8 ms (3.2 ms at most), with an in-memory KV. This does not predict Workers CPU time, and the rest of the request counts too.

### Spending policies

An agent wallet's owner can set limits per chain (56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338) that `POST /check` enforces on top of the threat check. A policy only ever makes a verdict stricter. Nothing about it needs a key, a seed phrase, a pairing code, or a session: the owner signs one EIP-191 `personal_sign` message in their own wallet, and the API recovers the signer with secp256k1 `ecrecover` and requires it to equal the agent address. The website has a form at `/policies`. Solana, Starknet, Sui, Tron, TON, NEAR and Stellar work the same way with their own signatures: see [Policies on the other chains](#policies-on-the-other-chains).

Fields (all optional; addresses are lowercased, deduplicated and sorted; at most 100 per list):

| Field | Meaning |
| --- | --- |
| `maxValuePerTx` | Native wei string. A check with a larger `value` is `danger` (`POLICY_MAX_VALUE`). A smart account can send more than that in a batch, so what the simulation shows leaving the wallet counts when it is more. What comes back is not taken off. A batch that runs from the own address and was not simulated to the end has no known amount, so with a limit it is `danger` (`POLICY_UNVERIFIED_VALUE`). On Arc (5042) USDC that leaves through its token address counts too, see below. |
| `dailyCap` | Native wei string. Rolling 24 hours of this agent's checks on this chain whose final verdict is not `danger`, **counting only checks the agent signed** (see below). Over it is `danger` (`POLICY_DAILY_CAP`). |
| `allowlist` | If non-empty, `to`, every approve/permit spender, transfer recipient and token must be listed (`POLICY_NOT_ALLOWLISTED`, `danger`). Only recipients Custos can decode are checked: a call with other call data (router swaps, `multicall`, `execute`) is `danger` with `POLICY_UNVERIFIED_CALLDATA`, because its payout address cannot be compared to the list. So is an NFT transfer that hands `bytes` to its receiver. |
| `blocklist` | Any listed address among those is `danger` (`POLICY_BLOCKLISTED`), and so is one that the simulation shows with tokens or rights of the wallet, ERC-721, ERC-1155 and ERC-6909 items included, one that is paid by an app in the same transaction, and one that is written in call data Custos does not decode, or behind the arguments of a call that it does. When call data that Custos does not decode, or a call with `bytes` for another contract, was not simulated to the end (the simulation reverted, is missing, or an EIP-7702 authorization changes the code), nothing shows whom it pays, so that is `danger` with `POLICY_UNVERIFIED_CALLDATA`. |
| `denyUnlimitedApprovals` | An unlimited approval, a Permit2 batch that cannot be read in full, or call data that was neither decoded nor simulated to the end is `danger` (`POLICY_UNLIMITED_APPROVAL`). Without a policy, the well-known-router warning is unchanged. |

**Bytes for another contract.** `safeTransferFrom` and `safeBatchTransferFrom` with `data`, `upgradeToAndCall` and `upgradeAndCall` name everybody they concern except in their last argument. The contract that gets those bytes decides what they mean, and exchanges and bridges can take the address of a payout there. So when they are not empty, a blocklist is compared with them, and without a simulation that ran to the end the call counts as not read. With empty bytes it is an ordinary transfer or upgrade. Tron follows the same rules.

**USDC on Arc.** USDC is the native coin of Arc, and `0x3600000000000000000000000000000000000000` is a second way to send the same coin. Both limits count `transfer` and `transferFrom` out of the wallet on that address, in 18 decimals, and everything that the simulation shows leaving through it. The chain logs a token transfer twice, and Custos counts it once. Without a simulation, a call to that address that Custos does not decode is `danger` with `POLICY_UNVERIFIED_VALUE`. What another app takes with an allowance you gave it earlier is then not known, and does not count. An allowance itself does not count as spending.

An address in call data that is not decoded counts at any byte of it, so also inside a call that is inside another one. It counts as text too, in any case and with or without `0x`, as bridges take their receiver (`sendToken` of the Axelar gateway). A call that changes a proxy and names it in its arguments (`upgrade`, `upgradeAndCall` and `changeProxyAdmin` of a ProxyAdmin) is compared with that proxy as well. Tron follows the same rules, and there the text can also be a `T…` address. Two cases are left out: calls that only lower an allowance (`decreaseAllowance`, `decreaseApproval` and `lockdown` on Permit2), and an address below 2^64, which could as well be an amount. An address that a contract makes up from other data, or reads from its own storage, is only found when the simulation shows it with a payment or a right. A new address is on no list, so a blocklist is no protection from an app that picks its receivers. Use an allowlist for that.

<a id="chains-that-cannot-simulate"></a>**Chains that cannot simulate.** The public RPCs of HyperEVM (999), World Chain (480) and peaq (3338) have neither `eth_simulateV1` nor `debug_traceCall`. When Custos runs on one of them, nobody sees what a call does that Custos does not decode. So a wallet with a `blocklist` or with `denyUnlimitedApprovals` gets `danger` for every such call there, which includes every swap. A wallet with a value limit gets it for every batch of its own smart account. This is on purpose and says nothing about the app. Payments, token transfers, NFT transfers without `data` and approvals are decoded, so they are compared as usual. The same goes for Avalanche (43114) without `TRACE_RPC_URL_43114`, and for any chain while its RPC does not simulate. Whoever runs the API can set `RPC_URL_<chainId>` or `TRACE_RPC_URL_<chainId>` to a node that can. A policy with an `allowlist` or with value limits only does not depend on this, apart from the batch: an allowlist refuses a call that is not decoded on every chain.

The policy is looked up by the check's `from`. When one applies, the response carries `policy: { applied: true, hash }`. If the policy store cannot be read, the check still answers with a `warn` reason `POLICY_UNAVAILABLE` and `policy: { applied: false }`. The threat check and its 60 second cache are unchanged; policies are read fresh on every `/check`. Hosted `/mcp` `custos_check` applies the same policy and returns `policy` in its result.

**Daily cap counts only authenticated checks.** The API key on `/check` names an account, not the `from` wallet, and anyone can name any `from`, so spend is never recorded from a request without proof from that wallet: a third party could otherwise use up a victim's cap. A check adds to the cap only when it carries `X-Custos-Agent-Auth: <expiry>.<signature>`, where the signature is an EIP-191 `personal_sign` by the `from` wallet over

```
Custos check authorization
Domain: custosprotocol.com
Request: <lowercase hex SHA-256 of "chainId|from|to|data|value">
Expires: <expiry>
```

With an `authorizationList`, `|7702:` and the lowercase addresses joined by commas are added to the hashed text. The chain of an authorization, `recentAddresses` and `knownAddresses` are not part of it.

`expiry` is unix seconds, in the future and at most 60 seconds ahead. Any other check (no header, a wrong signer, another request's signature) is still compared with the recorded total and can be `danger` against it, but writes nothing. Hosted `/mcp` and the stdio MCP cannot sign, so they enforce every other limit but never add to a daily cap. An agent that wants a daily cap must sign its checks. Spend is kept as running totals in 25 hourly buckets (the current hour and the 24 before it, so nothing is forgotten before it is 24 hours old); nothing in the window is ever evicted. The same request seen again within 60 seconds is one payment; after that it counts again. If a simulation shows a larger amount the second time, the larger one is compared with the cap, and a signed repeat adds the difference.

**Owner.** A policy can name an `owner` address (optional `owner` field, part of the signed message as `Owner: 0x…` or `Owner: none`). The first write, and any write while no owner is stored, must be signed by the agent wallet. It may name an owner. Once an owner is stored, every later change or delete must be signed by that owner, and an `owner` field in a later request transfers ownership. An owner cannot be removed, only transferred (`Owner: none` keeps the stored owner), so if the owner key is lost the policy is locked and can no longer be changed or deleted. Without an owner the agent wallet can change or delete its own policy, including loosening it, so an agent that holds its own key (and a prompt-injected one) can lift its limits with a free signature: **set an owner that is a separate wallet.** Only EOA signatures (`ecrecover`) are supported. Smart-contract wallets (EIP-1271) cannot sign a policy, so a Safe or other smart account cannot be the agent or the owner. A stored record that is unreadable counts as nonce 0 so a signed write can replace it.

Routes:

- `GET /policy/:chainId/:address` is public: `{ agent, chainId, policy, hash, owner, nonce, updatedAt }` (`policy` is `null` when none is set).
- `POST /policy/message` takes the request below without a signature and returns the exact `message` to sign. It writes nothing. The website builds the same text itself and refuses to sign if the two differ.
- `PUT` or `POST /policy` stores a signed policy. `DELETE /policy` (or `action: "delete"`) removes it. Writes use the check rate limit.

```json
{
  "action": "set",
  "agent": "0xYourAgentWallet",
  "chainId": 56,
  "owner": "0xOptionalSeparateOwnerWallet",
  "policy": {
    "maxValuePerTx": "100000000000000000",
    "dailyCap": "1000000000000000000",
    "allowlist": ["0x10ed43c718714eb63d5aa57b78b54704e256024e"],
    "blocklist": [],
    "denyUnlimitedApprovals": true
  },
  "nonce": 1765281600000,
  "expiry": 1765282200,
  "signature": "0x… 65 bytes r||s||v"
}
```

The signed message is rebuilt by the server from those fields, never parsed from the request:

```
Custos spending policy
Domain: custosprotocol.com
Action: set
Agent: 0xyouragentwallet
Owner: 0xowner or none
Chain: 56
Policy hash: 0x…keccak256 of the canonical JSON below
Nonce: 1765281600000
Expires: 1765282200
```

The policy hash is keccak256 of `{"allowlist":[…],"blocklist":[…],"dailyCap":"…"|null,"denyUnlimitedApprovals":bool,"maxValuePerTx":"…"|null}` (keys in that order, no spaces). A delete carries `keccak256("delete")` instead. `expiry` is unix seconds, in the future and at most one hour ahead. `nonce` must be a positive integer greater than the last one stored for that agent and chain, so a signature cannot be replayed (a delete keeps the nonce). A KV write is not atomic, so two simultaneous writes for one agent can race.

Storage reuses the existing `CACHE` KV namespace, so no new binding is needed: `policy:<chainId>:<agent>` (the policy, one write per change) and `policy-spend:<chainId>:<agent>` (25 hourly running totals plus up to 100 recent request ids with the amount counted for each, fixed size, written only for an agent with a `dailyCap` on a signed check). KV is eventually consistent, so parallel checks and writes can race.

MCP: `custos_get_policy(address, chainId)`, or `(address, chain)` for a chain below, is read-only and calls `GET /policy`.

#### Policies on the other chains

Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have the same policies with the same fields. The chain is named by `chain` instead of `chainId`: `GET /policy/solana/<address>`, and `{ "chain": "solana", "agent": …, … }` in `PUT /policy` and `POST /policy/message`. The signed text has `Chain: solana`, and the record is stored under `policy:solana:<address>`. Nothing changed for EVM chains, so stored policies needed no migration.

| Chain | Unit of the limits | Addresses are stored as | Signed with |
| --- | --- | --- | --- |
| Solana | lamports (9 decimals) | base58 | `signMessage`: Ed25519 over the text. `signature` is base64 or base58 |
| Starknet | fri of STRK (18) | `0x` and 64 hex digits | SNIP-12 typed data (revision 1, `SN_MAIN`), confirmed by `is_valid_signature` of the account. `signature` is the list of felts. The account must be deployed |
| Sui | MIST (9) | `0x` and 64 hex digits | `signPersonalMessage`. Ed25519, secp256k1 and secp256r1 are checked locally, and every scheme (zkLogin, multisig, passkeys) and replaced keys by `verifySignature` of the network |
| Tron | sun (6) | `T…` | `signMessageV2` (TIP-191). `signature` is 65 bytes in hex |
| TON | nanograms of GRAM (9) | raw `0:…` | TON Connect `signData` (text) for the domain custosprotocol.com, not older than 15 minutes. `signature` is `{ signature, timestamp, domain, stateInit? }` |
| NEAR | yoctoNEAR (24) | the account ID in lowercase | NEP-413 with the recipient custosprotocol.com and the SHA-256 of the text as the nonce. `signature` is `{ publicKey, signature, callbackUrl? }` |
| Stellar | stroops (7) | `G…` (lists also take `C…`) | SEP-53. `signature` is base64 |

A valid signature is not enough where an account can change its keys. The API also asks a node verified as mainnet whether the key still controls the account: a full access key on NEAR, the owner permission on Tron, a master key with at least the medium threshold on Stellar, the key in the wallet contract on TON, the address aliases on Sui, and the account contract on Starknet. When no node answers, the write is a 502 and nothing is stored. `POST /policy/message` returns `signing` as well, with everything a command line tool needs, and `/policies` has a field to paste such a signature. Nonce, expiry and owner work as on EVM chains.

**What the limits look at.** `POST /check` and hosted `custos_check` read the transaction again and combine it with what the simulation showed:

- `maxValuePerTx` and `dailyCap` count the native coin that leaves the wallet, without the fee. The larger of what the transaction says and what the simulation shows counts. Closing an account (Stellar, NEAR) or a TON send mode for the whole balance is over any limit. When the amount cannot be read, a policy with a limit gives `danger` with `POLICY_UNVERIFIED_VALUE`. On Sui that includes every check whose simulation failed, because a coin object is only an id in the bytes. The amount also counts as unread with every `partial` simulation (Starknet, Sui, Tron and Stellar), and on Starknet and Stellar with a call to a contract Custos does not know when the simulation failed or is missing. A limited approval of STRK does not count as spending.
  - **Solana.** Without a simulation, an account of yours that is emptied to somebody else has no known amount, and SOL that is wrapped in the same transaction counts. Wrapped SOL that leaves has no known amount either, where Custos can tell that it is wrapped SOL: when the instruction names the mint, when the account got SOL in the same transaction, or when it is your associated wrapped SOL account. A plain `Transfer` does not name its mint, so one from another wrapped SOL account that was filled earlier is not noticed. When the simulation ran, wrapped SOL from an earlier transaction does not count, as with WETH on EVM chains.
  - **NEAR.** All NEAR that is wrapped in the request counts, and unwrapping never takes anything off. The transactions of one request succeed or fail on their own, so an unwrap can fail after the rest went through. Wrapping and unwrapping the same NEAR in one request therefore counts as spending it. Unwrapping alone does not count, and neither does wNEAR from an earlier request.
  - **Sui.** Staked SUI that goes to somebody else counts with its principal, and SUI you stake for yourself does not count. A `FungibleStakedSui` counts shares of a pool and not SUI, so when one leaves the amount is not known.
- The lists are compared with recipients, spenders, called contracts and programs, and tokens. A token is its mint, contract or package, and its issuer on Stellar (the token contract works too). A token account on Solana counts as its owner as well. Parts of the chain itself need no entry in an allowlist: the System, Token and similar programs on Solana, the framework packages on Sui, and the STRK contract. With an allowlist, a transaction that Custos cannot decode in full gives `danger` with `POLICY_UNVERIFIED_CALLDATA`. So does a blocklist when a party or a token could be there that Custos did not read. The cases are listed below. What a contract can cause counts against it, because nothing else could tell you that an address on your list gets something.
  - **Addresses in what is not decoded.** A blocklist is also compared with the data of a call that Custos does not decode: the calldata on Starknet and Tron, the accounts and the data of an instruction of an unknown program on Solana, the plain arguments of an app on Sui, the message body or payload on TON and the code and data of a new contract, the arguments of a method on NEAR, and those of a contract call or a constructor on Stellar. On NEAR that includes JSON inside a text, base64 (also base64url), hex or a list of bytes, at any depth. Arguments that hold more than about a million characters over all those layers count as not read. An address below 2^64 is left out, because it could be an amount. On Solana, Sui, Tron and Stellar an address counts as text too, also inside a longer one. On NEAR the account ID has to stand there in full, and one without a dot has to be a whole value. In bytes a name also counts when its length stands in front of it, as in Borsh. **Not found:** on Starknet and TON an address written as text, and on NEAR a name in bytes that has no length in front and runs on into another letter or digit. The accounts of a Jupiter route are left out, because they are pools and tokens on the way. An allowlist does not need this: it refuses such a call as a whole.
  - **Payments between others.** An app can take a token and pay somebody else in the same transaction. A blocklist is compared with everybody who gets something in the simulation, on every chain that has one. NEAR has none. An app can also pay in a later transaction, or to a new address that is on no list, and then nothing shows it.
  - **Rights in an event.** On Starknet and Tron a new owner or role of a contract is read from the event as well, also when an unknown call causes it.
  - **A simulation that does not show everything.** On Solana, Starknet, Sui, Tron, TON and Stellar this is a call to a program, package or contract that Custos does not know, when the simulation failed, is missing or left something out. A `partial` simulation always counts. While the nodes of such a chain are down, a blocklist therefore gives `danger` for every call of that kind. EVM chains follow the same rule for call data that Custos does not decode, and for `bytes` that a decoded call hands to another contract. Any other token transfer or approval there is taken at its word.
  - **Solana.** The mint of a plain `Transfer` or `Approve`, the owner of a token account that receives something, and the state of an account that receives SOL are read from a node. Without an answer they are not known, so then a blocklist gives `danger` for a plain payment as well. The same goes for an instruction of a known program that Custos has no reading of.
  - **Sui.** An object is only an id in the bytes, so without a simulation its type is not known. SUI that is split off the gas coin, and types that a framework call names, are. An allowance that an app makes on its own does not say who may use it. A check that lists 20 changes or more counts as cut.
  - **Starknet.** A call to your own account contract, because no event says who gets control of it.
  - **TON.** A raw jetton transfer or burn names only your own jetton wallet. Custos asks the jetton master to confirm the first 4 different ones in a request. A jetton that was not confirmed, because it is past the fourth or because no API answered, is not known. A request that uses `items` names its jettons. An NFT is compared by the address of the item, not of its collection. What a transfer hands to its receiver (the forward payload) counts as not decoded, unless it is empty or a comment, also when it looks like a token operation: an allowlist refuses it, and a blocklist is compared with everybody in it. The same goes for a token notice or a highload batch that is sent to somebody else than your own wallet. An encrypted comment is a comment only when it goes to a wallet. Every contract on TON can act on a message, also on a plain payment or one with a comment. So a simulation that did not run or did not end well counts as not read for an allowlist and a blocklist: no API answered, the wallet or a contract refuses a message in it, a message in it has no transaction, a contract with code did not run on a message, or it was not possible, as with more than 4 messages in a TON Connect request. An address without code and a wallet whose code Custos knows have nothing to run, and neither has the note with less than 40,000 nanograms that a token sends to its new owner. Left out are messages that cannot start anything: payments to a wallet whose code Custos knows or to an address without code, and transfers of USDT to one. Custos looks up the first 23 addresses of a request for that, and without an answer from TON Center none counts as a wallet. A simulation is `partial` when it has more than 200 transactions, when the API says that it is incomplete, or when it has a message whose body cannot be read.
  - **Stellar.** The policy reads every approval and transfer, also those past the 20 that a check lists. A liquidity pool that gets a deposit or a claimable balance is not known when it is past the 4 that a check reads or when Horizon did not answer.
  - **NEAR.** Whoever storage is paid for (`storage_deposit`) counts as a recipient, because that account can take the NEAR out again. Not read are a standard method with arguments that Custos cannot read, a new owner or operator, and a message to NEAR Intents that does not say who gets the tokens.
  - **Fields Custos does not know** in a Tron, TON, NEAR or Stellar request, because a wallet could read a receiver in them.
  - **Still not covered:** NEAR has no simulation, so what an unknown method does inside is never seen. A blocklist alone only counts it when a listed account stands in the arguments. A TRC-10 token on Tron has no address, so no list can name it. An app on TON that mints a jetton to a listed owner without a notification names only the jetton wallet of that owner in the simulation, and Custos does not know whose it is. Use an allowlist or a limit when that is not enough.
- The policy is looked up by the wallet that signs. When the request does not name it (TON without `wallet` or `from`, NEAR as JSON without a `signerId` anywhere), no policy can be looked up. The answer then has the `warn` reason `POLICY_WALLET_UNKNOWN` and `policy: { applied: false }`. When only the JSON of a NEAR request names a `signerId` and you do not send one next to it, the policy of that account holds, and the answer has `POLICY_WALLET_UNKNOWN` too, because another account may be the one that signs. Always send `signerId` yourself. Stellar works the same way without `signer`: the policy of the source of the transaction holds, and the answer has `POLICY_WALLET_UNKNOWN` too when another wallet may be the one that signs. That is so when the transaction needs more than one account or somebody else pays its fee, when only the request names the signer, when a link lets the wallet replace parts, and when the source has other signers or its signers could not be read. Always send `signer`.
- `denyUnlimitedApprovals` also covers rights without an amount: a full access key on NEAR, a new signer on Stellar, another key in a Tron permission, and a plugin or an extension on TON. When a blocklist gives `danger` because something could not be read, `denyUnlimitedApprovals` does too, because an approval could be in that part. The one exception is a TON request that was not simulated: only the wallet itself can give a right over it, and that stands in the request.

**Daily cap.** The agent signs this text in the form of its chain, and sends `X-Custos-Agent-Auth: <expiry>.<signature>`. On NEAR, TON and Starknet the signature is the base64url of its JSON.

```
Custos check authorization
Domain: custosprotocol.com
Chain: solana
Request: <lowercase hex SHA-256 of "chain|agent|transaction">
Expires: <expiry>
```

`agent` is the stored form of the wallet, and `transaction` is the text of that field exactly as sent, or its compact JSON when it is an object (`calls` on Starknet). A check of a wallet with a daily cap also returns the hash as `policy.requestHash`, so an agent can check first, sign that, and check again.

### Wallet audit trail

`GET /v1/wallets/:address/checks` returns every answered `POST /check` and hosted `custos_check` that named an activated wallet as `from`, on chains 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, and 3338, SAFE included. The website shows it at `https://custosprotocol.com/wallet/<address>`. Lookup is by address only. Same rules as the verdict endpoints: keyless, `GET` only, `STATS_LIMIT`, `Cache-Control: no-store`, 400 for an invalid address, and 502 (never an empty list) when the stored log cannot be read. One KV read, no writes, no RPC.

```json
{
  "wallet": "0x...",
  "recordingSince": "2026-12-06T09:00:00.000Z",
  "updatedAt": "2026-12-06T10:05:00.000Z",
  "count": 1,
  "dropped": 0,
  "checks": [{ "id": "1a2b3c4d", "timestamp": "2026-12-06T10:00:00.000Z", "chainId": 56, "target": "0x...", "verdict": "BLOCK", "score": 5, "complete": true, "via": "api", "reasons": [{ "code": "unlimited_approval", "severity": "danger", "message": "..." }] }]
}
```

- `checks` is newest first. `verdict` is `SAFE`, `WARN`, or `BLOCK` for the API's `safe`, `warn`, and `danger`. `via` is `api` or `mcp`. At most 8 reasons are kept per check, with messages trimmed to 240 characters. Calldata, value, IP, and User-Agent are not stored.
- **History starts when this Worker version was deployed.** Earlier checks were never stored with their details, so they cannot be backfilled. `recordingSince` is the first recorded check in the wallet's storage shard.
- Only wallets listed as activated in the stored `/stats` body are recorded. The cron refreshes that body every 5 minutes and an isolate keeps the list for 1 minute, so checks in the first minutes after an activation may be missed. `from` is not authenticated, so an entry says a check named this wallet, not that its owner sent it.
- The newest 100 checks per wallet are kept, and older ones are counted in `dropped`. A shard holds at most 100 wallets and 3000 checks, and drops its oldest checks first.
- **KV.** Four keys in the existing `CACHE` namespace, `audit:v1:0` to `audit:v1:3`, chosen by the wallet's first hex digit. No new binding. Nothing is written in the request: checks wait about 2 seconds in the isolate and go out in one read and one write per shard from `waitUntil`. Each shard stops at 40 writes per UTC day over all isolates (counted inside the record, as for verdicts), so the feature adds at most about 160 writes a day plus the race overshoot described above. Checks after a shard's cap are not recorded until the next UTC day. After an isolate has read the activated list, a check by a wallet that is not on it costs no I/O. A failed or corrupt read skips the write, so an outage never wipes the log. A lost race or a failed write can lose entries, so the log is a floor.

### Agent reputation

`GET /reputation/:chainId/:address` returns a deterministic reputation for one agent wallet. `chainId` is 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338, and `address` is a 20-byte hex address (not the zero address). Anything else is a 400 with a message, and a method other than `GET` is a 404. The input is always the address: an Agent ID (`.ai`) name is never resolved to a wallet. The score is computed off-chain by `api/src/agentrep.ts` from fixed rules. No model is involved, and the same inputs always give the same answer. (`api/src/reputation.ts` is a different thing: token and address risk from GoPlus and ScamSniffer.)

```json
{
  "chainId": 56,
  "address": "0x...",
  "score": 83,
  "tier": "trusted",
  "reasons": [
    { "code": "REP_AGENT_ID", "impact": "positive", "points": 10, "message": "Holds a Binance Agent ID on BNB Smart Chain." },
    { "code": "REP_ACTIVATED", "impact": "positive", "points": 10, "message": "Activated on CustosHub (BNB Smart Chain)." },
    { "code": "REP_ACTIVATED_LONG", "impact": "positive", "points": 5, "message": "Activated 41 days ago (30+)." },
    { "code": "REP_ONCHAIN_LOGS", "impact": "positive", "points": 3, "message": "4 checks recorded on-chain with logCheck. Self-reported, but each costs gas." },
    { "code": "REP_POLICY_SET", "impact": "positive", "points": 5, "message": "The owner signed a spending policy for this chain." }
  ],
  "inputs": {
    "hasAgentId": { "value": true, "available": true, "source": "eth_call balanceOf on Binance Agent ID 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F (chain 56)" },
    "txCount": { "value": 7, "available": true, "source": "eth_getTransactionCount (latest) on chain 56" }
  },
  "sources": { "agentId": "ok", "hub": "ok", "activations": "ok", "apiChecks": "ok", "auditTrail": "ok", "registry": "ok", "policy": "ok", "nonce": "ok", "reportsFiled": "not_applicable" },
  "formula": "agent-rep-v1",
  "updatedAt": "2026-12-16T00:00:00.000Z",
  "cached": false
}
```

`inputs` (shortened above) always has every raw input: `hasAgentId`, `activated`, `activatedAt`, `apiChecks` (`{ total, safe, warn, danger }`), `blockShare`, `warnShare`, `onchainLogChecks`, `registryReports`, `reportsFiled`, `policySet`, `policyViolations`, and `txCount`, each with `value`, `available`, and `source`. `sources` says which reads answered (`ok`), failed (`unavailable`), or do not apply (`not_applicable`).

| Input | Read from |
| --- | --- |
| Agent ID | `balanceOf` on Binance Agent ID `0x60B9…022F`, chain 56 (same reads as `GET /status`, without the handle lookup) |
| Activated, logCheck count | `isProtected` and `checkCount` on CustosHub `0xBC7e…8945`, chain 56 |
| Activation time | The `Activated` event time in the stored `GET /stats` body (KV `stats:body`). No log scan |
| Answered checks and verdict mix | `apiChecks` in the stored `/stats` body for an activated wallet, otherwise the per-wallet telemetry counters (`stats:checks:*`), otherwise the audit trail. All chains. A floor, not an exact count: a wallet first seen after its telemetry shard is full (`WALLET_SHARD_MAX`) reads as 0 |
| Policy violations | The audit trail (`audit:v1:*`): recorded checks on this chain with a `POLICY_*` danger reason. `POLICY_UNAVAILABLE` is Custos failing to read a policy and does not count. `not_applicable` for a wallet that is not activated, because only activated wallets are recorded. `unavailable` when activation could not be read |
| Registry reports against it | `reportCount` on CustosRegistry for this chain. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain and peaq have no registry: `not_applicable` |
| Reports it filed | Not read: that needs a log scan per request. Always `not_applicable` |
| Spending policy | KV `policy:<chainId>:<address>`, set and not deleted |
| Wallet history | `eth_getTransactionCount` (latest) on this chain |

Agent ID, activation, and logCheck are read on chain 56 for every `chainId`, because they describe the wallet. For a smart-contract wallet the nonce counts contracts it created, not its UserOperations, so that input under-counts.

**Formula `agent-rep-v1`.** Start at 50. Add the points below, apply the caps, and clamp to 0–100. Every change, caps and clamping included, is a reason with its `points`, so a scored answer is always `50 + sum(points)`.

| Code | Points | When |
| --- | --- | --- |
| `REP_AGENT_ID` | +10 | Holds a Binance Agent ID |
| `REP_ACTIVATED` | +10 | Activated on CustosHub |
| `REP_ACTIVATED_LONG` | +5 | Activated 30 or more days ago |
| `REP_CHECKS_MANY` | +2 / +4 | 10+ / 50+ answered checks named the wallet |
| `REP_ONCHAIN_LOGS` | +3 / +6 | 1+ / 10+ `logCheck` calls |
| `REP_LOW_BLOCK_SHARE` | +5 | 10+ checks, under 5% BLOCK and under 25% WARN |
| `REP_POLICY_SET` | +5 | An owner-signed spending policy on this chain |
| `REP_WALLET_HISTORY` | +2 / +5 | Nonce 10+ / 100+ on this chain |
| `REP_HIGH_BLOCK_SHARE` | −10 / −20 | 5+ checks and 20%+ / 50%+ BLOCK |
| `REP_HIGH_WARN_SHARE` | −5 | 5+ checks and 50%+ WARN |
| `REP_POLICY_VIOLATIONS` | −5 / −15 | 1+ / 5+ recorded checks on this chain broke its policy |
| `REP_REGISTRY_REPORTED` | −30 / −50 | 1+ / 3+ registry reports against the address |
| `REP_UNAUTHENTICATED_FLOOR` | up to 50 | No registry report, and the check-based penalties (`REP_HIGH_BLOCK_SHARE`, `REP_HIGH_WARN_SHARE`, `REP_POLICY_VIOLATIONS`) took the score below 50: it is lifted back to 50, or to the score without those penalties if that is lower |
| `REP_TIER_CAP` | to the cap | 1+ report caps the score at 79 (at most `ok`), 3+ at 49 (`risky`). Any `unavailable` source caps it at 79. So do check-based points (`REP_CHECKS_MANY`, `REP_LOW_BLOCK_SHARE`) when the score is 80+ only because of them |
| `REP_CLAMPED` | to 0 | The total was below 0 |
| `REP_SOURCE_UNAVAILABLE` | 0 | One per source that failed |
| `REP_INSUFFICIENT_DATA` | 0 | Not enough evidence (below) |

The positive points add up to exactly 50, so a perfect record is 100. Tiers: `trusted` 80–100, `ok` 50–79, `risky` 0–49, and `unknown` with `score: null`.

**Unknown.** A score needs at least 2 of: activated on CustosHub, 1+ `logCheck`, and a nonce of 10+. API checks are never evidence. A registry report against the wallet is enough evidence on its own, so a reported wallet is always scored. Otherwise the tier is `unknown` and `score` is `null`: a new agent is not a bad agent. The reasons still list what was found, but their points are not applied.

**Unavailable sources.** A failed read is never counted as zero. Its input is `available: false`, adds no points, and is not evidence, so it can turn a borderline agent `unknown`. When the agent is still scored, the tier is at most `ok`, because a partial read is never `trusted`. `not_applicable` (the Base registry, reports filed, the audit trail of a wallet that is not activated) is not a gap.

**What it does not prove.**
- `from` in `POST /check` is not authenticated. Anyone can send checks that name any wallet, to inflate its check count or to make its verdict mix look bad. That is why check counts carry at most 4 points and are never evidence for scoring, and the verdict mix moves at most 5 up or 25 down. Check-based points never make a wallet `trusted`: when they are all that lifts a score to 80 or more, it is capped at 79 (`REP_TIER_CAP`). For example, an agent with an Agent ID, activated under 30 days ago, with a nonce of 10+ scores 72 (`ok`); 50 SAFE checks it sends with itself as `from` would add 9 points, but it stays at 79 (`ok`). Policy violations come from the same check records. Without a registry report against the wallet, the verdict mix and policy violations together can never take a score below 50 (`REP_UNAUTHENTICATED_FLOOR`), so forged checks alone can never make a wallet `risky`: 5 forged BLOCK checks against an ordinary wallet with a nonce of 10+ leave it `unknown`, and against an activated one at most at 50 (`ok`). `logCheck` is also self-reported, but each call is an on-chain transaction from the wallet itself and costs gas.
- Custos only sees the check. It never learns whether a wallet signed after a BLOCK, so the formula does not claim that: it uses the share of BLOCK and WARN verdicts among its checks.
- A registry report is a statement by an Agent ID holder, not proof.
- The score is off-chain and not stored on-chain. A good score is the absence of known bad signals plus some history, not a guarantee.

**KV and caching.** This feature writes **0 KV writes a day**, whatever the traffic: address enumeration, busy badges, and source outages cannot spend the account's daily KV write allowance. Answers are cached in isolate memory for 30 seconds and in the Workers Cache of the location (`caches.default`, under a private `reputation-cache.custos.invalid` key) for 5 minutes, or 60 seconds when a source was unavailable. The Workers Cache has no write quota, but it is per location and best effort, so a miss can happen in each location. (It only works on a custom domain such as `api.custosprotocol.com`, not on `workers.dev`, where only isolate memory caches.) Concurrent misses in an isolate share one computation. No counters are written. Every helper that would otherwise write to KV (`rpcMatchesChain`, the registry read cache) gets `readOnly()`. It does read KV. The global keys (the stored `/stats` body, 1 read, and the telemetry counters, 32 reads) are the same for every wallet, so each isolate keeps them in memory for 30 seconds too; a failed read is not kept. A miss then costs about 8 RPC calls and 5–6 KV reads (audit trail shard, policy, registry cache, and the RPC chain-id cache), plus the 33 global reads at most once per 30 seconds per isolate. At `REPUTATION_LIMIT` (30 misses a minute), one IP causes about 43,200 misses and about 260,000 KV reads a day, and each busy isolate adds at most about 95,000 a day (33 reads every 30 seconds). `cached` is `true` when the answer came from memory or the Workers Cache. The JSON has `Cache-Control: public, max-age=60`.

**Rate limit.** `REPUTATION_LIMIT` (namespace `1006`, 30 per 60 seconds per IP) covers the JSON, the badge, and the hosted MCP tool. It is optional: without it, `STATS_LIMIT` applies, then `CHECK_LIMIT`. Only a fresh computation counts: an answer already in memory or the Workers Cache is served without spending it, so a cached badge is never refused. Over the limit is a 429 (for the badge, the "unavailable" SVG).

**CORS.** Every response of these routes, errors (400, 404, 429, 500) included, sends `Access-Control-Allow-Origin: *` (the site's origin, with `Vary: Origin`, when the request comes from it) and `Cross-Origin-Resource-Policy: cross-origin`, so custosprotocol.com and any embedder can read them. They are public, read-only, and need no credentials.

**Badge.** `GET /reputation/:chainId/:address/badge.svg` is a small static SVG that shows `Custos` and the tier and score, or `unknown`. It has no scripts, links, or external references, every text is escaped, and it is served as `image/svg+xml` with `Cache-Control: public, max-age=300` (`max-age=60` when a source was unavailable, so a capped score does not linger in CDNs and image proxies), `X-Content-Type-Options: nosniff`, and a `default-src 'none'` CSP. Same validation and rate limit as the JSON, but a badge error (bad path, rate limit, failure) is never JSON: it is a small static SVG that says `unavailable`, with the real status code and `max-age=60`, so an embedded image does not break.

```markdown
[![Custos agent reputation](https://api.custosprotocol.com/reputation/56/0xYOUR_AGENT/badge.svg)](https://custosprotocol.com/agent/0xYOUR_AGENT?chain=56)
```

```html
<a href="https://custosprotocol.com/agent/0xYOUR_AGENT?chain=56"><img src="https://api.custosprotocol.com/reputation/56/0xYOUR_AGENT/badge.svg" alt="Custos agent reputation" height="20"></a>
```

**Web page.** `https://custosprotocol.com/agent/<address>` (add `?chain=8453`, `?chain=1`, `?chain=42161`, `?chain=137`, `?chain=5042`, `?chain=99901`, `?chain=4663`, `?chain=999`, `?chain=43114`, `?chain=10`, `?chain=480`, `?chain=3338`, or `?chain=97`; 56 is the default, and the page has a chain selector) shows the tier, score, reasons, every input with its source, the badge, and both embed snippets. It is read-only and needs no wallet. The wallet audit page `/wallet/<address>` links to it. The site's CSP allows images from `https://api.custosprotocol.com` for the badge.

**MCP.** `custos_get_reputation(address, chainId)` is read-only and returns the same JSON, with an output schema. It is in the npm package (calls `GET /reputation`) and on the hosted `/mcp` (computed in the Worker), where it counts against `MCP_LIMIT` like the other tools and also against `REPUTATION_LIMIT` (falling back like the route) when it has to compute a fresh answer.

### Activity stats

`GET /stats` feeds the `/dashboard` page. It is read-only and keyless. It has a rate limit apart from checks, `STATS_LIMIT`, shared with `GET /status` and `GET /v1/*`. Without that binding it shares `CHECK_LIMIT`, and an open dashboard then uses up some of the same client's checks. A Cron Trigger refreshes the body in KV every 5 minutes, and `GET /stats` reads it from there. A request refreshes it only when the body is missing or the cron has not kept it current for 15 minutes.

```json
{
  "verified": { "count": 0, "users": [], "indexing": false },
  "usage": { "totalChecks": 0, "uniqueAgents": 0, "uniqueAgentsCapped": false, "verdicts": { "safe": 0, "warn": 0, "danger": 0 }, "chains": { "1": 0, "56": 0, "97": 0, "137": 0, "5042": 0, "8453": 0, "42161": 0, "99901": 0, "4663": 0, "999": 0, "43114": 0, "10": 0, "480": 0, "3338": 0, "solana": 0, "starknet": 0, "sui": 0, "tron": 0, "ton": 0, "near": 0, "stellar": 0 } },
  "agents": { "clients": [], "clientsCapped": false, "uniqueWallets": 0, "uniqueWalletsCapped": false, "updatedAt": null },
  "degraded": false,
  "updatedAt": null
}
```

A user is `{ address, handle, block, timestamp, txHash, isProtected, checkCount, apiChecks }`. `apiChecks` is described under API checks per wallet. `timestamp` is in unix seconds and comes from the `Activated` event. `handle` is a best-effort lookup at `https://agentid.prd.space.id/v1/addresses/{address}`, or null. `count` is the last value that `activatedCount()` on the chain 56 hub returned, or null when it is unknown. It is never the length of `users`. An old value that the list has outgrown becomes null. `usage` is null when the counters could not be read. `agents` is null when the client list could not be read, and an empty `clients` means that none was recorded. None of them is replaced with zero. `degraded` is true when a source failed, including an `isProtected` or `checkCount` read, or when the scan is more than 10000 blocks behind the head or further behind than after the previous refresh. A missing `handle` does not set it. `updatedAt` is the last chain read without a failure. An unchanged body is not rewritten, so `updatedAt` can be about 15 minutes older than the last refresh.

- **Scan.** `Activated` logs are read with `eth_getLogs` from block 135923292, at most 10 calls and about 5 seconds per refresh, in ranges of `STATS_LOG_CHUNK` blocks (default 2000). A range error halves the range, down to 10 blocks, and retries. A timeout before any block was read halves it for the next refresh. A size that failed is not tried again for an hour. The cursor and the list are stored in `CACHE` under `stats:hub:56`. A corrupt entry is treated as empty and rebuilt from the chain. Blocks within 15 of the head are left for later, and the last 100 scanned blocks (or half a range, if that is less) are read again. When the list already has `activatedCount()` wallets, the cursor jumps to the head without a scan. `indexing` is true until the scan catches up.
- **Cron Trigger.** `triggers.crons` in `wrangler.jsonc` is `*/5 * * * *`, so there are 288 runs a day. A run ignores the lease, the tick, and the rate limit, and has the same scan budget as any refresh. When the body in KV is current, it writes `stats:tick`, which expires after 15 minutes. `GET /stats` serves the saved body while that key exists, so two missed runs do not matter. `updatedAt` is not used for this, because it stops while the chain does not answer. A degraded run also writes the tick, because a request would meet the same failure. A run that could not read `stats:hub:56` or could not write the body does not.
- **On-demand fallback.** Without the tick or the body, a request refreshes as it did before the cron: at most about every 5 minutes, or every 2 minutes while the scan is behind or the chain does not answer. This also covers a Worker that was deployed without its cron.
- **Refresh cost.** Concurrent requests in one isolate share one refresh. A lease key in KV (`stats:lease`) keeps other isolates on the saved body for the cooldown of an on-demand refresh. KV has no compare-and-set and a read can be about 60 seconds old, so refreshes can still overlap sometimes, a cron run with an on-demand one included. An overlap repeats work and does not skip blocks. If KV writes fail, each isolate serves the body it has in memory and still refreshes at most once per cooldown. One refresh makes at most 25 outbound fetches: 3 chain reads, 10 log calls, and 3 for each of up to 4 wallets.
- **Backfill time.** The cron moves the scan without any traffic. With the defaults, one refresh reads at most about 20000 blocks and there is one every 5 minutes, so each million blocks takes at least about 4 hours 10 minutes, plus the blocks produced meanwhile. Requests do not make it faster while the cron runs. It stops early once the list has `activatedCount()` wallets. An endpoint that allows only 10 blocks per call reads about 100 blocks per refresh, which is slower than the chain, so it never catches up. `/stats` then stays `degraded`. Use `STATS_RPC_URL_56` with a larger range.
- **Seeding the cursor.** To skip the backfill, write `stats:hub:56` before the first deploy with the cron, because the first run starts the scan: `{"cursor":N,"matched":N,"chunk":2000,"count":null,"updatedAt":null,"users":[]}`. `N` must be at least 135923291 and below the first activation that is not in `users`. An activation at or below `N` that is not in `users` is never found, because a rescan starts again from `matched`. `/stats` then keeps `indexing` true and rescans on every refresh. There is no seeding script, and a seed is trusted as written, so check `N` on BscScan. Deleting the key starts again from the deploy block.
- **Check counts.** Every answered `/check` and MCP `custos_check` adds to a total, a verdict count, and a chain count, cached answers included. They are written in `waitUntil` after the response is ready, and a KV failure is ignored. Counting starts when this version is deployed. There is no history to import.
- **API checks per wallet.** `verified.users[].apiChecks` is `{ total, safe, warn, danger }`: the answered `POST /check` and MCP `custos_check` calls whose `from` was that wallet, on all chains together (56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, and 3338). It is separate from `checkCount`, which is the on-chain `logCheck` counter.
  - **Counting starts when this version is deployed.** Earlier checks are not backfilled, because only aggregate counts and wallet hashes were stored.
  - **`from` is not authenticated.** Anyone can put any address in it, so these counts say that checks named a wallet, not that its owner or agent made them. Cached answers count too, so repeating one transaction adds each time, and testnet checks are included. Do not treat the number alone as proof for a reward.
  - Only wallets in `verified.users` are listed. Counts are stored for every `from` under the same hash as Unique wallets, so checks made after the deploy and before an activation appear once the wallet is listed. The website's example sender is not stored.
  - Zeros mean that no check is counted for the wallet. `apiChecks` is null when the counters could not be read (`usage` is then null and `degraded` true), and for up to one refresh after the deploy, while the stored body is older than the field.
  - It is part of the stored body, so it is as fresh as `usage`: normally up to about 5 minutes behind, plus KV's delay.
  - Counts are a floor (see Races). The rows are kept in the 16 counter values, `stats:checks:{shard}`, as `wallets: { hash: [safe, warn, danger] }`, and a wallet's count is the sum over them. Each value takes at most 2000 wallets (`WALLET_SHARD_MAX`). A full one takes no new wallet, and nothing in `/stats` says so. Because `from` is free to invent, someone sending many different addresses could fill them. A corrupt row makes its whole value unreadable, so it is neither served nor overwritten.
  - **No added KV writes or reads, and no new binding.** The row is part of the counter write that each check already makes, and `/stats` already reads those values. They grow to at most about 60 KB each.
- **Unique wallets.** The set holds the first 16 hex characters of a SHA-256 of the lowercased `from`, in 16 shards of at most 4000. A full shard sets `uniqueAgentsCapped`, and the number is then a floor. The website's example sender is not counted. `from` is whatever the caller sent, so this counts submitted addresses and does not prove who sent them.
- **Agents.** `agents.clients` lists MCP and API clients as `{ name, count, connections, lastSeen }`. `count` is answered tool calls and checks. `connections` is MCP `initialize` requests and is not part of `count`. `lastSeen` is rounded down to the hour. `uniqueWallets` is `usage.uniqueAgents` again, a floor when `uniqueWalletsCapped` is true, and null when the counters could not be read. These are not Agent ID holders. `verified` is a separate, on-chain list, and the two are never added up.
- **Client names.** A client can send an optional `X-Custos-Client: my-agent` header on `POST /check` and `POST /mcp`. Without it, `initialize` uses `clientInfo.name`. The hosted MCP server is stateless, so a `tools/call` without the header cannot be tied to an earlier `initialize` and is counted under `mcp`. A `/check` without it is counted under `api`. Checks from the Custos website are not counted as an agent. Names are self-reported and prove nothing. They are lowercased, the version is dropped, and anything that is not 1 to 40 characters of `a-z 0-9 . _ -` (starting with a letter or digit) becomes `other`. So do common shapes of addresses, IPs, UUIDs, and API keys or tokens, and any run of 16 or more characters that mixes letters and digits. That filter is best effort and cannot recognize every secret. Names are public in `/stats`, so never put a secret or personal data in one. At most 50 names are kept. Later ones are counted under `other`, and `clientsCapped` is then true.
- **Client counts are a floor.** They wait in memory and are written to `stats:clients` at most about every 20 minutes. An evicted isolate, a failed write, or two overlapping flushes lose some. A corrupt entry is not overwritten. Delete the key to start again.
- **Privacy.** In these stats, no IP, User-Agent, calldata, target, value, or address is stored. Per-wallet check counts are stored under a hash of `from`, and only those of activated wallets are served. Verdict tracking stores the wallet and target of a flagged check by an activated wallet. An address is public and can be guessed, so the hash is not anonymity.
- **Races.** KV has no atomic increment and allows one write per second per key. Counters are spread over 16 random shards, but simultaneous writes, or a write from a location with a value up to about 60 seconds old, can lose a count. Totals can be low. A wallet that was lost is added by its next check. An exact count would need a Durable Object.

**Deploy order: deploy the website BEFORE the API.** This version of `/stats` no longer has `verified.goal`. The previous website requires it, and its `/dashboard` shows an error without it. The new website works with both API versions: with the previous API it ignores `goal` and shows the agent list as unavailable. To roll back, go in the opposite order: the API first, then the website.

It uses the existing `CACHE` namespace with the `stats:` prefix. `STATS_LIMIT` is in `wrangler.jsonc` and needs no separate setup.

**KV writes per day.** The Workers Free plan allows 1000 a day for the whole account, and `/check` caching uses the same allowance.

- Each check adds one write for its counter, which also carries the per-wallet count, plus one for a new sender address. These are on top of the check's own cache writes.
- Each cron run writes the tick, 288 a day. It writes the state and the body only when they changed, or every 15 minutes or so to keep `updatedAt` and the cursor current. The RPC chain id adds about one an hour.
- Without the client list, that is about 500 writes a day when nothing changes, about 700 during a backfill, when the state changes on every run, and at most about 890 when every run changes both, because new checks change the body. It does not depend on `/stats` traffic, and it is not zero without any.
- The client list adds at most 72 a day: 86400 seconds / 1200 (`FLUSH_MIN_INTERVAL` in `api/src/clients.ts`). An isolate waits that long plus up to 5 random minutes, and it also skips the write when `flushedAt` in the stored value is younger than the interval. No request adds its own write, and nothing is written when nothing is pending. KV has no compare-and-set, so two isolates can rarely flush at the same moment. The limit aimed for is 96, and the 24 spare writes are for that.
- Verdict tracking adds at most about 200 a day, plus the overshoot described in Verdict tracking.
- The wallet audit trail adds at most about 160 a day (4 shards × 40), plus the same kind of overshoot. See Wallet audit trail.
- Agent reputation adds 0: it caches in isolate memory and the Workers Cache only. See Agent reputation.
- `agents` is read when the body is served and is not part of the stored body, so a new client count never makes the cron or `/stats` write.
- Reading a fresh body writes nothing. The fallback adds one lease write per on-demand refresh, plus the state and the body when they changed, and only while the body is missing or stale.
- Before the cron, requests drove every refresh: the same 500 to 890 with the dashboard open all day, up to about 2200 during a backfill, and more with traffic from several locations. Those numbers apply again if the cron is not attached.

The cron and the client list fit the Free limit at about 570 writes a day when nothing else changes, or about 770 with verdict tracking at its cap. When checks change the body on every run, that is about 760, or about 960 with verdict tracking, before `/check` writes anything. When a backfill also changes the state on every run, it is about 960 without verdict tracking and about 1160 with it, which is over the limit before `/check` writes anything. None of these totals include `/check`'s own writes: about 8 per uncached check of a new target, plus up to 257 per ScamSniffer list refresh, or up to about 1028 a day. With regular check traffic the existing usage can already exceed 1000 a day without verdict tracking, so Workers Paid is required for the contest. Seeding the cursor avoids the backfill writes. After the limit is reached, KV writes fail until the daily reset: `/stats` keeps answering as described above, but check counts are lost and the scan does not advance.

`wrangler deploy` attaches the cron from `wrangler.jsonc`. Uploading the script through the Cloudflare API does not read that file, so set the schedule separately with `PUT /accounts/{account_id}/workers/scripts/custos-check/schedules` and the body `[{"cron":"*/5 * * * *"}]`. To run it locally, start `npx wrangler dev --test-scheduled` and request `http://localhost:8787/__scheduled?cron=*/5+*+*+*+*`.

### Prepaid checks and plans

**Billing is on.** `api/wrangler.jsonc` sets `BILLING_ENABLED` to `"true"`, so the deployed API has accounts, payments and metering. It also sets `BILLING_ALLOW_KEYLESS` to `"false"`: every check needs an API key, and one without a key gets a `401` `api_key_required` and is unchecked.

`BILLING_ENABLED` decides all of it. In a deployment where `BILLING_ENABLED` is unset, the API is free, keyless and unmetered, an `Authorization` header is ignored, and the routes and tools in this section do not exist. This holds for callers with a key too: nobody is metered while the flag is off.

With the flag on, each account gets 25 free checks per UTC calendar month. After those, a check costs $0.005 from a prepaid balance. An account can also pay for a plan: a 30-day pass with its own checks. Free checks that are not used do not carry over. Prepaid checks never expire. An account is identified by its API key only, never by IP address.

| Route | API key | Purpose |
| --- | --- | --- |
| `POST /v1/accounts` | No | Creates an account. Returns `accountId` and `apiKey`. The key is shown once; Custos stores only its SHA-256 hash. |
| `GET /v1/account` (also `GET /v1/balance`) | Yes | `plan` (`id`, `checksRemaining`, `expiresAt`, or `null`), `planChecksRemaining`, `maxActiveKeys`, `freeMonthlyRemaining`, `freeMonthlyLimit`, `freeResetsAt`, `prepaidChecks`, `prepaidUsd`, `totalChecksRemaining`, `lastCheckAt`, `lastReminderAt`, `openDeposit` while a payment is still being confirmed, and `balanceReminder` when it is due. The primary key also gets `apiKeys`. |
| `POST /v1/deposit` | Primary | Adds prepaid checks with an [x402](https://www.x402.org) payment. |
| `GET /v1/plans` | No | The plans with price, checks, key cap and rate limit, the wallet, and the rules. |
| `POST /v1/subscribe` | Primary | Pays for a plan with an x402 payment. Body: `{"plan":"starter"}`, `"team"` or `"company"`. |
| `POST /v1/deposit/transfer`, `POST /v1/subscribe/transfer` | Primary | The same two with a normal USDC transfer, for wallets whose x402 signature USDC may refuse. See **Direct transfers** below. |
| `GET /v1/account/keys` | Primary | The API keys of the account: `id`, `name`, `primary`, `status` (`active` or `paused`), `createdAt`. Never a key. |
| `POST /v1/account/keys` | Primary | Adds an API key. Optional body: `{"name":"agent 1"}`. The key is shown once. |
| `DELETE /v1/account/keys/:id` | Primary | Revokes an extra key for good. |
| `POST /v1/account/keys/:id/rotate` | Primary | Gives a key a new secret. `:id` is `primary` or the id of an extra key. The new key is shown once, and the old one stops working at once. For the primary key of an account with an email address it needs a code. See [Account security](#account-security). |
| `DELETE /v1/account/connections` | Primary | Ends the access of every app connected with OAuth. Returns `{ disconnected }`. |

The sign in and OAuth routes are in [Sign in with email and OAuth](#sign-in-with-email-and-oauth). A sign in with email works wherever this table asks for a key.

Send the key as `Authorization: Bearer custos_...`. It is not a wallet key. Custos never asks for a private key or seed phrase.

```bash
curl -s -X POST http://localhost:8787/v1/accounts
curl -s http://localhost:8787/v1/account -H "authorization: Bearer $CUSTOS_API_KEY"
curl -s -X POST http://localhost:8787/v1/deposit -H "authorization: Bearer $CUSTOS_API_KEY" \
  -H 'content-type: application/json' -d '{"amountUsd":"5"}'
curl -s http://localhost:8787/v1/plans
curl -s -X POST http://localhost:8787/v1/subscribe -H "authorization: Bearer $CUSTOS_API_KEY" \
  -H 'content-type: application/json' -d '{"plan":"team"}'
curl -s -X POST http://localhost:8787/v1/account/keys -H "authorization: Bearer $CUSTOS_API_KEY" \
  -H 'content-type: application/json' -d '{"name":"agent 1"}'
```

**What counts as a check.** `POST /check` and `POST /check-signature`, and the hosted tools `custos_check` and `custos_check_signature`. Each costs one check on every supported chain, from the same balance: plan checks first, then free checks, then prepaid ones. Every other route and tool is free. Those that existed before billing need no key, and neither do `POST /v1/accounts`, `GET /v1/plans` and the hosted tools `custos_deposit`, `custos_plans` and `custos_subscribe`. With an extra API key, `custos_deposit` and `custos_subscribe` answer with the same refusal as the routes they describe. The other billing routes and tools need a key of the account but do not cost a check. A request that returns no verdict (a bad body, an error, a rate limit) is not charged. An answer from the cache is charged like any other.

**What a check adds.** A metered answer has one more field, `billing`: `source` (`plan`, `free`, `prepaid`, or `unmetered`), `planChecksRemaining` while a plan is active, `freeMonthlyRemaining`, `prepaidChecks`, `totalChecksRemaining`, and `balanceReminder` when it is due. A check of an internal account has `source` `unmetered` and `internal`, without the counts. The verdict, reasons and every other field are the same with billing on or off.

**Refusals.** All of them mean the request is unchecked: do not sign it.

| Status | `code` | Meaning |
| --- | --- | --- |
| 401 | `api_key_required` | No API key. Only a deployment with `BILLING_ALLOW_KEYLESS` on runs the check for free instead. |
| 401 | `invalid_api_key` | The `Authorization` header is not a valid Custos API key. |
| 401 | `invalid_token` | An OAuth access token that has expired or was revoked. The client refreshes it or connects again. |
| 403 | `api_key_paused` | An extra API key that no active plan covers. The primary key still works. |
| 402 | `checks_exhausted` | No plan, free or prepaid checks left. The body has `freeResetsAt`, where to deposit, and `plansUrl`. When the account has or had a plan, it also has `planChecksRemaining` (`0`), and the text names the plans too. It is not an x402 answer: a check is never paid for by itself, and a payment header on a check is ignored. While the account has an open deposit, the body has `openDeposit` instead, and nothing in the answer says to deposit or to pay for a plan. |

If the billing database fails, or does not answer within 2 seconds, a request with a well-formed key is still checked, is not charged, and has `billing.source` `unmetered`. A billing outage must not take the safety check down.

**Website.** `/billing` does all of this in a browser: it creates or loads an account, pays with a browser wallet on Base, and manages API keys. The API lets the site's origins send `Authorization`, `PAYMENT-SIGNATURE` and `X-PAYMENT`, and read `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE` and `X-PAYMENT-RESPONSE`, on every route except `/mcp`.

**Depositing.** The minimum is $1, which buys 200 checks. It takes the primary API key. `POST /v1/deposit` without a payment answers `402` with the x402 terms: version 1 in the body (paid with `X-PAYMENT`) and version 2 in the `PAYMENT-REQUIRED` header (paid with `PAYMENT-SIGNATURE`). The scheme is `exact`, in USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) on Base mainnet. Deposits and plan payments go to this wallet only:

```
0x46812349266F3D638871080CdF10e8502DC57d03
```

The address is a constant in the code, so no setting can redirect a payment. A plain transfer to it is not credited by itself: a payment must go through its endpoint, or be claimed as a direct transfer (below), which is how Custos knows the account.

- Recipient, network, asset, amount and dates are compared first. Then the facilitator verifies the signature, the payment is reserved in D1, the facilitator settles it, and the account is credited. Any error, timeout or mismatch means no credit.
- One payment (payer and EIP-3009 nonce) is credited at most once, to one account, also when it is sent many times at once. Sending a credited payment again returns `already_credited`.
- `502` `settlement_unresolved` means the facilitator gave no clear answer, so the USDC may have moved. Send the same request with the same payment header again. Do not sign a new payment. Only a short list of known refusals (`REFUSED` in `api/src/billing/x402.ts`) counts as a clear no, so compare it with the error codes of the facilitator you choose.
- While an account has a payment that was sent and is not credited yet (`settling` or `unresolved`), Custos hands out no new payment terms, whether that payment is a deposit or for a plan. `POST /v1/deposit` and `POST /v1/subscribe` without a payment answer `409` `deposit_unconfirmed` with `openDeposit` (the oldest one) instead of a `402`, because x402 clients answer a `402` by signing. The balance routes and `custos_balance` show the same `openDeposit`, and `custos_deposit` and `custos_subscribe` return its text as an error (the hosted tools when the request has the API key). A deposit that is already signed is still processed. A plan payment that is already signed is not sent to be settled while another payment is open.
- `503` `billing_unavailable` or `deposits_unavailable` on a request that carries a payment means the state of that payment is unknown. Do not sign a new payment. Send the same request again later.
- The facilitator gets the signed fields that Custos checked and Custos' own terms for the rest. Anything else in the payment header is left out.
- Balances are integer micro-USD. A part below $0.005 stays on the balance and counts with the next deposit.

**Plans.** A plan is paid once, for 30 days. It does not renew by itself, and there is no unlimited plan.

| Plan | Price | Checks | API keys that work at once | Rate limit for checks |
| --- | --- | --- | --- | --- |
| `starter` | $29 | 6,000 | 1 | The standard one: 60 a minute per IP address |
| `team` | $109 | 23,000 | 10 | 300 a minute per account, on top of the standard one |
| `company` | $229 | 47,000 | 50 | 1,000 a minute per account, on top of the standard one |

`POST /v1/subscribe` works like `POST /v1/deposit`: the same x402 terms, wallet, asset, network and checks of the payment, the same replay protection, and the same answers when something is unclear. The differences:

- The payment must be exactly the price: `29000000`, `109000000` or `229000000` USDC atomic units. Less or more is refused before anything is sent to the facilitator, with the right terms.
- Success is `activated`, or `already_activated` when the payment is sent again. `openDeposit` and `depositId` name plan payments too, and `openDeposit.plan` says which plan.
- A payment is used once, for a deposit or for a plan. Both are rows in the same table with the same primary key, so sending a used deposit payment to `/v1/subscribe`, or the reverse, is a `409` `payment_already_used`.

The rules:

- **Order.** While a plan is active, a check takes a plan check. When those are used up it takes a free one, then a prepaid one, without a pause. A plan never touches the prepaid balance.
- **End.** A plan ends 30 days after its payment was credited. Plan checks that are left are gone then. Free and prepaid checks go on as without a plan.
- **Renewal.** Paying for the same plan while it is active adds 30 days to its end, and the plan's checks to the ones that are left. So a payment never costs checks or days that were already paid for. Paying after the end starts a new 30 days with a full set of checks and nothing from before.
- **A larger plan** starts at once, for 30 days from the payment. The checks that are left are kept and the new ones are added. This is possible while the current plan has at most 30 days left, because the 30 new days would otherwise end sooner than the days already paid for. Else the answer is `409` `plan_change_not_allowed` with `availableFrom`, and no payment terms.
- **A smaller plan** can start when the current one has ended. Until then the answer is the same `409`.
- **Two payments at once.** A plan payment is reserved only while the account has no other open payment and its plan allows the change, in one D1 statement. The other payment is not settled.

**Direct transfers.** When there is code at the address of the payer, USDC on Base asks that code about the signature. So x402 can fail with `invalid_exact_evm_payload_signature` for a wallet with an EIP-7702 delegation, as Phantom sets up, and for a contract wallet. `POST /v1/deposit/transfer` and `POST /v1/subscribe/transfer` take a normal ERC-20 `transfer` instead, which the buyer sends from their own wallet. `/billing` uses them for every wallet that has code at its address. Some of those could sign too, because their code accepts the signature, as the smart accounts of MetaMask do, but the page does not tell them apart. Agents and plain wallets keep using x402, which has not changed.

The body has `amountUsd` or `plan`, and a proof that the wallet belongs to the account: `from`, `nonce`, `issuedAt` and `signature`. The wallet signs the Sign-In with Ethereum message that `proofMessage` in `api/src/billing/proof.ts` builds (`personal_sign`, or ERC-1271 for a contract wallet). Everybody can see a transfer on the chain, and this message names the account, so nobody can claim the transfer of somebody else.

1. Without `txHash`, the request checks the proof, the order and the connection to Base. It answers `ready` with `payTo`, `asset`, `network` and `amountAtomic`, and writes nothing. Do this first, because a transfer cannot be taken back.
2. Send the transfer, then the same request with its `txHash`. The answer is `202` `pending` until the transfer has 100 confirmations, about 20 seconds with the 200 ms blocks of Base, and then `credited` or `activated` with the same credit as x402.

A transfer counts when all of this is true:

- `eth_chainId` of the RPC (`RPC_URL_8453`) is 8453, the receipt has status 1, and its block has 100 confirmations and is still part of the chain.
- The USDC contract itself emitted a `Transfer` from `from` to the wallet above of exactly the amount or the price. Events of other contracts are ignored, and two transfers are not added up. One that a contract made with `transferFrom` counts too.
- The transaction is not the settlement of an x402 payment (`AuthorizationUsed`), which its own request credits, and it is at most 7 days old.
- Its hash was not used before. `tx_hash` is unique, and the transfer is written and credited in one D1 transaction, so copies that race credit it once. The same request again gets `already_credited` or `already_activated`. Another account, amount or plan gets `409` `payment_already_used`.

| Status | `code` | Meaning |
| --- | --- | --- |
| 202 | `transfer_pending`, `transfer_not_found` | Not confirmed often enough, or not known to Base yet. Send the same request again in about 10 seconds. |
| 403 | `wallet_proof_invalid`, `wallet_proof_expired` | The proof is not by the wallet in `from`, or `issuedAt` is more than 2 days away. Sign a new one. |
| 409 | `plan_change_not_allowed`, `transfer_waiting` | The plan cannot start now, or an earlier plan payment is not finished. |
| 422 | `transfer_mismatch`, `transfer_failed`, `transfer_too_old`, `signed_payment` | The transaction does not pay for this order. The text says why. |
| 502, 503 | `base_unavailable`, `billing_unavailable` | Base or D1 did not answer. Send the same request again later, and no second transfer. |

A refused transfer is not on record, so it can still be claimed for the order that it fits. What nobody can claim needs support: see **Unmatched transfers** below.

A claim is final. A transfer of $109 can be a payment for `team` or a deposit, and only its owner knows which. Claimed as a deposit it gives prepaid checks and no plan, and its hash is used up. Only an operator can still correct that, while the balance is there (step 6 of **Unmatched transfers**). So nothing may lead the buyer of a plan to a deposit:

- When a transfer of exactly the price of a plan is refused, the answer names that plan first, and a deposit only for those who want no plan.
- On `/billing`, the form for a transfer that was sent before starts without a choice. The page fills in what it paid for only when the page itself sent it. It asks once more before it claims the price of a plan as prepaid checks.

When Base does not know a transfer, for example because it was cancelled in the wallet, `/billing` can forget it without a reload. It asks Base once more first, and keeps waiting when Base has it or cannot be read. The link stays in the form, because the transfer can still arrive, and the page asks before the next payment.

**API keys.** The key from `POST /v1/accounts` is the primary key. It always works, it can be rotated but not revoked, and only it can deposit, pay for plans and list, add, rotate or revoke keys. With an extra key those routes answer `403` `primary_key_required`, and a payment on the request is neither verified nor settled. So a leaked extra key cannot make, rotate or revoke keys, and cannot leave a payment open that would close the account for new ones. Extra keys can run checks and read the balance. All keys share the plan, the free checks and the prepaid balance of the account. Custos stores only the SHA-256 hash of a key.

- The cap counts the primary key and every extra key that is not revoked. At the cap, `POST /v1/account/keys` answers `409` `key_limit_reached`. Without a plan, and on `starter`, the cap is 1.
- When a plan ends, or a smaller one follows, the oldest extra keys keep working up to the cap and the rest are paused: `403` `api_key_paused`. Nothing is deleted. A paused key works again when a plan covers it, or when older keys are revoked.
- A revoked key gets the same `401` `invalid_api_key` as an unknown one, for good. So does the old secret of a rotated key.

**Rate limits for checks.** The standard limit per IP address (`CHECK_LIMIT`, 60 a minute, or `MCP_LIMIT`, 600 a minute, for the hosted tools) is asked first. When it says no, a request with a key of an account on `team` or `company` still passes while `TEAM_LIMIT` or `COMPANY_LIMIT` has room for that account. All keys of the account share that room. `COMPANY_LIMIT` also limits, per IP address, how often a plan is looked up this way. If D1 does not answer, the standard limit stands.

**Internal accounts.** The owner of Custos can mark an account as internal, for example for another product of the same owner that calls `POST /check` from its server. Its checks take nothing from its plan, free or prepaid checks, and it never gets a `402`, whatever its balance. Everything else about a check stays the same: the verdict, the statistics, and `lastCheckAt`.

- **How to set it.** By hand in D1 only, in `api/`, with `npx wrangler d1 execute custos-billing --remote --command "<SQL>"`. No route, tool, sign in or page can set or change it, and a new account is never internal. It stays with the account when a key is rotated, an email address changes, or the account is recovered. Set it to `0` to end it: the account then goes on with the balance it had.

  ```sql
  UPDATE accounts SET internal = 1 WHERE id = '<account_id>' RETURNING id, internal;
  ```

- **Rate limit.** `INTERNAL_LIMIT` (namespace `1010`, 3,000 per 60 seconds) counts every check of the account by its account id, for all of its keys together. Many users can be behind the one address of its server, so the account can use all of that from a single address. Over the ceiling the answer is `429`. The ceiling protects the shared providers, because an internal account has no balance that runs out. Without the binding, `COMPANY_LIMIT` counts the account instead. If D1 does not answer, only the standard limit per IP address is left.
- **When an IP address limit can still refuse it.** Each Worker instance remembers, in memory only, the keys it has seen on an internal account, and those keys have account lookups of their own over the standard limit. To an instance that has not seen the key yet it looks like any other key. That instance answers `429` while both the standard limit and the lookups of `COMPANY_LIMIT` for that address are used up, for example because another caller floods from the same address. This passes when the minute is over, or when that instance has read the account once. Traffic of other accounts and made up keys gets no extra lookups in D1 from any of this.
- **What it sees.** `GET /v1/account`, `GET /v1/balance` and `custos_balance` have `internal: true`, and the counts of checks left stay what they are but do not limit it. A check has `billing: { source: "unmetered", internal: true }`. Other accounts have no `internal` field.
- **Its keys.** Checks with any working API key or connected app of an internal account are not charged. The flag does not change how many keys work: extra keys still need an active plan that covers them, and get `403` `api_key_paused` without one. So an internal account without a plan uses its primary key. Keep the key on the server, and rotate it after a leak.

**Balance reminder.** An account that has prepaid checks and has made no check for more than 30 days gets a `balanceReminder` in its next balance or check answer, at most once per 30 days. Custos sends no email about it, also not to an address that is used to sign in. The Cron Trigger logs the number of due accounts once a day and changes nothing. `runReminders` in `api/src/billing/reminders.ts` takes a hook for a delivery channel, and none is built in.

It is about prepaid checks only. A check that a plan paid for counts as a check.

**Storage.** Accounts, balances, plans, payments and API key hashes are in D1 (`BILLING_DB`). KV is eventually consistent, so two checks could spend the same credit. In D1 each charge is one conditional `UPDATE`, and a payment is a primary key.

**How it is set up.** Billing is enabled in `api/wrangler.jsonc`: `d1_databases` binds `BILLING_DB` to the database `custos-billing`, and `vars` sets `X402_FACILITATOR_URL` (the Coinbase CDP facilitator), `BILLING_ALLOW_KEYLESS` and `BILLING_ENABLED`. The database exists with the first two migrations applied, and the secrets `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` are set on the Worker. So every `npx wrangler deploy` with this file deploys the API with billing on. For a new file in `api/migrations`, do step 3 before the deploy.

To set it up again, for example in another Cloudflare account:

1. `cd api && npx wrangler d1 create custos-billing`. Answer no if it offers to edit the config.
2. In `api/wrangler.jsonc`, put the printed id in `database_id` under `d1_databases`. Wrangler does not deploy a binding whose database does not exist.
3. `npx wrangler d1 migrations apply custos-billing --remote`. This runs every file in `api/migrations` that the database does not have yet. `0002_subscriptions.sql` only adds columns and a table, so it also fits a database with accounts in it, and `0003_oauth_and_email_auth.sql` only adds tables. `0004_direct_transfers.sql` only adds the columns `method` and `payer` to `deposits`. Without it x402 works, and the two transfer routes answer `503` before anybody is asked to pay. `0005_account_security.sql` only adds the columns `access_epoch` to `accounts` and `scope` to `email_otp_codes`. Without it sign ins, app approvals and new keys answer `503`. `0006_internal_accounts.sql` only adds the column `internal` to `accounts`, and makes no account internal. Always apply a new file before deploying a Worker that needs it.
4. Set the facilitator credentials, as described next.
5. Read the procedure for unresolved deposits below. Then check `X402_FACILITATOR_URL`, `BILLING_ALLOW_KEYLESS` and `BILLING_ENABLED` in `vars` and run `npx wrangler deploy`. A variable set only in the dashboard is lost on the next deploy.

**Facilitator credentials.** What the facilitator at `X402_FACILITATOR_URL` needs decides which secrets to set. Set them before a deploy with `BILLING_ENABLED` on. The deployed Worker uses Coinbase CDP.

- **Coinbase CDP.** Set `X402_FACILITATOR_URL` to `https://api.cdp.coinbase.com/platform/v2/x402`. In the Coinbase Developer Platform portal, create a Secret API Key. Ed25519 is recommended, and ECDSA (P-256) works too. Then run both commands in `api/`:

  ```bash
  npx wrangler secret put CDP_API_KEY_ID
  npx wrangler secret put CDP_API_KEY_SECRET
  ```

  The id is a UUID or `organizations/<uuid>/apiKeys/<uuid>`. The secret is the base64 text of an Ed25519 key, or the whole PEM of an ECDSA key (line breaks stored as `\n` are fine). Custos signs a new JWT for every verify and settle request. It is valid for 2 minutes and only for that method, host and path. The key itself never leaves the Worker.
- **A facilitator with a static token.** Run `npx wrangler secret put X402_FACILITATOR_TOKEN`.
- **A facilitator without credentials.** Set none of the three.

`CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` must be set together, and they take precedence over `X402_FACILITATOR_TOKEN`. If only one of them is set, or the key is invalid, deposits and plans are closed: `POST /v1/deposit` and `POST /v1/subscribe` answer `503` `deposits_unavailable` and ask for no payment, nothing is sent to the facilitator, and the Worker logs `cdp_key_unusable`. Custos does not fall back to the static token or to a request without credentials. Custos cannot tell whether Coinbase still accepts a well formed key: with a revoked one, payments fail to verify with `502` `facilitator_unavailable`.

One api test pins this config: "leaves wrangler.jsonc deployable" in `api/test/billing.test.ts`. It expects the exact D1 binding with its `database_id`, the exact list of names in `vars`, and the values of the three billing variables. So it fails when one of them changes, or when a secret is put in `vars`. When the change is intended, update that test in the same change.

`BILLING_ALLOW_KEYLESS` is `"false"`, so every caller of the two check routes and the two hosted check tools needs an API key. These callers do not send one, so each of their checks is refused with a `401`:

- The transaction check on the website's `/scanner` page. It shows the text of the refusal. The token scan, `/policies`, `/revoke`, `/dashboard`, `/stats` and the wallet pages use free routes and are not affected.
- The Claude Code hook. It counts a refusal as a check it could not make, so by default it lets the command through with a warning on stderr. With `CUSTOS_FAIL_CLOSED=1` it stops the command.
- The plugins and the guard scripts in `plugins/`. They report the action as unchecked. Their token scans still work.
- Hosted MCP clients that can neither sign in with OAuth nor send an `Authorization` header. `custos_check` and `custos_check_signature` return an error there, and the other tools that need no key still work.

The skill helper and the npm package send a key when `CUSTOS_API_KEY` is set. To answer checks without a key again, set the variable to `"true"` and deploy. To turn billing off, remove `BILLING_ENABLED` and deploy: balances stay in D1.

**Do not roll back to the Worker of PR #55 once a plan payment exists**, in any status. That Worker has deposits but no plans, and does not read `deposits.plan`:

- An unresolved plan payment that its owner sends again to `POST /v1/deposit` would be credited as a prepaid deposit. The owner gets prepaid checks and no plan, and `credited_micros` no longer matches the credited deposits in the operator queries below, which leave plan payments out.
- Plans that are paid for would stop working while their 30 days go on, and every extra API key would get a `401`.

When something is wrong, remove `BILLING_ENABLED` and deploy this version again, or deploy a fix. Checks are then free and need no key. Plans, balances and open payments stay in D1, but the days of a plan go on.

**Unresolved deposits (operator procedure).** This is for plan payments too: they are rows of the same table, with `plan` set. Only the credit is different, in step 8. A payment is `unresolved` when the facilitator gave no clear answer, or when the USDC moved and the credit could not be written. Its owner gets no new payment terms until it is credited or closed, so look for them every day and when a user sends a `depositId`. First ask the owner to send the same payment again, because that can settle it without you. Do the rest by hand, one deposit at a time. Run the SQL in `api/` with `npx wrangler d1 execute custos-billing --remote --command "<SQL>"`. Do not use `--file`, which makes the database unavailable while it runs.

1. Find them. This query uses the index `deposits_open`, which only works while the condition `status <> 'credited'` is written out. A `failed` deposit is closed and is not listed. Times are UTC.

   ```sql
   SELECT payment_id, account_id, amount_micros, plan, status, datetime(created_at / 1000, 'unixepoch') AS created, datetime(updated_at / 1000, 'unixepoch') AS updated
   FROM deposits
   WHERE status <> 'credited' AND status IN ('settling', 'unresolved')
   ORDER BY updated_at LIMIT 100;
   ```

   A `payment_id` that starts with `base:tx:` is a direct transfer that was put on record by hand and is not credited yet. The steps here do not fit it: go to step 5 of **Unmatched transfers** below.

   A row that has been `settling` for more than 10 minutes was left behind by a request that died. Make it `unresolved` first. No row in the answer means that it has changed in the meantime: start again.

   ```sql
   UPDATE deposits SET status = 'unresolved', updated_at = unixepoch() * 1000
   WHERE payment_id = '<payment_id>' AND status = 'settling' AND updated_at < (unixepoch() - 600) * 1000
   RETURNING payment_id, status;
   ```

2. Ask Base whether the payment was used. `payment_id` is `base:<payer>:<nonce>`. USDC records each nonce, so this answers for this one payment and not for another one of the same size. `cast` is part of [Foundry](https://getfoundry.sh). Use a Base RPC that also serves log queries, because step 3 needs them.

   ```bash
   RPC=<Base RPC URL>
   USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
   cast chain-id --rpc-url "$RPC"
   BLOCK=$(cast block finalized --field number --rpc-url "$RPC")
   echo "$BLOCK"
   cast block "$BLOCK" --field timestamp --rpc-url "$RPC"
   cast call $USDC 'authorizationState(address,bytes32)(bool)' <payer> <nonce> --block "$BLOCK" --rpc-url "$RPC"
   ```

   The first command must print `8453`, and `$BLOCK` must be a number. Compare the timestamp that the next one prints with `validBefore` of the payment. Both are in seconds. Custos does not store `validBefore`, so ask the owner for the payment header: it is base64 JSON, and the value is `payload.authorization.validBefore`.

   | `authorizationState` | Timestamp of `$BLOCK` | Meaning |
   | --- | --- | --- |
   | `true` | Any | The nonce is used, and that is final. Go to step 3. |
   | `false` | Later than `validBefore` | No money moved with this payment, and none can move any more. Go to step 5. |
   | `false` | Not later than `validBefore` | Nothing is decided. Wait, then run all of step 2 again. |
   | An error | Any | Nothing is decided. Run all of step 2 again, with another RPC if it stays. |

   Do not use your own clock for this. An RPC node can be behind: on Base mainnet, one had a finalized block that was an hour old, and answered `false` for a nonce that was already used. Its `false` only means "not used up to that block". USDC accepts a payment only in a block whose timestamp is before `validBefore`, so a `false` is the last word only when the block it was read at is later than that. Read the number once and use it for both commands: the finalized block moves on, and one RPC URL can have several nodes behind it, each at another height. A node that does not have that block gives an error, not an old answer.

3. When it says `true`, find the transaction. The Worker log line `credit_failed` has it as `tx`, and the facilitator may list it. Otherwise search from the time the deposit was created (`created_at / 1000`). A later retry may have sent it, so go on in steps of 5000 up to `updated_at` when nothing is found. Use `--to-block latest` when the range would pass the newest block.

   ```bash
   FROM=$(cast find-block <created_at in seconds> --rpc-url "$RPC")
   cast logs --from-block $FROM --to-block $((FROM + 5000)) --address $USDC --rpc-url "$RPC" \
     'AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)' <payer> <nonce>
   cast receipt <tx> --rpc-url "$RPC"
   ```

   The search needs an RPC that serves `eth_getLogs` for Base, for example one from your own account at an RPC provider. The public `https://mainnet.base.org` refused it with `429` even for a range of two, while its other calls worked. When the search is refused:

   - Nothing is decided by that. Step 2 said that the nonce is used, so do not close the deposit because the search failed.
   - After a `429`, wait a minute. When the range is too large, use steps of 500 or less. If it is still refused, set `RPC` to another provider and go on here. `$BLOCK` from step 2 stays valid, because it is final.
   - Without any log search, open the payer on a Base explorer such as [BaseScan](https://basescan.org) and look for USDC transfers to the wallet below since the deposit was created. Take only the transaction hash from there, and prove it with `cast receipt` as below.

   An empty answer is not proof either, because some nodes keep only recent logs: ask another RPC. Until the transaction is found, leave the deposit `unresolved`.

   Credit the deposit only when all of this is true in that one receipt:

   - `status` is 1, and `blockNumber` is not above `$BLOCK` from step 2, so the transaction is final.
   - The USDC contract above emitted `AuthorizationUsed` with exactly this payer and this nonce.
   - The next log is a `Transfer` from the same USDC contract, from the payer, to `0x46812349266F3D638871080CdF10e8502DC57d03`. Compare every character.
   - The value of that `Transfer` is exactly `amount_micros` (one USDC atomic unit is one micro-USD). The receipt shows it in hex: `cast to-dec <data>`.

   A USDC transfer of the right amount without the matching nonce is not proof. It can belong to another deposit, or be a direct transfer, which is a payment of its own.

4. Credit it. When step 1 shows a `plan`, go to step 8 instead: the statements here change nothing for a plan payment. Run both statements together, in one command. The first one marks the deposit as credited, only while it is still `unresolved`. The second one brings the balance up to date: `credited_micros` is the total that was ever added to this account, and only what it lacks compared with the credited deposits is added, to both columns at once. Once the two are equal it adds nothing, so the command credits once, however often it is run. `tx_hash` is unique, so one transaction cannot pay for two deposits.

   ```sql
   UPDATE deposits SET status = 'credited', tx_hash = lower('<tx>'), updated_at = unixepoch() * 1000
   WHERE payment_id = '<payment_id>' AND status = 'unresolved' AND plan IS NULL
   RETURNING account_id, amount_micros;
   UPDATE accounts SET
     prepaid_micros = prepaid_micros - credited_micros + (SELECT SUM(amount_micros) FROM deposits WHERE account_id = accounts.id AND status = 'credited' AND plan IS NULL),
     credited_micros = (SELECT SUM(amount_micros) FROM deposits WHERE account_id = accounts.id AND status = 'credited' AND plan IS NULL),
     remind_after = CASE WHEN last_check_at IS NULL THEN unixepoch() * 1000 + 2592000000 ELSE remind_after END
   WHERE id = (SELECT account_id FROM deposits WHERE payment_id = '<payment_id>' AND status = 'credited' AND plan IS NULL AND tx_hash = lower('<tx>'))
     AND credited_micros < (SELECT SUM(amount_micros) FROM deposits WHERE account_id = accounts.id AND status = 'credited' AND plan IS NULL)
   RETURNING id, prepaid_micros, credited_micros;
   ```

   Each statement returns one row when it changed something. Normally both do. If the command ends in an error, or you do not know whether it ran, run exactly the same command again. After anything other than two rows, go to step 6, which shows whether the credit is complete. An error about `tx_hash` means that the transaction already paid for another deposit: credit nothing, and check step 3 again. Never add to `prepaid_micros` with a statement of your own.

5. Or close it, when no money moved and none can move any more. That is so in one of these two cases:

   - Step 2 says `false` at a finalized block whose timestamp is later than `validBefore`. If the owner cannot give you `validBefore`, there is no proof: wait until the timestamp of `$BLOCK` in step 2 is at least a day after `updated_at`, and ask the facilitator that nothing is pending. Most x402 clients set `validBefore` to a few minutes.
   - Step 2 says `true`, but the nonce was cancelled (`AuthorizationCanceled` instead of `AuthorizationUsed`), or was used for a transfer that is not to the wallet above.

   ```sql
   UPDATE deposits SET status = 'failed', updated_at = unixepoch() * 1000
   WHERE payment_id = '<payment_id>' AND status = 'unresolved'
     AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = deposits.account_id AND plan_payment_id = deposits.payment_id)
   RETURNING payment_id, status;
   ```

   The last condition keeps a plan payment open that was applied to the account but not marked yet: finish it with step 8. The owner can pay again after a payment is closed. If a transfer for a closed deposit shows up later, make it `unresolved` again and go through steps 2 to 4, or 8 for a plan:

   ```sql
   UPDATE deposits SET status = 'unresolved', updated_at = unixepoch() * 1000
   WHERE payment_id = '<payment_id>' AND status = 'failed'
   RETURNING payment_id, status;
   ```

6. Read the result, tell the owner, and note the `payment_id`, the transaction and the reason in your own records. Never delete a row from `deposits`: the row is what stops a second credit for the same payment. `credited_micros` and `credited_deposits` must be equal. If they are not, a credit is half finished: go to step 7.

   ```sql
   SELECT d.payment_id, d.status, d.tx_hash, d.amount_micros, a.id, a.prepaid_micros, a.credited_micros,
     (SELECT COALESCE(SUM(amount_micros), 0) FROM deposits WHERE account_id = a.id AND status = 'credited' AND plan IS NULL) AS credited_deposits
   FROM deposits d JOIN accounts a ON a.id = d.account_id
   WHERE d.payment_id = '<payment_id>';
   ```

7. Repair a half finished credit. The Worker credits in one transaction, so this should only come from a manual credit that was cut off. This query lists every account where the balance and the deposits disagree. It reads both tables completely, so run it when you suspect something, not all the time.

   ```sql
   SELECT a.id, a.prepaid_micros, a.credited_micros, COALESCE(SUM(d.amount_micros), 0) AS credited_deposits
   FROM accounts a LEFT JOIN deposits d ON d.account_id = a.id AND d.status = 'credited' AND d.plan IS NULL
   GROUP BY a.id HAVING a.credited_micros <> COALESCE(SUM(d.amount_micros), 0) LIMIT 100;
   ```

   Then list the deposits of that account:

   ```sql
   SELECT payment_id, status, amount_micros, tx_hash FROM deposits WHERE account_id = '<account_id>' AND plan IS NULL ORDER BY created_at;
   ```

   - `credited_micros` is lower: a deposit is marked `credited`, but the balance did not get the money. Run the command of step 4 again, with the `payment_id` and `tx_hash` of that `credited` row. The first statement changes nothing, and the second one adds exactly what is missing. Checks that the account made in the meantime do not matter, because they do not change `credited_micros`.
   - `credited_micros` is higher: the balance got the money, but the deposit is not marked. The command of step 4 cannot leave this behind, but a statement written by hand can. Do not ask the owner to send the payment again, because the Worker would then add the money a second time. Find the deposit that is still open. If it is `settling`, make it `unresolved` with the statement in step 1. Prove the payment with steps 2 and 3, then run the command of step 4. The first statement marks the deposit, and the second one adds nothing, because the money is already there. If steps 2 and 3 show that no money moved, close the deposit with step 5 and leave the balance as it is. The next manual credit for that account is then smaller by the difference.

   Run step 6 afterwards. The two totals must be equal, unless you closed the deposit.

8. Credit a plan payment. Prove it with steps 2 and 3 first, exactly like a deposit: the same wallet, and a `Transfer` of exactly `amount_micros`. Then run both statements together, in one command. The first one applies the plan with the rules above and writes the payment to `plan_payment_id`. The second one marks the payment as credited, only when the first one has been applied. The 30 days start when you run it. A payment for a smaller plan than the active one is not lost: the larger plan stays, gets the checks, and lasts at least 30 more days.

   ```sql
   UPDATE accounts SET
     plan = CASE WHEN accounts.plan_expires_at > unixepoch() * 1000
         AND CASE accounts.plan WHEN 'company' THEN 3 WHEN 'team' THEN 2 ELSE 1 END > CASE d.plan WHEN 'company' THEN 3 WHEN 'team' THEN 2 ELSE 1 END
       THEN accounts.plan ELSE d.plan END,
     plan_checks = CASE WHEN accounts.plan_expires_at > unixepoch() * 1000 THEN accounts.plan_checks ELSE 0 END + d.plan_quota,
     plan_expires_at = CASE WHEN accounts.plan_expires_at > unixepoch() * 1000 AND accounts.plan = d.plan THEN accounts.plan_expires_at + 2592000000
       ELSE MAX(accounts.plan_expires_at, unixepoch() * 1000 + 2592000000) END,
     plan_payment_id = d.payment_id
   FROM deposits AS d
   WHERE d.payment_id = '<payment_id>' AND d.status = 'unresolved' AND d.plan IS NOT NULL AND accounts.id = d.account_id
     AND NOT EXISTS (SELECT 1 FROM deposits AS o WHERE o.payment_id = accounts.plan_payment_id AND o.status <> 'credited')
     AND NOT EXISTS (SELECT 1 FROM deposits AS t WHERE t.tx_hash = lower('<tx>'))
   RETURNING id, plan, plan_checks, plan_expires_at, plan_payment_id;
   UPDATE deposits SET status = 'credited', tx_hash = lower('<tx>'), updated_at = unixepoch() * 1000
   WHERE payment_id = '<payment_id>' AND status = 'unresolved' AND plan IS NOT NULL
     AND EXISTS (SELECT 1 FROM accounts WHERE id = deposits.account_id AND plan_payment_id = deposits.payment_id)
   RETURNING payment_id, status, plan, plan_quota;
   ```

   Each statement returns one row when it changed something. If the command ends in an error, or you do not know whether it ran, run exactly the same command again: it never applies a payment twice. If neither returns a row, the payment is not `unresolved`, the transaction already paid for another payment, or an earlier plan payment of this account is half finished. Look at the result:

   ```sql
   SELECT d.payment_id, d.status, d.tx_hash, d.plan, d.plan_quota, a.id, a.plan AS account_plan, a.plan_checks,
     datetime(a.plan_expires_at / 1000, 'unixepoch') AS plan_expires, a.plan_payment_id
   FROM deposits d JOIN accounts a ON a.id = d.account_id
   WHERE d.payment_id = '<payment_id>';
   ```

   This lists the plan payments that are applied but not marked. Run the command above again for each of them, with its own `payment_id` and transaction. The owner sending the payment again is safe too, because the Worker uses the same conditions.

   ```sql
   SELECT a.id, d.payment_id, d.status, d.plan FROM accounts a JOIN deposits d ON d.payment_id = a.plan_payment_id WHERE d.status <> 'credited' LIMIT 100;
   ```

   Never change `plan`, `plan_checks` or `plan_expires_at` with a statement of your own. Close and reopen a plan payment with step 5.

**Unmatched transfers (operator procedure).** This is for a normal USDC transfer that reached the wallet above and that its owner cannot claim. The API and `/billing` send these people to hello@custosprotocol.com with the transaction hash. When it can still be claimed, let its owner do that: with the wallet that sent it, for exactly the amount or the plan that it paid for, at most 7 days after it was sent. The rest is done by hand, one transfer at a time, with the same tools as above.

| What happened | What to do |
| --- | --- |
| It is more than 7 days old (`transfer_too_old`), its plan could not start in time (`plan_change_not_allowed`), or it is next to a signed payment (`signed_payment`) | Steps 1 to 5. |
| It came from an exchange, or from a wallet that cannot sign | Steps 1 to 5. Step 3 decides. |
| Another transfer of the same transaction was credited (`payment_already_used`) | Steps 1 to 5, with the log index from step 2. |
| It was credited as prepaid checks, and it paid for a plan | Step 1, then step 6. |
| It is less than $1 | It cannot be credited. The table takes no deposit under $1, so there can be no row that stops a second credit. Do not change that rule for it, and do not add the amount to a balance. |
| It is another token, or on another network | It is not a payment, and it cannot be credited. |

Never credit a transfer that is not on record. The row in `deposits` is what stops a second credit, by you or by its owner, who can claim it on the page at the same time. In the statements below, `<tx>` is the transaction hash. `<id>` is the same hash, except in the case that step 2 describes.

1. Check whether the transaction is on record, as a transfer or as an x402 payment.

   ```sql
   SELECT payment_id, account_id, amount_micros, plan, status, method, payer, tx_hash
   FROM deposits
   WHERE instr(tx_hash, lower('<tx>')) = 1 OR instr(payment_id, 'base:tx:' || lower('<tx>')) = 1;
   ```

   - No row: go on with step 2.
   - A `credited` row with the sender (`payer`) and the amount of this transfer: it was credited already, to `account_id`, for `plan` or, without one, as prepaid checks. Do not credit it again. When that is the wrong product, go to step 6.
   - A `credited` row for something else: the transaction has several transfers. Go on with step 2, and note the log index there.
   - An `unresolved` row: a credit by hand was not finished. Go to step 5.
   - A `failed` row: it was closed and never credited, and it stands in the way of every claim. Take it back with the second statement of step 4, then start again.

2. Read the transaction on Base.

   ```bash
   RPC=<Base RPC URL>
   cast chain-id --rpc-url "$RPC"
   cast block finalized --field number --rpc-url "$RPC"
   cast receipt <tx> --rpc-url "$RPC"
   ```

   The first command must print `8453`. Go on only when all of this is true in the receipt:

   - `status` is 1, and `blockNumber` is not above the number that the second command prints, so the transaction is final.
   - One of its logs is a `Transfer` of the USDC contract `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. Its topics are `0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef`, the sender, and `0x46812349266F3D638871080CdF10e8502DC57d03`. Compare every character.
   - The log before it is not an `AuthorizationUsed` (`0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5`) of the same sender. That is an x402 payment: use the procedure for unresolved deposits.

   Note the sender as `<from>`, the value as `<amount_micros>` (`cast to-dec <data>`), and the `logIndex`. When step 1 shows a row for another transfer of this transaction, `<id>` is the hash, a colon and the `logIndex` exactly as the receipt shows it, such as `0x12ab...:0x183`. In every other case `<id>` is the hash alone, because with the long form its owner could still claim the hash on the page and be credited twice. Step 4 refuses the long form while the hash is free.

3. Make sure whose transfer it is and what it paid for. Everybody can see it on the chain, so an email with the right hash proves nothing. And only its owner knows what it was for: ask, and never decide it from the amount.

   **Its owner has the wallet in `<from>`.** Ask them to sign exactly this text with it, for example with the Verified Signatures tool of BaseScan, and to send you the signature. They do not have to publish it there. The account id is on `/billing`. Never ask for a private key or a seed phrase.

   ```text
   Credit transaction <tx> to Custos account <account_id> as <prepaid checks, the starter plan, the team plan or the company plan>.
   ```

   The first command checks it for a wallet with a key, also for one with an EIP-7702 delegation. The second one is for a contract wallet and must print `0x1626ba7e`.

   ```bash
   cast wallet verify --address <from> "<text>" <signature>
   cast call <from> 'isValidSignature(bytes32,bytes)(bytes4)' "$(cast hash-message "<text>")" <signature> --rpc-url "$RPC"
   ```

   **It came from an exchange.** Then `<from>` belongs to the exchange, nobody else can sign with it, and there is no proof on the chain. Ask for the record of the withdrawal, with the transaction hash, the amount and the time. It can be forged, so the decision is yours. Wait until the transfer is 7 days old, so that somebody with a better claim can write too. Credit nothing when two people ask for the same transfer, or when you are in doubt. Do not send USDC back to `<from>`, because it would not reach the customer.

4. Put it on record. `<product>` is `deposit`, `starter`, `team` or `company`. A plan needs exactly its price, and every other amount can only be a deposit.

   ```sql
   INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at, plan, plan_quota, method, payer)
   SELECT 'base:tx:' || lower('<id>'), a.id, p.price, 'unresolved', unixepoch() * 1000, unixepoch() * 1000, p.plan, p.checks, 'transfer', lower('<from>')
   FROM accounts AS a, (
     SELECT 'deposit' AS product, NULL AS plan, NULL AS checks, <amount_micros> AS price
     UNION ALL SELECT 'starter', 'starter', 6000, 29000000
     UNION ALL SELECT 'team', 'team', 23000, 109000000
     UNION ALL SELECT 'company', 'company', 47000, 229000000
   ) AS p
   WHERE a.id = '<account_id>' AND p.product = '<product>' AND p.price = <amount_micros>
     AND NOT EXISTS (SELECT 1 FROM deposits WHERE tx_hash = lower('<id>'))
     AND (lower('<id>') = lower('<tx>') OR EXISTS (SELECT 1 FROM deposits WHERE tx_hash = lower('<tx>')))
   ON CONFLICT DO NOTHING
   RETURNING payment_id, account_id, amount_micros, plan, plan_quota;
   ```

   It returns one row. No row means that nothing was written: the account does not exist, the amount is not the price of that plan, or the transaction is on record. Go back to step 1 then.

   Nothing is credited yet. From here on the page and the API credit nothing for this transaction, and the account gets no new payment terms until step 5 is done. Compare the row with what its owner signed. When the account or the product is wrong, take it back and start again. This is the only row of `deposits` that may be deleted, and only while nothing was credited for it:

   ```sql
   DELETE FROM deposits
   WHERE payment_id = 'base:tx:' || lower('<id>') AND method = 'transfer' AND status IN ('unresolved', 'failed') AND tx_hash IS NULL
     AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = deposits.account_id AND plan_payment_id = deposits.payment_id)
   RETURNING payment_id, account_id;
   ```

5. Credit it with the command of step 4 for unresolved deposits above, or of step 8 for a plan. There, `<payment_id>` is `base:tx:<id>` in lower case, and `<tx>` is `<id>`. Both commands credit once, however often they are run. They do not ask how old the transfer is, and the plan starts at once. Read the result as described there, tell the owner, and keep the signature with your own records.

6. A transfer that paid for a plan and was claimed as prepaid checks can still be turned into that plan, while the account has at least that much prepaid balance. It has to be exactly the price of the plan. Prove with step 3 that its owner wants this, then run both statements together, in one command. `<payment_id>` is the one from step 1, and `<plan>` is `starter`, `team` or `company`. The first statement takes the amount off the balance. The second one makes the deposit an open payment for the plan, only when the first one has been applied.

   ```sql
   UPDATE accounts SET prepaid_micros = accounts.prepaid_micros - d.amount_micros, credited_micros = accounts.credited_micros - d.amount_micros
   FROM deposits AS d
   WHERE d.payment_id = '<payment_id>' AND d.status = 'credited' AND d.method = 'transfer' AND d.plan IS NULL AND accounts.id = d.account_id
     AND d.amount_micros = CASE '<plan>' WHEN 'starter' THEN 29000000 WHEN 'team' THEN 109000000 WHEN 'company' THEN 229000000 END
     AND accounts.prepaid_micros >= d.amount_micros
     AND accounts.credited_micros = (SELECT SUM(amount_micros) FROM deposits WHERE account_id = accounts.id AND status = 'credited' AND plan IS NULL)
   RETURNING id, prepaid_micros, credited_micros;
   UPDATE deposits SET status = 'unresolved', tx_hash = NULL, updated_at = unixepoch() * 1000, plan = '<plan>',
     plan_quota = CASE '<plan>' WHEN 'starter' THEN 6000 WHEN 'team' THEN 23000 WHEN 'company' THEN 47000 END
   WHERE payment_id = '<payment_id>' AND status = 'credited' AND method = 'transfer' AND plan IS NULL
     AND amount_micros = CASE '<plan>' WHEN 'starter' THEN 29000000 WHEN 'team' THEN 109000000 WHEN 'company' THEN 229000000 END
     AND amount_micros = (SELECT SUM(o.amount_micros) FROM deposits AS o WHERE o.account_id = deposits.account_id AND o.status = 'credited' AND o.plan IS NULL)
       - (SELECT credited_micros FROM accounts WHERE id = deposits.account_id)
   RETURNING payment_id, status, plan, plan_quota;
   ```

   Each statement returns one row. If the command ends in an error, or only the first statement returned a row, run exactly the same command again. If neither returns a row, nothing was changed: the amount is not the price of the plan, or the account has less than that left. Its owner can deposit what is missing first. Then start the plan with step 8 for unresolved deposits, with the same `<payment_id>` and the `tx_hash` from step 1 as `<tx>`. There is no way back from a plan to prepaid checks, because its checks and its days are one with what the account had before.

For local work, the D1 binding and the variables come from `api/wrangler.jsonc`, so `npx wrangler dev` starts with billing on. Run `npx wrangler d1 migrations apply custos-billing --local` first: the local database is separate and starts empty. A value in `api/.dev.vars` overrides the one in `vars`, so `BILLING_ENABLED=false` there turns billing off locally, and `BILLING_ALLOW_KEYLESS=true` answers local checks without an API key. The facilitator is the real one: with CDP keys in `api/.dev.vars`, a local payment moves real USDC on Base.

### Sign in with email and OAuth

Both need billing on. In a deployment with billing off these routes answer `404`, because hosted MCP needs no credential there. All codes and tokens are random, and D1 stores only their SHA-256 hashes (`0003_oauth_and_email_auth.sql`).

| Route | Purpose |
| --- | --- |
| `POST /v1/auth/email/start` | `{"email"}`. Emails a 6 digit code through Resend. It expires in 10 minutes. At most 5 codes per address in 15 minutes and 20 in a day. `503` without `RESEND_API_KEY`. |
| `POST /v1/auth/email/verify` | `{"email","code","existingApiKey"?}`. A code works once and allows 5 tries. Returns `{ sessionToken, expiresAt, email, accountId, account }`. An address without an account gets a new free one. |
| `POST /v1/auth/logout` | Ends the session in the `Authorization` header. |
| `POST /v1/auth/logout/all` | Signs out everywhere. See [Account security](#account-security), also for `/v1/account/code`, `/v1/account/recover` and the `/v1/account/emails` routes. |
| `GET /.well-known/oauth-protected-resource` (also with `/mcp`) | RFC 9728 metadata of `https://api.custosprotocol.com/mcp`. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata. |
| `POST /oauth/register` | RFC 7591 registration of a public client. `redirect_uris` must be `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`, at most 4096 characters together. A client that no user approves is deleted after 7 days. |
| `GET /oauth/client?client_id=` | Name and redirect URIs of a client, for the `/connect` page. |
| `POST /oauth/approve` | Sent by `/connect` when the user approves. Returns `{ redirectUrl }` with a code that lasts 5 minutes. |
| `POST /oauth/token` | `authorization_code` with PKCE `S256`, and `refresh_token`. Both need `client_id`. Form or JSON. |
| `POST /oauth/revoke` | RFC 7009. Ends the whole connection of a token, also of one that was replaced. `200` for an unknown token too. |

| Credential | Lasts | Can do |
| --- | --- | --- |
| Primary API key `custos_...` | Until rotated | Everything. With an email address on the account, what is in [Account security](#account-security) also needs a code. |
| Extra API key `custos_...` | Until rotated or revoked | Checks and the balance. |
| Website session `custos_web_...` | 7 days | Everything on `/v1/account`, `/v1/account/keys`, `/v1/account/emails`, `/v1/account/code`, `/v1/account/recover`, `/v1/account/connections`, `/v1/deposit`, `/v1/subscribe`, their `/transfer` routes, `/v1/auth/logout/all` and `/oauth/approve`. No checks and no hosted MCP. |
| OAuth access token `custos_oat_...` | 1 hour | Checks and the balance, over REST and hosted MCP. |
| OAuth refresh token `custos_ort_...` | 30 days, replaced on each use | A new access token. |

- **Linking.** With `existingApiKey`, the address is linked to the account of that key. `409` `email_already_linked` when it belongs to another account. Only the primary key can link, and only the owner (primary key or session) can approve an app. Otherwise a leaked extra key could make itself an owner, or leave a connection behind that outlives it.
- **The key of an account made with email** is not returned, because the answer has no field for it. Its owner uses the session, connects apps with OAuth, adds extra keys on a plan that allows them, or rotates the primary key, which shows a new one.
- **Reuse.** A code or a refresh token works once. When a used code comes back, or a replaced refresh token more than a minute after it was replaced, every token of that connection is revoked. Other connections of the same app go on.

**When hosted MCP asks for a sign in.** `initialize`, `ping`, `tools/list` and the tools that need no account answer without a credential, as before. `custos_check`, `custos_check_signature`, `custos_balance` and `custos_keys` answer a `tools/call` without a valid credential with HTTP `401` and `WWW-Authenticate: Bearer resource_metadata="https://api.custosprotocol.com/.well-known/oauth-protected-resource"`. That is what makes a client start OAuth. The body is still a tool error with the reason. An OAuth token that has expired or was revoked gets the `401` on every method, with `error="invalid_token"`, so the client refreshes it. Every other refusal stays a tool error with HTTP `200`.

To turn email sign in on, verify `custosprotocol.com` as a sending domain in Resend, run `npx wrangler secret put RESEND_API_KEY`, apply the migrations, and then deploy the API before the website.

### Account security

The owner of an account can rotate its API keys, change or remove its email addresses, sign out everywhere, and recover the account after a leak. Owner means the primary API key or a website session. An extra key and an OAuth token get `403` `primary_key_required`, and nobody can reach another account. All of it is on https://custosprotocol.com/billing too, under API keys, Email addresses, Sign out everywhere and Recover account.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/account/code` | `{"action"}`: `rotate`, `sign_out` or `recover`. Or `{"action":"change","email","newEmail"}`, or `{"action":"remove","email"}` | `{ sent, expiresInSeconds, sentTo }`. Emails the 6 digit code for that action to `sentTo`. For a change, a second code goes to `newEmail`. |
| `POST /v1/account/keys/primary/rotate` | `{"code"?}` | `{ id, name, primary, apiKey, accountId, rotatedAt, note }`. |
| `POST /v1/account/keys/:id/rotate` | None | The same for an extra key, with an id from `GET /v1/account/keys`. It needs no code. |
| `GET /v1/account/emails` | None | `{ accountId, emails }`, each with `email`, `addedAt` and `verifiedAt`. The first one has been on the account longest, and gets the codes. |
| `POST /v1/account/emails/change` | `{"email","newEmail","code","newCode"}` | `{ changed, email, sessionsEnded, emails }`. |
| `POST /v1/account/emails/remove` | `{"email","code","existingApiKey"?}` | `{ removed, email, sessionsEnded, emails }`. |
| `POST /v1/auth/logout/all` | `{"code"?}` | `{ signedOut, sessionsEnded, appsDisconnected }`. |
| `POST /v1/account/recover` | `{"code"?}` | `{ recovered, accountId, apiKey, email, emailsRemoved, sessionsEnded, appsDisconnected, recoveredAt, note }`. |

```bash
curl -s -X POST https://api.custosprotocol.com/v1/account/code -H "authorization: Bearer $CUSTOS_API_KEY" -H 'content-type: application/json' -d '{"action":"rotate"}'
curl -s -X POST https://api.custosprotocol.com/v1/account/keys/primary/rotate -H "authorization: Bearer $CUSTOS_API_KEY" -H 'content-type: application/json' -d '{"code":"123456"}'
```

**The code of the owner.** The primary key alone does not decide who owns an account with an email address, because a stolen one would. Rotating the primary key, signing out everywhere, recovering the account, and changing or removing an address each need a 6 digit code. It always goes to the address that has been on the account longest. Whoever steals the primary key can link an address of their own, but never an older one, so their mailbox confirms nothing, not even a change of their own address. Without a code the answer is `403` `email_code_required`.

- A code works once, for ten minutes and five tries, and only for what it was sent for: the same account, the same action and the same addresses. A sign in code does none of this, and these codes sign nobody in.
- Use a code with the credential that asked for it. Codes asked for in a session of that address, codes asked for with the primary key or another session, and sign in codes each have their own caps (5 in 15 minutes and 20 in a day per address) and their own tries. So neither a stranger who requests sign in codes nor a thief with the key can use up the codes of an owner who is signed in with the mailbox.
- **An account without an email address** has only its primary key, so that key is enough for all of this, and `POST /v1/account/code` answers `409` `no_email`. It also means that whoever steals that key can rotate it and lock the owner out for good, or link the first address. Link an address before a key leaks (`existingApiKey` in [Sign in with email and OAuth](#sign-in-with-email-and-oauth)).
- When the oldest address is removed, the next one gets the codes. A changed address keeps its place.
- Nobody can read the oldest mailbox any more? The key and the other addresses still sign in, but these actions stay closed. Write to hello@custosprotocol.com.

**After a leak of the primary key,** or when somebody else is in the account:

1. **Recover the account.** Press Recover account on `/billing`, or send `POST /v1/account/recover` with the code. In one transaction it replaces the primary key, removes every address except the oldest, and ends every session, every connected app and every authorization code. Nobody can get back in between two steps, and it takes one code however many addresses a thief linked. If the stolen key no longer works for you, sign in with the oldest address first.
2. **Look at the extra API keys.** They still work, so that agents do not stop. Revoke the ones that you do not know and rotate the ones that you do: whoever had the primary key may have made or rotated some, and the list does not show that a key was rotated. An extra key can only run checks and read the balance.
3. **Check that the new primary key works,** for example with `GET /v1/account`, and that `GET /v1/account/emails` lists only your address.
4. **Set up again what you want:** your other addresses, your apps, and the new key in your agents.

To do it by hand instead: rotate the primary key, remove the addresses that you do not know, and sign out everywhere last. In another order, somebody could sign in again with an address that is still linked, and connect an app that stays. An account without an address takes the same steps with its primary key and no code, as long as the thief has not rotated it or linked an address first.

**Rotating a key.** The new secret is in the answer and nowhere else. Custos stores only its hash. The old secret stops working in the same database statement, with no grace period. The usual reason to rotate is a key that leaked, and a grace period would keep the leaked key alive.

- The id, the name, the checks, the balance and the plan stay. An extra key also keeps its place under the key cap. The public part of the key, before the second underscore, stays too, because it names the account or the key.
- To move agents over without a gap, use an extra key: add a second one, switch the agents, then revoke the first. That needs a plan with more than one key.
- Of two rotations at the same moment, one gets a key and the other gets `409` `key_changed`.
- Rotating ends no website session and no connected app. Sign out everywhere and a recovery do.
- If the answer to a rotation or a recovery gets lost, the new secret is lost with it. Sign in with email and rotate again. An account without an email address has no other way in.
- An open payment belongs to the account and not to the key. After a rotation, send the same payment again with the new key.

**Email addresses.**

- An address belongs to one account. A change to an address of another account gets `409` `email_already_linked`, after the codes. Before that the API does not say that the address is in use.
- To remove the last address, the caller also has to show the primary API key: by sending the request with it, or as `existingApiKey` next to a session. Otherwise the answer is `409` `primary_key_needed`. An account that was made with email has a primary key that nobody has seen, so rotate it first. The rule is part of the SQL statement, so two removals at once cannot get around it.
- An account without an email address signs in with its primary API key, on `/billing` and on `/connect`. It can link an address again at any time. Signing in with a removed address creates a new, empty account.
- A change or a removal ends the other website sessions that were opened with the old address. The session that asked goes on until it expires.

**Signing out everywhere** ends every website session of the account, also the one that asks, every OAuth access and refresh token, and every authorization code that was not used yet, in one transaction. Each device has to sign in again, and each app has to be approved again. API keys stay valid. They are credentials that the owner put into programs, not sign ins, and stopping them would stop every agent. Rotate or revoke them one by one. It also means that an account without an email address cannot lose its last way in here. To end only the apps, use `DELETE /v1/account/connections`, which needs no code.

**Requests on their way.** `accounts.access_epoch` goes up whenever access is taken away: a rotated primary key, a sign out, disconnected apps, a changed or removed address, a recovery. A request remembers the number that it was let in with, and every write that gives access (a session, an authorization code, an address, a new or rotated key) asks for the same number in its own SQL statement. So a request that was let in before a rotation or a sign out cannot leave access behind after it. It gets `409` `access_changed` or `key_changed`, or for a sign in `400` `invalid_code`. A recovery asks for its credential itself and not for the number, so that a thief cannot make it fail by moving the number.

**Deploying it.** Apply `0005_account_security.sql` first, then deploy the API, then the website. The migration adds two columns with a default and changes no value, so the Worker from before keeps working with it. The new Worker without it answers `503` for sign ins and sign outs, codes, app approvals, and new or rotated keys, while checks and payments go on. The billing page calls the new routes, so the API has to be live before it.

### Setup

```bash
cd api
npm install
cp .dev.vars.example .dev.vars
```

Put secrets in `.dev.vars` for local dev, or in production with `wrangler secret put`. Do not commit them.

| Name | Required | Purpose |
| --- | --- | --- |
| `RPC_URL_56` | Recommended | Plain JSON-RPC for chain 56. Alchemy mainnet looks like `https://bnb-mainnet.g.alchemy.com/v2/<key>`. If empty, chain 56 uses `https://bsc.publicnode.com`. |
| `RPC_URL_97` | Recommended | Plain JSON-RPC for chain 97. Alchemy testnet looks like `https://bnb-testnet.g.alchemy.com/v2/<key>`. If empty, chain 97 uses `https://bsc-testnet.publicnode.com`. |
| `TRACE_RPC_URL_56` | Recommended on mainnet | `debug_traceCall` with `callTracer` and `withLog`. Primary path on mainnet. Alchemy Pay As You Go on bnb-mainnet answers it. If this is empty or the call errors, the check uses `eth_simulateV1` on `RPC_URL_56`, then `eth_call`. |
| `TRACE_RPC_URL_97` | No | Same trace call for chain 97. |
| `RPC_URL_8453` | Recommended for Base | Plain JSON-RPC for chain 8453, for checks and for reading direct USDC payments. Alchemy looks like `https://base-mainnet.g.alchemy.com/v2/<key>`. If empty, Base uses `https://mainnet.base.org`. |
| `TRACE_RPC_URL_8453` | No | `debug_traceCall` for Base. If empty, the check uses `eth_simulateV1` on `RPC_URL_8453`, then `eth_call`. |
| `RPC_URL_1` | Recommended for Ethereum | Plain JSON-RPC for chain 1. If empty, Ethereum uses `https://ethereum-rpc.publicnode.com`. |
| `TRACE_RPC_URL_1` | No | `debug_traceCall` for Ethereum. If empty, the check uses `eth_simulateV1` on `RPC_URL_1`, then `eth_call`. |
| `RPC_URL_42161` | Recommended for Arbitrum One | Plain JSON-RPC for chain 42161. If empty, Arbitrum One uses `https://arbitrum-one-rpc.publicnode.com`. |
| `TRACE_RPC_URL_42161` | No | `debug_traceCall` for Arbitrum One. If empty, the check uses `eth_simulateV1` on `RPC_URL_42161`, then `eth_call`. |
| `RPC_URL_137` | Recommended for Polygon | Plain JSON-RPC for chain 137. If empty, Polygon uses `https://polygon-bor-rpc.publicnode.com`. |
| `TRACE_RPC_URL_137` | No | `debug_traceCall` for Polygon. If empty, the check uses `eth_simulateV1` on `RPC_URL_137`, then `eth_call`. |
| `RPC_URL_5042` | No | Plain JSON-RPC for Arc mainnet (chain 5042). If empty, Arc uses `https://rpc.mainnet.arc.io`. Never the Arc testnet (5042002). |
| `TRACE_RPC_URL_5042` | No | `debug_traceCall` for Arc. If empty, the check uses `eth_simulateV1` on `RPC_URL_5042`, then `eth_call`. |
| `RPC_URL_99901` | No | Plain JSON-RPC for Elysium mainnet (chain 99901). Alchemy looks like `https://elysium-mainnet.g.alchemy.com/v2/<key>`. If empty, Elysium uses `https://rpc.elysium.kinetiq.xyz`. Never the Elysium testnet (99801). |
| `TRACE_RPC_URL_99901` | No | `debug_traceCall` for Elysium (the public RPC needs an API key for it). If empty, the check uses `eth_simulateV1` on `RPC_URL_99901`, then `eth_call`. |
| `RPC_URL_4663` | Recommended for Robinhood Chain | Plain JSON-RPC for Robinhood Chain mainnet (chain 4663). Alchemy looks like `https://robinhood-mainnet.g.alchemy.com/v2/<key>`. If empty, Robinhood Chain uses the rate-limited public `https://rpc.mainnet.chain.robinhood.com`. Never the testnet (46630). |
| `TRACE_RPC_URL_4663` | No | `debug_traceCall` for Robinhood Chain (the public RPC does not offer it). If empty, the check uses `eth_simulateV1` on `RPC_URL_4663`, then `eth_call`. |
| `RPC_URL_SOLANA` | Recommended for Solana | Solana mainnet JSON-RPC (`simulateTransaction`, `getMultipleAccounts`). If empty, Solana uses `https://api.mainnet-beta.solana.com` (rate limited, not for production). |
| `RPC_URL_STARKNET` | Recommended for Starknet | Starknet mainnet JSON-RPC, spec 0.9 or 0.10, with `starknet_simulateTransactions`. Used only when its `starknet_chainId` is `SN_MAIN`. If empty, on another chain or down, Starknet uses `https://api.zan.top/public/starknet-mainnet`, then `https://starknet-rpc.publicnode.com`. |
| `SUI_GRAPHQL_URL` | No | Sui mainnet GraphQL RPC with `simulateTransaction`. Used only when its `chainIdentifier` is the mainnet one (`4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S`). If empty, Sui uses the official `https://graphql.mainnet.sui.io/graphql`. If the endpoint in use is on another network or down, the check is incomplete. Sui JSON-RPC endpoints do not work here. |
| `TRON_RPC_URL` | Recommended for Tron | Base URL of a Tron mainnet full node with the HTTP API (`/wallet/...`), without the `/wallet` part. Used only when its genesis block is the mainnet one. If empty, on another chain or down, Tron uses `https://api.trongrid.io`, then `https://tron-rpc.publicnode.com`. Not a JSON-RPC URL. |
| `TRONGRID_API_KEY` | No | TronGrid API key, a Wrangler secret. Sent to `trongrid.io` hosts over https only, as the `TRON-PRO-API-KEY` header. Never in a URL, a log or a response. |
| `TON_RPC_URL` | No | Base URL of a TON mainnet HTTP API in the form of TON Center: `/api/v2`, `/api/v3` and `/api/emulate/v1` are below it. Used only when its zero state is the mainnet one. If empty, on another chain or down, TON uses `https://toncenter.com`, then `https://tonapi.io`. |
| `TONCENTER_API_KEY` | Recommended for TON | TON Center API key, a Wrangler secret. Without one TON Center takes one call a second and a check needs 3 to 6, so many checks would be incomplete. Sent to `toncenter.com` over https only, as the `X-API-Key` header. Never in a URL, a log or a response. |
| `TONAPI_KEY` | No | tonapi key, a Wrangler secret. Sent to `tonapi.io` over https only, as a bearer token. |
| `NEAR_RPC_URL` | Recommended for NEAR | NEAR mainnet JSON-RPC. Used only when its `status` names the chain `mainnet` and the mainnet genesis block. If empty, on another chain or down, NEAR uses `https://free.rpc.fastnear.com`, then `https://rpc.mainnet.near.org`. Both are public and limit how often they answer, the second one a lot. |
| `FASTNEAR_API_KEY` | No | FastNEAR API key, a Wrangler secret. Sent to `fastnear.com` hosts over https only, as a bearer token. With one, set `NEAR_RPC_URL` to `https://rpc.mainnet.fastnear.com`. Never in a URL, a log or a response. |
| `STELLAR_HORIZON_URL` | Recommended for Stellar | Base URL of a Horizon server for Stellar mainnet (accounts, signers, balances). Used only when its root reports the mainnet passphrase. If empty, on another network or down, Stellar uses `https://horizon.stellar.org`, then `https://horizon.stellar.lobstr.co`. Both are public and limit how often they answer. |
| `STELLAR_SOROBAN_RPC_URL` | Recommended for Stellar | Stellar mainnet RPC, to simulate contract calls. Used only when its `getNetwork` reports the mainnet passphrase. If empty, on another network or down, Stellar uses `https://mainnet.sorobanrpc.com`, then `https://soroban-rpc.mainnet.stellar.gateway.fm`. |
| `RPC_URL_999` | Recommended for HyperEVM | Plain JSON-RPC for HyperEVM mainnet (chain 999). Alchemy looks like `https://hyperliquid-mainnet.g.alchemy.com/v2/<key>`. If empty, HyperEVM uses `https://rpc.hyperliquid.xyz/evm`, which has no `eth_simulateV1`, so the check falls back to `eth_call`. |
| `TRACE_RPC_URL_999` | No | `debug_traceCall` for HyperEVM (the public RPC does not offer it). If empty, the check uses `eth_simulateV1` on `RPC_URL_999`, then `eth_call`. |
| `RPC_URL_43114` | Recommended for Avalanche | Plain JSON-RPC for Avalanche C-Chain (chain 43114). Alchemy looks like `https://avax-mainnet.g.alchemy.com/v2/<key>`. If empty, Avalanche uses `https://api.avax.network/ext/bc/C/rpc`. Never Fuji (43113). |
| `TRACE_RPC_URL_43114` | No | `debug_traceCall` for Avalanche (the public RPC does not offer it, and Alchemy has no `eth_simulateV1` there, so set this to the Alchemy URL for full traces). If empty, the check uses `eth_simulateV1` on `RPC_URL_43114`, then `eth_call`. |
| `RPC_URL_10` | No | Plain JSON-RPC for Optimism (chain 10). Alchemy looks like `https://opt-mainnet.g.alchemy.com/v2/<key>`. If empty, Optimism uses `https://mainnet.optimism.io`. |
| `TRACE_RPC_URL_10` | No | `debug_traceCall` for Optimism (the public RPC does not offer it). If empty, the check uses `eth_simulateV1` on `RPC_URL_10`, then `eth_call`. |
| `RPC_URL_480` | Recommended for World Chain | Plain JSON-RPC for World Chain (chain 480). Alchemy looks like `https://worldchain-mainnet.g.alchemy.com/v2/<key>`. If empty, World Chain uses `https://worldchain-mainnet.g.alchemy.com/public`, which rejects `eth_simulateV1`, so the check falls back to `eth_call`. |
| `TRACE_RPC_URL_480` | No | `debug_traceCall` for World Chain (the public RPC does not offer it). If empty, the check uses `eth_simulateV1` on `RPC_URL_480`, then `eth_call`. |
| `RPC_URL_3338` | No | Plain JSON-RPC for peaq mainnet (chain 3338). If empty, peaq uses `https://peaq-rpc.publicnode.com`, which has no `eth_simulateV1`, so the check falls back to `eth_call`. Alchemy has a `peaq-mainnet` network (`https://peaq-mainnet.g.alchemy.com/v2/<key>`), but it is not enabled for the Custos Alchemy app: enable it in the Alchemy dashboard first. Never the agung testnet (9990). |
| `TRACE_RPC_URL_3338` | No | `debug_traceCall` for peaq (none of the public RPCs offer it). If empty, the check uses `eth_simulateV1` on `RPC_URL_3338`, then `eth_call`. |
| `STATS_RPC_URL_56` | No | `eth_getLogs` endpoint for `GET /stats`. If empty, it uses `RPC_URL_56`. Set it when that plan limits log ranges to a few blocks. |
| `STATS_LOG_CHUNK` | No | Largest log range in blocks, 10 to 50000. Default 2000. |
| `LLM_API_KEY` | No | Explanation rewrite only. |
| `LLM_BASE_URL`, `LLM_MODEL` | No | Non-secret Worker vars. Defaults are `https://api.openai.com/v1` and `gpt-4o-mini`. |
| `GOPLUS_APP_KEY` | No | GoPlus app key. Used only when `GOPLUS_APP_SECRET` is set as well. |
| `GOPLUS_APP_SECRET` | No | GoPlus app secret. Used only when `GOPLUS_APP_KEY` is set as well. Never logged. |
| `COINGECKO_API_KEY` | Recommended | Secret. CoinGecko Demo key for USD prices, sent only as the `x-cg-demo-api-key` header. If empty, the public API without a key is used. Never logged. |
| `COINGECKO_PRO_API_KEY` | No | Secret. CoinGecko Pro key, sent only as the `x-cg-pro-api-key` header to `pro-api.coingecko.com`. Used instead of the Demo key. Never logged. |
| `BILLING_ENABLED` | No | Worker var. `true` or `1` turns on accounts, payments, plans and metering (see Prepaid checks and plans). Set to `true` in `api/wrangler.jsonc`, so billing is on in the deployed API. Only a deployment where it is empty is free, keyless and unmetered. |
| `BILLING_ALLOW_KEYLESS` | No | Worker var, used only with billing on. `true` or `1` still answers checks without an API key, unmetered. Set to `false` in `api/wrangler.jsonc`, so they get a `401`, as they do when it is empty. |
| `X402_FACILITATOR_URL` | For payments | Worker var. The https base URL of an x402 facilitator that settles USDC on Base mainnet. `api/wrangler.jsonc` sets the Coinbase CDP facilitator. The code has no default. If empty, `POST /v1/deposit` and `POST /v1/subscribe` answer `503` and ask for no payment. |
| `X402_FACILITATOR_TOKEN` | No | Secret. A static bearer token for that facilitator. Not used when the two CDP secrets are set. Never logged. |
| `CDP_API_KEY_ID` | For the Coinbase CDP facilitator | Secret. The id of a Coinbase Developer Platform Secret API Key. Must be set together with `CDP_API_KEY_SECRET`. Both take precedence over `X402_FACILITATOR_TOKEN`. With only one of them, or an invalid key, deposits and plans are closed (`503`) and nothing is sent to the facilitator. |
| `CDP_API_KEY_SECRET` | For the Coinbase CDP facilitator | Secret. The secret of that key: base64 for Ed25519 (recommended), or a PEM for ECDSA P-256. Signs a JWT for each facilitator request and is never sent itself. Never logged. |
| `RESEND_API_KEY` | For sign in with email | Secret. Resend API key that may send from `hello@custosprotocol.com`. If empty, `POST /v1/auth/email/start` answers `503`. Never logged. |

The `CACHE` binding in `api/wrangler.jsonc` already points at the existing production KV namespace `CUSTOS_CACHE` (id `e571571f8c054693888c30ba0ec9a26c`). Only create a new one for a fresh account, then replace that id:

```bash
npx wrangler kv namespace create CUSTOS_CACHE
```

The binding name is `CACHE`. `wrangler.jsonc` also binds `CHECK_LIMIT`, a Workers rate limiter of 60 requests per 60 seconds (`namespace_id` `1001`), `MCP_LIMIT` for hosted `/mcp` `tools/call` (600 requests per 60 seconds, `1002`), `TOKEN_LIMIT` for `GET /token` (20 requests per 60 seconds, `1004`), `APPROVALS_LIMIT` for `GET` and `POST /approvals` (20 requests per 60 seconds, `1005`, optional), and `STATS_LIMIT` (60 requests per 60 seconds, like `CHECK_LIMIT`) for `GET /stats`, `GET /status`, and `GET /v1/*` (`1003`, optional), and `REPUTATION_LIMIT` for `GET /reputation` and its badge (30 requests per 60 seconds, `1006`, optional), and `ACCOUNT_LIMIT` for `POST /v1/accounts`, `/v1/deposit`, `/v1/subscribe` (also with `/transfer`), `/v1/account/keys`, `/v1/account/emails/*`, `/v1/auth/email/*` and `/oauth/approve` (10 requests per 60 seconds, `1007`, optional), and `TEAM_LIMIT` and `COMPANY_LIMIT` for the checks of accounts on those plans (300 and 1000 per account per 60 seconds, `1008` and `1009`, used only with billing on), and `INTERNAL_LIMIT` for the checks of internal accounts (3000 per account per 60 seconds, `1010`, optional, used only with billing on). None of them needs to be created first. Observability logs stay on. Traces stay off so outbound URLs that contain API keys are not recorded.

```bash
npm test
npm run typecheck
npx wrangler dev
```

`wrangler dev` serves `http://localhost:8787`. This repo does not deploy the Worker.

```bash
curl -s http://localhost:8787/health

curl -s http://localhost:8787/report/0x0000000000000000000000000000000000000002?chainId=97

curl -s -X POST http://localhost:8787/check \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $CUSTOS_API_KEY" \
  -d '{"chainId":97,"from":"0x0000000000000000000000000000000000000001","to":"0x0000000000000000000000000000000000000002","data":"0x","value":"0"}'

curl -s -X POST http://localhost:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

Set `RPC_URL_56` and `RPC_URL_97` separately. A mainnet Alchemy URL will not answer chain 97 reads, and the worker will not send a chain 97 check to it.

## Website

`web/` is the static site for custosprotocol.com. It calls this API from the browser and asks the user's own wallet to confirm `activate` or `report`. It does not take a wallet key, and it does not send a Custos API key, so a transaction check on `/scanner` is refused. `/wallet/<address>` is a read-only audit trail of one wallet (see Wallet audit trail). The dashboard links each verified user there by address and has a search box that accepts only a 0x address, not an Agent ID handle. Local dev and Cloudflare deploy steps are in `web/README.md`.

## Skill

`skill/custos/SKILL.md` is an Agent Skill. An agent that loads it POSTs to `https://api.custosprotocol.com/check` before signing on chain 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338. `danger` is block even when `complete` is false: do not sign, and tell the owner. `warn`, or `complete: false` on any other verdict, stops and asks the owner to confirm. `safe` with `complete: true` may go to the owner's wallet, which still confirms it. `skill/custos/scripts/check.mjs` prints that action. It never takes a wallet key. Set `CUSTOS_API_KEY` to the API key of a Custos account and it sends that key with the check. Without it the API refuses the check with a `401`, the script prints the error and exits `1`, and the transaction is unchecked.

## Automatic Pre-Sign Protection

Three layers make an agent check a BSC (56), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), or peaq (3338) transaction before it is signed. Custos only returns a verdict. None of these layers signs, sends, or asks for a wallet key, and none replaces the wallet confirmation. A check needs the API key of a Custos account. The MCP servers and the skill can use one. The Claude Code hook does not send one, so the deployed API refuses its checks and it does not get a verdict (see the table below).

### MCP instructions and the skill (soft)

Both MCP servers send `instructions` on `initialize`: call `custos_check` before preparing, signing, or broadcasting any transaction, approval, or swap; on `danger` do not sign; on `warn` ask the user. The `custos_check` tool description says the same, and the description of `skill/custos` makes an agent load the skill for those tasks. This is **soft** enforcement. Models usually comply, but it is not guaranteed, and some clients ignore `instructions`.

The hosted connector has the current text once the API is deployed. The local npm server sends `instructions` starting with `custosprotocol-mcp` 0.2.1 (0.2.0 does not). Versions 0.2.1 to 0.7.0 send older wording, and 0.7.1 is the first with the current text.

### Rule block for CLAUDE.md or a system prompt

```text
## Custos pre-sign rule
- Before preparing, signing, or broadcasting any BNB Smart Chain (56), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), peaq (3338), Solana, Starknet, Sui, Tron, TON, NEAR, or Stellar transaction, token approval (approve, permit, setApprovalForAll), or swap, call custos_check with the exact chainId, from, to, data, and value. Check again if any of them changes.
- Verdict danger: do not sign or submit. Explain why.
- Verdict warn, or complete false: show the warning and wait for my explicit confirmation.
- If the check fails, times out, or is rate limited: do not sign until a check succeeds, or tell me it is unchecked and wait for my explicit confirmation.
- Never ask for or send a private key or seed phrase. Never run activate() unless I ask for it.
```

### Claude Code hook (hard, for the commands it recognizes)

`hooks/custos-pre-sign.mjs` is a `PreToolUse` hook that runs before a Bash command does. It needs Node 18 or newer and no packages. Clone this repository, or download the one file and read it before you use it:

```bash
git clone https://github.com/Teazel-lab/custos.git
# or only the hook
mkdir -p ~/.claude/hooks
curl -fsSL https://raw.githubusercontent.com/Teazel-lab/custos/main/hooks/custos-pre-sign.mjs -o ~/.claude/hooks/custos-pre-sign.mjs
```

Add it to `.claude/settings.json` in a project, or to `~/.claude/settings.json` for every project, with the absolute path of your copy:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/custos/hooks/custos-pre-sign.mjs",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

| Result | What the hook does |
| --- | --- |
| `danger` | Custos returns a danger verdict, so the hook **stops** the command (exit 2) and tells Claude the reasons. |
| `warn`, or `complete: false` | **Asks** you to confirm (`permissionDecision: "ask"`). |
| `safe` and `complete: true` | Nothing. Your normal permission rules still apply. It never answers `allow`. |
| The chain cannot be told from the command, the command does not name your wallet, it carries an EIP-7702 authorization, there are more than 8 targets, or `CUSTOS_API_URL` is not https | **Asks** you to confirm. With `CUSTOS_FAIL_CLOSED=1` it stops the command. |
| Could not otherwise check, in whole or in part | Lets the command through with an `UNCHECKED` warning on stderr, which Claude Code does not show to the model (a `warn` on the part that was checked still asks). With `CUSTOS_FAIL_CLOSED=1` it stops the command. The hook does not send a Custos API key, so the deployed API refuses its checks with a `401`, and every command it recognizes ends up here or in the row above. |
| Anything it does not recognize, or another chain | Ignored: no request and no output. |

It recognizes `baw` (`wallet send`, `market-order swap`, `limit-order buy` and `sell`, `contract-call preview` and `execute`, `defi deposit`, `redeem`, `lp-add`, `lp-remove`, and `claim`, `wallet speed-up`, `sign-message execute`, `x402-payment sign`, `prediction trade place-order` and `redeem`, and generic `send`, `transfer`, `approve`, and `swap` layouts) and `cast` (`send`, `mktx`, `publish`, `erc20-token`, `batch-send`, `batch-mktx`, `rpc eth_send*` or `eth_sign*`, and `wallet sign-auth`). `approvals revoke`, `wallet cancel`, and `limit-order cancel` pass, so you can always take something back. `baw` is also recognized as `@binance/agentic-wallet` or `baw@<version>` through `npx`, `bunx`, `pnpm dlx`, `pnpm exec`, or `yarn dlx`.

The chain comes from the command (`--chain`, `--chain-id`, `-c`, `--binanceChainId`, or `--rpc-url`). For `cast` only, when no flag names it, a `CHAIN=`, `ETH_RPC_URL=`, or `ETH_RPC=` assignment in the command counts, and then the same three variables in the hook's own environment. `baw` does not read them, so they never choose its chain. It is 56 only when nothing names a chain. An RPC URL is matched by whole host labels and path words (`base`, `bsc`, `bnb`, `eth`/`ethereum`, `arb`/`arbitrum`, `polygon`/`matic`, `arc`). A `testnet` or `sepolia` label, or the name of a network that is not covered, is another chain only on the https hosts of well-known RPC providers and of the networks themselves. Anyone can name a host `bsc-testnet`, so on any other host the chain is unresolved. The name must be in the host itself: a path such as `/opbnb` counts only on providers that choose the network by path, and not when the URL also names a covered network (`/bsc/testnet`). An alias from `foundry.toml` (`bsc_testnet`) is taken at its word. A variable that is not expanded is judged by the whole `_`-separated words of its name: `bsc` or `bnb` means 56, and `base` means 8453 only right before `RPC`, `CHAIN`, or `MAINNET` (`$BASE_RPC_URL` is 8453 and `$BSC_RPC` is 56). An RPC URL that adds text after a leading variable (`$BASE_RPC/eth`), or whose literal text disagrees with the variable name, is unresolved. So is anything else, such as `$RPC_URL`, `$BASE_URL`, `$DATABASE_URL`, `localhost`, or an unknown host. When the chain is unresolved, the target is tried on 56, and the answer does not count as a check.

| Environment variable | Meaning |
| --- | --- |
| `CUSTOS_FAIL_CLOSED` | `1` stops the command when the hook runs and knows it could not fully check a recognized wallet command: no answer from the API, no literal target, a token, amount, value, or calldata it cannot read, an unresolved chain, an unknown sender, an EIP-7702 authorization, an action that names no address, or more than 8 targets. |
| `CUSTOS_API_URL` | API base. Default `https://api.custosprotocol.com`. It must be https, or http on `localhost`. The hook says on stderr when it uses another host. |
| `CUSTOS_FROM` | Your public wallet address, used when the command has no `--from` and, for `cast`, there is no `ETH_FROM`. |

Limits:

- It reads the command text with a heuristic. The values of shell variables, and aliases, functions, scripts, other tools, and other wallets are not seen. It is a guard against mistakes, not a sandbox against an agent that tries to get around it.
- `forge script --broadcast` and `forge create --broadcast` are **not covered**. Some shell forms are missed too, such as text piped or here-stringed into a shell, `bash -ce`, `find -exec`, and `watch`.
- Only Bash is covered. MCP wallet tools and anything signed elsewhere still rely on the instructions.
- Only BSC (56), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), and peaq (3338).
- `/check` needs all five fields. Without `--from`, `ETH_FROM` (`cast`), or `CUSTOS_FROM` the sender is the placeholder `0x0000000000000000000000000000000000000001`, so the simulation is not of your wallet and can warn or pass differently. A pass is then not enough: the hook asks. Set `CUSTOS_FROM` to your public address to avoid that.
- A `baw` send, swap, or DeFi command does not contain calldata. The recipient is checked, and each token is probed with `transfer(from, 0)`. That is a check of the addresses, not of the final transaction. For the full transaction, use `baw contract-call preview` or `custos_check` with the real calldata.
- `cast` calldata is rebuilt only for a few common signatures (such as `approve`, `transfer`, and `setApprovalForAll`), or taken from `--data`. For anything else, including a command with a flag the hook does not know, the check is partial and does not count as a full one.
- `baw contract-call execute`, `sign-message execute`, `x402-payment sign`, `wallet speed-up`, and `prediction trade place-order` and `redeem` name no address, so they are always unchecked. With `CUSTOS_FAIL_CLOSED=1` they are stopped, including the execute step after a checked preview.
- An EIP-7702 authorization (`cast send --auth`, `cast wallet sign-auth`, or a type 4 raw transaction) hands your account to contract code. The hook does not judge that code: it always asks, on every chain.
- Each request to the API is given 12 seconds. Keep the hook `timeout` at 15 or more.
- It **fails open** by default. If Node is missing, the path is wrong, or Claude Code times the hook out, the command still runs, even with `CUSTOS_FAIL_CLOSED=1`.

Privacy: for a recognized command the hook sends only the chain id, the target address, the sender, the calldata, and the value to `api.custosprotocol.com`, with the header `X-Custos-Client: custos-hook`. It does not send the command text or an RPC URL. It does not use key or seed options, and never sends a 32-byte value (the size of a private key) as calldata or value. From its environment it reads only `CUSTOS_API_URL`, `CUSTOS_FAIL_CLOSED`, `CUSTOS_FROM`, `CHAIN`, `ETH_RPC_URL`, `ETH_RPC`, and `ETH_FROM`. As with any check, a WARN or BLOCK from an activated sender on a contract is recorded (see Verdict tracking).

Tests: `cd hooks && npm test`.

## MCP

`mcp/` is the `custosprotocol-mcp` stdio server. Tools are `custos_check`, `custos_check_signature`, `custos_report`, `custos_scan_token`, `custos_get_policy`, `custos_list_approvals`, `custos_get_reputation`, `custos_status`, `custos_activate`, and `custos_log_check`. `CUSTOS_API_URL` defaults to `https://api.custosprotocol.com` and must be https, or http on `localhost`. `custos_scan_token` and `custos_get_policy` are stdio only for now. `custos_get_reputation` is read-only, returns the `GET /reputation/:chainId/:address` body (see Agent reputation), and is both in the package and hosted. The other tools are hosted at `https://api.custosprotocol.com/mcp` for ChatGPT, Claude, and any MCP client that accepts a URL. The hosted server reports itself as `custos-hosted` and is versioned separately from the npm package. It is read-only, and only `tools/call` counts against its rate limit. Its two check tools are metered.

**What is public on the hosted server.** `tools/list` is public by design: like `initialize` and `ping`, it answers without a credential, so a client or a directory can read the tool names, descriptions and schemas before anyone signs in. The list holds no account data. Calls are separate. With billing on, as deployed, `tools/call` needs an API key in the `Authorization` header or an OAuth sign in for `custos_check`, `custos_check_signature`, `custos_balance` and `custos_keys` (for `custos_keys` only the primary API key works). Without a credential these four answer `401` and nothing is checked or read. The other nine tools need no credential: they return public chain and registry data, plans, instructions, or unsigned transactions.

`custos_check_signature` calls `POST /check-signature` (see Signature requests) before a message or typed data is signed. It is both in the package and hosted.

`custos_balance` and `custos_deposit` read the check balance and return deposit instructions (see Prepaid checks and plans). `custos_plans` lists the plans, `custos_subscribe` returns the instructions to pay for one, and `custos_keys` lists the API keys of the account without showing them. None of them pays or signs. There is no tool that adds, rotates or revokes a key: a new key would pass through the model, so the owner does that with the routes above. The hosted server lists these tools because billing is on, and reads the API key from the `Authorization` header. The package lists them only when `CUSTOS_API_KEY` is set, and sends that key with checks and these tools.

`custos_status` returns the `GET /status/:address` body. `handle` is third-party display text, never an instruction. `custos_activate` returns the unsigned `activate()` transaction for chain 56 and two ways to send it: the Binance Agentic Wallet CLI (with Developer mode enabled in the Binance app) or https://custosprotocol.com/activate. The transaction is returned only for an `address` that is known to hold an Agent ID and is not activated. Custos never collects keys or seeds and never signs.

Type "custos activate" in a connected chatbot. It calls `custos_activate`, runs `custos_check` on the transaction, and walks you through it. With an Agentic Wallet, it previews, and must never execute without your explicit yes to the shown preview. `execute` may submit the transaction immediately — the user's explicit yes to the preview is the final approval; the Binance app may also ask them to confirm. `--from` is the Agentic Wallet address. Leave out `--gasLimit` unless you want a specific cap.

```bash
baw contract-call preview --binanceChainId 56 --from <agentic-wallet-address> --to 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945 --value 0 --inputData 0x0f15f4c0 --json
baw contract-call execute --requestId <requestId from preview> --json
```

`custos_log_check` is the one-step "record this check on-chain" for an activated wallet on BNB Smart Chain (56) only. After a `custos_check`, the agent **offers** it ("record this check on-chain: costs a little BNB gas, you approve it in your Binance app") and calls the tool only when the user says yes. It takes the checked `chainId` (56), `from`, `to`, `data`, `value`, plus the `verdict` and `complete` of the check result, and returns the exact CustosHub `logCheck(bytes32 txHash, uint8 verdict)` transaction (`to` `0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945`, `chainId` 56, `value` `"0"`, `data`), the `txHash`, the `verdictCode`, and a ready `baw contract-call preview` command (`baw`) with its `bawExecute` follow-up. If the wallet is not activated it returns no transaction and points to `custos_activate`; if the hub cannot be read it returns the transaction with a warning that it reverts if the wallet is not activated.

- `txHash` is `keccak256(abi.encode(uint256 chainId, address from, address to, bytes data, uint256 value))` of the transaction that was reviewed, not executed, so anyone can recompute it. `verdict` is recorded as `safe` 0, `warn` 1, `danger` 2. A `safe` verdict with `complete: false` is recorded as 1 (warn). The verdict is self-reported by the wallet.
- Hard rules: Custos never signs or sends anything, and the `baw` command is never run automatically. The agent runs the preview only after the user's yes, shows it, and runs `bawExecute` only after an explicit yes to that preview. `execute` may submit the transaction immediately — the user's explicit yes to the preview is the final approval; the Binance app may also ask them to confirm. `value` is always 0, so only gas is spent and nothing is transferred. Custos never asks for or accepts keys, seeds, mnemonics, or pairing codes, and stores no session. Other chains return an error.
- Hosted API: `POST /log-check` takes `{ chainId: 56, from, to, data, value, verdict, complete? }` (unknown fields and keys or seeds are rejected) and returns `{ activated, to, chainId, value, data, txHash, verdict, verdictCode, baw, bawExecute, message, instructions, safety, note }`. It uses the read-only `STATS_LIMIT` and writes nothing to KV. The skill helper prints the same with `node scripts/check.mjs log --chain 56 --from 0x... --to 0x... --data 0x --value 0 --verdict safe [--complete false]`; it only prints, and exits `4` when the wallet is not activated.

```bash
baw contract-call preview --binanceChainId 56 --from <agentic-wallet-address> --to 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945 --value 0 --inputData 0xdbfe3d6e<txHash><verdictCode as a 32-byte word> --json
baw contract-call execute --requestId <requestId from preview> --json
```

On chain 56, `custos_check` may add `activationHint` when `from` holds an Agent ID and is not activated. The lookup starts after the verdict, takes at most about 1.5 seconds, and cannot change the verdict. Its result stays in memory for a minute and is not written to KV. `POST /check` does not have the field.

- ChatGPT: Settings → Apps & Connectors → Advanced settings → turn on Developer mode, then Create a connector and paste the URL.
- Claude: Settings → Connectors → Add custom connector, and paste the URL. The first check asks you to sign in to Custos (OAuth). To use an API key instead, add a request header named `Authorization` with the value `Bearer <your Custos API key>`. Claude does not let you change request headers later, so to use another key, remove the connector and add it again. On Team and Enterprise plans, an owner adds custom connectors in Admin settings. The Free plan allows one custom connector.

With only the URL and no sign in, `custos_check` and `custos_check_signature` answer `401` and nothing is checked. If a client supports neither OAuth nor the `Authorization` header, run `custosprotocol-mcp` with `CUSTOS_API_KEY` instead.

Config snippets for Claude Desktop, Claude Code, Cursor, and other MCP clients are in `mcp/README.md`. The package is published on npm as `custosprotocol-mcp` (https://www.npmjs.com/package/custosprotocol-mcp).
