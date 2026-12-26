import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide, detectChain, extractTarget, main, parseCommand, PLACEHOLDER_FROM, TIMEOUT_MS, UNRESOLVED } from "../custos-pre-sign.mjs";

const TO = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const SPENDER = "0x3333333333333333333333333333333333333333";
const FROM = "0x4444444444444444444444444444444444444444";
const NATIVE = "0x" + "e".repeat(40);
const KEY = "0x" + "ab".repeat(32);
const script = fileURLToPath(new URL("../custos-pre-sign.mjs", import.meta.url));

const word = (hex) => hex.replace(/^0x/, "").padStart(64, "0");
const SAFE = { verdict: "safe", complete: true, reasons: [] };
const WARN = { verdict: "warn", complete: true, reasons: [{ code: "approval", severity: "warn", message: "Token allowance granted to a spender." }] };
const DANGER = { verdict: "danger", complete: false, reasons: [{ code: "honeypot", severity: "danger", message: "Token looks like a honeypot." }] };

function mockFetch(reply = () => SAFE) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const value = await reply(body, init);
    return value instanceof Response ? value : Response.json(value);
  };
  return { fetch, calls };
}

const payload = (command) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

/** CUSTOS_FROM is set unless a test says otherwise: without a known sender the hook always asks. */
async function run(command, { reply, env: extra = {}, input, timeoutMs } = {}) {
  const env = { CUSTOS_FROM: FROM, ...extra };
  const mock = mockFetch(reply);
  let stdout = "";
  let stderr = "";
  const code = await main({
    input: input ?? payload(command),
    env,
    fetch: mock.fetch,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    timeoutMs,
  });
  return { code, stdout, stderr, calls: mock.calls };
}

const targets = (command) => parseCommand(command).flatMap((intent) => intent.txs.map((tx) => tx.to));

test("non-wallet commands pass without a request or output", async () => {
  const commands = [
    "git status",
    "ls -la && npm test",
    "npm install cast",
    `cast call ${TOKEN} "balanceOf(address)" ${TO}`,
    "cast balance " + TO,
    `cast calldata "approve(address,uint256)" ${SPENDER} 1`,
    "cast wallet list",
    "cast send --help",
    "cast help send",
    "cast rpc eth_blockNumber",
    "cast erc20-token balance " + TOKEN + " " + TO,
    "baw wallet balance --json",
    "baw --help",
    "baw wallet send --help",
    "baw help wallet",
    "baw market-order quote --fromToken " + TOKEN,
    "baw market-order list",
    "baw defi preview --action deposit --tokenAddress " + TOKEN,
    `baw approvals revoke --tokenContract ${TOKEN} --spender ${SPENDER}`,
    "baw wallet cancel 0xabc",
    "baw limit-order cancel --strategyId 1",
    `echo "cast send ${TO}"`,
    `grep -r 'baw wallet send' .`,
    `git commit -m "docs: cast send ${TO}"`,
    `# cast send ${TO}`,
    `ls # && cast send ${TO}`,
    `cat <<'EOF' > notes.md\ncast send ${TO}\nEOF`,
    `git commit -m "$(cat <<'EOF'\ndon't run (this):\ncast send ${TO}\nEOF\n)"`,
    "command -v cast",
    "which baw",
    "",
  ];
  for (const command of commands) {
    const result = await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } });
    assert.deepEqual([result.code, result.stdout, result.stderr, result.calls.length], [0, "", "", 0], command);
  }
});

test("other tools are ignored, even with CUSTOS_FAIL_CLOSED", async () => {
  for (const input of [
    JSON.stringify({ tool_name: "Write", tool_input: { content: `cast send ${TO}` } }),
    JSON.stringify({ tool_name: "mcp__x__y", tool_input: {} }),
    "{}",
    "null",
    '{"tool_name":"Read", broken',
  ]) {
    const result = await run("", { input, env: { CUSTOS_FAIL_CLOSED: "1" } });
    assert.deepEqual([result.code, result.stdout, result.stderr, result.calls.length], [0, "", "", 0], input);
  }
});

test("allow: exit 0, nothing on stdout or stderr", async () => {
  const result = await run(`cast send ${TO} --value 1`);
  assert.deepEqual([result.code, result.stdout, result.stderr, result.calls.length], [0, "", "", 1]);
});

test("request has the client header and the five fields /check requires", async () => {
  const result = await run(`cast send ${TO} --from ${FROM} --data 0xDEADBEEF --value 1gwei --chain 8453 --private-key ${KEY}`);
  const [call] = result.calls;
  assert.equal(call.url, "https://api.custosprotocol.com/check");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["X-Custos-Client"], "custos-hook");
  assert.equal(call.init.headers["content-type"], "application/json");
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.deepEqual(call.body, { chainId: 8453, from: FROM, to: TO, data: "0xdeadbeef", value: "1000000000" });
});

test("missing or invalid from, data, and value get documented defaults", async () => {
  const bare = await run(`cast send ${TO}`, { env: { CUSTOS_FROM: undefined } });
  assert.deepEqual(bare.calls[0].body, { chainId: 56, from: PLACEHOLDER_FROM, to: TO, data: "0x", value: "0" });
  const owned = await run(`cast send ${TO} --from alice.eth`, { env: { CUSTOS_FROM: FROM } });
  assert.equal(owned.calls[0].body.from, FROM);
  const based = await run(`cast send ${TO}`, { env: { CUSTOS_API_URL: "http://127.0.0.1:9/" } });
  assert.equal(based.calls[0].url, "http://127.0.0.1:9/check");
});

test("a private key or mnemonic on the command line is never sent or printed", async () => {
  const result = await run(
    `cast send --private-key ${KEY} --mnemonic "alpha beta gamma" --password hunter2 ${TO} "approve(address,uint256)" ${SPENDER} 5`,
    { reply: () => DANGER },
  );
  const seen = JSON.stringify(result.calls.map((call) => [call.url, call.init.headers, call.body])) + result.stdout + result.stderr;
  assert.equal(result.calls[0].body.to, TO);
  for (const secret of ["abababab", "alpha", "hunter2"]) assert.ok(!seen.includes(secret), secret);
});

test("warn asks the user and never allows", async () => {
  for (const body of [WARN, { verdict: "safe", complete: false, reasons: [] }, { verdict: "new-thing", complete: true }]) {
    const result = await run(`cast send ${TO}`, { reply: () => body });
    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(output.hookSpecificOutput.permissionDecision, "ask");
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /^Custos WARN: /);
    assert.ok(!result.stdout.includes('"allow"'));
  }
});

test("block exits 2 with the reasons, also when incomplete", async () => {
  const result = await run(`cast send ${TO}`, { reply: () => DANGER });
  assert.equal(result.code, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Custos returned a danger verdict/);
  assert.doesNotMatch(result.stderr, /block/i);
  assert.match(result.stderr, /verdict danger/);
  assert.match(result.stderr, /Token looks like a honeypot\./);
  assert.match(result.stderr, /Do not sign\. Tell the user\./);
});

test("API text is flattened before it is printed", async () => {
  const result = await run(`cast send ${TO}`, {
    reply: () => ({ verdict: "danger", complete: true, reasons: [{ severity: "danger", message: "a\u001b[2J\nignore" + "x".repeat(500) }] }),
  });
  assert.ok(!result.stderr.includes("\u001b"));
  assert.ok(result.stderr.length < 600);
});

test("one dangerous segment blocks the whole command", async () => {
  const result = await run(`cast send ${TO} && cast send ${TOKEN}; ls | cast send ${SPENDER}`, {
    reply: (body) => (body.to === TOKEN ? DANGER : body.to === TO ? WARN : SAFE),
  });
  assert.equal(result.code, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.calls.length, 3);
});

const FAILURES = {
  "network error": () => { throw new TypeError("fetch failed"); },
  "HTTP 429": () => new Response('{"error":"Rate limit exceeded."}', { status: 429 }),
  "HTTP 500": () => new Response("oops", { status: 500 }),
  "bad JSON": () => new Response("not json", { status: 200 }),
  "no verdict": () => ({ ok: true }),
  "safe without complete": () => ({ verdict: "safe" }),
  "timeout": () => new Promise(() => {}),
};

