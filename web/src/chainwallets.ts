import { normalizeChainAddress, NON_EVM, type NonEvmChain } from '../../api/src/policychain'
import type { ChainRevokeTx, TronTransactionJson } from '../../api/src/revokebuild'
import { nearNonce, SIGN_DOMAIN, starknetTypedData } from '../../api/src/signing'
import { base58Encode, base64Decode, base64Encode } from '../../api/src/solana/bytes'

/**
 * Browser wallets for the chains that are not EVM ones, spoken to directly and without a wallet library:
 *
 *   solana, sui   the Wallet Standard (Phantom, Solflare, Backpack, Slush, Suiet, ...)
 *   tron          TronLink's injected tronWeb
 *   near          the injected wallets of NEAR Connect (near-wallet-injected)
 *   stellar       Freighter, through its page messages
 *   starknet      window.starknet_* (Ready, Braavos), the Starknet wallet API
 *   ton           the TON Connect bridge a wallet extension injects
 *
 * A wallet only ever gets a text to sign or an unsigned transaction. Nothing here can see a key, and every call that signs
 * is made from a button the user pressed.
 */
export interface ChainWallet {
  id: string
  name: string
  /** Asks for the account. Resolves to its stored form. */
  connect(): Promise<string>
  /** Signs the text and gives what the API checks (api/src/chainsign.ts). */
  sign(address: string, message: string): Promise<unknown>
  /** Signs and sends a revoke. Resolves to the id of the transaction. Null when no wallet can do it on this chain. */
  send: ((address: string, tx: ChainRevokeTx) => Promise<string>) | null
}

type Obj = Record<string, any>
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null
const page = (): Obj | null => (typeof window === 'undefined' ? null : (window as unknown as Obj))
const utf8 = (text: string) => new TextEncoder().encode(text)
const fail = (text: string): never => {
  throw new Error(text)
}
const NOTHING_SENT = 'Nothing was sent.'

function account(chain: NonEvmChain, raw: unknown): string {
  return normalizeChainAddress(chain, raw) ?? fail(`The wallet did not return a ${NON_EVM[chain].name} mainnet account.`)
}

// ---------------------------------------------------------------- discovery

const listeners = new Set<() => void>()
const standard: Obj[] = []
const nearWallets: Obj[] = []
let isFreighter = false
let started = false

export function subscribeChainWallets(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const changed = () => {
  for (const listener of listeners) listener()
}

/** Listens for wallets that announce themselves. This does not connect and does not ask for anything. */
export function startChainDiscovery(): void {
  const win = page()
  if (started || !win) return
  started = true
  const api = Object.freeze({
    register: (...wallets: Obj[]) => {
      standard.push(...wallets.filter((wallet) => isObj(wallet) && isObj(wallet.features) && !standard.includes(wallet)))
      changed()
      return () => undefined
    },
  })
  win.addEventListener('wallet-standard:register-wallet', (event: CustomEvent) => {
    if (typeof event.detail === 'function') event.detail(api)
  })
  win.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }))
  win.addEventListener('near-wallet-injected', (event: CustomEvent) => {
    const wallet = event.detail as unknown
    if (!isObj(wallet) || typeof wallet.signMessage !== 'function' || nearWallets.includes(wallet)) return
    nearWallets.push(wallet)
    changed()
  })
  win.dispatchEvent(new Event('near-selector-ready'))
  void freighter({ type: 'REQUEST_CONNECTION_STATUS' }, 2_000).then((answer) => {
    if (answer.isConnected !== true) return
    isFreighter = true
    changed()
  }).catch(() => undefined)
}

/** Test helper. */
export function resetChainWalletsForTests(): void {
  standard.length = 0
  nearWallets.length = 0
  isFreighter = false
  started = false
  listeners.clear()
}

