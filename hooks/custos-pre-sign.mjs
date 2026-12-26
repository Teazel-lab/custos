#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: ask Custos about a BSC (56), Base (8453), Ethereum (1),
 * Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999),
 * Avalanche (43114), Optimism (10), World Chain (480), or peaq (3338) wallet command
 * before Bash runs it. No dependencies. Node 18 or newer.
 *
 * It only reads the command text and calls POST /check. It never runs the command, never
 * signs or sends anything, never spawns a process, never writes a file, and never reads a wallet key.
 * It never answers permissionDecision "allow", so it cannot skip a confirmation.
 *
 *   danger                  exit 2, the reason goes to stderr, Claude Code blocks the call
 *   warn, or complete false stdout JSON with permissionDecision "ask"
 *   unresolved chain, no    "ask", or exit 2 with CUSTOS_FAIL_CLOSED=1
 *   known sender, an EIP-7702
 *   authorization, more than
 *   8 targets, or a
 *   CUSTOS_API_URL that is
 *   not https
 *   safe and complete       exit 0, no output
 *   could not check         exit 0 with a stderr warning, or exit 2 with CUSTOS_FAIL_CLOSED=1
 *
 * It does not send a Custos API key. The hosted API answers 401 without one, which counts as
 * "could not check".
 *
 * Heuristic. It reads literal text, so variables, aliases, scripts, and other wallets are
 * not seen. Recognized:
 *   baw   wallet send, market-order swap, limit-order buy|sell, contract-call preview|execute,
 *         defi deposit|redeem|lp-add|lp-remove|claim, wallet speed-up, sign-message execute,
 *         x402-payment sign, prediction trade place-order|redeem, and generic
 *         send|transfer|approve|swap layouts
 *   cast  send, mktx, publish, erc20-token transfer|approve|mint|burn|permit, batch-send,
 *         batch-mktx, rpc eth_send*, wallet sign-auth
 * `approvals revoke`, `wallet cancel`, and `limit-order cancel` only withdraw something and pass.
 *
 * /check requires chainId, from, to, data, and value. What the command does not say is sent
 * as: from = ETH_FROM (cast), CUSTOS_FROM, or the placeholder 0x…0001, data = 0x, value = 0.
 * A 32-byte value is the size of a private key and is never sent as calldata or value.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DEFAULT_API_URL = "https://api.custosprotocol.com";
export const PLACEHOLDER_FROM = "0x0000000000000000000000000000000000000001";
export const TIMEOUT_MS = 12_000;
/** detectChain's answer when a chain or RPC was given but cannot be told apart. */
export const UNRESOLVED = "unresolved";
const MAX_CHECKS = 8;
const MAX_DEPTH = 6;
const UNAVAILABLE = "Custos check unavailable — transaction is UNCHECKED";
const NATIVE = "0x" + "e".repeat(40);
const ZERO = "0x" + "0".repeat(40);
const MAX_UINT = (1n << 256n) - 1n;

// ---------------------------------------------------------------- shell reading

/**
 * Splits shell text into simple commands: { words, heredoc }. Quotes and escapes are removed.
 * $(…) and backticks are read as commands of their own and stay in the word as written.
 * Comments, redirections, and here-document bodies are not words.
 */
function scan(src, start, closer, out, depth) {
  let i = start;
  let words = [];
  let word = null;
  let redirect = null;
  let parens = 0;
  const pending = [];
  let segment = { words, heredoc: "" };

  const add = (text) => { word = (word ?? "") + text; };
  const endWord = () => {
    if (word === null) return;
    if (redirect === "heredoc" || redirect === "heredoc-tabs") pending.push({ end: word, tabs: redirect === "heredoc-tabs", segment });
    else if (!redirect) words.push(word);
    redirect = null;
    word = null;
  };
  const endSegment = () => {
    endWord();
    redirect = null;
    if (words.length) out.push(segment);
    words = [];
    segment = { words, heredoc: "" };
  };
  const substitution = (from) => {
    // from points at "$(" or "`". Returns the index after the closing character.
    const tick = src[from] === "`";
    let end;
    if (depth >= MAX_DEPTH) end = src.length;
    else end = scan(src, from + (tick ? 1 : 2), tick ? "`" : ")", out, depth + 1);
    add(src.slice(from, end));
    return end;
  };

  while (i < src.length) {
    const c = src[i];
    if (closer && c === closer && (c !== ")" || parens === 0)) {
      endSegment();
      return i + 1;
    }
    if (c === "\\") {
      if (src[i + 1] !== "\n") add(src[i + 1] ?? "");
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      add(src.slice(i + 1, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end + 1;
    } else if (c === '"') {
      add("");
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && '"\\$`\n'.includes(src[i + 1] ?? "")) {
          if (src[i + 1] !== "\n") add(src[i + 1]);
          i += 2;
        } else if (src[i] === "`" || (src[i] === "$" && src[i + 1] === "(")) {
          i = substitution(i);
        } else {
          add(src[i]);
          i += 1;
        }
      }
      i += 1;
    } else if (c === "`" || (c === "$" && src[i + 1] === "(")) {
      i = substitution(i);
    } else if (c === "#" && word === null) {
      while (i < src.length && src[i] !== "\n") i += 1;
    } else if (c === "\n") {
      endSegment();
      i += 1;
      for (const doc of pending.splice(0)) {
        const body = [];
        while (i < src.length) {
          const nl = src.indexOf("\n", i);
          const line = src.slice(i, nl < 0 ? src.length : nl);
          i = nl < 0 ? src.length : nl + 1;
          if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
          body.push(line);
        }
        doc.segment.heredoc = body.join("\n");
        // `bash <<EOF` has nothing but the shell in its words, and the body is what runs.
        if (depth < MAX_DEPTH && isShell(doc.segment.words)) scan(doc.segment.heredoc, 0, null, out, depth + 1);
      }
    } else if (c === "<" || c === ">") {
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      if (src.startsWith("<<<", i)) { redirect = "file"; i += 3; }
      else if (src.startsWith("<<-", i)) { redirect = "heredoc-tabs"; i += 3; }
      else if (src.startsWith("<<", i)) { redirect = "heredoc"; i += 2; }
      else {
        redirect = "file";
        i += 1;
        while (src[i] === ">" || src[i] === "&" || src[i] === "|") i += 1;
      }
    } else if (c === "&" && src[i + 1] === ">") {
      endWord();
      i += 1;
    } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      if (c === "(") parens += 1;
      if (c === ")" && parens > 0) parens -= 1;
      endSegment();
      i += 1;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i += 1;
    } else {
      add(c);
      i += 1;
    }
  }
  endSegment();
  return i;
}

export function splitCommands(command) {
  const out = [];
  scan(String(command), 0, null, out, 0);
  return out;
}

function baseName(word) {
  return word.slice(word.lastIndexOf("/") + 1);
}

function isShell(words) {
  const { rest } = unwrap(words);
  return /^(?:ba|z|da|k)?sh$/.test(baseName(rest[0] ?? "")) && !rest.slice(1).some((w) => !w.startsWith("-"));
}

