import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import V from '../../api/test/fixtures/chain-vectors.json'
import type { ChainRevokeTx } from '../../api/src/revokebuild'
import { NON_EVM_CHAINS, normalizeChainAddress, type NonEvmChain } from '../../api/src/policychain'
import { chainWallets, resetChainWalletsForTests, sameEnvelope, startChainDiscovery, subscribeChainWallets, walletRefusal } from '../src/chainwallets'
import { runRevokes } from '../src/revoke'
import { isUserRejection } from '../src/wallet'

/** A window with events only. Each test puts the wallets of its chain in it, in the shape the real ones have. */
class Page extends EventTarget {
  [key: string]: unknown
  location = { origin: 'https://custosprotocol.com' }
  postMessage(data: unknown): void {
    queueMicrotask(() => {
      const event = new Event('message') as Event & { data: unknown; source: unknown }
      Object.defineProperties(event, { data: { value: data }, source: { value: this } })
      this.dispatchEvent(event)
    })
  }
}
let page: Page
beforeEach(() => {
  resetChainWalletsForTests()
  page = new Page()
  vi.stubGlobal('window', page)
})
afterEach(() => vi.unstubAllGlobals())

const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const only = (chain: NonEvmChain) => {
  const list = chainWallets(chain)
  expect(list).toHaveLength(1)
  return list[0]!
}

function announce(wallet: object): void {
  startChainDiscovery()
  page.dispatchEvent(Object.assign(new Event('wallet-standard:register-wallet'), { detail: (api: { register: (item: object) => void }) => api.register(wallet) }))
}

/** Runs three revokes with this wallet and gives how each one ended. */
async function bulk(chain: NonEvmChain, address: string, tx: ChainRevokeTx): Promise<{ stopped: boolean; ends: string[] }> {
  const ends: string[] = []
  const { stopped } = await runRevokes([1, 2, 3], () => only(chain).send!(address, tx), async () => 'unknown', (index, state) => { ends[index] = state.status })
  return { stopped, ends }
}
const STOPPED = { stopped: true, ends: ['rejected', 'skipped', 'skipped'] }
const WENT_ON = { stopped: false, ends: ['failed', 'failed', 'failed'] }

describe('a prompt the user closes', () => {
  it('is known by the code of the wallet or by its words', () => {
    for (const [chain, err] of [
      ['stellar', { code: -4, message: 'x' }], ['starknet', { code: 113, message: 'An error occurred (USER_REFUSED_OP)' }], ['solana', { code: 4001, message: 'x' }],
      ['tron', 'Confirmation declined by user'], ['tron', new Error('Confirmation declined by user')], ['stellar', new Error('User declined access')],
      ['starknet', new Error('User abort')], ['starknet', new Error('User rejected request')], ['near', new Error('User cancelled the action')],
      ['sui', new Error('Rejected from user')], ['solana', new Error('User rejected the request.')], ['stellar', new Error('The user rejected this request.')],
      // Without a code, and without a word about who said no.
      ...['Approval Denied', 'Transaction rejected', 'Transaction cancelled', 'Transaction canceled.', 'Wallet closed', 'Popup closed', 'Request denied', 'The transaction was rejected', 'Signature request has been declined', 'Error: Transaction cancelled', 'Cancelled', 'Rejected',
        'USER_REFUSED_OP', 'An error occurred (USER_REFUSED_OP)', 'UserRejectedRequestError',
        'Reject request', 'Rejected request', 'Rejected the request.', 'Cancel transaction', 'Cancelled the transaction', 'Decline signature request', 'Declined', 'Deny request', 'Denied this request', 'Close popup', 'Error: Reject request',
        'User disapproved requested methods', 'User disapproved requested chains', 'Request disapproved by the user'].flatMap((text) => NON_EVM_CHAINS.flatMap((chain) => [[chain, text], [chain, new Error(text)], [chain, { message: text }]])),
    ] as [NonEvmChain, unknown][]) expect(isUserRejection(walletRefusal(chain, err)), JSON.stringify(err)).toBe(true)
  })

  it('is not mixed up with a failure', () => {
    for (const [chain, err] of [
      ['stellar', { code: 113, message: 'x' }], ['starknet', { code: -4, message: 'x' }], ['starknet', { code: 114, message: 'Invalid payload' }], ['stellar', { code: -1, message: 'Internal error' }],
      ['tron', new Error('Tron did not accept the transaction. Check that the wallet has TRX or energy for the fee.')], ['tron', 'BANDWITH_ERROR'],
      ['stellar', new Error('Stellar did not accept the transaction (tx_failed, op_low_reserve).')], ['solana', new Error('The wallet account changed. Connect again.')],
      ['near', new Error('Transaction was rejected by the network')], ['sui', undefined],
      // What a chain, a node or this page says about a failure. Some of it has the same words.
      ...['Transaction rejected: insufficient fee', 'Transaction rejected by the network', 'Transaction rejected because the nonce is too low', 'Rejected transaction: insufficient fee', 'Rejected transaction 0x12ab', 'Rejected request with status 503', 'Reject request because of the rate limit', 'The node rejected the request with code 429',
        'Refused connection', 'Closed connection', 'Failed to reject request',  'Transaction simulation failed: Error processing Instruction 0', 'Transaction failed', 'Transaction expired', 'Transaction aborted',
        'MoveAbort(MoveLocation { module: allowance }, 5) in command 0', 'Blockhash not found', 'insufficient balance', 'Connection closed', 'WebSocket connection closed', 'Access denied', 'Network request failed', 'Tron did not accept the transaction. Check that the wallet has TRX or energy for the fee.',
        'Freighter did not answer.', 'TRANSACTION_EXPIRATION_ERROR', 'CONTRACT_VALIDATE_ERROR', 'tx_bad_seq', 'NotEnoughBalance', 'InvalidNonce', 'The wallet did not return a transaction id.', 'The Custos API returned a different transaction than the row you picked. Nothing was sent. Reload the page and try again.'].flatMap((text) => NON_EVM_CHAINS.map((chain) => [chain, new Error(text)])),
    ] as [NonEvmChain, unknown][]) expect(isUserRejection(walletRefusal(chain, err)), JSON.stringify(err)).toBe(false)
    expect(walletRefusal('tron', 'BANDWITH_ERROR')).toEqual(new Error('BANDWITH_ERROR'))
  })
})