/** Codes for "the user said no" besides 4001: Freighter's own, and USER_REFUSED_OP of the Starknet wallet API. */
const REFUSED: Partial<Record<NonEvmChain, number>> = { stellar: -4, starknet: 113 }
/** Many wallets give only a text, such as "Confirmation declined by user" of TronLink. */
const NO = '(?:reject|disapprov|declin|cancel|abort|refus|denied|deny|dismiss|closed)'
const REFUSED_TEXT = new RegExp(`\\buser(?:\\s+\\w+){0,2}[\\s_]*${NO}|\\b${NO}\\w*(?:\\s+\\w+){0,2}\\s+(?:by|from)\\s+(?:the\\s+)?user\\b`, 'i')
/**
 * Others do not say who said no: "Approval Denied", "Transaction rejected", "Wallet closed". That counts only when it is the whole
 * text. With a cause after it ("Transaction rejected: insufficient fee", "rejected by the network") it is the chain that failed, and
 * so are "aborted" (a Move call that failed) and a connection that closed.
 */
const ASKED = '(?:approval|request|transaction|signature|signing|sign|message|confirmation|authorization|wallet|prompt|pop-?up|window|modal|dialog|plugin|extension|action|operation)'
const PLAIN_REFUSAL = new RegExp(`^(?:error:\\s*)?(?:(?:the|your|this)\\s+)?(?:${ASKED}\\s+){0,3}(?:(?:was|is|has\\s+been|got)\\s+)?(?:rejected|declined|cancell?ed|refused|denied|dismissed|closed)\\s*[.!]?$`, 'i')
/** The same with the word for no in front, as on the button: "Reject request", "Rejected the transaction". Only as the whole text too. */
const BUTTON_REFUSAL = new RegExp(`^(?:error:\\s*)?(?:reject|declin|cancel|refus|den[iy]|dismiss|clos|disapprov)(?:l?ed|e)?\\s+(?:(?:the|your|this)\\s+)?${ASKED}(?:\\s+${ASKED}){0,2}\\s*[.!]?$`, 'i')

/**
 * The error of a wallet, with the code 4001 when the user closed or refused the prompt. That code is what stops a bulk run.
 * When in doubt a run stops: asking again after a no is worse than leaving some rows for later.
 */
export function walletRefusal(chain: NonEvmChain, err: unknown): unknown {
  const code = isObj(err) ? (err.code as unknown) : undefined
  const text = typeof err === 'string' ? err : isObj(err) && typeof err.message === 'string' ? err.message : ''
  const isRefusal = code === 4001 || (code !== undefined && code === REFUSED[chain]) || REFUSED_TEXT.test(text.slice(0, 300)) || [PLAIN_REFUSAL, BUTTON_REFUSAL].some((refusal) => refusal.test(text.slice(0, 300).trim()))
  return isRefusal ? Object.assign(new Error(text || 'The user closed the wallet prompt.'), { code: 4001 }) : typeof err === 'string' ? new Error(err) : err
}

function withRefusals(chain: NonEvmChain, wallet: ChainWallet): ChainWallet {
  const told = <A extends unknown[], T>(ask: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
    try {
      return await ask(...args)
    } catch (err) {
      throw walletRefusal(chain, err)
    }
  }
  return { ...wallet, connect: told(wallet.connect), sign: told(wallet.sign), send: wallet.send && told(wallet.send) }
}

/** The wallets found in this browser for one chain. */
export const chainWallets = (chain: NonEvmChain): ChainWallet[] => walletsOf(chain).map((wallet) => withRefusals(chain, wallet))

function walletsOf(chain: NonEvmChain): ChainWallet[] {
  switch (chain) {
    case 'solana': return standard.filter((wallet) => supports(wallet, 'solana:mainnet', 'solana:signMessage')).map(solanaWallet)
    case 'sui': return standard.filter((wallet) => supports(wallet, 'sui:mainnet', 'sui:signPersonalMessage')).map(suiWallet)
    case 'tron': return page()?.tronLink || page()?.tron ? [tronLink] : []
    case 'near': return nearWallets.map(nearWallet)
    case 'stellar': return isFreighter ? [freighterWallet] : []
    case 'starknet': return starknetProviders().map(starknetWallet)
    case 'ton': return tonBridges().map(tonWallet)
  }
}