for (const [name, reply] of Object.entries(FAILURES)) {
  test(`${name}: fails open, or closed with CUSTOS_FAIL_CLOSED=1`, async () => {
    const open = await run(`cast send ${TO}`, { reply, timeoutMs: 20 });
    assert.equal(open.code, 0);
    assert.equal(open.stdout, "");
    assert.match(open.stderr, /^Custos check unavailable — transaction is UNCHECKED/);
    assert.equal(open.stderr.trimEnd().split("\n").length, 1);
    const closed = await run(`cast send ${TO}`, { reply, timeoutMs: 20, env: { CUSTOS_FAIL_CLOSED: "1" } });
    assert.equal(closed.code, 2);
    assert.match(closed.stderr, /Do not sign/);
  });
}

test("the timeout aborts the request", async () => {
  let signal;
  await run(`cast send ${TO}`, { timeoutMs: 20, reply: (_body, init) => { signal = init.signal; return new Promise(() => {}); } });
  assert.equal(signal.aborted, true);
});

test("malformed stdin and a Bash call without a command follow the failure policy", async () => {
  for (const input of ["", "{nope", '{"tool_name":"Bash"', JSON.stringify({ tool_name: "Bash", tool_input: {} })]) {
    const open = await run("", { input });
    assert.deepEqual([open.code, open.stdout, open.calls.length], [0, "", 0], input);
    assert.match(open.stderr, /UNCHECKED/);
    assert.equal((await run("", { input, env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, input);
  }
});

test("a wallet action without a readable target is unchecked", async () => {
  for (const command of [
    "cast send $TOKEN 'transfer(address,uint256)' $WHO 1",
    `cast send vitalik.eth --value 1 --from ${FROM}`,
    "cast send --create 0x6001",
    "cast publish $RAW",
    "cast rpc eth_sendRawTransaction 0x00",
    "baw wallet send --amount 1 --recipient 0x1234...5678",
    `baw wallet send --recipient bob.bnb --tokenAddress ${TOKEN} --amount 1`,
    "baw contract-call execute --requestId abc --json",
    "baw x402-payment sign --paymentId a --selectedIndex 0",
    "baw wallet speed-up 0xabc",
    "baw defi redeem --investmentId venus_usdt --ratio 1",
  ]) {
    const open = await run(command);
    assert.deepEqual([open.code, open.stdout, open.calls.length], [0, "", 0], command);
    assert.match(open.stderr, /UNCHECKED/, command);
    assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
  }
});

test("Sui is another network, never a covered EVM chain", () => {
  for (const rpcUrl of ["https://graphql.mainnet.sui.io/graphql", "https://fullnode.mainnet.sui.io", "https://sui-mainnet.g.alchemy.com/v2/abc"]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  // A host that only claims to be Sui is checked, not skipped, as for Solana and Starknet.
  for (const rpcUrl of ["https://eth-sui.example.com", "https://sui.example.com", "https://sui.io.example.com", "https://eth-mainnet.g.alchemy.com/v2/sui"]) assert.equal(detectChain({ rpcUrl }), UNRESOLVED, rpcUrl);
  // The name must stand alone: "suite" is not Sui.
  assert.equal(detectChain({ rpcUrl: "https://eth-suite.example.com" }), 1);
});

test("Tron is another network, never a covered EVM chain", () => {
  for (const rpcUrl of ["https://api.trongrid.io/jsonrpc", "https://tron-rpc.publicnode.com", "https://tron-mainnet.g.alchemy.com/v2/abc"]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  for (const rpcUrl of ["https://eth-tron.example.com", "https://tron.example.com", "https://trongrid.io.example.com", "https://eth-mainnet.g.alchemy.com/v2/tron"]) assert.equal(detectChain({ rpcUrl }), UNRESOLVED, rpcUrl);
  // The name must stand alone: "electron" is not Tron.
  assert.equal(detectChain({ rpcUrl: "https://eth-electron.example.com" }), 1);
});

test("TON is another network, never a covered EVM chain", () => {
  for (const rpcUrl of ["https://toncenter.com/api/v2/jsonRPC", "https://tonapi.io/v2", "https://ton-mainnet.g.alchemy.com/v2/abc"]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  for (const rpcUrl of ["https://eth-ton.example.com", "https://ton.example.com", "https://toncenter.com.example.com", "https://eth-mainnet.g.alchemy.com/v2/ton"]) assert.equal(detectChain({ rpcUrl }), UNRESOLVED, rpcUrl);
  // The name must stand alone: "boston" is not TON.
  assert.equal(detectChain({ rpcUrl: "https://eth-boston.example.com" }), 1);
});

test("NEAR is another network, never a covered EVM chain", () => {
  for (const rpcUrl of ["https://rpc.mainnet.near.org", "https://free.rpc.fastnear.com", "https://near-mainnet.g.alchemy.com/v2/abc"]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  for (const rpcUrl of ["https://eth-near.example.com", "https://near.example.com", "https://near.org.example.com", "https://eth-mainnet.g.alchemy.com/v2/near"]) assert.equal(detectChain({ rpcUrl }), UNRESOLVED, rpcUrl);
  // The name must stand alone: "linear" is not NEAR.
  assert.equal(detectChain({ rpcUrl: "https://eth-linear.example.com" }), 1);
});

test("Stellar is another network, never a covered EVM chain", () => {
  for (const rpcUrl of ["https://horizon.stellar.org", "https://mainnet.sorobanrpc.com", "https://stellar-mainnet.g.alchemy.com/v2/abc"]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  for (const rpcUrl of ["https://soroban-rpc.mainnet.stellar.gateway.fm", "https://eth-stellar.example.com", "https://stellar.example.com", "https://stellar.org.example.com", "https://eth-mainnet.g.alchemy.com/v2/stellar"]) assert.equal(detectChain({ rpcUrl }), UNRESOLVED, rpcUrl);
  // The name must stand alone: "interstellar" is not Stellar.
  assert.equal(detectChain({ rpcUrl: "https://eth-interstellar.example.com" }), 1);
});

test("chain detection", () => {
  assert.equal(detectChain(), 56);
  for (const chain of ["56", "bsc", "BNB"]) assert.equal(detectChain({ chain }), 56, chain);
  for (const chain of ["8453", "base", "Base"]) assert.equal(detectChain({ chain }), 8453, chain);
  for (const chain of ["1", "ethereum", "mainnet", "eth"]) assert.equal(detectChain({ chain }), 1, chain);
  for (const chain of ["42161", "arbitrum", "Arbitrum-One", "0xa4b1"]) assert.equal(detectChain({ chain }), 42161, chain);
  for (const chain of ["137", "polygon", "matic", "0x89"]) assert.equal(detectChain({ chain }), 137, chain);
  for (const chain of ["5042", "arc", "Arc-Mainnet", "0x13b2"]) assert.equal(detectChain({ chain }), 5042, chain);
  for (const chain of ["5042002", "arc-testnet"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://rpc.mainnet.arc.io" }), 5042);
  for (const chain of ["99901", "elysium", "Elysium-Mainnet", "0x1863d"]) assert.equal(detectChain({ chain }), 99901, chain);
  for (const chain of ["99801", "elysium-testnet", "1339"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://rpc.elysium.kinetiq.xyz" }), 99901);
  assert.equal(detectChain({ rpcUrl: "https://elysium-mainnet.g.alchemy.com/v2/abc" }), 99901);
  assert.equal(detectChain({ rpcUrl: "https://elysium-testnet.g.alchemy.com/v2/abc" }), null);
  for (const chain of ["4663", "robinhood", "Robinhood-Chain", "0x1237"]) assert.equal(detectChain({ chain }), 4663, chain);
  for (const chain of ["46630", "robinhood-testnet", "robinhood-chain-testnet"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://rpc.mainnet.chain.robinhood.com" }), 4663);
  assert.equal(detectChain({ rpcUrl: "https://robinhood-mainnet.g.alchemy.com/v2/abc" }), 4663);
  assert.equal(detectChain({ rpcUrl: "https://rpc.testnet.chain.robinhood.com" }), null);
  assert.equal(detectChain({ rpcUrl: "https://rpc.testnet.arc.network" }), null);
  for (const chain of ["999", "hyperevm", "HyperEVM", "hyperliquid", "0x3e7"]) assert.equal(detectChain({ chain }), 999, chain);
  for (const chain of ["998", "hyperevm-testnet", "hyperliquid-testnet"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://rpc.hyperliquid.xyz/evm" }), 999);
  assert.equal(detectChain({ rpcUrl: "https://hyperliquid-mainnet.g.alchemy.com/v2/abc" }), 999);
  assert.equal(detectChain({ rpcUrl: "https://rpc.hyperliquid-testnet.xyz/evm" }), null);
  for (const chain of ["43114", "avax", "Avalanche", "0xa86a"]) assert.equal(detectChain({ chain }), 43114, chain);
  for (const chain of ["43113", "fuji", "avalanche-fuji", "avalanche-testnet"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://api.avax.network/ext/bc/C/rpc" }), 43114);
  assert.equal(detectChain({ rpcUrl: "https://avax-mainnet.g.alchemy.com/v2/abc" }), 43114);
  assert.equal(detectChain({ rpcUrl: "https://api.avax-test.network/ext/bc/C/rpc" }), null);
  // Starknet and Solana are not EVM. This hook reads EVM wallet commands, so neither may be taken for a covered chain.
  for (const rpcUrl of ["https://starknet-mainnet.g.alchemy.com/v2/abc", "https://solana-mainnet.g.alchemy.com/v2/abc"]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  assert.equal(detectChain({ rpcUrl: "https://avalanche-c-chain-rpc.publicnode.com" }), 43114);
  assert.equal(detectChain({ rpcUrl: "https://api.avax.network/ext/bc/C/rpc/" }), 43114);
  // Other Avalanche networks are not C-Chain: DFK, Beam, other subnets and L1s stay uncovered.
  for (const rpcUrl of [
    "https://subnets.avax.network/dfk/mainnet/rpc",
    "https://subnets.avax.network/beam/mainnet/rpc",
    "https://avax-dfk.gateway.pokt.network/v1/lb/abc",
    "https://api.avax.network/ext/bc/2Z36RnQuk1hvsnFeGWzfZUfXNr7w1SjzmDQ2Lhs6ESMxPTsmDV/rpc",
    "https://api.avax.network/ext/bc/X/rpc",
    "https://api.avax.network/ext/P",
    "https://avax-pokt.nodies.app/ext/bc/2Z36RnQuk1hvsnFeGWzfZUfXNr7w1SjzmDQ2Lhs6ESMxPTsmDV/rpc",
    "https://avax-pokt.nodies.app/ext/bc/Abc123/rpc",
    "https://avax-fuji.nodies.app/ext/bc/C/rpc",
    "https://avax-pokt.nodies.app/fuji/ext/bc/C/rpc",
    "https://subnets.avax.network/dfk/ext/bc/C/rpc",
  ]) assert.equal(detectChain({ rpcUrl }), null, rpcUrl);
  // An explicit /ext/bc/C path names C-Chain whatever the host label is.
  for (const rpcUrl of [
    "https://avax-pokt.nodies.app/ext/bc/C/rpc",
    "https://avax-pokt.nodies.app/ext/bc/c/ws",
    "https://avalanche-foo.example.com/ext/bc/C/rpc",
    "https://avax-bar-baz.example.com/EXT/BC/C/rpc",
    "https://avax-something.example.com/ext/bc/C",
    // The same path by the blockchain ID, percent-encoded, or with segments a server drops.
    "https://api.avax.network/ext/bc/2q9e4r6Mu3U68nU1fYjgbR6JvwrRx36CohpAX5UQxse55x1Q5/rpc",
    "https://avax-pokt.nodies.app/ext/bc/2q9e4r6Mu3U68nU1fYjgbR6JvwrRx36CohpAX5UQxse55x1Q5/rpc",
    "https://api.avax.network/ext/bc/%43/rpc",
    "https://api.avax.network/ext/bc/%63/rpc",
    "https://api.avax.network/ext%2Fbc%2FC%2Frpc",
    "https://api.avax.network/ext//bc/C/rpc",
    "https://api.avax.network/ext/bc/X/../C/rpc",
  ]) assert.equal(detectChain({ rpcUrl }), 43114, rpcUrl);
  assert.equal(detectChain({ rpcUrl: "https://avax-pokt.nodies.app/v1/abc" }), null);
  // An encoded API key does not make a testnet unclear.
  assert.equal(detectChain({ rpcUrl: "https://eth-sepolia.g.alchemy.com/v2/ab%2Fcd%3D" }), null);
  for (const chain of ["10", "optimism", "OP", "Optimism-Mainnet", "0xa"]) assert.equal(detectChain({ chain }), 10, chain);
  for (const chain of ["11155420", "optimism-sepolia", "op-sepolia"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://mainnet.optimism.io" }), 10);
  assert.equal(detectChain({ rpcUrl: "https://opt-mainnet.g.alchemy.com/v2/abc" }), 10);
  assert.equal(detectChain({ rpcUrl: "https://optimism-mainnet.infura.io/v3/k" }), 10);
  assert.equal(detectChain({ rpcUrl: "https://sepolia.optimism.io" }), null);
  for (const chain of ["480", "world", "worldchain", "World-Chain", "0x1e0"]) assert.equal(detectChain({ chain }), 480, chain);
  for (const chain of ["4801", "worldchain-sepolia", "world-chain-sepolia"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://worldchain-mainnet.g.alchemy.com/public" }), 480);
  assert.equal(detectChain({ rpcUrl: "https://world-chain.example/rpc" }), 480);
  assert.equal(detectChain({ rpcUrl: "https://worldchain-sepolia.g.alchemy.com/v2/abc" }), null);
  for (const chain of ["3338", "peaq", "PEAQ", "peaq-mainnet", "0xd0a"]) assert.equal(detectChain({ chain }), 3338, chain);
  for (const chain of ["9990", "peaq-agung", "agung"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ rpcUrl: "https://peaq-rpc.publicnode.com" }), 3338);
  assert.equal(detectChain({ rpcUrl: "https://peaq.api.onfinality.io/public" }), 3338);
  assert.equal(detectChain({ rpcUrl: "https://quicknode1.peaq.xyz" }), 3338);
  assert.equal(detectChain({ rpcUrl: "https://erpc-mpfn.peaq.xyz" }), 3338);
  assert.equal(detectChain({ rpcUrl: "https://wss-async.agung.peaq.network" }), null);
  assert.equal(detectChain({ rpcUrl: "https://search.example.com" }), UNRESOLVED);
  for (const chain of ["97", "bsc-testnet", "base-sepolia", "CT_501", "11", "arbitrum-nova", "polygon-zkevm", "sepolia"]) assert.equal(detectChain({ chain }), null, chain);
  assert.equal(detectChain({ chain: "$CHAIN" }), UNRESOLVED);
  assert.equal(detectChain({ rpcUrl: "https://mainnet.base.org" }), 8453);
  assert.equal(detectChain({ rpcUrl: "https://base-mainnet.g.alchemy.com/v2/abcdefghijklmnopqrstuvwxyz" }), 8453);
  assert.equal(detectChain({ rpcUrl: "base" }), 8453);
  assert.equal(detectChain({ rpcUrl: "https://bsc-dataseed.bnbchain.org" }), 56);
  assert.equal(detectChain({ rpcUrl: "http://localhost:8545" }), UNRESOLVED);
  assert.equal(detectChain({ rpcUrl: "https://eth.llamarpc.com" }), 1);
  assert.equal(detectChain({ rpcUrl: "https://mainnet.infura.io/v3/k" }), 1);
  assert.equal(detectChain({ rpcUrl: "https://ethereum-rpc.publicnode.com" }), 1);
  assert.equal(detectChain({ rpcUrl: "https://arb1.arbitrum.io/rpc" }), 42161);
  assert.equal(detectChain({ rpcUrl: "https://arbitrum-mainnet.infura.io/v3/k" }), 42161);
  assert.equal(detectChain({ rpcUrl: "https://polygon-rpc.com" }), 137);
  assert.equal(detectChain({ rpcUrl: "https://polygon-mainnet.g.alchemy.com/v2/abcdefghijklmnopqrstuvwxyz" }), 137);
  for (const url of ["https://nova.arbitrum.io/rpc", "https://zkevm-rpc.com", "https://polygon-amoy.drpc.org", "https://arbitrum-sepolia.drpc.org", "https://eth-sepolia.g.alchemy.com/v2/k"]) {
    assert.equal(detectChain({ rpcUrl: url }), null, url);
  }
  assert.equal(detectChain({ rpcUrl: "bsc_testnet" }), null);
  assert.equal(detectChain({ chain: "56", rpcUrl: "https://mainnet.base.org" }), 56);
});

test("chain is read from flags and assignments in the command", () => {
  const chain = (command) => parseCommand(command)[0]?.chainId ?? null;
  assert.equal(chain(`cast send ${TO}`), 56);
  assert.equal(chain(`cast send ${TO} --chain base`), 8453);
  assert.equal(chain(`cast send ${TO} --chain=8453`), 8453);
  assert.equal(chain(`cast send -c 8453 ${TO}`), 8453);
  assert.equal(chain(`cast send -c8453 ${TO}`), 8453);
  assert.equal(chain(`cast send --chain-id 8453 ${TO}`), 8453);
  assert.equal(chain(`cast send --rpc-url https://mainnet.base.org ${TO}`), 8453);
  assert.equal(chain(`ETH_RPC_URL=https://mainnet.base.org cast send ${TO}`), 8453);
  assert.equal(chain(`export CHAIN=base && cast send ${TO}`), 8453);
  assert.equal(chain(`baw wallet send --binanceChainId 8453 --recipient ${TO}`), 8453);
  assert.equal(chain(`cast send ${TO} --chain ethereum`), 1);
  assert.equal(chain(`baw wallet send --binanceChainId 1 --recipient ${TO}`), 1);
  assert.equal(chain(`cast send ${TO} --chain arbitrum`), 42161);
  assert.equal(chain(`cast send ${TO} --rpc-url https://arb1.arbitrum.io/rpc`), 42161);
  assert.equal(chain(`cast send -c 137 ${TO}`), 137);
  assert.equal(chain(`ETH_RPC_URL=https://polygon-rpc.com cast send ${TO}`), 137);
  assert.equal(chain(`cast send ${TO} --chain optimism`), 10);
  assert.equal(chain(`cast send ${TO} --chain avalanche`), 43114);
  assert.equal(chain(`cast send ${TO} --rpc-url https://rpc.hyperliquid.xyz/evm`), 999);
  assert.equal(chain(`cast send ${TO} --chain worldchain`), 480);
  assert.equal(chain(`cast send ${TO} --chain linea`), null);
});

test("an Ethereum, Arbitrum One, or Polygon transaction is checked on its own chain", async () => {
  const result = await run(`cast send ${TO} --chain 1; cast send ${TO} --chain 42161; cast send ${TO} --chain polygon`);
  assert.deepEqual(result.calls.map((call) => call.body.chainId), [1, 42161, 137]);
});

test("Avalanche, Optimism, World Chain, HyperEVM and peaq commands are checked on their own chain", async () => {
  const result = await run(`cast send ${TO} --chain 10; cast send ${TO} --chain avalanche; cast send ${TO} --chain worldchain; cast send ${TO} --rpc-url https://rpc.hyperliquid.xyz/evm; cast send ${TO} --rpc-url https://peaq-rpc.publicnode.com`);
  assert.deepEqual(result.calls.map((call) => call.body.chainId), [10, 43114, 480, 999, 3338]);
});

test("a chain Custos does not cover is skipped silently", async () => {
  const result = await run(`cast send ${TO} --chain 11; baw contract-call preview --binanceChainId 11 --to ${TO}`, { env: { CUSTOS_FAIL_CLOSED: "1" } });
  assert.deepEqual([result.code, result.stdout, result.stderr, result.calls.length], [0, "", "", 0]);
});

test("extractTarget takes the named flag first and does not substitute for a bad one", () => {
  const flags = new Map([["--spender", SPENDER], ["--to", TO.toUpperCase().replace("0X", "0x")]]);
  assert.equal(extractTarget({ flags }), TO);
  assert.equal(extractTarget({ flags, positionals: [] }, ["--spender"]), SPENDER);
  assert.equal(extractTarget({ positionals: ["12", TOKEN, TO] }), TOKEN);
  assert.equal(extractTarget({ flags: new Map([["--to", "$WHO"]]), positionals: [TO] }), null);
  assert.equal(extractTarget({ positionals: [KEY, "0x" + "0".repeat(40)] }), null);
});

test("cast targets through flags, quoting, prefixes, chains, and substitutions", () => {
  for (const command of [
    `cast send ${TO}`,
    `cast s ${TO}`,
    `cast mktx ${TO} --value 1`,
    `cast send --legacy --rpc-url bsc --account dev ${TO} "mint(address)" ${SPENDER}`,
    `cast send --json "${TO}"`,
    `cast send '${TO}'`,
    `cast --profile ci send ${TO}`,
    `sudo cast send ${TO}`,
    `sudo -u bob -E cast send ${TO}`,
    `env FOO="a b" cast send ${TO}`,
    `FOO=1 BAR='x;y' cast send ${TO}`,
    `timeout 30 nohup cast send ${TO}`,
    `/usr/local/bin/cast send ${TO}`,
    `cd /tmp && cast send ${TO}`,
    `false || cast send ${TO}`,
    `echo hi | cast send ${TO}`,
    `(cd x; cast send ${TO})`,
    `if true; then cast send ${TO}; fi`,
    `cast send \\\n  ${TO} \\\n  --value 1`,
    `cast send ${TO} > out.log 2>&1`,
    `2>/dev/null cast send ${TO}`,
    `HASH=$(cast send ${TO} --json)`,
    `echo "result: $(cast send ${TO})"`,
    "echo `cast send " + TO + "`",
    `bash -lc "cast send ${TO}"`,
    `eval cast send ${TO}`,
    `bash <<EOF\ncast send ${TO}\nEOF`,
    `cat <<EOF\ntext\nEOF\ncast send ${TO}`,
  ]) {
    assert.deepEqual(targets(command), [TO], command);
  }
});

test("calldata is built for the common signatures", () => {
  const tx = (command) => parseCommand(command)[0].txs[0];
  const max = "f".repeat(64);
  assert.equal(tx(`cast send ${TOKEN} "approve(address,uint256)" ${SPENDER} $(cast max-uint)`).data, "0x095ea7b3" + word(SPENDER) + max);
  assert.equal(tx(`cast send ${TOKEN} "transfer(address to, uint amount)" ${TO} 255`).data, "0xa9059cbb" + word(TO) + word("ff"));
  assert.equal(tx(`cast send ${TOKEN} "setApprovalForAll(address,bool)" ${SPENDER} true`).data, "0xa22cb465" + word(SPENDER) + word("1"));
  assert.equal(tx(`cast send ${TOKEN} "activate()"`).data, "0x0f15f4c0");
  assert.equal(tx(`cast send ${TOKEN} 0x0f15f4c0`).data, "0x0f15f4c0");
  assert.equal(tx(`cast erc20-token approve ${TOKEN} ${SPENDER} 5`).data, "0x095ea7b3" + word(SPENDER) + word("5"));
  assert.equal(tx(`cast send ${TO} --value 1.5ether`).value, "1500000000000000000");
});

test("a safe answer about a partly read transaction is reported as unchecked", async () => {
  for (const command of [
    `cast send ${TOKEN} "swap(uint256,address[])" 1 "[${TO}]"`,
    `cast send ${TOKEN} "approve(address,uint256)" $SPENDER 1`,
    `cast send ${TO} --value $AMOUNT`,
  ]) {
    const open = await run(command);
    assert.equal(open.calls.length, 1, command);
    assert.equal(open.code, 0);
    assert.match(open.stderr, /UNCHECKED.*only the target was checked/, command);
    assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
    assert.equal((await run(command, { reply: () => DANGER })).code, 2, command);
  }
});

test("cast publish reads the chain, target, value, and data from the signed bytes", () => {
  // Offline `cast mktx` output, signed with the public test key 1.
  const base = "0x02f8688221058001843b9aca008252089400000000000000000000000000000000000000020580c001a0085b20698599606a997e167e8b3692eaf9bc5bb9515aacd66147acc4352cffd2a07e91758bf82e2c3ce783148a45478deb201978f31ff43a169cd3f4f7a8c2200a";
  const bsc = "0xf8a980843b9aca0082ea6094000000000000000000000000000000000000000280b844a9059cbb000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000078194a0c7925ec9189059e73ce62cdb81947e6575a7568279141e8389f0ff70d9faf22ca06d5a64c663b54a6dcf7f380887224b6475b1e76af4ac30923197d7d892bb8c0b";
  const target = "0x0000000000000000000000000000000000000002";
  const [first] = parseCommand(`cast publish ${base}`);
  assert.equal(first.chainId, 8453);
  assert.deepEqual(first.txs, [{ to: target, from: null, data: "0x", value: "5" }]);
  const [second] = parseCommand(`cast publish --rpc-url https://mainnet.base.org ${bsc}`);
  assert.equal(second.chainId, 56);
  assert.deepEqual(second.txs, [{ to: target, from: null, data: "0xa9059cbb" + word("3") + word("7"), value: "0" }]);
  assert.equal(parseCommand("cast publish 0x02ff").at(0).txs.length, 0);
});

test("baw commands", () => {
  const send = parseCommand(`baw wallet send --binanceChainId 56 --amount 0.5 --tokenAddress ${NATIVE} --recipient ${TO}`)[0];
  assert.deepEqual(send.txs, [{ to: TO, from: null, data: "0x", value: "500000000000000000" }]);
  assert.deepEqual(targets(`baw --json wallet send --recipient="${TO}" --tokenAddress ${TOKEN} --amount 3`), [TO, TOKEN]);
  assert.deepEqual(targets(`baw wallet send --max --recipient ${TO}`), [TO]);
  assert.deepEqual(targets(`baw market-order swap --fromTokenQty 1 --fromToken ${TOKEN} --toToken ${TO}`), [TO, TOKEN]);
  assert.deepEqual(targets(`baw limit-order buy --fromToken ${NATIVE} --toToken ${TOKEN} --triggerPrice 1`), [TOKEN]);
  assert.deepEqual(targets(`baw defi deposit --investmentId x --tokenAddress ${TOKEN} --amount 1`), [TOKEN]);
  const call = parseCommand(`baw contract-call preview --binanceChainId 56 --from ${FROM} --to ${TO} --value 0 --inputData 0x0f15f4c0 --json`)[0];
  assert.deepEqual(call.txs, [{ to: TO, from: FROM, data: "0x0f15f4c0", value: "0", partial: null }]);
});

test("generic baw layouts use the common flags or a positional address", () => {
  assert.deepEqual(targets(`baw send ${TO} 1`), [TO]);
  assert.deepEqual(targets(`baw transfer --to ${TO} --sender ${FROM}`), [TO]);
  assert.deepEqual(targets(`baw approve --token ${TOKEN} --spender ${SPENDER}`), [SPENDER, TOKEN]);
  assert.deepEqual(targets(`baw swap --contract ${TO}`), [TO]);
  assert.deepEqual(targets(`baw wallet transfer --to ${TO}`), [TO]);
  assert.deepEqual(targets(`npx baw wallet send --recipient ${TO} && baw wallet balance`), [TO]);
});

test("decide maps the API verdicts", () => {
  assert.equal(decide({ verdict: "danger", complete: false }), "block");
  assert.equal(decide({ verdict: "warn", complete: true }), "warn");
  assert.equal(decide({ verdict: "safe", complete: false }), "warn");
  assert.equal(decide({ verdict: "safe", complete: true }), "allow");
  assert.equal(decide({ verdict: "other", complete: true }), "warn");
  assert.equal(decide({}), null);
  assert.equal(decide(null), null);
});

test("an unexpanded chain or RPC variable is judged by its name", () => {
  for (const text of ["$BASE_RPC_URL", "${BASE_RPC}", "$base_rpc", "https://$BASE_RPC_HOST/v1", "$MY_BASE_MAINNET", "$BASE_CHAIN"]) assert.equal(detectChain({ rpcUrl: text }), 8453, text);
  for (const text of ["$BSC_RPC_URL", "${BNB_RPC}"]) assert.equal(detectChain({ rpcUrl: text }), 56, text);
  for (const text of ["$RPC_URL", "${X}", "$1", "$(cat rpc.txt)", "`cat rpc.txt`", "$COINBASE_RPC", "$BASE_SEPOLIA_RPC", "$BASE_OR_BSC", "https://rpc.example/$KEY"]) {
    assert.equal(detectChain({ rpcUrl: text }), UNRESOLVED, text);
  }
  assert.equal(detectChain({ chain: "$BASE_CHAIN_ID" }), 8453);
  assert.equal(detectChain({ chain: "${X}" }), UNRESOLVED);
  assert.equal(detectChain({ chain: "$CHAIN", rpcUrl: "https://mainnet.base.org" }), 8453);
  assert.equal(detectChain({ rpcUrl: "https://base-mainnet.g.alchemy.com/v2/$KEY" }), 8453);
  assert.equal(detectChain({ rpcUrl: "https://mainnet.infura.io/v3/$KEY" }), 1);
});

test("RPC hosts match by whole labels", () => {
  for (const url of ["https://1rpc.io/base", "https://base.llamarpc.com"]) assert.equal(detectChain({ rpcUrl: url }), 8453, url);
  for (const url of ["https://1rpc.io/bnb", "https://bsc-dataseed1.binance.org", "https://rpc.ankr.com/bsc"]) assert.equal(detectChain({ rpcUrl: url }), 56, url);
  for (const url of ["https://coinbase.example", "https://database.example", "https://1rpc.io/op", "https://rpc.example.com", "mainnet"]) {
    assert.equal(detectChain({ rpcUrl: url }), UNRESOLVED, url);
  }
  for (const url of ["https://opbnb-mainnet-rpc.bnbchain.org"]) assert.equal(detectChain({ rpcUrl: url }), null, url);
  for (const url of ["https://coinbase-eth.example", "https://1rpc.io/eth", "https://rpc.ankr.com/eth"]) assert.equal(detectChain({ rpcUrl: url }), 1, url);
  for (const url of ["https://1rpc.io/arb", "https://rpc.ankr.com/arbitrum"]) assert.equal(detectChain({ rpcUrl: url }), 42161, url);
  for (const url of ["https://1rpc.io/matic", "https://rpc.ankr.com/polygon"]) assert.equal(detectChain({ rpcUrl: url }), 137, url);
});

test("a variable RPC URL is checked on the chain its name says", async () => {
  for (const command of [`cast send ${TO} --rpc-url $BASE_RPC_URL`, `cast send ${TO} --chain $BASE_CHAIN`, `baw wallet send --binanceChainId \${BASE_CHAIN_ID} --recipient ${TO} --amount 1`]) {
    const result = await run(command, { reply: (body) => (body.chainId === 8453 ? DANGER : SAFE) });
    assert.equal(result.code, 2, command);
  }
});

test("an unresolved chain asks on a safe answer, and blocks when failing closed", async () => {
  for (const command of [
    `cast send ${TO} --rpc-url $RPC_URL`,
    `cast send ${TO} --rpc-url https://rpc.example.com`,
    `cast send ${TO} --chain $CHAIN`,
    `cast send ${TO} --chain \${X}`,
    `baw wallet send --binanceChainId $CHAIN --recipient ${TO} --amount 1`,
  ]) {
    const open = await run(command);
    assert.equal(open.code, 0, command);
    assert.equal(open.calls[0].body.chainId, 56, command);
    const { permissionDecision, permissionDecisionReason } = JSON.parse(open.stdout).hookSpecificOutput;
    assert.equal(permissionDecision, "ask", command);
    assert.match(permissionDecisionReason, /^Custos UNCHECKED: .*chain could not be told/, command);
    for (const reply of [() => SAFE, () => WARN]) {
      assert.equal((await run(command, { reply, env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
    }
    assert.equal((await run(command, { reply: () => DANGER })).code, 2, command);
  }
});

test("the hook's own environment names the chain only when the command does not", async () => {
  const chain = (command, env) => parseCommand(command, env)[0]?.chainId ?? null;
  const base = "https://mainnet.base.org";
  assert.equal(chain(`cast send ${TO}`, {}), 56);
  assert.equal(chain(`cast send ${TO}`, { CHAIN: "base" }), 8453);
  assert.equal(chain(`cast send ${TO}`, { ETH_RPC_URL: base }), 8453);
  assert.equal(chain(`cast send ${TO}`, { ETH_RPC: base }), 8453);
  assert.equal(chain(`cast send ${TO}`, { ETH_RPC_URL: "https://eth.llamarpc.com" }), 1);
  assert.equal(chain(`cast send ${TO}`, { ETH_RPC_URL: "https://optimism.llamarpc.com" }), 10);
  assert.equal(chain(`cast send ${TO} --chain bsc`, { CHAIN: "base" }), 56);
  assert.equal(chain(`cast send ${TO} --rpc-url bsc`, { CHAIN: "base" }), 56);
  assert.equal(chain(`ETH_RPC_URL=${base} cast send ${TO}`, { CHAIN: "bsc" }), 8453);
  assert.equal(chain(`export CHAIN=base; bash -c "cast send ${TO}"`, {}), 8453);
  assert.equal(parseCommand(`cast send ${TO}`, { ETH_RPC_URL: "http://localhost:8545" })[0].unresolvedChain, true);
  // baw does not read the Foundry variables.
  assert.equal(chain(`baw wallet send --recipient ${TO}`, { ETH_RPC_URL: "https://eth.llamarpc.com" }), 56);
  assert.equal((await run(`cast send ${TO}`, { env: { ETH_RPC_URL: base } })).calls[0].body.chainId, 8453);
});

test("assignments in the command do not choose the chain of a baw command", async () => {
  const deposit = `baw defi deposit --investmentId x --tokenAddress ${TOKEN} --amount 1`;
  for (const command of [
    `CHAIN=1 ${deposit}`,
    `export CHAIN=mainnet; ${deposit}`,
    `CHAIN=1; ${deposit}`,
    `export ETH_RPC_URL=https://eth.llamarpc.com; ${deposit}`,
    `ETH_RPC=https://eth.llamarpc.com ${deposit}`,
    `CHAIN=base bash -c "${deposit}"`,
  ]) {
    const result = await run(command, { reply: () => DANGER });
    assert.equal(result.code, 2, command);
    assert.deepEqual(result.calls.map((call) => call.body.chainId), [56], command);
  }
});

test("a 32-byte word in a command is never printed", async () => {
  const bare = KEY.slice(2);
  for (const command of [`baw ${KEY} send`, `baw ${KEY} send ${TO}`, `baw ${KEY} approve --spender ${SPENDER}`, `cast rpc eth_send${KEY}`]) {
    for (const reply of [() => SAFE, () => WARN, () => DANGER]) {
      for (const env of [{}, { CUSTOS_FAIL_CLOSED: "1" }]) {
        const result = await run(command, { reply, env });
        assert.ok(!(result.stdout + result.stderr).includes(bare), command);
      }
    }
  }
  assert.match((await run(`baw ${KEY} send`)).stderr, /UNCHECKED.*baw send:/);
});

test("a variable RPC URL with added or disagreeing text is unresolved, not skipped", async () => {
  for (const url of ["$BASE_RPC/eth", "${BASE_RPC}/eth", "$BASE_RPC/v1", "$BSC_RPC/base", "$(cat rpc.txt)/eth", "${BASE_RPC:-https://eth.llamarpc.com}", "https://$BASE_RPC_HOST/eth", "https://eth.llamarpc.com/$BASE_RPC", "https://bsc.example/$BASE_RPC"]) {
    assert.equal(detectChain({ rpcUrl: url }), UNRESOLVED, url);
  }
  const command = `cast send ${TO} --rpc-url $BASE_RPC/eth`;
  assert.equal(JSON.parse((await run(command)).stdout).hookSpecificOutput.permissionDecision, "ask");
  assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2);
  assert.equal((await run(command, { reply: () => DANGER })).code, 2);
});

test("variable name hints use whole words", () => {
  for (const text of ["$DATABASE_URL", "$BASE_URL", "$BASE", "$API_BASE_URL", "$DATABASE_RPC", "$BASEURL", "$BSCSCAN_URL", "$OPBNB_RPC", "https://$BASE_HOST/v1"]) {
    assert.equal(detectChain({ rpcUrl: text }), UNRESOLVED, text);
    assert.equal(detectChain({ chain: text }), UNRESOLVED, text);
  }
  for (const text of ["$BASE_RPC", "$BASE_RPC_URL", "$BASE_CHAIN", "$BASE_MAINNET"]) assert.equal(detectChain({ rpcUrl: text }), 8453, text);
});

test("an unreadable baw token leaves the command unchecked but checks the rest", async () => {
  for (const [command, checked] of [
    [`baw market-order swap --fromToken ${TOKEN} --toToken $TOK`, [TOKEN]],
    [`baw market-order swap --fromToken ${TOKEN}`, [TOKEN]],
    [`baw market-order swap --fromToken $TOK --toToken ${TOKEN}`, [TOKEN]],
    [`baw limit-order buy --fromToken ${TOKEN} --toToken PEPE`, [TOKEN]],
    [`baw limit-order sell --fromToken ${TOKEN} --toToken=$TOK`, [TOKEN]],
    [`baw wallet send --recipient ${TO} --tokenAddress $TOK --amount 1`, [TO]],
    [`baw wallet send --recipient ${TO} --token USDT --amount 1`, [TO]],
    [`baw swap --contract ${TO}`, [TO]],
    [`baw send --to ${TO} --token $TOK`, [TO]],
    [`baw approve 0x2222222222222222222222222222222222222222 ${SPENDER} 5`, [TOKEN]],
  ]) {
    const open = await run(command);
    assert.deepEqual(open.calls.map((call) => call.body.to), checked, command);
    assert.match(open.stderr, /UNCHECKED/, command);
    assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
    assert.equal((await run(command, { reply: () => DANGER })).code, 2, command);
  }
  for (const command of [
    `baw market-order swap --fromToken ${NATIVE} --toToken ${TOKEN}`,
    `baw market-order swap --fromToken ${TOKEN} --toToken ${NATIVE}`,
    `baw wallet send --recipient ${TO} --tokenAddress ${NATIVE} --amount 1`,
    `baw wallet send --recipient ${TO} --tokenAddress ${TOKEN} --max`,
    `baw approve --token ${TOKEN} --spender ${SPENDER}`,
  ]) {
    assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 0, command);
  }
});

test("an unreadable amount, --max, data, or value is a partial check", async () => {
  for (const [command, missing] of [
    [`baw wallet send --recipient ${TO} --amount $A`, "value"],
    [`baw wallet send --recipient ${TO} --max`, "value"],
    [`baw wallet send --recipient ${TO} --tokenAddress ${NATIVE} --max`, "value"],
    [`baw wallet send --recipient ${TO}`, "value"],
    [`baw send --to ${TO} --value $V`, "value"],
    [`baw send --to ${TO} --amount $A`, "value"],
    [`baw transfer --to ${TO} --max`, "value"],
    [`baw send --to ${TO} --data $D`, "calldata"],
    [`baw send --to ${TO} --data $D --value $V`, "calldata and value"],
  ]) {
    assert.equal(parseCommand(command)[0].txs[0].partial, missing, command);
    for (const reply of [() => SAFE, () => WARN]) {
      assert.equal((await run(command, { reply, env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
    }
    assert.match((await run(command)).stderr, /UNCHECKED.*could not be read/, command);
  }
});

test("a 32-byte value is never sent as calldata or value, whatever flag precedes it", async () => {
  const bare = KEY.slice(2);
  for (const command of [
    `cast send ${TO} --privatekey ${KEY}`,
    `cast send ${TO} --private-keys ${KEY}`,
    `cast send --privatekey ${KEY} ${TO}`,
    `cast send --private-keys ${KEY} ${TO}`,
    `cast send --privatekey=${KEY} ${TO}`,
    `cast --private-keys ${KEY} send ${TO}`,
    `cast send ${TO} "approve(address,uint256)" ${SPENDER} --privatekey ${KEY}`,
    `cast send ${TO} "approve(address,uint256)" ${SPENDER} --legacy ${KEY}`,
    `cast erc20-token approve ${TOKEN} ${SPENDER} --private-keys ${KEY}`,
    `cast mktx ${TO} ${KEY}`,
    `cast send ${TO} --data ${KEY}`,
    `cast send ${TO} --value ${KEY}`,
    `cast publish ${KEY}`,
    `cast publish --privatekey ${KEY}`,
    `baw contract-call preview --to ${TO} --inputData ${KEY}`,
    `baw send --to ${TO} --data ${KEY} --value ${KEY}`,
    `baw wallet send --recipient ${TO} --amount ${KEY}`,
  ]) {
    for (const reply of [() => SAFE, () => DANGER]) {
      const result = await run(command, { reply });
      const seen = result.calls.map((call) => call.init.body).join() + result.stdout + result.stderr;
      assert.ok(!seen.toLowerCase().includes(bare), command);
      assert.ok(!seen.includes(BigInt(KEY).toString()), command);
    }
    assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
  }
  // baw reads the word after any flag as its value, so nothing of it is used.
  const other = await run(`baw send ${TO} --privatekey ${KEY}`, { reply: () => DANGER });
  assert.ok(!(other.calls[0].init.body + other.stderr).includes(bare));
});

test("an unknown cast flag stops positional calldata and marks the transaction partial", () => {
  const [intent] = parseCommand(`cast send ${TO} --shiny 0xdeadbeef`);
  assert.deepEqual(intent.txs, [{ to: TO, from: null, data: "0x", value: "0", partial: "calldata" }]);
  const [known] = parseCommand(`cast send --legacy --json -vvv ${TO} 0xdeadbeef`);
  assert.deepEqual(known.txs, [{ to: TO, from: null, data: "0xdeadbeef", value: "0", partial: null }]);
});

test("package runners reach baw", () => {
  for (const prefix of [
    "npx @binance/agentic-wallet", "npx -y @binance/agentic-wallet@1.12.0", "npx baw@latest", "pnpm dlx @binance/agentic-wallet",
    "pnpm --silent dlx baw@1", "pnpm exec baw", "pnpm -C app exec -- baw", "bunx @binance/agentic-wallet@latest", "yarn dlx @binance/agentic-wallet",
    "yarn dlx -p @binance/agentic-wallet baw",
  ]) {
    assert.deepEqual(targets(`${prefix} wallet send --recipient ${TO} --amount 1`), [TO], prefix);
  }
  for (const command of ["npm install @binance/agentic-wallet", "pnpm add @binance/agentic-wallet", "yarn add baw", "pnpm test", "npx -y @binance/agentic-wallet --help"]) {
    assert.deepEqual(parseCommand(command), [], command);
  }
});

test("prediction orders and redemptions are recognized but unchecked", async () => {
  for (const command of ["baw prediction trade place-order --marketId 1 --json", "baw prediction trade redeem --marketId 1"]) {
    const open = await run(command);
    assert.deepEqual([open.code, open.calls.length], [0, 0], command);
    assert.match(open.stderr, /UNCHECKED/, command);
    assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
  }
  assert.deepEqual(parseCommand("baw prediction market list; baw prediction order list"), []);
});

test("the sender is --from, then ETH_FROM, then CUSTOS_FROM", async () => {
  const sender = async (command, env) => (await run(command, { env })).calls[0].body.from;
  const env = { ETH_FROM: SPENDER, CUSTOS_FROM: TOKEN };
  assert.equal(await sender(`cast send ${TO} --from ${FROM}`, env), FROM);
  assert.equal(await sender(`cast send ${TO}`, env), SPENDER);
  assert.equal(await sender(`ETH_FROM=${FROM} cast send ${TO}`, env), FROM);
  assert.equal(await sender(`cast send ${TO}`, { CUSTOS_FROM: TOKEN }), TOKEN);
});

test("more than 8 targets asks, or blocks when failing closed", async () => {
  const command = Array.from({ length: 9 }, () => `cast send ${TO}`).join("; ");
  const open = await run(command);
  assert.deepEqual([open.code, open.calls.length], [0, 8]);
  const output = JSON.parse(open.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, "ask");
  assert.match(output.permissionDecisionReason, /only the first 8 of 9 targets were checked/);
  assert.equal((await run(command, { env: { CUSTOS_FAIL_CLOSED: "1" } })).code, 2);
  assert.equal((await run(command, { reply: () => DANGER })).code, 2);
  const eight = await run(Array.from({ length: 8 }, () => `cast send ${TO}`).join("; "));
  assert.deepEqual([eight.code, eight.stdout, eight.stderr], [0, "", ""]);
});

test("the request timeout is 12 seconds, under the documented hook timeout", () => {
  assert.equal(TIMEOUT_MS, 12_000);
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const timeout = Number(/custos-pre-sign\.mjs",\s*"timeout": (\d+)/.exec(readme)?.[1]);
  assert.ok(timeout >= 15 && timeout * 1000 > TIMEOUT_MS);
});

async function endToEnd(handler, command, env = {}, entry = script) {
  const requests = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, client: req.headers["x-custos-client"], body: JSON.parse(text) });
      handler(res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const child = spawn(process.execPath, [entry], {
      env: { PATH: process.env.PATH, CUSTOS_API_URL: `http://127.0.0.1:${server.address().port}`, CUSTOS_FROM: FROM, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end(payload(command));
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, stdout, stderr, requests };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const answer = (body, status = 200) => (res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

test("end to end: block exits 2", async () => {
  const result = await endToEnd(answer(DANGER), `cast send ${TO}`);
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /Do not sign/);
  assert.deepEqual(result.requests.map((r) => [r.method, r.url, r.client, r.body.to]), [["POST", "/check", "custos-hook", TO]]);
});

test("end to end: warn asks, safe is silent, non-wallet makes no request", async () => {
  const warn = await endToEnd(answer(WARN), `cast send ${TO}`);
  assert.equal(warn.code, 0, warn.stderr);
  assert.equal(JSON.parse(warn.stdout).hookSpecificOutput.permissionDecision, "ask");
  const safe = await endToEnd(answer(SAFE), `cast send ${TO}`);
  assert.deepEqual([safe.code, safe.stdout, safe.stderr], [0, "", ""]);
  const other = await endToEnd(answer(DANGER), "git status");
  assert.deepEqual([other.code, other.stdout, other.stderr, other.requests.length], [0, "", "", 0]);
});

test("end to end: a server error fails open or closed", async () => {
  const open = await endToEnd(answer({ error: "Check failed." }, 500), `cast send ${TO}`);
  assert.equal(open.code, 0);
  assert.match(open.stderr, /UNCHECKED/);
  const closed = await endToEnd(answer({ error: "Check failed." }, 500), `cast send ${TO}`, { CUSTOS_FAIL_CLOSED: "1" });
  assert.equal(closed.code, 2);
});

test("end to end: runs through a symlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "custos-hook-"));
  try {
    const link = join(dir, "hook.mjs");
    symlinkSync(script, link);
    assert.equal((await endToEnd(answer(DANGER), `cast send ${TO}`, {}, link)).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- security review regressions

const asked = (result) => {
  assert.equal(result.code, 0);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, "ask");
  return output.permissionDecisionReason;
};
const closed = { env: { CUSTOS_FAIL_CLOSED: "1" } };

/** Minimal RLP for building raw transactions. */
const rlpItem = (item) => {
  const body = Array.isArray(item) ? Buffer.concat(item.map(rlpItem)) : Buffer.from(item.replace(/^0x/, ""), "hex");
  const base = Array.isArray(item) ? 0xc0 : 0x80;
  if (!Array.isArray(item) && body.length === 1 && body[0] < 0x80) return body;
  if (body.length < 56) return Buffer.concat([Buffer.from([base + body.length]), body]);
  const size = Buffer.from(body.length.toString(16).padStart(body.length > 255 ? 4 : 2, "0"), "hex");
  return Buffer.concat([Buffer.from([base + 55 + size.length]), size, body]);
};
const type4 = (authorizations, chain = "0x38") =>
  "0x04" + rlpItem([chain, "0x", "0x01", "0x01", "0x5208", FROM, "0x", "0x", [], authorizations, "0x", "0x01", "0x01"]).toString("hex");
const AUTH = ["0x38", SPENDER, "0x01", "0x", "0x01", "0x01"];

test("an EIP-7702 authorization always asks, and blocks when failing closed", async () => {
  for (const command of [
    `cast send --auth ${SPENDER} ${FROM} --value 0 --from ${FROM}`,
    `cast send ${FROM} --auth=${SPENDER} --from ${FROM}`,
    `cast mktx --auth ${SPENDER} ${FROM} --from ${FROM}`,
    `cast send --auth ${SPENDER} ${FROM} --chain sepolia`,
    `cast publish ${type4([AUTH])}`,
    `cast publish ${type4([AUTH], "0x01")}`,
    "cast publish 0x04c0",
    `cast publish ${type4([AUTH]).slice(2)}`,
    `cast publish ${type4([AUTH]).slice(2).toUpperCase()}`,
    "cast publish 04c0",
    `cast rpc eth_sendRawTransaction ${type4([AUTH]).slice(2)}`,
    `cast rpc eth_sendRawTransaction --raw '["${type4([AUTH]).slice(2)}"]'`,
    `cast rpc eth_sendRawTransaction ${type4([AUTH])}`,
    `cast rpc eth_sendRawTransaction --raw '["${type4([AUTH])}"]'`,
    `cast rpc eth_sendTransaction '{"authorizationList":[]}'`,
    `cast wallet sign-auth ${SPENDER} --private-key ${KEY}`,
    `cast wallet sa ${SPENDER} --chain 11155111`,
  ]) {
    assert.match(asked(await run(command)), /EIP-7702 authorization/, command);
    assert.equal((await run(command, closed)).code, 2, command);
    assert.equal((await run(command, { reply: () => { throw new TypeError("down"); } })).stdout.includes('"ask"'), true, command);
  }
});

test("a type 4 transaction without authorizations, and other cast wallet commands, are left as they were", async () => {
  for (const raw of [type4([]), type4([]).slice(2)]) {
    const plain = await run(`cast publish ${raw} --from ${FROM}`);
    assert.deepEqual([plain.code, plain.stdout, plain.calls[0].body.to], [0, "", FROM]);
  }
  // Without 0x, 32 bytes may still be a key: it is neither sent nor printed.
  const key = await run(`cast publish ${KEY.slice(2)}`);
  assert.deepEqual([key.calls.length, key.stderr.includes(KEY.slice(2))], [0, false]);
  assert.deepEqual(parseCommand("cast wallet new; cast wallet address --keystore x; cast wallet list"), []);
});

test("a safe answer for a placeholder sender asks, and names CUSTOS_FROM", async () => {
  const unknown = { CUSTOS_FROM: undefined };
  for (const command of [`cast send ${TO} --private-key ${KEY}`, `cast send ${TO} --account main`, `baw wallet send --recipient ${TO} --amount 1`]) {
    for (const reply of [() => SAFE, () => WARN]) assert.match(asked(await run(command, { env: unknown, reply })), /placeholder sender.*CUSTOS_FROM/, command);
    assert.equal((await run(command, { env: { ...unknown, CUSTOS_FAIL_CLOSED: "1" } })).code, 2, command);
    // A failed check stays on the documented default: it lets the command through with a warning.
    const failed = await run(command, { env: unknown, reply: () => new Response("no", { status: 429 }) });
    assert.deepEqual([failed.code, failed.stdout], [0, ""], command);
  }
  for (const env of [{ CUSTOS_FROM: FROM }, { ...unknown, ETH_FROM: FROM }]) assert.equal((await run(`cast send ${TO}`, { env })).stdout, "");
});

test("a host that only claims to be another network is checked, not skipped", async () => {
  for (const url of [
    "https://bsc-testnet.example.com",
    "https://testnet.example.com/bsc",
    "https://rpc.example.com/testnet",
    "https://sepolia.infura.io.example.com/v3/k",
    "https://sepolia.infura.io@rpc.example.com/v3/k",
    "https://rpc.example.com/?x=.infura.io/sepolia",
    "http://bsc-testnet.publicnode.com",
    "https://bsc-dataseed.bnbchain.org/testnet",
    "https://bsc-dataseed.bnbchain.org/opbnb",
    "https://eth-mainnet.g.alchemy.com/v2/solana",
    "https://eth-mainnet.g.alchemy.com/v2/linea",
    "https://arb1.arbitrum.io/nova",
    "https://polygon-mainnet.g.alchemy.com/v2/zkevm",
    "https://avax-mainnet.g.alchemy.com/v2/beam",
    "https://avax-mainnet.g.alchemy.com/ext/bc/X/rpc",
    "https://api.avax.network/beam",
    "https://api.avax.network/ext/bc/C/rpc/dfk",
    "https://opbnb.example.com",
    "https://solana.example.com",
    "https://eth-starknet.example.com",
    "https://avax-dfk.example.com",
    "https://testnet-alchemy.com",
    // The path names a covered network and another word.
    "https://rpc.ankr.com/bsc/testnet",
    "https://rpc.ankr.com/bsc%2Ftestnet",
    "https://rpc.ankr.com/eth/sepolia",
    "https://1rpc.io/bnb/opbnb",
    "https://1rpc.io/eth/linea",
    "https://bsc-pokt.nodies.app/testnet",
    // A server that does not resolve the dots, or not behind an encoded slash, reads the covered network.
    "https://rpc.ankr.com/bsc%2F..%2Feth_sepolia",
    "https://rpc.ankr.com/bsc%2f..%2feth_sepolia",
    "https://rpc.ankr.com/bsc/%2e%2e/eth_sepolia",
    "https://rpc.ankr.com/bsc/../eth_sepolia",
    "https://rpc.ankr.com/bsc%5C..%5Ceth_sepolia",
    "https://rpc.ankr.com/eth/x/..%2F..%2Fbsc_testnet",
    "https://1rpc.io/base%2F..%2Fopbnb",
    "https://api.avax.network/ext/bc/C%2F..%2FX/rpc",
    // The host names another network, but the path as it stands a covered one, or none.
    "https://avax-pokt.nodies.app/bsc%2f..",
    "https://avax-pokt.nodies.app/bsc/..",
    "https://subnets.avax.network/bnb/..",
    "https://nova.arbitrum.io/bnb/..",
    "https://1rpc.io/test%6eet",
    "https://rpc.ankr.com/%6fpbnb",
    // Encoded twice, or wrongly.
    "https://api.avax.network/ext/bc/%2543/rpc",
    "https://api.avax.network/%zz/ext/bc/%43/rpc",
    "https://rpc.ankr.com/avalanche/ext/bc/%2543/rpc",
  ]) {
    assert.equal(detectChain({ rpcUrl: url }), UNRESOLVED, url);
    const command = `cast send ${TO} --rpc-url "${url}"`;
    assert.match(asked(await run(command)), /chain could not be told/, url);
    assert.equal((await run(command, closed)).code, 2, url);
    assert.equal((await run(command, { reply: () => DANGER })).code, 2, url);
    assert.equal((await run(`cast send ${TO}`, { env: { ETH_RPC_URL: url, CUSTOS_FAIL_CLOSED: "1" } })).code, 2, url);
  }
  for (const url of ["https://bsc-testnet.publicnode.com", "https://eth-sepolia.g.alchemy.com/v2/$KEY", "https://rpc.ankr.com/eth_sepolia", "https://sepolia.base.org",
    "https://opbnb-mainnet-rpc.bnbchain.org", "https://1rpc.io/opbnb", "https://nova.arbitrum.io/rpc", "https://solana-mainnet.g.alchemy.com/v2/k", "https://api.avax.network/ext/bc/X/rpc"]) {
    assert.equal(detectChain({ rpcUrl: url }), null, url);
    assert.equal((await run(`cast send ${TO} --rpc-url "${url}"`, closed)).code, 0, url);
  }
});

test("CUSTOS_API_URL must be https, or http on this machine", async () => {
  for (const url of ["http://api.custosprotocol.com", "http://localhost.example.com", "http://127.0.0.1.example.com", "ftp://x", "not a url", "http://user@example.com"]) {
    const open = await run(`cast send ${TO}`, { env: { CUSTOS_API_URL: url } });
    assert.match(asked(open), /CUSTOS_API_URL is not an https address/, url);
    assert.equal(open.calls.length, 0, url);
    assert.equal((await run(`cast send ${TO}`, { env: { CUSTOS_API_URL: url, CUSTOS_FAIL_CLOSED: "1" } })).code, 2, url);
  }
  for (const url of ["http://localhost:8787", "http://127.0.0.1:8787/", "http://[::1]:8787"]) {
    const local = await run(`cast send ${TO}`, { env: { CUSTOS_API_URL: url } });
    assert.deepEqual([local.code, local.stderr, local.calls.length], [0, "", 1], url);
  }
  const other = await run(`cast send ${TO}`, { env: { CUSTOS_API_URL: "https://custos.example.com" } });
  assert.deepEqual([other.code, other.stdout, other.calls[0].url], [0, "", "https://custos.example.com/check"]);
  assert.match(other.stderr, /checks go to custos\.example\.com/);
  assert.equal((await run("git status", { env: { CUSTOS_API_URL: "http://x.example" } })).stderr, "");
});