const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{"]);
/** Commands that run the command after them, with the flags of theirs that take a value. */
const WRAPPERS = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-r", "-t", "-U", "-D"],
  doas: ["-u", "-C"],
  env: ["-u", "-C", "--unset", "--chdir"],
  nohup: [],
  setsid: [],
  command: [],
  builtin: [],
  exec: ["-a"],
  time: ["-o", "-f"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  gtimeout: ["-s", "-k", "--signal", "--kill-after"],
  nice: ["-n"],
  stdbuf: ["-i", "-o", "-e"],
  xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s"],
  npx: ["-p", "--package"],
  bunx: ["-p", "--package"],
};
/** Package managers that are wrappers only with these subcommands, and their flags that take a value. */
const RUNNERS = {
  pnpm: { subcommands: ["dlx", "exec"], flags: ["-C", "--dir", "-F", "--filter", "--package"] },
  yarn: { subcommands: ["dlx"], flags: ["--cwd", "-p", "--package"] },
  bun: { subcommands: ["x"], flags: ["--cwd", "-p", "--package"] },
};
/** `baw` by its command or package name, with or without a version. */
const BAW_PACKAGE = /^(?:@binance\/agentic-wallet|baw)(?:@[^/]*)?$/;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;

/** Strips keywords, assignments, and wrappers. `env` holds the assignments that were seen. */
function unwrap(words) {
  const env = {};
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    const assignment = ASSIGNMENT.exec(word);
    if (assignment) { env[assignment[1]] = assignment[2]; i += 1; continue; }
    if (KEYWORDS.has(word)) { i += 1; continue; }
    const name = baseName(word);
    if (Object.hasOwn(RUNNERS, name)) {
      const { subcommands, flags } = RUNNERS[name];
      const skip = (from) => {
        let at = from;
        while (at < words.length && words[at].startsWith("-")) at += flags.includes(words[at]) ? 2 : 1;
        return at;
      };
      const at = skip(i + 1);
      if (!subcommands.includes(words[at])) break;
      i = skip(at + 1);
      continue;
    }
    if (!Object.hasOwn(WRAPPERS, name)) break;
    i += 1;
    while (i < words.length && words[i].startsWith("-")) {
      // `command -v cast` only looks the name up.
      if (name === "command" && /^-[vV]/.test(words[i])) return { rest: [], env };
      i += WRAPPERS[name].includes(words[i]) ? 2 : 1;
    }
    if (name === "timeout" || name === "gtimeout") i += 1;
  }
  return { rest: words.slice(i), env };
}

const WORD32 = /^0x[0-9a-fA-F]{64}$/;

/**
 * Separates flags from positionals. `takesValue(flag)` says whether the next word belongs to it.
 * With `isSwitch`, a flag that is neither is unknown: a 32-byte word after it may be a key,
 * so it is dropped.
 */
function readArgs(args, takesValue, shortAttached = "", isSwitch = null) {
  const flags = new Map();
  const positionals = [];
  let unknown = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") { positionals.push(...args.slice(i + 1)); break; }
    if (!/^-(?:-[A-Za-z]|[A-Za-z])/.test(arg)) { positionals.push(arg); continue; }
    const equals = arg.indexOf("=");
    const attached = !arg.startsWith("--") && arg.length > 2 && shortAttached.includes(arg[1]);
    const name = equals > 0 ? arg.slice(0, equals) : attached ? arg.slice(0, 2) : arg;
    const strange = isSwitch !== null && !takesValue(name) && !isSwitch(name);
    if (strange) unknown = true;
    if (equals > 0) flags.set(name, arg.slice(equals + 1));
    else if (attached) flags.set(name, arg.slice(2));
    else if (takesValue(arg) && i + 1 < args.length) { flags.set(arg, args[i + 1]); i += 1; }
    else {
      flags.set(arg, true);
      if (strange && WORD32.test(args[i + 1] ?? "")) i += 1;
    }
  }
  return { flags, positionals, unknown };
}

function flag(flags, ...names) {
  for (const name of names) {
    const value = flags.get(name);
    if (typeof value === "string") return value;
  }
  return undefined;
}

// ---------------------------------------------------------------- chain, address, amount