// ---------------------------------------------------------------- Wallet Standard: Solana and Sui

const supports = (wallet: Obj, chain: string, feature: string): boolean =>
  Array.isArray(wallet.chains) && wallet.chains.includes(chain) && isObj(wallet.features[feature]) && isObj(wallet.features['standard:connect'])

async function standardConnect(wallet: Obj, chain: NonEvmChain): Promise<string> {
  const { accounts } = (await wallet.features['standard:connect'].connect()) as Obj
  const found = (Array.isArray(accounts) ? accounts : []).find((item: Obj) => !Array.isArray(item.chains) || item.chains.some((name: string) => name === `${chain}:mainnet`))
  return account(chain, found?.address)
}

function standardAccount(wallet: Obj, chain: NonEvmChain, address: string): Obj {
  const found = (Array.isArray(wallet.accounts) ? wallet.accounts : []).find((item: Obj) => normalizeChainAddress(chain, item?.address) === address)
  return found ?? fail('The wallet account changed. Connect again.')
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])

const solanaWallet = (wallet: Obj): ChainWallet => ({
  id: `solana:${wallet.name}`, name: String(wallet.name), connect: () => standardConnect(wallet, 'solana'),
  async sign(address, message) {
    const [out] = (await wallet.features['solana:signMessage'].signMessage({ account: standardAccount(wallet, 'solana', address), message: utf8(message) })) as Obj[]
    // A hardware wallet can wrap the text in a header, and then the signature is for something else.
    if (out?.signedMessage && !sameBytes(out.signedMessage, utf8(message))) fail('This wallet signs messages in another form (a hardware wallet does). Use a wallet that signs the text as it is.')
    return out?.signature?.length === 64 ? base64Encode(Uint8Array.from(out.signature)) : fail('The wallet did not return a signature.')
  },
  send: isObj(wallet.features['solana:signAndSendTransaction']) ? async (address, tx) => {
    if (tx.chain !== 'solana') return fail(`This is not a Solana transaction. ${NOTHING_SENT}`)
    const [out] = (await wallet.features['solana:signAndSendTransaction'].signAndSendTransaction({ account: standardAccount(wallet, 'solana', address), chain: 'solana:mainnet', transaction: base64Decode(tx.transaction) })) as Obj[]
    return out?.signature?.length === 64 ? base58Encode(Uint8Array.from(out.signature)) : fail('The wallet did not return a transaction id.')
  } : null,
})

const suiWallet = (wallet: Obj): ChainWallet => ({
  id: `sui:${wallet.name}`, name: String(wallet.name), connect: () => standardConnect(wallet, 'sui'),
  async sign(address, message) {
    const out = (await wallet.features['sui:signPersonalMessage'].signPersonalMessage({ account: standardAccount(wallet, 'sui', address), chain: 'sui:mainnet', message: utf8(message) })) as Obj
    return typeof out?.signature === 'string' ? out.signature : fail('The wallet did not return a signature.')
  },
  send: isObj(wallet.features['sui:signAndExecuteTransaction']) ? async (address, tx) => {
    if (tx.chain !== 'sui') return fail(`This is not a Sui transaction. ${NOTHING_SENT}`)
    const out = (await wallet.features['sui:signAndExecuteTransaction'].signAndExecuteTransaction({ account: standardAccount(wallet, 'sui', address), chain: 'sui:mainnet', transaction: { toJSON: async () => tx.transaction } })) as Obj
    return typeof out?.digest === 'string' ? out.digest : fail('The wallet did not return a transaction id.')
  } : null,
})

// ---------------------------------------------------------------- Tron

const tronWeb = (): Obj => page()?.tron?.tronWeb || page()?.tronLink?.tronWeb || page()?.tronWeb || fail('TronLink is locked. Unlock it and try again.')