describe('discovery', () => {
  it('finds nothing in an empty browser, and asks nobody for anything', () => {
    startChainDiscovery()
    for (const chain of NON_EVM_CHAINS) expect(chainWallets(chain)).toEqual([])
  })

  it('tells the page when a wallet turns up late, and lists each one once', () => {
    const seen = vi.fn()
    subscribeChainWallets(seen)
    const wallet = { name: 'Phantom', chains: ['solana:mainnet'], accounts: [], features: { 'standard:connect': {}, 'solana:signMessage': {} } }
    announce(wallet)
    page.dispatchEvent(Object.assign(new Event('wallet-standard:register-wallet'), { detail: (api: { register: (item: object) => void }) => api.register(wallet) }))
    expect(seen).toHaveBeenCalled()
    expect(chainWallets('solana')).toHaveLength(1)
    expect(chainWallets('sui')).toEqual([])
  })
})

describe('Solana', () => {
  const make = (over: object = {}) => {
    const accounts = [{ address: V.solana.address, chains: ['solana:mainnet'] }]
    const sent = vi.fn(async (_input: { transaction: Uint8Array; chain: string }) => [{ signature: new Uint8Array(64).fill(1) }])
    announce({
      name: 'Phantom', chains: ['solana:mainnet'], accounts,
      features: {
        'standard:connect': { connect: async () => ({ accounts }) },
        'solana:signMessage': { signMessage: async ({ message }: { message: Uint8Array }) => [{ signedMessage: message, signature: Buffer.from(V.solana.signature, 'base64') }] },
        'solana:signAndSendTransaction': { signAndSendTransaction: sent }, ...over,
      },
    })
    return sent
  }

  it('connects, signs the raw text and sends the bytes it was given', async () => {
    const sent = make()
    const wallet = only('solana')
    expect(await wallet.connect()).toBe(V.solana.address)
    expect(await wallet.sign(V.solana.address, V.text)).toBe(V.solana.signature)
    const id = await wallet.send!(V.solana.address, { chain: 'solana', transaction: V.solanaRevoke.transaction })
    expect(id).toMatch(/^[1-9A-HJ-NP-Za-km-z]{60,90}$/)
    expect(Buffer.from(sent.mock.calls[0]![0].transaction).toString('base64')).toBe(V.solanaRevoke.transaction)
    expect(sent.mock.calls[0]![0].chain).toBe('solana:mainnet')
  })

  it('refuses a signature over a wrapped text, another account and a transaction of another chain', async () => {
    make({ 'solana:signMessage': { signMessage: async () => [{ signedMessage: new Uint8Array([255, 1]), signature: new Uint8Array(64) }] } })
    const wallet = only('solana')
    await expect(wallet.sign(V.solana.address, V.text)).rejects.toThrow(/another form/)
    await expect(wallet.sign(V.solanaTx.friend, V.text)).rejects.toThrow(/account changed/)
    await expect(wallet.send!(V.solana.address, { chain: 'sui', transaction: '{}' })).rejects.toThrow(/Nothing was sent/)
  })
})