const BSC_NAMES = new Set(["56", "0x38", "bsc", "bnb", "binance", "bnb-chain", "bnb-smart-chain", "binance-smart-chain", "bsc-mainnet", "bsc_mainnet"]);
const BASE_NAMES = new Set(["8453", "0x2105", "base", "base-mainnet", "base_mainnet"]);
const ETH_NAMES = new Set(["1", "0x1", "eth", "ethereum", "mainnet", "eth-mainnet", "eth_mainnet", "ethereum-mainnet"]);
const ARB_NAMES = new Set(["42161", "0xa4b1", "arb", "arb1", "arbitrum", "arbitrum-one", "arbitrum_one", "arb-mainnet", "arbitrum-mainnet"]);
const POLYGON_NAMES = new Set(["137", "0x89", "polygon", "matic", "polygon-pos", "polygon-mainnet", "polygon_mainnet", "matic-mainnet"]);
const ARC_NAMES = new Set(["5042", "0x13b2", "arc", "arc-mainnet", "arc_mainnet", "circle-arc"]);
/** Kinetiq's Elysium (Hyperliquid L2). Not Vulcan Forged's Elysium (1339), which stays uncovered. */
const ELYSIUM_NAMES = new Set(["99901", "0x1863d", "elysium", "elysium-mainnet", "elysium_mainnet", "kinetiq-elysium"]);
/** Robinhood Chain (Arbitrum Orbit L2 on Ethereum). Its testnet (46630) stays uncovered. */
const ROBINHOOD_NAMES = new Set(["4663", "0x1237", "robinhood", "robinhood-chain", "robinhood_chain", "robinhood-mainnet", "robinhood-chain-mainnet"]);
/** HyperEVM (Hyperliquid's EVM). Its testnet stays uncovered. */
const HYPEREVM_NAMES = new Set(["999", "0x3e7", "hyperevm", "hyperliquid", "hyperevm-mainnet", "hyperliquid-mainnet"]);
/** Avalanche C-Chain. Its testnet (Fuji, 43113) stays uncovered. */
const AVAX_NAMES = new Set(["43114", "0xa86a", "avax", "avalanche", "avax-mainnet", "avalanche-mainnet", "avalanche-c-chain"]);
/** OP Mainnet. Its testnet stays uncovered. */
const OPTIMISM_NAMES = new Set(["10", "0xa", "op", "optimism", "op-mainnet", "op_mainnet", "optimism-mainnet", "optimism_mainnet", "opt-mainnet"]);
/** World Chain. Its testnet stays uncovered. */
const WORLD_NAMES = new Set(["480", "0x1e0", "world", "worldchain", "world-chain", "worldchain-mainnet", "world-chain-mainnet"]);
/** peaq mainnet (3338). Its agung testnet (9990) stays uncovered. */
const PEAQ_NAMES = new Set(["3338", "0xd0a", "peaq", "peaq-mainnet", "peaq_mainnet"]);
const TESTNET = /testnet|sepolia|goerli|holesky|chapel|prebsc|fuji|avax-test|amoy|mumbai|agung/;
const OTHER_NETWORK = /(?:^|[^a-z])(?:solana|starknet|sui|tron|trongrid|ton|toncenter|tonapi|near|fastnear|stellar|soroban|sorobanrpc|linea|scroll|zksync)(?:[^a-z]|$)/;
const BSC_TOKENS = ["bsc", "bnb", "binance", "bnbchain"];
const ARB_TOKENS = ["arb", "arb1", "arbitrum"];
const POLYGON_TOKENS = ["polygon", "matic"];
const ETH_TOKENS = ["eth", "ethereum"];
/** Circle's Arc mainnet RPC is rpc.mainnet.arc.io. Its testnet names itself testnet and is caught above. */
const ARC_TOKENS = ["arc"];
/** rpc.elysium.kinetiq.xyz and elysium-mainnet.g.alchemy.com. Its testnet names itself testnet and is caught above. */
const ELYSIUM_TOKENS = ["elysium"];
/** rpc.mainnet.chain.robinhood.com and robinhood-mainnet.g.alchemy.com. Its testnet names itself testnet and is caught above. */
const ROBINHOOD_TOKENS = ["robinhood"];
/** rpc.hyperliquid.xyz/evm. The testnet host names itself testnet and is caught above. */
const HYPEREVM_TOKENS = ["hyperevm", "hyperliquid"];
/** api.avax.network and avax-mainnet.g.alchemy.com. */
const AVAX_TOKENS = ["avax", "avalanche"];
/** mainnet.optimism.io and opt-mainnet.g.alchemy.com. */
const OPTIMISM_TOKENS = ["optimism", "opt"];
/** worldchain-mainnet.g.alchemy.com. */
const WORLD_TOKENS = ["worldchain"];
/** peaq-rpc.publicnode.com, peaq.api.onfinality.io and quicknode.peaq.xyz. The agung testnet is caught above. */
const PEAQ_TOKENS = ["peaq"];
/** Networks that share a name with a covered one: Arbitrum Nova, Polygon zkEVM. */
const SIBLING_TOKENS = ["nova", "zkevm"];
/** Avalanche subnets and L1s that are not C-Chain (DFK, Beam and others). */
const AVAX_OTHER_TOKENS = ["subnet", "subnets", "l1", "l1s", "dfk", "beam", "dexalot", "lamina1", "henesys", "shrapnel", "gunzilla", "uptn", "numbers", "kopi", "domain", "mapo"];
/** Words that may follow avax- or avalanche- in a host label of the C-Chain itself. */
const AVAX_PLAIN_WORDS = new Set(["mainnet", "c", "chain", "cchain", "rpc", "api", "archive", "full", "node", "public", "evm", "ws", "http", "https"]);
/** True for C-Chain; false for another Avalanche network that only shares the name. */
function isAvaxCChain(name, tokens) {
  if (tokens.some((token) => AVAX_OTHER_TOKENS.includes(token))) return false;
  const bc = /\/ext\/bc\/([^/]+)/.exec(name);
  if (bc && bc[1] !== "c") return false;
  // An explicit C-Chain path names 43114 whatever the host label is. A testnet was rejected earlier.
  if (/\/ext\/bc\/c(?:\/|$)/.test(name)) return true;
  // Any other node API path (/ext/P, /ext/X, /ext/info) is not the C-Chain RPC.
  if (/\/ext(?:\/|$)/.test(name)) return false;
  const host = name.split("/")[0];
  for (const label of host.split(".")) {
    const m = /^(?:avax|avalanche)-(.+)$/.exec(label);
    if (m && !m[1].split("-").every((word) => AVAX_PLAIN_WORDS.has(word))) return false;
  }
  return true;
}
/** The host names another Avalanche network, or it is Avalanche's own node API with the path of another chain. */
function isOtherAvaxHost(host, name, tokens, unclear) {
  if (!isAvaxCChain(host, tokens)) return true;
  // Encoded twice or wrongly: which chain the server reads there cannot be told.
  if (unclear || name.includes("%")) return false;
  return isUnder(host, ["avax.network"]) && /\/ext(?:\/|$)/.test(name) && !/\/ext\/bc\/c(?:\/|$)/.test(name);
}
const isUnexpanded = (text) => /[$`]/.test(text);

/** `base` is an everyday word (BASE_URL), so it names the chain only right before one of these. */
const AFTER_BASE = new Set(["rpc", "chain", "mainnet"]);

/** A hint from the names of the variables in the text. The values are not looked up. */
function chainFromVariable(text) {
  const names = [...String(text).matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((match) => match[1].toLowerCase());
  if (names.some((name) => TESTNET.test(name))) return UNRESOLVED;
  const words = names.map((name) => name.split(/[_-]+/));
  const base = words.some((parts) => parts.some((part, i) => part === "base" && AFTER_BASE.has(parts[i + 1])));
  const bsc = words.some((parts) => parts.includes("bsc") || parts.includes("bnb"));
  // A BSC name that also says `base` anywhere is not clear either.
  if (bsc) return words.some((parts) => parts.includes("base")) ? UNRESOLVED : 56;
  return base ? 8453 : UNRESOLVED;
}

/** One or more variables or substitutions at the start of a text. */
const LEADING_VARIABLES = /^(?:\$\{[^}]*\}|\$\([^)]*\)|`[^`]*`|\$\w+)+/;

/**
 * A URL with unexpanded parts. Text added after a leading variable, or literal text that
 * says something else than the variable names, leaves the chain unresolved.
 */
function chainFromRpc(url) {
  const raw = String(url);
  if (!isUnexpanded(raw)) return chainFromLiteral(raw);
  const leading = LEADING_VARIABLES.exec(raw)?.[0];
  if (leading && leading.length < raw.length) return UNRESOLVED;
  const literal = chainFromLiteral(raw);
  const hint = chainFromVariable(raw);
  if (literal === UNRESOLVED) return hint;
  return hint === UNRESOLVED || hint === literal ? literal : UNRESOLVED;
}

/**
 * RPC providers and network operators whose host names say which network they serve. Anyone can put the word
 * `testnet` in a host name of their own, so only these are believed when they name a chain that is not checked.
 */
const NAMED_HOSTS = [
  "alchemy.com", "infura.io", "publicnode.com", "drpc.org", "quiknode.pro", "nodereal.io", "nodies.app", "ankr.com", "blastapi.io",
  "onfinality.io", "llamarpc.com", "1rpc.io", "pokt.network", "bnbchain.org", "binance.org", "base.org", "arbitrum.io", "optimism.io",
  "polygon.technology", "zkevm-rpc.com", "avax.network", "avax-test.network", "arc.network", "arc.io", "kinetiq.xyz", "robinhood.com",
  "hyperliquid.xyz", "hyperliquid-testnet.xyz", "peaq.network", "peaq.xyz", "linea.build", "scroll.io", "zksync.io", "solana.com", "starknet.io", "sui.io", "trongrid.io", "tron.network", "toncenter.com", "tonapi.io", "near.org", "fastnear.com", "stellar.org", "sorobanrpc.com",
];
/** Of those, the ones that choose the network by the path. */
const PATH_HOSTS = ["ankr.com", "nodies.app", "1rpc.io"];

/** The host of an encrypted RPC URL, or null. Read with the URL parser, so user info cannot pass for a host. */
function rpcHost(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "wss:" ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

const isUnder = (host, domains) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`));

/**
 * Null (not covered, so nothing to check) only when the name can be believed. Otherwise the chain is unresolved.
 * `names(host)` says whether the host itself names the other network. A word in the path counts only on PATH_HOSTS, and
 * not when the URL also names a covered network (`mixed`), such as rpc.ankr.com/bsc/testnet.
 */
function uncovered(raw, isUrl, names, mixed) {
  // A name from foundry.toml, such as bsc_testnet. It is the user's own setting.
  if (!isUrl) return null;
  const host = rpcHost(raw);
  if (host === null || !isUnder(host, NAMED_HOSTS)) return UNRESOLVED;
  return names(host) || (isUnder(host, PATH_HOSTS) && !mixed) ? null : UNRESOLVED;
}

/** The blockchain ID of the Avalanche C-Chain, which its node API takes in place of `C`. Lower case, like the text it is compared with. */
const AVAX_C_CHAIN_ID = "2q9e4r6mu3u68nu1fyjgbr6jvwrrx36cohpax5uqxse55x1q5";

/**
 * A path that servers do not all read the same way: an encoded slash or a backslash may or may not separate two parts, and
 * `..` may or may not take one away. It can then name a covered network after all, so it is never a reason to skip a check.
 */
const isUnclearPath = (path) => /%2f|%5c|\\/i.test(path) || path.replace(/%2e/gi, ".").split("/").includes("..");

/** The path of an RPC URL as a server reads it: percent-encoding undone, empty and dot segments resolved, C-Chain by its letter. */
function pathParts(path) {
  let text = path;
  try {
    text = decodeURIComponent(path).toLowerCase();
  } catch {
    // Not valid percent-encoding. It is read as it is.
  }
  const parts = [];
  for (const part of text.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part === AVAX_C_CHAIN_ID && parts.at(-1) === "bc" ? "c" : part);
  }
  return parts;
}

/**
 * The chain a literal name or URL says. A path that is written oddly can be read as it stands or as `pathParts` does, so the
 * check is only skipped when both readings name a network that is not covered.
 */
function chainFromLiteral(raw) {
  const chain = readLiteral(raw, pathParts);
  return chain === null && readLiteral(raw, (path) => path.split("/")) !== null ? UNRESOLVED : chain;
}

/** Matches whole host labels and path words, so `coinbase` is not `base`. */
function readLiteral(raw, split) {
  const text = raw.toLowerCase();
  // Only the host and short path parts. A long path part is usually an API key.
  const match = /^[a-z]+:\/\/(?:[^/@]*@)?([^/?#]*)([^?#]*)/.exec(text);
  const parts = match ? [match[1], ...split(match[2]).filter((part) => part.length <= 20)] : text.split("/");
  const name = parts.filter((part) => !isUnexpanded(part)).join("/");
  // Where the path chooses the network, a part of the URL that names a covered one contradicts the word that names another.
  const unclear = match !== null && isUnclearPath(match[2]);
  const mixed = match !== null && parts.length > 1 && (unclear || parts.some((part) => part.includes("%") || typeof chainFromLiteral(part) === "number"));
  const other = (names) => uncovered(raw, match !== null, names, mixed);
  const labels = (text) => text.split(/[^a-z0-9]+/);
  if (TESTNET.test(name)) return other((host) => TESTNET.test(host));
  const tokens = labels(name);
  // opBNB is chain 204, though its public RPC sits under bnbchain.
  if (tokens.includes("opbnb")) return other((host) => labels(host).includes("opbnb"));
  if (tokens.includes("base")) return 8453;
  if (tokens.some((token) => BSC_TOKENS.includes(token))) return 56;
  if (tokens.some((token) => SIBLING_TOKENS.includes(token))) return other((host) => labels(host).some((token) => SIBLING_TOKENS.includes(token)));
  if (tokens.some((token) => ARB_TOKENS.includes(token))) return 42161;
  if (tokens.some((token) => POLYGON_TOKENS.includes(token))) return 137;
  if (tokens.some((token) => ARC_TOKENS.includes(token))) return 5042;
  if (tokens.some((token) => ELYSIUM_TOKENS.includes(token))) return 99901;
  if (tokens.some((token) => ROBINHOOD_TOKENS.includes(token))) return 4663;
  if (tokens.some((token) => HYPEREVM_TOKENS.includes(token))) return 999;
  if (tokens.some((token) => AVAX_TOKENS.includes(token))) return isAvaxCChain(name, tokens) ? 43114 : other((host) => isOtherAvaxHost(host, name, labels(host), unclear));
  if (tokens.some((token) => OPTIMISM_TOKENS.includes(token))) return 10;
  if (tokens.some((token, i) => WORLD_TOKENS.includes(token) || (token === "world" && tokens[i + 1] === "chain"))) return 480;
  if (tokens.some((token) => PEAQ_TOKENS.includes(token))) return 3338;
  if (OTHER_NETWORK.test(name)) return other((host) => OTHER_NETWORK.test(host));
  // Infura's Ethereum host is mainnet.infura.io; other Infura networks name themselves first.
  if (tokens.some((token) => ETH_TOKENS.includes(token)) || name.startsWith("mainnet.infura.io")) return 1;
  return UNRESOLVED;
}

/**
 * 56, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338, null for a chain Custos does not cover, or UNRESOLVED. Nothing said means 56.
 * An RPC URL gives null only when its host is one that can be believed (NAMED_HOSTS).
 * An explicit chain wins over the RPC URL. An unexpanded variable is judged by its name.
 */
export function detectChain({ chain, rpcUrl } = {}) {
  const hasRpc = typeof rpcUrl === "string" && rpcUrl !== "";
  if (typeof chain === "string" && chain !== "") {
    if (isUnexpanded(chain)) {
      const hint = chainFromVariable(chain);
      return hint === UNRESOLVED && hasRpc ? chainFromRpc(rpcUrl) : hint;
    }
    const name = chain.trim().toLowerCase();
    if (BSC_NAMES.has(name)) return 56;
    if (BASE_NAMES.has(name)) return 8453;
    if (ETH_NAMES.has(name)) return 1;
    if (ARB_NAMES.has(name)) return 42161;
    if (POLYGON_NAMES.has(name)) return 137;
    if (ARC_NAMES.has(name)) return 5042;
    if (ELYSIUM_NAMES.has(name)) return 99901;
    if (ROBINHOOD_NAMES.has(name)) return 4663;
    if (HYPEREVM_NAMES.has(name)) return 999;
    if (AVAX_NAMES.has(name)) return 43114;
    if (OPTIMISM_NAMES.has(name)) return 10;
    if (WORLD_NAMES.has(name)) return 480;
    if (PEAQ_NAMES.has(name)) return 3338;
    return null;
  }
  return hasRpc ? chainFromRpc(rpcUrl) : 56;
}

/** The first source that says anything about the chain decides it. */
function chainFrom(...sources) {
  return detectChain(sources.find((source) => source.chain || source.rpcUrl));
}

const envChain = (env) => ({ chain: env.CHAIN, rpcUrl: env.ETH_RPC_URL || env.ETH_RPC });

/**
 * An unresolved chain is checked as 56 and marked, so the answer does not count as a check. An EIP-7702 authorization
 * is reported on every chain: one signed for chain 0 is valid on all of them.
 */
function onChain(chain, intent) {
  if (chain === null) return intent.delegated ? { ...intent, txs: [], unchecked: null, chainId: null } : null;
  return chain === UNRESOLVED ? { ...intent, chainId: 56, unresolvedChain: true } : { ...intent, chainId: chain };
}

function asAddress(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
  const address = value.toLowerCase();
  return address === ZERO ? null : address;
}

function tokenAddress(value) {
  const address = asAddress(value);
  return address === NATIVE ? null : address;
}

/**
 * The call target: the first named flag that is present, else the first positional that is
 * an address. A named flag that is not an address (a name, a $variable) gives null rather
 * than letting some other address stand in for it.
 */
export function extractTarget({ flags = new Map(), positionals = [] }, names = ["--to", "--recipient", "--contract", "--tokenContract", "--token", "--tokenAddress", "--spender", "--toToken"]) {
  for (const name of names) {
    if (flags.has(name)) return asAddress(flags.get(name));
  }
  for (const item of positionals) {
    const address = asAddress(item);
    if (address) return address;
  }
  return null;
}

const UNITS = { "": 0, wei: 0, gwei: 9, ether: 18, eth: 18 };

/** "5", "0x5", "1.5ether", "3gwei" as a bigint, or null. `decimals` applies to a bare number. */
function parseAmount(text, decimals = 0) {
  if (typeof text !== "string") return null;
  const value = text.trim().toLowerCase();
  if (/^0x[0-9a-f]{1,64}$/.test(value)) {
    // 32 bytes may be a private key. Only the unlimited amount is read at that length.
    const number = BigInt(value);
    return value.length === 66 && number !== MAX_UINT ? null : number;
  }
  const match = /^(\d{1,78})(?:\.(\d{1,30}))?(wei|gwei|ether|eth)?$/.exec(value.replaceAll("_", ""));
  if (!match) return null;
  const places = match[3] ? UNITS[match[3]] : decimals;
  const fraction = match[2] ?? "";
  if (fraction.length > places) return null;
  const result = BigInt(match[1] + fraction.padEnd(places, "0"));
  return result > MAX_UINT ? null : result;
}

function asData(value) {
  // Exactly 32 bytes is not a call, and may be a private key.
  return typeof value === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(value) && !WORD32.test(value) ? value.toLowerCase() : null;
}

const SELECTORS = {
  "activate()": "0f15f4c0",
  "deposit()": "d0e30db0",
  "withdraw(uint256)": "2e1a7d4d",
  "approve(address,uint256)": "095ea7b3",
  "increaseAllowance(address,uint256)": "39509351",
  "setApprovalForAll(address,bool)": "a22cb465",
  "transfer(address,uint256)": "a9059cbb",
  "transferFrom(address,address,uint256)": "23b872dd",
  "safeTransferFrom(address,address,uint256)": "42842e0e",
  "mint(address,uint256)": "40c10f19",
};

const word32 = (value) => value.toString(16).padStart(64, "0");

/** Calldata for the few signatures above, or null. There is no hashing or ABI library here. */
function encodeCall(signature, args) {
  const match = /^\s*([A-Za-z_]\w*)\s*\(([^()]*)\)/.exec(signature);
  if (!match) return null;
  const types = match[2].trim() === "" ? [] : match[2].split(",").map((part) => part.trim().split(/\s+/)[0].replace(/^uint$/, "uint256"));
  const selector = SELECTORS[`${match[1]}(${types.join(",")})`];
  if (!selector || args.length !== types.length) return null;
  let data = "0x" + selector;
  for (let i = 0; i < types.length; i += 1) {
    let value;
    if (types[i] === "address") value = /^0x[0-9a-fA-F]{40}$/.test(args[i]) ? BigInt(args[i]) : null;
    else if (types[i] === "bool") value = args[i] === "true" ? 1n : args[i] === "false" ? 0n : null;
    else value = /^\$\(\s*cast\s+(?:max-uint|--max-uint|maxu|mu)\s*\)$/.test(args[i]) ? MAX_UINT : parseAmount(args[i]);
    if (value === null) return null;
    data += word32(value);
  }
  return data;
}

/** A token with no known calldata is probed with transfer(from, 0), so token reputation is read. */
function tokenProbe(token, from) {
  return { to: token, from, data: "0xa9059cbb" + word32(BigInt(from ?? PLACEHOLDER_FROM)) + word32(0n), value: "0" };
}

// ---------------------------------------------------------------- raw transactions

function rlp(bytes, at) {
  const first = bytes[at];
  if (first === undefined) throw new Error("short");
  if (first < 0x80) return [bytes.subarray(at, at + 1), at + 1];
  const list = first >= 0xc0;
  const base = list ? 0xc0 : 0x80;
  let length = first - base;
  let start = at + 1;
  if (length > 55) {
    const size = length - 55;
    if (size > 4) throw new Error("long");
    length = 0;
    for (let i = 0; i < size; i += 1) length = length * 256 + bytes[start + i];
    start += size;
  }
  const end = start + length;
  if (!(end <= bytes.length)) throw new Error("short");
  if (!list) return [bytes.subarray(start, end), end];
  const items = [];
  for (let next = start; next < end;) {
    const [item, after] = rlp(bytes, next);
    items.push(item);
    next = after;
  }
  return [items, end];
}

/**
 * chainId, to, data, and value of a signed raw transaction, or null. The sender is not recovered.
 * `delegated` says that a type 4 transaction carries an EIP-7702 authorization.
 */
function decodeRawTx(raw) {
  try {
    if (!asData(raw) || raw.length < 10 || raw.length > 200_000) return null;
    const bytes = Buffer.from(raw.slice(2), "hex");
    const type = bytes[0] < 0x7f ? bytes[0] : 0;
    if (type > 4) return null;
    let [fields] = rlp(bytes, type ? 1 : 0);
    if (!Array.isArray(fields)) return null;
    if (type === 3 && Array.isArray(fields[0])) fields = fields[0];
    const toAt = type === 0 ? 3 : type === 1 ? 4 : 5;
    const number = (item) => (item.length ? BigInt("0x" + item.toString("hex")) : 0n);
    let chain = null;
    if (type) chain = number(fields[0]);
    else if (fields[6] && number(fields[6]) >= 35n) chain = (number(fields[6]) - 35n) / 2n;
    const data = "0x" + fields[toAt + 2].toString("hex");
    return {
      chain: chain === null ? null : String(chain),
      to: asAddress("0x" + fields[toAt].toString("hex")),
      value: String(number(fields[toAt + 1])),
      data: asData(data) ?? "0x",
      partial: asData(data) ? null : "calldata",
      delegated: type === 4 && !(Array.isArray(fields[9]) && fields[9].length === 0),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- cast

const CAST_VALUE_FLAGS = new Set([
  "--data", "--confirmations", "--timeout", "--poll-interval", "-j", "--threads", "--jobs", "--profile", "-r", "--rpc-url", "--fork-url",
  "--rpc-timeout", "--compute-units-per-second", "--jwt-secret", "--rpc-headers", "-e", "--etherscan-api-key", "-c", "--chain", "--chain-id",
  "-f", "--from", "--sender", "--private-key", "--mnemonic", "--mnemonic-passphrase", "--mnemonic-derivation-path", "--mnemonic-index",
  "--keystore", "--account", "--password", "--password-file", "--browser-port", "--gas-estimate-multiplier", "--gas-limit", "--gas-price",
  "--priority-gas-price", "--value", "--nonce", "--blob-gas-price", "--auth", "--path", "--color", "--access-list", "--sponsor-url",
  "--tempo.access-key", "--tempo.root-account", "--tempo.session", "--tempo.fee-token", "--tempo.expires", "--tempo.nonce-key",
  "--tempo.lane", "--tempo.lanes-file", "--tempo.sponsor", "--tempo.sponsor-signer", "--tempo.sponsor-sig", "--tempo.key-id",
  "--tempo.valid-before", "--tempo.valid-after", "--signature",
]);
const CAST_SWITCHES = new Set([
  "--create", "--async", "--sync", "-h", "--help", "-V", "--version", "-k", "--insecure", "--no-proxy", "--no-rpc-rate-limit",
  "--no-rate-limit", "--flashbots", "--curl", "-i", "--interactive", "-l", "--ledger", "-t", "--trezor", "--aws", "--gcp",
  "--turnkey", "--browser", "--browser-disable-open", "--unlocked", "--force", "--legacy", "--blob", "--eip4844",
  "--tempo.print-sponsor-hash", "--tempo.expiring-nonce", "--json", "--md", "-q", "--quiet", "--verbosity", "--broadcast",
  "--raw-unsigned", "--ethsign",
]);

function readCast(args, env, ambient) {
  const isSwitch = (name) => CAST_SWITCHES.has(name) || /^-v+$/.test(name);
  const { flags, positionals, unknown } = readArgs(args, (name) => CAST_VALUE_FLAGS.has(name), "rcfje", isSwitch);
  const sub = positionals.shift();
  if (flags.has("--help") || flags.has("-h") || sub === "help") return null;
  const chain = chainFrom(
    { chain: flag(flags, "--chain", "--chain-id", "-c"), rpcUrl: flag(flags, "--rpc-url", "-r", "--fork-url") },
    envChain(env),
    envChain(ambient),
  );
  const from = asAddress(flag(flags, "--from", "-f", "--sender")) ?? asAddress(env.ETH_FROM) ?? asAddress(ambient.ETH_FROM);
  const delegated = flags.has("--auth");
  const intent = (label, txs, unchecked) => onChain(chain, { label, txs, unchecked, ...(delegated && { delegated }) });
  const unseen = (label, why) => intent(label, [], why);

  const publish = (label, text) => {
    // cast also takes the bytes without 0x.
    const raw = /^[0-9a-f]+$/i.test(text ?? "") ? `0x${text}` : text;
    const tx = decodeRawTx(raw);
    // Type 4 exists to carry authorizations, so one that cannot be read is treated as having them.
    if (!tx) return onChain(chain, { label, txs: [], unchecked: "the raw transaction could not be read", ...(/^0x04/i.test(raw ?? "") && { delegated: true }) });
    // The chain inside the signed bytes is the one that counts.
    return onChain(tx.chain === null ? chain : detectChain({ chain: tx.chain }), {
      label,
      ...(tx.delegated && { delegated: true }),
      txs: tx.to ? [{ to: tx.to, from, data: tx.data, value: tx.value, ...(tx.partial && { partial: tx.partial }) }] : [],
      unchecked: tx.to ? null : "it deploys a contract, so there is no target address",
    });
  };
  if (sub === "publish" || sub === "p") return publish("cast publish", positionals[0]);
  if (sub === "wallet" || sub === "w") {
    if (!["sign-auth", "sa"].includes(positionals[0])) return null;
    return onChain(chain, { label: "cast wallet sign-auth", txs: [], unchecked: null, delegated: true });
  }
  if (sub === "batch-send" || sub === "bs" || sub === "batch-mktx" || sub === "bm") return unseen(`cast ${sub}`, "batch calls are not read");
  if (sub === "rpc" || sub === "rp") {
    const method = positionals.find((item) => /^eth_(?:send|sign)/.test(item));
    // The length cap keeps a 32-byte value stuck to the method name out of the label.
    if (!method) return null;
    const label = `cast rpc ${/^\w{1,40}$/.test(method) ? method : "eth_*"}`;
    const params = positionals.slice(positionals.indexOf(method) + 1).join(" ");
    const bytes = /^eth_sendRaw/.test(method) ? (/0x[0-9a-fA-F]+/.exec(params) ?? /\b[0-9a-fA-F]{8,}\b/.exec(params))?.[0] : undefined;
    const raw = bytes && (bytes.startsWith("0x") ? bytes : `0x${bytes}`);
    if (raw && (decodeRawTx(raw) || /^0x04/i.test(raw))) return publish(label, raw);
    return onChain(chain, { label, txs: [], unchecked: "raw RPC parameters are not read", ...(/authorizationList/i.test(params) && { delegated: true }) });
  }
  if (sub === "erc20-token" || sub === "erc20") {
    const action = positionals.shift();
    const kind = { transfer: "transfer", t: "transfer", send: "transfer", approve: "approve", a: "approve" }[action];
    if (!kind) {
      if (["mint", "m", "burn", "bu"].includes(action) || (action === "permit" && flags.has("--broadcast"))) {
        return unseen(`cast erc20-token ${action}`, "this token operation is not encoded by the hook");
      }
      return null;
    }
    const token = asAddress(positionals[0]);
    if (!token) return unseen(`cast erc20-token ${kind}`, "no literal token address");
    // After an unknown flag it is not certain which word is which, so no argument is sent.
    const data = unknown ? null : encodeCall(`${kind}(address,uint256)`, positionals.slice(1, 3));
    return intent(`cast erc20-token ${kind}`, [{ to: token, from, data: data ?? "0x", value: "0", partial: data ? null : "calldata" }], null);
  }
  if (!["send", "s", "mktx", "m"].includes(sub)) return null;

  const label = `cast ${sub === "s" ? "send" : sub === "m" ? "mktx" : sub}`;
  if (flags.has("--create") || positionals[0] === "--create") return unseen(label, "it deploys a contract, so there is no target address");
  const to = asAddress(positionals[0]);
  if (!to) return unseen(label, "no literal target address");
  const [, signature, ...rest] = positionals;
  const missing = [];
  let data = "0x";
  if (flags.has("--data")) data = asData(flag(flags, "--data"));
  else if (signature !== undefined) data = unknown ? null : asData(signature) ?? encodeCall(signature, rest);
  if (data === null || unknown) missing.push("calldata");
  let value = 0n;
  if (flags.has("--value")) value = parseAmount(flag(flags, "--value"));
  if (value === null) missing.push("value");
  return intent(label, [{ to, from, data: data ?? "0x", value: String(value ?? 0n), partial: missing.join(" and ") || null }], null);
}

// ---------------------------------------------------------------- baw

const BAW_SWITCHES = new Set(["--json", "--max", "--help", "-h", "--version", "-V"]);
const GENERIC = new Map([["send", "send"], ["transfer", "send"], ["contract-send", "send"], ["approve", "approve"], ["swap", "swap"]]);
const DEFI = new Set(["deposit", "redeem", "lp-add", "lp-remove", "claim"]);

/** Token flags that are present but are neither a literal address nor the native sentinel. */
function unreadableTokens(flags, names) {
  return names.filter((name) => flags.has(name) && !asAddress(flags.get(name))).map((name) => `${name} is not a literal address`);
}

function readBaw(args) {
  const { flags, positionals } = readArgs(args, (name) => !BAW_SWITCHES.has(name));
  if (flags.has("--help") || flags.has("-h")) return null;
  const [group, action, detail] = positionals;
  if (group === undefined || group === "help" || action === "help") return null;
  // baw does not read the Foundry variables, assigned in the command or not, so only flags count.
  const chain = detectChain({ chain: flag(flags, "--binanceChainId", "--chain", "--chain-id", "--chainId", "-c"), rpcUrl: flag(flags, "--rpc-url") });
  if (chain === null) return null;
  const from = asAddress(flag(flags, "--from", "--sender"));
  const path = `${group} ${action ?? ""}`.trim();
  const unseen = (label, why) => onChain(chain, { label, txs: [], unchecked: why });
  const build = (label, txs, problems = []) =>
    onChain(chain, { label, txs, unchecked: problems.join(", ") || (txs.length ? null : "no literal target address") });

  if (path === "contract-call preview") {
    const to = asAddress(flag(flags, "--to", "--contract"));
    if (!to) return unseen("baw contract-call preview", "no literal target address");
    const data = flags.has("--inputData") || flags.has("--data") ? asData(flag(flags, "--inputData", "--data")) : "0x";
    const value = flags.has("--value") ? parseAmount(flag(flags, "--value")) : 0n;
    const partial = [data === null && "calldata", value === null && "value"].filter(Boolean).join(" and ") || null;
    return build("baw contract-call preview", [{ to, from, data: data ?? "0x", value: String(value ?? 0n), partial }]);
  }
  if (path === "contract-call execute" || path === "sign-message execute" || path === "x402-payment sign") {
    return unseen(`baw ${path}`, "it names only a request id, so there is no target address to check");
  }
  if (path === "wallet speed-up") return unseen("baw wallet speed-up", "it names only a transaction hash");
  if (path === "prediction trade" && (detail === "place-order" || detail === "redeem")) {
    return unseen(`baw ${path} ${detail}`, "it names no target address to check");
  }

  if (path === "wallet send") {
    const recipient = extractTarget({ flags }, ["--recipient", "--to"]);
    if (!recipient) return unseen("baw wallet send", "no literal recipient address");
    const named = ["--tokenAddress", "--token"].find((name) => flags.has(name));
    const token = named ? tokenAddress(flags.get(named)) : null;
    const native = !named || asAddress(flags.get(named)) === NATIVE;
    // Native coin has 18 decimals on both chains. A token amount needs decimals the command does not give.
    const amount = !native ? 0n : flags.has("--max") ? null : parseAmount(flag(flags, "--amount"), 18);
    const txs = [{ to: recipient, from, data: "0x", value: String(amount ?? 0n), ...(amount === null && { partial: "value" }) }];
    if (token) txs.push(tokenProbe(token, from));
    return build("baw wallet send", txs, unreadableTokens(flags, ["--tokenAddress", "--token"]));
  }

  const swap = path === "market-order swap" || path === "limit-order buy" || path === "limit-order sell";
  if (swap) {
    // The token being bought comes first. It is the one that can be a honeypot.
    const tokens = [flag(flags, "--toToken"), flag(flags, "--fromToken")].map(tokenAddress).filter(Boolean);
    const problems = unreadableTokens(flags, ["--toToken", "--fromToken"]);
    if (!flags.has("--toToken")) problems.push("there is no --toToken");
    return build(`baw ${path}`, tokens.map((token) => tokenProbe(token, from)), problems);
  }
  if (group === "defi") {
    if (!DEFI.has(action)) return null;
    const token = tokenAddress(flag(flags, "--tokenAddress", "--token"));
    return build(`baw ${path}`, token ? [tokenProbe(token, from)] : []);
  }
  // Revoking and cancelling only take something back. Blocking them would trap the owner.
  if (action === "revoke" || action === "cancel") return null;

  const first = GENERIC.get(group);
  const kind = first ?? GENERIC.get(action);
  if (!kind) return null;
  // Not from the words of the command: an unknown first word may be a key.
  const label = `baw ${kind}`;
  const rest = positionals.slice(first ? 1 : 2);
  const order = {
    send: ["--to", "--recipient", "--contract", "--tokenContract", "--token", "--tokenAddress"],
    approve: ["--spender", "--to", "--contract", "--tokenContract", "--token", "--tokenAddress"],
    swap: ["--to", "--contract", "--toToken", "--token", "--tokenAddress"],
  }[kind];
  const to = extractTarget({ flags, positionals: rest }, order);
  if (!to || to === NATIVE) return unseen(label, "no literal target address");
  const data = flags.has("--data") || flags.has("--inputData") ? asData(flag(flags, "--data", "--inputData")) : "0x";
  const tokenFlags = ["--token", "--tokenAddress", "--tokenContract", "--fromToken", "--toToken"];
  let value = 0n;
  if (flags.has("--value")) value = parseAmount(flag(flags, "--value"));
  // Without --value, an amount of the native coin is not turned into a value here.
  else if (kind === "send" && (flags.has("--amount") || flags.has("--max")) && !tokenFlags.some((name) => tokenAddress(flags.get(name)))) value = null;
  const partial = [data === null && "calldata", value === null && "value"].filter(Boolean).join(" and ");
  const txs = [{ to, from, data: data ?? "0x", value: String(value ?? 0n), ...(partial && { partial }) }];
  for (const name of tokenFlags) {
    const token = tokenAddress(flag(flags, name));
    if (token && !txs.some((tx) => tx.to === token)) txs.push(tokenProbe(token, from));
  }
  const problems = unreadableTokens(flags, tokenFlags);
  if (kind === "swap" && !flags.has("--toToken")) problems.push("there is no --toToken");
  if (kind === "approve" && !flags.has("--spender")) problems.push("without --spender, the spender and amount are not read");
  return build(label, txs, problems);
}

// ---------------------------------------------------------------- command

/**
 * Every wallet action in the command that is on a covered chain (BSC, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq):
 * { label, chainId, txs: [{ to, from, data, value, partial? }], unchecked, unresolvedChain?, delegated? }.
 * `delegated` is an EIP-7702 authorization. That one is listed on any chain, with chainId null when it is not covered.
 * An empty list means the hook has nothing to do. `ambient` is the hook's own environment,
 * of which only CHAIN, ETH_RPC_URL, ETH_RPC, and ETH_FROM are read here.
 */
export function parseCommand(command, ambient = {}, depth = 0) {
  const found = [];
  const exported = {};
  for (const segment of splitCommands(command)) {
    const { rest, env } = unwrap(segment.words);
    if (rest.length === 0) { Object.assign(exported, env); continue; }
    const name = BAW_PACKAGE.test(rest[0]) ? "baw" : baseName(rest[0]);
    const args = rest.slice(1);
    if (name === "export") {
      Object.assign(exported, unwrap(args).env);
    } else if (name === "cast" || name === "baw") {
      const intent = (name === "cast" ? readCast : readBaw)(args, { ...exported, ...env }, ambient);
      if (intent) found.push(intent);
    } else if (depth < MAX_DEPTH && (name === "eval" || /^(?:ba|z|da|k)?sh$/.test(name))) {
      const at = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
      const inner = name === "eval" ? args.join(" ") : at >= 0 ? args[at + 1] : undefined;
      if (inner) found.push(...parseCommand(inner, { ...ambient, ...exported, ...env }, depth + 1));
    }
  }
  return found;
}

// ---------------------------------------------------------------- verdict

/** "block", "warn", "allow", or null when the body is not a check result. */
export function decide(body) {
  if (!body || typeof body.verdict !== "string") return null;
  // Danger blocks even when complete is false.
  if (body.verdict === "danger") return "block";
  if (typeof body.complete !== "boolean") return null;
  return body.verdict === "safe" && body.complete === true ? "allow" : "warn";
}

/** API text goes into a terminal and into the model, so it is flattened and capped. */
function clean(text, max = 200) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, max);
}

function reasonsOf(body) {
  const rank = { danger: 0, warn: 1 };
  const list = (Array.isArray(body.reasons) ? body.reasons : []).filter((item) => item && typeof item.message === "string");
  list.sort((a, b) => (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2));
  const text = list.slice(0, 5).map((item) => clean(item.message)).join(" | ");
  if (text) return text;
  return body.complete === false ? "The check is incomplete." : "No reason was given.";
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The API base, or null when CUSTOS_API_URL is not one to trust with a verdict: https, or http on this machine.
 * Anyone on the path of a plain http request could answer "safe".
 */
export function apiBase(env) {
  const raw = env.CUSTOS_API_URL?.trim() || DEFAULT_API_URL;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) return raw.replace(/\/+$/, "");
  } catch {
    // Not a URL.
  }
  return null;
}

const isPlaceholder = (tx, env) => !tx.from && !asAddress(env.CUSTOS_FROM);

async function check(tx, chainId, base, env, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("timed out")); }, timeoutMs);
  });
  const request = async () => {
    const response = await fetchImpl(`${base}/check`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Custos-Client": "custos-hook" },
      body: JSON.stringify({
        chainId,
        from: tx.from ?? asAddress(env.CUSTOS_FROM) ?? PLACEHOLDER_FROM,
        to: tx.to,
        data: tx.data,
        value: tx.value,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw new Error("the response was not JSON");
    }
    const action = decide(body);
    if (!action) throw new Error("the response had no verdict");
    return { action, body };
  };
  try {
    // The race also covers a fetch that ignores the signal.
    return await Promise.race([request(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readStdin(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Resolves to the exit code. Everything it touches can be passed in for tests. */
export async function main({
  input,
  env = process.env,
  fetch: fetchImpl = globalThis.fetch,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const closed = env.CUSTOS_FAIL_CLOSED === "1";
  const unavailable = (why) => {
    stderr(`${UNAVAILABLE} (${clean(why)}).${closed ? " Stopped because CUSTOS_FAIL_CLOSED=1. Do not sign. Tell the user." : ""}\n`);
    return closed ? 2 : 0;
  };
  try {
    const text = input ?? (await readStdin(process.stdin));
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      const tool = /"tool_name"\s*:\s*"([^"]*)"/.exec(text)?.[1];
      return tool !== undefined && tool !== "Bash" ? 0 : unavailable("the hook input was not JSON");
    }
    if (payload?.tool_name !== "Bash") return 0;
    const command = payload.tool_input?.command;
    if (typeof command !== "string") return unavailable("the hook input had no command");
    const intents = parseCommand(command, env);
    if (intents.length === 0) return 0;

    const unchecked = intents.filter((intent) => intent.unchecked).map((intent) => `${intent.label}: ${intent.unchecked}`);
    const base = apiBase(env);
    const jobs = base === null ? [] : intents.flatMap((intent) => intent.txs.map((tx) => ({ intent, tx })));
    // Reasons to ask the user even when the command would otherwise pass.
    const asks = [];
    for (const intent of intents) {
      if (intent.delegated) asks.push(`${intent.label}: it carries an EIP-7702 authorization, which hands control of the signing account to contract code that Custos did not check`);
    }
    if (base === null) asks.push("CUSTOS_API_URL is not an https address, so nothing was checked. Unset it or fix it");
    else if (jobs.length && base !== DEFAULT_API_URL && !LOCAL_HOSTS.has(new URL(base).hostname)) {
      stderr(`Custos checks go to ${clean(new URL(base).host, 100)} because CUSTOS_API_URL is set.\n`);
    }
    if (jobs.length > MAX_CHECKS) asks.push(`only the first ${MAX_CHECKS} of ${jobs.length} targets were checked`);
    const results = await Promise.all(jobs.slice(0, MAX_CHECKS).map(async ({ intent, tx }) => {
      const chain = intent.unresolvedChain ? `an unresolved chain (tried as ${intent.chainId})` : `chain ${intent.chainId}`;
      const where = `${intent.label} on ${chain} to ${tx.to}`;
      try {
        return { intent, where, tx, ...(await check(tx, intent.chainId, base, env, fetchImpl, timeoutMs)) };
      } catch (err) {
        return { intent, where, tx, error: err instanceof Error ? err.message : "request failed" };
      }
    }));

    const describe = (item) => {
      const notes = [];
      if (item.action === "block" && isPlaceholder(item.tx, env)) notes.push("checked with a placeholder sender");
      if (item.tx.partial) notes.push(`${item.tx.partial} could not be read from the command`);
      return `${item.where}: verdict ${clean(item.body.verdict, 20)}${item.body.complete === false ? ", incomplete" : ""}. ` +
        `${reasonsOf(item.body)}${notes.length ? ` (${notes.join("; ")})` : ""}`;
    };
    for (const item of results) {
      if (item.error) unchecked.push(`${item.where}: ${item.error}`);
      // An answer about only part of a transaction is not a check of it.
      else if (item.action !== "block" && item.tx.partial) unchecked.push(`${item.where}: ${item.tx.partial} could not be read, so only the target was checked`);
      if (item.intent.unresolvedChain && item.action !== "block") asks.push(`${item.where}: the chain could not be told from the command`);
      // A contract can act harmless for the placeholder and drain the real wallet, so this is never a silent pass.
      if (!item.error && item.action !== "block" && isPlaceholder(item.tx, env)) {
        asks.push(`${item.where}: checked with a placeholder sender, because the command does not name your wallet. Set CUSTOS_FROM to your public address`);
      }
    }
    unchecked.unshift(...asks);

    const blocked = results.filter((item) => item.action === "block");
    if (blocked.length) {
      stderr(`Custos returned a danger verdict: ${blocked.map(describe).join("\n")}\nDo not sign. Tell the user.\n`);
      return 2;
    }
    if (unchecked.length) {
      const code = unavailable(unchecked.join("; "));
      if (code) return code;
    }
    const warned = results.filter((item) => item.action === "warn");
    if (warned.length || asks.length) {
      const rest = unchecked.length ? clean(unchecked.join("; "), 600) : "";
      const found = warned.length
        ? `Custos WARN: ${warned.map(describe).join(" || ")}.${rest ? ` Also UNCHECKED: ${rest}.` : ""}`
        : `Custos UNCHECKED: ${rest}.`;
      const reason = `${found} Confirm only if you accept this risk.`;
      stderr(`${reason}\n`);
      stdout(`${JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason },
      })}\n`);
    }
    return 0;
  } catch {
    return unavailable("the hook failed");
  }
}

function isDirectRun() {
  try {
    // realpath, so that a symlinked install does not silently do nothing.
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  process.exitCode = await main();
}