function tronAccount(address: string): Obj {
  const web = tronWeb()
  if (web.defaultAddress?.base58 !== address) fail('The wallet account changed. Connect again.')
  return web
}

const tronLink: ChainWallet = {
  id: 'tron:tronlink', name: 'TronLink',
  async connect() {
    const win = page()!
    if (typeof win.tron?.request === 'function') await win.tron.request({ method: 'eth_requestAccounts' })
    else {
      const answer = (await win.tronLink.request({ method: 'tron_requestAccounts' })) as Obj | string
      if (!isObj(answer) || (answer.code !== undefined && answer.code !== 200)) fail('TronLink did not share an account. Unlock it and try again.')
    }
    return account('tron', tronWeb().defaultAddress?.base58)
  },
  async sign(address, message) {
    const signature: unknown = await tronAccount(address).trx.signMessageV2(message)
    return typeof signature === 'string' && /^(?:0x)?[0-9a-fA-F]{130}$/.test(signature) ? signature : fail('The wallet did not return a signature.')
  },
  async send(address, tx) {
    if (tx.chain !== 'tron') return fail(`This is not a Tron transaction. ${NOTHING_SENT}`)
    const web = tronAccount(address)
    const signed = (await web.trx.sign(tx.transaction)) as TronTransactionJson & { signature?: unknown }
    if (signed?.raw_data_hex !== tx.transaction.raw_data_hex || !Array.isArray(signed.signature)) return fail(`The wallet signed something else. ${NOTHING_SENT}`)
    const sent = (await web.trx.sendRawTransaction(signed)) as Obj
    return sent?.result === true ? tx.transaction.txID : fail('Tron did not accept the transaction. Check that the wallet has TRX or energy for the fee.')
  },
}

// ---------------------------------------------------------------- NEAR

const nearWallet = (wallet: Obj): ChainWallet => ({
  id: `near:${wallet.manifest?.id ?? wallet.manifest?.name ?? 'injected'}`, name: String(wallet.manifest?.name ?? 'NEAR wallet'),
  async connect() {
    const accounts = (await wallet.signIn({ network: 'mainnet' })) as Obj[]
    return account('near', accounts?.[0]?.accountId)
  },
  async sign(address, message) {
    const out = (await wallet.signMessage({ message, recipient: SIGN_DOMAIN, nonce: nearNonce(message), network: 'mainnet', signerId: address })) as Obj
    if (out?.accountId !== undefined && out.accountId !== address) return fail('The wallet signed with another account. Connect again.')
    return typeof out?.publicKey === 'string' && typeof out.signature === 'string'
      ? { publicKey: out.publicKey, signature: out.signature.replace(/^ed25519:/, '') }
      : fail('The wallet did not return a signature.')
  },
  async send(address, tx) {
    if (tx.chain !== 'near') return fail(`This is not a NEAR transaction. ${NOTHING_SENT}`)
    const { signerId, receiverId, actions } = tx.transaction
    if (signerId !== address) return fail(`The wallet account changed. ${NOTHING_SENT}`)
    const out = (await wallet.signAndSendTransaction({ network: 'mainnet', signerId, receiverId, actions })) as Obj
    const hash = out?.transaction?.hash ?? out?.transaction_outcome?.id
    return typeof hash === 'string' ? hash : fail('The wallet did not return a transaction id.')
  },
})

// ---------------------------------------------------------------- Stellar

const STELLAR_PASSPHRASE = 'Public Global Stellar Network ; September 2015'
const HORIZON = 'https://horizon.stellar.org'