it('Sui: signs a personal message and hands over the transaction as JSON', async () => {
  const accounts = [{ address: V.suiEd25519.address, chains: ['sui:mainnet'] }]
  const send = vi.fn(async (input: { transaction: { toJSON: () => Promise<string> }; chain: string }) => ({ digest: await input.transaction.toJSON() }))
  announce({
    name: 'Slush', chains: ['sui:mainnet'], accounts,
    features: { 'standard:connect': { connect: async () => ({ accounts }) }, 'sui:signPersonalMessage': { signPersonalMessage: async ({ message }: { message: Uint8Array }) => ({ bytes: '', signature: utf8(message) === V.text ? V.suiEd25519.signature : '' }) }, 'sui:signAndExecuteTransaction': { signAndExecuteTransaction: send } },
  })
  const wallet = only('sui')
  expect(await wallet.connect()).toBe(V.suiEd25519.address)
  expect(await wallet.sign(V.suiEd25519.address, V.text)).toBe(V.suiEd25519.signature)
  expect(await wallet.send!(V.suiEd25519.address, { chain: 'sui', transaction: '{"version":2}' })).toBe('{"version":2}')
})

describe('Tron', () => {
  const tx: Extract<ChainRevokeTx, { chain: 'tron' }> = { chain: 'tron', transaction: { visible: false, txID: V.tronRevoke.txID, raw_data: {}, raw_data_hex: V.tronRevoke.raw } }
  const install = (trx: object, address = V.tron.address) => {
    page.tronLink = { request: async () => ({ code: 200 }), tronWeb: { defaultAddress: { base58: address }, trx } }
  }

  it('connects, signs with signMessageV2, signs the transaction and sends it from the wallet', async () => {
    const sendRawTransaction = vi.fn(async (_signed: object) => ({ result: true }))
    install({ signMessageV2: async (text: string) => (text === V.text ? V.tron.signature : ''), sign: async (item: object) => ({ ...item, signature: ['aa'] }), sendRawTransaction })
    const wallet = only('tron')
    expect(await wallet.connect()).toBe(V.tron.address)
    expect(await wallet.sign(V.tron.address, V.text)).toBe(V.tron.signature)
    expect(await wallet.send!(V.tron.address, tx)).toBe(V.tronRevoke.txID)
    expect(sendRawTransaction).toHaveBeenCalledOnce()
  })

  it('sends nothing when the wallet signed other bytes, or when the account changed', async () => {
    const sendRawTransaction = vi.fn()
    install({ sign: async () => ({ raw_data_hex: 'ff', signature: ['aa'] }), sendRawTransaction })
    await expect(only('tron').send!(V.tron.address, tx)).rejects.toThrow(/something else. Nothing was sent/)
    await expect(only('tron').send!(V.tronRevoke.spender, tx)).rejects.toThrow(/account changed/)
    expect(sendRawTransaction).not.toHaveBeenCalled()
  })

  it('stops a bulk run when the prompt is closed, and goes on after another failure', async () => {
    const sign = vi.fn(async (): Promise<object> => { throw 'Confirmation declined by user' })
    install({ sign, sendRawTransaction: async () => ({ result: false }) })
    expect(await bulk('tron', V.tron.address, tx)).toEqual(STOPPED)
    expect(sign).toHaveBeenCalledOnce()
    sign.mockImplementation(async () => ({ ...tx.transaction, signature: ['aa'] }))
    expect(await bulk('tron', V.tron.address, tx)).toEqual(WENT_ON)
  })
})

it('NEAR: asks for a NEP-413 signature with the nonce of the text, and deletes the key as the own account', async () => {
  const calls: Record<string, any>[] = []
  startChainDiscovery()
  page.dispatchEvent(Object.assign(new Event('near-wallet-injected'), {
    detail: {
      manifest: { id: 'meteor', name: 'Meteor' }, signIn: async () => [{ accountId: 'alice.near' }],
      signMessage: async (input: object) => { calls.push(input); return { accountId: 'alice.near', publicKey: V.near.publicKey, signature: V.near.signature } },
      signAndSendTransaction: async (input: object) => { calls.push(input); return { transaction: { hash: 'HASH' } } },
    },
  }))
  const wallet = only('near')
  expect(await wallet.connect()).toBe('alice.near')
  expect(await wallet.sign('alice.near', V.text)).toEqual({ publicKey: V.near.publicKey, signature: V.near.signature })
  expect(calls[0]).toMatchObject({ message: V.text, recipient: 'custosprotocol.com', network: 'mainnet', signerId: 'alice.near' })
  expect(calls[0]!.nonce).toHaveLength(32)
  await expect(wallet.sign('bob.near', V.text)).rejects.toThrow(/another account/)
  const tx: ChainRevokeTx = { chain: 'near', transaction: { signerId: 'alice.near', receiverId: 'alice.near', actions: [{ type: 'DeleteKey', params: { publicKey: V.near.publicKey } }] } }
  expect(await wallet.send!('alice.near', tx)).toBe('HASH')
  await expect(wallet.send!('bob.near', tx)).rejects.toThrow(/Nothing was sent/)
})