/** One question to the Freighter extension. The answer spells the id "messagedId", as the extension does. */
function freighter(message: Obj, timeout?: number): Promise<Obj> {
  return new Promise((resolve, reject) => {
    const win = page()!
    const id = Date.now() + Math.random()
    const stop = () => {
      win.removeEventListener('message', listen)
      clearTimeout(timer)
    }
    const listen = (event: MessageEvent) => {
      if (event.source !== win || event.data?.source !== 'FREIGHTER_EXTERNAL_MSG_RESPONSE' || (event.data.messagedId ?? event.data.messageId) !== id) return
      stop()
      const { apiError } = event.data as Obj
      if (apiError) reject(Object.assign(new Error(String(apiError.message ?? apiError)), { code: apiError.code as unknown }))
      else resolve(event.data)
    }
    const timer = timeout === undefined ? undefined : setTimeout(() => {
      stop()
      reject(new Error('Freighter did not answer.'))
    }, timeout)
    win.addEventListener('message', listen)
    win.postMessage({ source: 'FREIGHTER_EXTERNAL_MSG_REQUEST', messageId: id, ...message }, win.location.origin)
  })
}

/** Newer versions give base64. Older ones give a Buffer, which arrives as bytes or as { data: [...] }. */
function blobText(raw: unknown): string | null {
  if (typeof raw === 'string') return raw
  const data = raw instanceof Uint8Array ? raw : isObj(raw) && Array.isArray(raw.data) ? Uint8Array.from(raw.data as number[]) : null
  return data?.length === 64 ? base64Encode(data) : null
}

/** The unsigned envelope ends with an empty list of signatures. Everything before it has to be the same in the signed one. */
export function sameEnvelope(unsigned: string, signed: string): boolean {
  const [a, b] = [base64Decode(unsigned), base64Decode(signed)]
  return !!a && !!b && b.length > a.length && sameBytes(a.subarray(0, -4), b.subarray(0, a.length - 4))
}

const freighterWallet: ChainWallet = {
  id: 'stellar:freighter', name: 'Freighter',
  connect: async () => account('stellar', (await freighter({ type: 'REQUEST_ACCESS' })).publicKey),
  async sign(address, message) {
    const out = await freighter({ type: 'SUBMIT_BLOB', blob: message, accountToSign: address, apiVersion: '6.0.2', networkPassphrase: STELLAR_PASSPHRASE })
    if (out.signerAddress && out.signerAddress !== address) return fail('Freighter signed with another account. Connect again.')
    return blobText(out.signedBlob) ?? fail('The wallet did not return a signature.')
  },
  async send(address, tx) {
    if (tx.chain !== 'stellar') return fail(`This is not a Stellar transaction. ${NOTHING_SENT}`)
    const { signedTransaction } = await freighter({ type: 'SUBMIT_TRANSACTION', transactionXdr: tx.transaction, networkPassphrase: tx.networkPassphrase, accountToSign: address })
    if (typeof signedTransaction !== 'string' || !sameEnvelope(tx.transaction, signedTransaction)) return fail(`The wallet signed something else. ${NOTHING_SENT}`)
    // Freighter does not send. Your browser hands the transaction you signed to the public Horizon server, and Custos never sees it.
    const response = await fetch(`${HORIZON}/transactions`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `tx=${encodeURIComponent(signedTransaction)}` })
    const body = (await response.json()) as Obj
    if (response.ok && typeof body.hash === 'string') return body.hash
    const codes = [body.extras?.result_codes?.transaction, ...(body.extras?.result_codes?.operations ?? [])].filter((code) => typeof code === 'string')
    return fail(`Stellar did not accept the transaction${codes.length > 0 ? ` (${codes.join(', ')})` : ''}.`)
  },
}

// ---------------------------------------------------------------- Starknet

const SN_MAIN = new Set(['0x534e5f4d41494e', 'SN_MAIN'])

function starknetProviders(): Obj[] {
  const win = page()
  if (!win) return []
  const found = Object.getOwnPropertyNames(win).filter((name) => name.startsWith('starknet')).map((name) => win[name] as unknown)
  const seen = new Set<string>()
  return found.filter((item): item is Obj => {
    if (!isObj(item) || typeof item.request !== 'function' || typeof item.id !== 'string' || seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

const starknetWallet = (wallet: Obj): ChainWallet => {
  const onMainnet = async () => {
    if (!SN_MAIN.has((await wallet.request({ type: 'wallet_requestChainId' })) as string)) fail('Switch the wallet to Starknet mainnet, then try again.')
  }
  const current = async (address: string) => {
    const [active] = (await wallet.request({ type: 'wallet_requestAccounts', params: { silent_mode: true } })) as string[]
    if (normalizeChainAddress('starknet', active) !== address) fail('The wallet account changed. Connect again.')
    await onMainnet()
  }
  return {
    id: `starknet:${wallet.id}`, name: String(wallet.name ?? wallet.id),
    async connect() {
      const [first] = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[]
      await onMainnet()
      return account('starknet', first)
    },
    async sign(address, message) {
      await current(address)
      const signature: unknown = await wallet.request({ type: 'wallet_signTypedData', params: starknetTypedData(message) })
      return Array.isArray(signature) && signature.length > 0 ? signature.map(String) : fail('The wallet did not return a signature.')
    },
    async send(address, tx) {
      if (tx.chain !== 'starknet') return fail(`This is not a Starknet transaction. ${NOTHING_SENT}`)
      await current(address)
      const out = (await wallet.request({ type: 'wallet_addInvokeTransaction', params: { calls: tx.calls } })) as Obj
      return typeof out?.transaction_hash === 'string' ? out.transaction_hash : fail('The wallet did not return a transaction id.')
    },
  }
}

// ---------------------------------------------------------------- TON

/** Wallet extensions and in-app browsers put { tonconnect } under a name of their own. */
function tonBridges(): { key: string; bridge: Obj }[] {
  const win = page()
  if (!win) return []
  return Object.getOwnPropertyNames(win).flatMap((key) => {
    // Some properties of window throw or warn when they are read.
    if (/^(?:webkit|on|chrome$)/.test(key)) return []
    try {
      const bridge = (win[key] as Obj | null)?.tonconnect as unknown
      return isObj(bridge) && typeof bridge.connect === 'function' && typeof bridge.send === 'function' ? [{ key, bridge }] : []
    } catch {
      return []
    }
  })
}

const tonInits = new Map<string, string>()
let tonRequest = 0

const tonWallet = ({ key, bridge }: { key: string; bridge: Obj }): ChainWallet => ({
  id: `ton:${key}`, name: String(bridge.walletInfo?.name ?? key),
  async connect() {
    const event = (await bridge.connect(2, { manifestUrl: `${window.location.origin}/tonconnect-manifest.json`, items: [{ name: 'ton_addr' }] })) as Obj
    if (event?.event !== 'connect') return fail(String(event?.payload?.message ?? 'The wallet did not connect.'))
    const item = (event.payload?.items as Obj[] | undefined)?.find((entry) => entry.name === 'ton_addr')
    if (String(item?.network) !== '-239') return fail('Switch the wallet to TON mainnet, then try again.')
    const address = account('ton', item?.address)
    // An address that was never used has no contract yet, and then the API reads the key from here.
    if (typeof item?.walletStateInit === 'string') tonInits.set(address, item.walletStateInit)
    return address
  },
  async sign(address, message) {
    const features = bridge.deviceInfo?.features as unknown[] | undefined
    if (Array.isArray(features) && !features.some((feature) => isObj(feature) && feature.name === 'SignData')) return fail('This wallet cannot sign a text (TON Connect signData). Update it, use another one, or paste a signature below.')
    const payload = { type: 'text', text: message, network: '-239', from: address }
    const answer = (await bridge.send({ method: 'signData', params: [JSON.stringify(payload)], id: String(++tonRequest) })) as Obj
    if (answer?.error || !isObj(answer?.result)) return fail(String(answer?.error?.message ?? 'The wallet did not return a signature.'))
    const { signature, timestamp, domain } = answer.result
    const stateInit = tonInits.get(address)
    return { signature, timestamp, domain, ...(stateInit ? { stateInit } : {}) }
  },
  send: null,
})