describe('Stellar with Freighter', () => {
  /** What the extension's content script does. */
  const freighter = (answer: (message: Record<string, any>) => object) => {
    page.addEventListener('message', (event) => {
      const { data } = event as Event & { data: Record<string, any> }
      if (data.source === 'FREIGHTER_EXTERNAL_MSG_REQUEST') page.postMessage({ source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE', messagedId: data.messageId, ...answer(data) })
    })
    startChainDiscovery()
    return new Promise((resolve) => setTimeout(resolve, 5))
  }
  const signed = Buffer.concat([Buffer.from(V.stellarRevoke.trust4, 'base64').subarray(0, -4), Buffer.from([0, 0, 0, 1]), Buffer.alloc(72, 1)]).toString('base64')
  const tx: ChainRevokeTx = { chain: 'stellar', transaction: V.stellarRevoke.trust4, networkPassphrase: 'Public Global Stellar Network ; September 2015' }

  it('signs as SEP-53 and hands the signed transaction to Horizon, not to Custos', async () => {
    await freighter(({ type, blob }) => type === 'REQUEST_CONNECTION_STATUS' ? { isConnected: true } : type === 'REQUEST_ACCESS' ? { publicKey: V.stellar.address } : type === 'SUBMIT_BLOB' ? { signedBlob: blob === V.text ? V.stellar.signature : null, signerAddress: V.stellar.address } : { signedTransaction: signed })
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ hash: 'abc' }))
    vi.stubGlobal('fetch', fetchMock)
    const wallet = only('stellar')
    expect(await wallet.connect()).toBe(V.stellar.address)
    expect(await wallet.sign(V.stellar.address, V.text)).toBe(V.stellar.signature)
    expect(await wallet.send!(V.stellar.address, tx)).toBe('abc')
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://horizon.stellar.org/transactions'])
  })

  it('sends nothing when Freighter returns another transaction or a refusal, and names the result codes', async () => {
    let reply: object = { signedTransaction: V.stellarRevoke.signer }
    await freighter(({ type }) => (type === 'REQUEST_CONNECTION_STATUS' ? { isConnected: true } : reply))
    const fetchMock = vi.fn(async () => Response.json({ extras: { result_codes: { transaction: 'tx_failed', operations: ['op_low_reserve'] } } }, { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(only('stellar').send!(V.stellar.address, tx)).rejects.toThrow(/something else/)
    reply = { apiError: { code: -4, message: 'The user rejected this request.' } }
    await expect(only('stellar').send!(V.stellar.address, tx)).rejects.toThrow(/rejected/)
    expect(fetchMock).not.toHaveBeenCalled()
    reply = { signedTransaction: signed }
    await expect(only('stellar').send!(V.stellar.address, tx)).rejects.toThrow(/tx_failed, op_low_reserve/)
  })

  it('stops a bulk run when the prompt is closed, and goes on after another failure', async () => {
    let [asked, apiError]: [number, unknown] = [0, { code: -4, message: 'The request was not signed.' }]
    await freighter(({ type }) => {
      if (type === 'REQUEST_CONNECTION_STATUS') return { isConnected: true }
      asked += 1
      return { apiError }
    })
    expect(await bulk('stellar', V.stellar.address, tx)).toEqual(STOPPED)
    expect(asked).toBe(1)
    apiError = 'User declined access'
    expect(await bulk('stellar', V.stellar.address, tx)).toEqual(STOPPED)
    apiError = { code: -1, message: 'Internal error' }
    expect(await bulk('stellar', V.stellar.address, tx)).toEqual(WENT_ON)
  })

  it('compares envelopes byte by byte up to the signatures', () => {
    expect(sameEnvelope(V.stellarRevoke.trust4, signed)).toBe(true)
    expect(sameEnvelope(V.stellarRevoke.trust4, V.stellarRevoke.trust4)).toBe(false)
    expect(sameEnvelope(V.stellarRevoke.trust12, signed)).toBe(false)
  })
})

describe('Starknet', () => {
  const account = normalizeChainAddress('starknet', V.starknet.account)!
  const install = (chainId = '0x534e5f4d41494e') => {
    const request = vi.fn(async ({ type }: { type: string; params?: unknown }): Promise<unknown> => ({
      wallet_requestAccounts: [V.starknet.account], wallet_requestChainId: chainId, wallet_signTypedData: ['0x1', '0x2'], wallet_addInvokeTransaction: { transaction_hash: '0xabc' },
    })[type])
    page.starknet_argentX = { id: 'argentX', name: 'Ready', request }
    page.starknet = page.starknet_argentX
    return request
  }

  it('signs SNIP-12 typed data that holds the text, and sends the calls', async () => {
    const request = install()
    const wallet = only('starknet')
    expect(await wallet.connect()).toBe(account)
    expect(await wallet.sign(account, V.text)).toEqual(['0x1', '0x2'])
    expect(request.mock.calls.find(([call]) => call.type === 'wallet_signTypedData')![0].params).toMatchObject({ domain: { name: 'Custos', chainId: 'SN_MAIN' }, message: { Statement: V.text } })
    const calls = [{ contract_address: '0x1', entry_point: 'approve', calldata: ['0x2', '0x0', '0x0'] }]
    expect(await wallet.send!(account, { chain: 'starknet', calls })).toBe('0xabc')
    expect(request.mock.calls.at(-1)![0]).toEqual({ type: 'wallet_addInvokeTransaction', params: { calls } })
  })

  it('stops a bulk run when the prompt is closed, and goes on after another failure', async () => {
    const request = install()
    const answer = request.getMockImplementation()!
    let err: object = { code: 113, message: 'An error occurred (USER_REFUSED_OP)' }
    request.mockImplementation(async (call) => {
      if (call.type === 'wallet_addInvokeTransaction') throw err
      return answer(call)
    })
    const tx: ChainRevokeTx = { chain: 'starknet', calls: [] }
    expect(await bulk('starknet', account, tx)).toEqual(STOPPED)
    expect(request.mock.calls.filter(([call]) => call.type === 'wallet_addInvokeTransaction')).toHaveLength(1)
    err = { code: 163, message: 'An error occurred (UNKNOWN_ERROR)' }
    expect(await bulk('starknet', account, tx)).toEqual(WENT_ON)
  })

  it('stops on another network', async () => {
    install('0x534e5f5345504f4c4941')
    await expect(only('starknet').connect()).rejects.toThrow(/mainnet/)
    await expect(only('starknet').sign(account, V.text)).rejects.toThrow(/mainnet/)
  })
})

describe('TON', () => {
  const install = (over: Record<string, unknown> = {}, network = '-239') => {
    const send = vi.fn(async (_request: { method: string; params: string[] }) => ({ result: { signature: V.tonV4.signature, timestamp: V.tonV4.timestamp, domain: 'custosprotocol.com', address: V.tonV4.raw } }))
    page.tonkeeper = { tonconnect: {
      walletInfo: { name: 'Tonkeeper' }, deviceInfo: { features: ['SendTransaction', { name: 'SignData', types: ['text'] }] }, send,
      connect: async () => ({ event: 'connect', payload: { items: [{ name: 'ton_addr', address: V.tonV4.raw, network, walletStateInit: V.tonV4.stateInit }] } }), ...over,
    } }
    return send
  }

  it('asks for signData on mainnet and passes the state of an unused wallet on', async () => {
    const send = install()
    const wallet = only('ton')
    expect(wallet.name).toBe('Tonkeeper')
    expect(await wallet.connect()).toBe(V.tonV4.raw)
    expect(await wallet.sign(V.tonV4.raw, V.text)).toEqual({ signature: V.tonV4.signature, timestamp: V.tonV4.timestamp, domain: 'custosprotocol.com', stateInit: V.tonV4.stateInit })
    expect(JSON.parse(send.mock.calls[0]![0].params[0]!)).toEqual({ type: 'text', text: V.text, network: '-239', from: V.tonV4.raw })
    // TON Connect has no request that removes a plugin or an extension.
    expect(wallet.send).toBeNull()
  })

  it('stops on the testnet and in a wallet that cannot sign a text', async () => {
    install({}, '-3')
    await expect(only('ton').connect()).rejects.toThrow(/mainnet/)
    const send = install({ deviceInfo: { features: ['SendTransaction'] } })
    await expect(only('ton').sign(V.tonV4.raw, V.text)).rejects.toThrow(/cannot sign a text/)
    expect(send).not.toHaveBeenCalled()
  })
})
