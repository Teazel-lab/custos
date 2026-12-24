import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handle } from '../src/index'
import { counterKey, normalizeChains, readUsage } from '../src/telemetry'
import { crc16, friendly, mainnetAddress, parseAddress, ZERO_ADDRESS } from '../src/ton/address'
import { OP, readBody } from '../src/ton/body'
import { Builder, bytesToHex, crc32c, fromBase64, MAX_CELLS, parseBoc, parseRoot, toBase64, toBoc, TonParseError, type Cell } from '../src/ton/cell'
import { isTonBody, MAX_TON_TX, parseTonTx } from '../src/ton/parse'
import { readAccounts, resetTonRpcCache, session, TONAPI, TONCENTER } from '../src/ton/rpc'
import { sha256 } from '../src/ton/sha256'
import { readActions, readDict, readMessage } from '../src/ton/tlb'
import { USDT } from '../src/ton/tokens'
import { readRequests, readWalletState, walletCode } from '../src/ton/wallet'
import {
  actions, APP, b64, batch, burnBody, calls, check, code, codes, comment, connect, CUSTOM, env, eq, external, failedPhase, FRIEND, highload2, highload3, install, internal, jettonBody,
  jettonMsg, jettonWallet, Kv, message, MOON, msg, nftBody, NOW, ONE, opBody, person, post, refuse, request, resetCalls, SOON, stateInit, STRANGER, transaction, uq, usdt, v1, v2, v3, v3Data,
  v4, v4Data, v4Deploy, v4Plugin, v5, v5beta, v5Data, WALLET, type Json, type Out,
} from './ton-harness'
import { REAL_MESSAGES, WALLET_CODES } from './ton-vectors'

const realFetch = globalThis.fetch
beforeEach(() => {
  resetTonRpcCache()
  resetCalls()
  install()
})
afterEach(() => {
  globalThis.fetch = realFetch
  vi.useRealTimers()
})

const bitsOnly = (cell: Cell): Cell => {
  const b = new Builder()
  for (let i = 0; i < cell.length; i++) b.bit((cell.bytes[i >> 3]! >> (7 - (i & 7))) & 1)
  return b.end()
}
const SIGNATURE = Uint8Array.from({ length: 64 }, (_, i) => i + 1)
const boc = (cell: Cell, extra: Json = {}) => request(b64(cell), extra)
const bad = (bytes: Uint8Array, why: RegExp) => expect(() => parseBoc(bytes), why.source).toThrow(why)

describe('SHA-256 and cell hashes', () => {
  it('match WebCrypto at every padding edge', async () => {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 1000]) {
      const input = Uint8Array.from({ length }, (_, i) => (i * 7) & 255)
      expect(bytesToHex(sha256(input)), String(length)).toBe(Buffer.from(await crypto.subtle.digest('SHA-256', input)).toString('hex'))
    }
  })

  it('give the official code hash of every wallet version, one of them a library cell', () => {
    for (const [name, { hash, boc: text }] of Object.entries(WALLET_CODES)) {
      const cell = parseRoot(text)
      expect(cell.id, name).toBe(hash)
      expect(walletCode(cell.id)?.name, name).toBe(name)
      expect(parseBoc(toBoc(cell))[0]!.id, name).toBe(hash)
    }
    expect(walletCode('00'.repeat(32))).toBeNull()
    expect(walletCode(null)).toBeNull()
  })
})

describe('bags of cells', () => {
  const leaf = new Builder().uint(0xabcd, 16).end()
  const tree = new Builder().uint(5, 3).ref(leaf).ref(new Builder().ref(leaf).end()).end()
  const good = toBoc(tree)
  /** The same bytes without the CRC, so that one byte can be changed. */
  const open = (() => {
    const bytes = good.slice(0, -4)
    bytes[4]! &= ~0x40
    return bytes
  })()
  const changed = (at: number, value: number) => {
    const bytes = open.slice()
    bytes[at] = value
    return bytes
  }

  it('read back what was written, in base64, base64url and hex', () => {
    expect(parseBoc(good)[0]!.id).toBe(tree.id)
    expect(parseBoc(open)[0]!.id).toBe(tree.id)
    const text = toBase64(good)
    for (const form of [text, text.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''), bytesToHex(good), bytesToHex(good).toUpperCase()]) expect(parseRoot(form).id, form).toBe(tree.id)
    expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283)
  })

  it('refuse a cut, a longer and a changed one', () => {
    for (let length = 0; length < good.length; length++) expect(() => parseBoc(good.slice(0, length)), String(length)).toThrow(TonParseError)
    for (let length = 0; length < open.length; length++) expect(() => parseBoc(open.slice(0, length)), String(length)).toThrow(TonParseError)
    bad(Uint8Array.from([...good, 0]), /after the bag/)
    bad(Uint8Array.from([...open, 0]), /after the bag/)
    for (let at = 0; at < good.length; at++) {
      const bytes = good.slice()
      bytes[at]! ^= 1
      expect(() => parseBoc(bytes), String(at)).toThrow(TonParseError)
    }
  })

  it('refuse what a node would not accept', () => {
    // magic(4) flags(1) offsets(1) cells roots absent size(4) root, then d1 d2 data refs of each cell
    expect(open[6]).toBe(3)
    bad(changed(0, 0), /not a bag/)
    bad(changed(4, 0x21), /unknown flags/)
    bad(changed(4, 0x09), /unknown flags/)
    bad(changed(4, 5), /wrong size/)
    bad(changed(5, 9), /wrong size/)
    bad(changed(6, 0), /1 to/)
    bad(changed(7, 0), /number of roots/)
    bad(changed(8, 1), /leaves cells out/)
    bad(changed(13, 9), /nothing refers to/)
    // Too many references, stored hashes, a level that is not there, an exotic flag on plain data.
    bad(changed(14, 5), /too many references/)
    bad(changed(14, 0x12), /stored hashes/)
    bad(changed(14, 0x22), /wrong level/)
    bad(changed(14, 0x0a), /unknown type/)
    // The completion tag is missing, or takes a whole byte.
    bad(changed(16, 0), /wrong ending/)
    bad(changed(16, 0x80), /wrong ending/)
    // A cell that points at itself, back or past the end. No cycle can be written, so nothing can loop.
    bad(changed(17, 0), /refers to itself/)
    bad(changed(17, 7), /refers to itself/)
  })

  it('refuse cells that no root leads to, and more than one root', () => {
    const cells = (count: number, roots: number[], body: number[]) => Uint8Array.from([0xb5, 0xee, 0x9c, 0x72, 1, 1, count, roots.length, 0, body.length, ...roots, ...body])
    expect(parseBoc(cells(2, [0, 1], [0, 0, 0, 0]))).toHaveLength(2)
    expect(() => parseRoot(toBase64(cells(2, [0, 1], [0, 0, 0, 0])))).toThrow(/more than one root/)
    bad(cells(2, [0], [0, 0, 0, 0]), /nothing refers to/)
    bad(cells(1, [1], [0, 0]), /nothing refers to/)
  })

  it('check the index when there is one', () => {
    const plain = toBoc(leaf).slice(0, -4)
    const data = plain.slice(14)
    const indexed = (offset: number, flags = 0x81) => Uint8Array.from([0xb5, 0xee, 0x9c, 0x72, flags, 1, 1, 1, 0, data.length, 0, offset, ...data])
    expect(parseBoc(indexed(data.length))[0]!.id).toBe(leaf.id)
    bad(indexed(data.length + 1), /index/)
    // With cache bits the offset is doubled.
    expect(parseBoc(indexed(data.length * 2, 0xa1))[0]!.id).toBe(leaf.id)
    // The older form always has an index.
    const old = Uint8Array.from([0x68, 0xff, 0x65, 0xf3, 1, 1, 1, 1, 0, data.length, data.length, ...data])
    expect(parseBoc(old)[0]!.id).toBe(leaf.id)
  })

  it('bound the depth and the number of cells before they cost anything', () => {
    let deep = new Builder().end()
    for (let i = 0; i < 512; i++) deep = new Builder().ref(deep).end()
    expect(parseBoc(toBoc(deep))[0]!.depth).toBe(512)
    expect(() => new Builder().ref(deep).end()).toThrow(/nested too deep/)
    const huge = Uint8Array.from([0xb5, 0xee, 0x9c, 0x72, 4, 4, 0x7f, 0xff, 0xff, 0xff, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0])
    bad(huge, new RegExp(String(MAX_CELLS)))
    const wide = Uint8Array.from([0xb5, 0xee, 0x9c, 0x72, 1, 8, 1, 1, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0])
    bad(wide, /wrong size/)
  })

  it('read exotic cells, and refuse broken ones', () => {
    const child = new Builder().uint(1, 8).ref(leaf).end()
    const pruned = new Builder().uint(1, 8).uint(1, 8).bytes(child.hash).uint(child.depth, 16).end(true)
    const parent = new Builder().uint(7, 8).ref(child).end()
    const proofBody = new Builder().uint(7, 8).ref(pruned).end()
    expect(proofBody.mask).toBe(1)
    // At level 0 a tree with a pruned branch has the hash of the whole tree.
    expect(bytesToHex(proofBody.at(0).hash)).toBe(parent.id)
    const proof = new Builder().uint(3, 8).bytes(parent.hash).uint(parent.depth, 16).ref(proofBody).end(true)
    expect(proof.mask).toBe(0)
    expect(parseBoc(toBoc(proof))[0]!.id).toBe(proof.id)
    expect(() => new Builder().uint(3, 8).bytes(leaf.hash).uint(parent.depth, 16).ref(proofBody).end(true)).toThrow(/does not match/)
    expect(() => new Builder().uint(3, 8).bytes(parent.hash).uint(9, 16).ref(proofBody).end(true)).toThrow(/does not match/)
    const update = new Builder().uint(4, 8).bytes(parent.hash).bytes(leaf.hash).uint(parent.depth, 16).uint(0, 16).ref(proofBody).ref(leaf).end(true)
    expect(parseBoc(toBoc(update))[0]!.id).toBe(update.id)
    for (const make of [
      () => new Builder().uint(5, 8).end(true), () => new Builder().uint(1, 4).end(true), () => new Builder().uint(2, 8).uint(0, 255).end(true),
      () => new Builder().uint(1, 8).uint(0, 8).end(true), () => new Builder().uint(1, 8).uint(1, 8).uint(0, 10).end(true),
    ]) expect(make).toThrow(TonParseError)
    expect(() => proof.read()).toThrow(/exotic/)
  })

  it('never throw anything but a parse error on random bytes', () => {
    let seed = 7
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
    for (let round = 0; round < 3000; round++) {
      const bytes = open.slice()
      for (let i = 0; i < 1 + (next() % 4); i++) bytes[next() % bytes.length] = next() & 255
      try {
        for (const root of parseBoc(bytes)) root.id
      } catch (err) {
        expect(err).toBeInstanceOf(TonParseError)
      }
    }
  })
})

describe('addresses', () => {
  const RAW = '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe'
  const EQ = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'
  // docs.ton.org writes the same account in all these ways.
  const DOCS = { raw: '-1:fcb91a3a3816d0f7b8c2c76108b8a9bc5a6b7a55bd79f8ab101c52db29232260', bounce: 'kf_8uRo6OBbQ97jCx2EIuKm8Wmt6Vb15-KsQHFLbKSMiYIny', plain: 'Uf_8uRo6OBbQ97jCx2EIuKm8Wmt6Vb15-KsQHFLbKSMiYO3O' }

  it('read raw, bounceable, non bounceable, base64 and base64url as one account', () => {
    expect(parseAddress(EQ)).toEqual({ raw: RAW, bounceable: true, testOnly: false })
    const UQ = friendly(RAW, false)
    expect(UQ.slice(0, 2)).toBe('UQ')
    expect(parseAddress(UQ)).toEqual({ raw: RAW, bounceable: false, testOnly: false })
    expect(parseAddress(EQ.replaceAll('_', '/').replaceAll('-', '+'))?.raw).toBe(RAW)
    expect(parseAddress(RAW.toUpperCase())).toEqual({ raw: RAW, bounceable: null, testOnly: false })
    expect(friendly(RAW, true)).toBe(EQ)
    expect(RAW).toBe(USDT)
  })

  it('read the masterchain and the test only flag', () => {
    expect(parseAddress(DOCS.bounce)).toEqual({ raw: DOCS.raw, bounceable: true, testOnly: true })
    expect(mainnetAddress(DOCS.bounce)).toBeNull()
    expect(mainnetAddress(friendly(DOCS.raw, true))).toBe(DOCS.raw)
    expect(friendly(DOCS.raw, true).slice(0, 2)).toBe('Ef')
    expect(friendly(`5000:${'1'.repeat(64)}`, true)).toBe(`5000:${'1'.repeat(64)}`)
  })

  it('refuse a wrong checksum, length, tag or form', () => {
    for (let at = 0; at < EQ.length; at++) {
      const wrong = EQ.slice(0, at) + (EQ[at] === 'A' ? 'B' : 'A') + EQ.slice(at + 1)
      expect(parseAddress(wrong), wrong).toBeNull()
    }
    const tagged = (tag: number) => {
      const bytes = new Uint8Array(36)
      bytes[0] = tag
      const crc = crc16(bytes.subarray(0, 34))
      bytes[34] = crc >> 8
      bytes[35] = crc & 255
      return toBase64(bytes)
    }
    expect(parseAddress(tagged(0x11))?.raw).toBe(ZERO_ADDRESS)
    for (const wrong of [tagged(0x12), EQ.slice(1), `${EQ}A`, EQ.replace('_', '+'), `00:${RAW.slice(2)}`, `-0:${RAW.slice(2)}`, `9999999999:${RAW.slice(2)}`, RAW.slice(0, -1), 'alice.ton', '', 5, null, undefined]) {
      expect(parseAddress(wrong), String(wrong)).toBeNull()
    }
    expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x31c3)
  })
})

describe('wallet requests', () => {
  it('read real external messages of every version the way tongo does', () => {
    for (const { name, boc: text, sends } of REAL_MESSAGES) {
      if (name === 'v5beta') {
        // This one was made for the testnet, and says so.
        expect(() => parseTonTx(request(text))).toThrow(/testnet/)
        const message = readMessage(parseRoot(text))
        const found = readRequests((message as { body: Cell }).body)
        expect(found.map((item) => [item.layout, item.networkId, item.sends.map((send) => (send.message?.kind === 'internal' ? send.message.value : null))])).toEqual([
          ['v5beta', -3, sends.map(([wanted]) => (readMessage(parseRoot(wanted)) as { value: bigint }).value)],
        ])
        continue
      }
      const parsed = parseTonTx(request(text))
      expect(parsed.type, name).toBe('external_message')
      if (name === 'walletTg') {
        // The Telegram wallet has a layout of its own, which Custos does not read.
        expect(parsed).toMatchObject({ unknownRequest: true, sends: [], request: null })
        continue
      }
      expect(parsed.request?.signed, name).toBe(true)
      expect(parsed.sends.map((send) => send.mode), name).toEqual(sends.map(([, mode]) => mode))
      sends.forEach(([wanted], i) => {
        const real = readMessage(parseRoot(wanted))
        if (real.kind !== 'internal') throw new Error('not internal')
        expect(parsed.sends[i], name).toMatchObject({ to: real.to, value: real.value, bounce: real.bounce })
        expect(parsed.sends[i]!.body?.id ?? new Builder().end().id, name).toBe(real.body.id)
        expect(parsed.sends[i]!.init?.id, name).toBe(real.init?.id)
      })
    }
    const controls = REAL_MESSAGES.filter(({ name }) => name !== 'v5beta').map(({ name, boc: text }) => [name, parseTonTx(request(text)).controls.map((control) => control.kind)])
    expect(controls.filter(([, kinds]) => kinds!.length > 0)).toEqual([['v4 install and deploy plugin', ['plugin_install']], ['v4 install plugin', ['plugin_install']], ['v4 remove plugin', ['plugin_remove']]])
  })

  it('read number, wallet id, validity, modes and signature of each layout, signed or not', () => {
    const outs: Out[] = [{ to: FRIEND, value: 1n, mode: 3 }, { to: APP, value: 2n, mode: 130, body: comment('hi') }]
    const signature = new Uint8Array(64).fill(3)
    for (const [layout, make, expected] of [
      ['v1', v1, { seqno: 5, walletId: null, validUntil: null }], ['v2', v2, { seqno: 5, walletId: null, validUntil: SOON }], ['v3', v3, { seqno: 5, walletId: 698983191, validUntil: SOON }],
      ['v4', v4, { seqno: 5, walletId: 698983191, validUntil: SOON }], ['v5', v5, { seqno: 5, walletId: 2147483409, validUntil: SOON }], ['v5beta', v5beta, { seqno: 5, networkId: -239, validUntil: SOON }],
      ['highload_v2', highload2, { seqno: null, walletId: 698983191, validUntil: SOON }],
    ] as const) {
      for (const [sig, signed] of [[signature, true], [undefined, false], [null, false]] as const) {
        const found = readRequests(make(outs, { signature: sig }))
        expect(found, `${layout} ${String(signed)}`).toHaveLength(1)
        expect(found[0], layout).toMatchObject({ layout, signed, ...expected })
        expect(found[0]!.sends.map(({ mode, message: sent }) => [mode, sent?.kind === 'internal' ? sent.value : null]), layout).toEqual([[3, 1n], [130, 2n]])
      }
    }
    const three = readRequests(highload3({ to: FRIEND, mode: 1 }, { signature, created: 1000, timeout: 60 }))
    expect(three).toHaveLength(1)
    expect(three[0]).toMatchObject({ layout: 'highload_v3', signed: true, validUntil: 1060 })
    expect(readRequests(highload3({ to: FRIEND }, { signature: null }))[0]).toMatchObject({ layout: 'highload_v3', signed: false })
  })

  it('refuse a layout that leaves bits or references over', () => {
    const extra = (cell: Cell) => new Builder().inline(cell).bit(1).end()
    const ref = (cell: Cell) => new Builder().inline(cell).ref(new Builder().end()).end()
    // Also in the last cell of a chain of wallet changes, which nothing after it checks.
    const chain = (tail: (b: Builder) => Builder) => {
      const last = tail(new Builder().uint(3, 8).address(FRIEND)).end()
      return new Builder().uint(0x7369676e, 32).uint(1, 32).uint(SOON, 32).uint(5, 32).bit(0).bit(1).uint(2, 8).address(APP).ref(last).bytes(new Uint8Array(64)).end()
    }
    expect(readRequests(chain((b) => b))[0]!.controls).toHaveLength(2)
    expect(readRequests(chain((b) => b.bit(1)))).toHaveLength(0)
    expect(readRequests(chain((b) => b.uint(0, 8)))).toHaveLength(0)
    for (const cell of [v3([{ to: FRIEND }]), v4([{ to: FRIEND }]), v5([{ to: FRIEND }]), v4Plugin(2, APP), highload3({ to: FRIEND })]) {
      expect(readRequests(cell)).toHaveLength(1)
      expect(readRequests(extra(cell))).toHaveLength(0)
      // One more reference makes a v4 request as long as a v3 request with two messages, and the second is no message.
      for (const found of readRequests(ref(cell))) expect(found.sends.some((send) => send.message === null)).toBe(true)
    }
    expect(readRequests(v5([], { extended: [{ add: APP }, { remove: FRIEND }, { signature: false }] }))[0]!.controls).toEqual([
      { kind: 'extension_add', address: APP }, { kind: 'extension_remove', address: FRIEND }, { kind: 'signature', allowed: false },
    ])
  })

  it('read the data of a wallet, and nothing from data in another form', () => {
    expect(readWalletState('v4', v4Data({ helper: APP }), 0)).toMatchObject({ seqno: 5, walletId: 698983191, helpers: [APP], signatureAllowed: true })
    expect(readWalletState('v5', v5Data({ helper: APP, off: true }), 0)).toMatchObject({ seqno: 5, helpers: [APP], signatureAllowed: false })
    expect(readWalletState('v3', v3Data(), 0)).toMatchObject({ helpers: [] })
    expect(readWalletState('v4', v3Data(), 0)).toBeNull()
    expect(readWalletState('v3', null, 0)).toBeNull()
  })

  it('bound dictionaries and action lists that repeat one cell', () => {
    // 16 levels where both sides are the same cell: 65,536 entries in 17 cells.
    let node = new Builder().uint(0, 2).uint(3, 8).ref(internal({ to: FRIEND })).end()
    for (let i = 0; i < 16; i++) node = new Builder().uint(0, 2).ref(node).ref(node).end()
    expect(() => readDict(node, 16, 254)).toThrow(/more than 254/)
    expect(readRequests(new Builder().uint(1, 32).uint(SOON, 32).uint(9, 32).bit(1).ref(node).end())).toHaveLength(0)
    expect(readActions(actions(Array.from({ length: 255 }, () => ({ to: FRIEND }))))).toHaveLength(255)
    expect(() => readActions(actions(Array.from({ length: 256 }, () => ({ to: FRIEND }))))).toThrow(/more than 255/)
    expect(() => readActions(new Builder().ref(new Builder().end()).uint(0x12345678, 32).end())).toThrow(/unknown type/)
  })
})

describe('message bodies', () => {
  it('are read in full or not at all', () => {
    expect(readBody(null)).toEqual({ kind: 'empty' })
    expect(readBody(comment('Grüße'))).toEqual({ kind: 'comment', text: 'Grüße' })
    const long = new Builder().uint(0, 32).bytes(new TextEncoder().encode('one ')).ref(new Builder().bytes(new TextEncoder().encode('two')).end()).end()
    expect(readBody(long)).toEqual({ kind: 'comment', text: 'one two' })
    expect(readBody(new Builder().uint(0, 32).uint(0xff, 8).end())).toMatchObject({ kind: 'unknown', op: 0 })
    expect(readBody(new Builder().uint(OP.encrypted, 32).uint(1, 100).end())).toEqual({ kind: 'encrypted' })
    expect(readBody(jettonBody(FRIEND, 5n, { forward: comment('hi'), response: null }))).toEqual({ kind: 'jetton_transfer', amount: 5n, to: FRIEND, response: null, custom: false, forwardAmount: 1n, forward: { kind: 'comment', text: 'hi' } })
    expect(readBody(burnBody(9n))).toEqual({ kind: 'jetton_burn', amount: 9n, response: WALLET, custom: false })
    expect(readBody(nftBody(FRIEND, { custom: comment('x'), forward: opBody(0xdeadbeef) }))).toMatchObject({ kind: 'nft_transfer', to: FRIEND, custom: true, forward: { kind: 'unknown', op: 0xdeadbeef } })
    for (const op of [OP.jettonNotification, OP.jettonInternal, OP.excesses, OP.nftAssigned, OP.jettonBurnNotification]) expect(readBody(opBody(op)).kind, String(op)).toBe('notice')
    expect(readBody(opBody(OP.setStatus))).toMatchObject({ kind: 'admin' })
    expect(readBody(opBody(OP.changeAdmin, (b) => b.address(FRIEND)))).toMatchObject({ kind: 'ownership', to: FRIEND })
    expect(readBody(opBody(3, (b) => b.address(FRIEND)))).toMatchObject({ kind: 'ownership', to: FRIEND })
    // More or less than the structure has, a form of address Custos does not name, and an exotic cell.
    expect(readBody(new Builder().inline(jettonBody(FRIEND, 5n)).bit(1).end())).toMatchObject({ kind: 'jetton_transfer', forward: { kind: 'unknown' } })
    expect(readBody(new Builder().inline(burnBody(5n)).bit(1).end())).toMatchObject({ kind: 'unknown', name: 'jetton burn' })
    expect(readBody(new Builder().uint(OP.jettonTransfer, 32).uint(7, 60).end())).toMatchObject({ kind: 'unknown', name: 'jetton transfer' })
    expect(readBody(opBody(OP.jettonTransfer, (b) => b.coins(5n).uint(3, 2)))).toMatchObject({ kind: 'unknown', name: 'jetton transfer' })
    expect(readBody(parseRoot(WALLET_CODES['v5 beta'].boc))).toMatchObject({ kind: 'unknown', op: null })
    expect(readBody(new Builder().uint(1, 5).end())).toEqual({ kind: 'unknown', op: null, name: null })
  })
})

describe('input', () => {
  it('takes every shape a wallet or an app produces', () => {
    const one = connect([msg(FRIEND)])
    const camel = { validUntil: SOON, network: '-239', from: WALLET, messages: [{ address: uq(FRIEND), amount: '1000000000', stateInit: null, extraCurrency: { 100: '5' } }] }
    const send = v4([{ to: FRIEND }])
    for (const [type, transaction] of [
      ['ton_connect', one], ['ton_connect', JSON.stringify(one)], ['ton_connect', camel], ['ton_connect', { method: 'sendTransaction', params: [JSON.stringify(one)], id: '1' }],
      ['ton_connect', { method: 'sendTransaction', params: [one], id: 1 }], ['sign_message', { method: 'signMessage', params: [JSON.stringify(one)], id: '1' }],
      ['external_message', b64(external(send))], ['external_message', bytesToHex(toBoc(external(send)))], ['internal_message', b64(internal({ to: FRIEND, from: WALLET }))],
      ['wallet_request', b64(send)], ['sign_message', b64(internal({ to: WALLET, body: v5([{ to: FRIEND }], { prefix: 0x73696e74 }) }))],
    ] as const) {
      const parsed = parseTonTx(request(transaction, { wallet: uq(WALLET) }))
      expect(parsed, JSON.stringify(transaction).slice(0, 80)).toMatchObject({ type, sender: WALLET })
      expect(parsed.sends[0], type).toMatchObject({ to: FRIEND, value: ONE })
    }
    expect(parseTonTx(request(camel)).sends[0]!.extra).toEqual([['100', 5n]])
    expect(parseTonTx(request({ messages: [msg(FRIEND)] })).sender).toBeNull()
  })

  it('names TON in any case, and wants the exact shape', async () => {
    expect(isTonBody({ chain: 'TON' })).toBe(true)
    expect(isTonBody({ chainId: 'ton' })).toBe(true)
    for (const other of [{ chain: 'tron' }, { chain: 'sui' }, { chainId: 56 }, null, [], 'ton']) expect(isTonBody(other)).toBe(false)
    const good = connect([msg(FRIEND)])
    for (const [body, why] of [
      [{ chain: 'TON', transaction: good }, /A TON check takes/], [{ chain: 'ton', chainId: 1, transaction: good }, /A TON check takes/], [{ chain: 'ton' }, /A TON check takes/], [{ chain: 'ton', transaction: [good] }, /A TON check takes/],
      [request(good, { sender: WALLET }), /Unknown field sender/], [request(good, { wallet: 'UQ' }), /wallet must be a TON address/], [request(good, { wallet: uq(FRIEND) }), /must be the sender inside/],
      [request(b64(external(v4([{ to: FRIEND }]))), { wallet: uq(FRIEND) }), /must be the sender inside/], [request(''), /required/], [request('{oops'), /BOC in base64 or hex/], [request('x'.repeat(MAX_TON_TX + 1)), /too large/],
      [request('zz!'), /base64 or hex/], [request('zzzzzzzzzzzz'), /not a bag of cells/], [request(b64(comment('hello'))), /not a TON message/], [request(b64(jettonBody(FRIEND, 5n))), /not a TON message/], [request(WALLET_CODES['v5 beta'].boc), /not a TON message/],
      [request({ ...good, items: [] }), /either messages or items/], [request({ from: WALLET }), /either messages or items/], [request(connect([])), /1 to 255/], [request(connect(Array.from({ length: 256 }, () => msg(FRIEND)))), /1 to 255/],
      [request(connect(['x' as unknown as Json])), /must be an object/], [request(connect([{ amount: '1' }])), /address must be/], [request(connect([{ address: uq(FRIEND) }])), /amount must be/],
      [request(connect([msg(FRIEND, ONE, undefined, { amount: '-1' })])), /amount must be/], [request(connect([msg(FRIEND, ONE, undefined, { amount: 1.5 })])), /amount must be/], [request(connect([msg(FRIEND, 1n << 121n)])), /larger than/],
      [request(connect([msg(FRIEND, ONE, undefined, { payload: 'te6c' })])), /payload/], [request(connect([msg(FRIEND, ONE, undefined, { payload: 5 })])), /payload must be/], [request(connect([msg(FRIEND, ONE, undefined, { stateInit: b64(comment('x')) })])), /./],
      [request(connect([msg(FRIEND, ONE, undefined, { stateInit: null, state_init: null })])), /not both/], [request(connect([msg(FRIEND, ONE, undefined, { extra_currency: { x: '1' } })])), /extra_currency/],
      [request({ ...good, validUntil: 5 }), /not both/], [request(connect([msg(FRIEND)], { valid_until: 'soon' })), /time in seconds/], [request({ method: 'signData', params: ['{}'] }), /signData is not covered/],
      [request({ method: 'sendTransaction', params: [] }), /params/], [request({ method: 'sendTransaction', params: ['x'] }), /params/], [request({ from: WALLET, items: [{ type: 'other' }] }), /type ton, jetton or nft/],
    ] as [unknown, RegExp][]) expect(await refuse(body), JSON.stringify(body).slice(0, 120)).toMatch(why)
    expect(calls).toHaveLength(0)
  })

  it('refuses keys and seeds anywhere, without repeating them', async () => {
    const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident'
    for (const body of [
      { ...request(connect([msg(FRIEND)])), privateKey: 'topsecret' }, request({ ...connect([msg(FRIEND)]), secretKey: 'topsecret' }), request(connect([msg(FRIEND, ONE, undefined, { mnemonic: 'topsecret' })])),
      request(JSON.stringify({ ...connect([msg(FRIEND)]), seed: 'topsecret' })), request({ method: 'sendTransaction', params: [JSON.stringify({ ...connect([msg(FRIEND)]), key_pair: { a: 'topsecret' } })] }),
      request(words), request({ ...connect([msg(FRIEND)]), note: words.split(' ') }),
    ]) {
      const error = await refuse(body)
      expect(error).toContain('does not accept keys or seeds')
      expect(error).not.toMatch(/topsecret|abandon/)
    }
  })

  it('refuses the testnet in every place it can show', async () => {
    for (const network of ['-3', -3, 'testnet', '', '0', '1', 'mainnet']) expect(await refuse(request(connect([msg(FRIEND)], { network }))), String(network)).toContain('mainnet')
    const test = (raw: string) => {
      const bytes = fromBase64(uq(raw))!
      bytes[0]! |= 0x80
      const crc = crc16(bytes.subarray(0, 34))
      bytes[34] = crc >> 8
      bytes[35] = crc & 255
      return toBase64(bytes)
    }
    expect(await refuse(request(connect([{ ...msg(FRIEND), address: test(FRIEND) }])))).toContain('testnet')
    expect(await refuse(request(connect([msg(FRIEND)], { from: test(WALLET) })))).toContain('testnet')
    expect(await refuse(request(connect([msg(FRIEND)], { from: undefined }), { wallet: test(WALLET) }))).toContain('testnet')
    expect(await refuse(boc(external(v5beta([{ to: FRIEND }], { network: -3 }))))).toContain('testnet')
    for (const network of ['-239', -239, undefined, null]) expect(await check(request(connect([msg(FRIEND)], { network })))).toMatchObject({ chain: 'ton' })
  })

  it('answers 200 or 400 for any changed message, and never safe', async () => {
    let seed = 11
    const next = (max: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % max
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {})
    install({ jettons: usdt() })
    const start = [
      external(v4([{ to: FRIEND, body: comment('hi') }, { to: jettonWallet(USDT), body: jettonBody(FRIEND, 5n, { forward: opBody(1) }) }])), external(v5([{ to: APP, body: nftBody(FRIEND) }], { extended: [{ add: APP }] })),
      external(v4Plugin(2, APP)), external(highload2([{ to: FRIEND }, { to: APP }])), external(highload3({ to: WALLET, body: batch([{ to: FRIEND }]) })), internal({ to: FRIEND, body: burnBody(5n) }),
    ]
    let answered = 0
    for (let round = 0; round < 600; round++) {
      // Change bits of one cell anywhere in the tree, and build a valid bag of cells around it.
      const change = (cell: Cell, left: number): Cell => {
        if (left > 0 && cell.refs.length > 0) {
          const at = next(cell.refs.length)
          return cell.refs.reduce((b, ref, i) => b.ref(i === at ? change(ref, left - 1) : ref), new Builder().inline(bitsOnly(cell))).end()
        }
        const flip = new Set(Array.from({ length: 1 + next(3) }, () => next(cell.length + 1)))
        const b = new Builder()
        for (let i = 0; i < cell.length; i++) b.bit((((cell.bytes[i >> 3]! >> (7 - (i & 7))) & 1) === 1) !== flip.has(i))
        cell.refs.forEach((ref) => b.ref(ref))
        return b.end()
      }
      const cell = change(start[round % start.length]!, next(4))
      const response = await handle(post(boc(cell)), env())
      expect([200, 400], await response.clone().text()).toContain(response.status)
      if (response.status !== 200) continue
      answered += 1
      expect(((await response.json()) as { verdict: string }).verdict).not.toBe('safe')
    }
    expect(answered).toBeGreaterThan(100)
    quiet.mockRestore()
  })

  it('refuses bytes that can be read in two ways', async () => {
    // A v1 request of 512 + 32 bits whose signature is itself chosen, so that the cell is an internal message too.
    const both = internal({ to: FRIEND, value: 1n })
    // 4 + 2 + 267 + 12 + 1 + 4 + 4 + 64 + 32 + 1 + 1 bits. Fill the body up to the length of a v4 plugin request.
    const target = 512 + 96 + 8 + 8 + 256 + 4 + 64
    const head = new Builder().inline(both).end()
    const filled = new Builder().inline(head)
    let bits = head.length
    // workchain, hash and value of the plugin request land in the body, and the operation byte has to be 2.
    const opAt = 512 + 96
    while (bits < target) {
      filled.bit(bits === opAt + 6)
      bits += 1
    }
    const cell = filled.end()
    expect(readMessage(cell).kind).toBe('internal')
    expect(readRequests(cell)).toHaveLength(1)
    expect(await refuse(boc(cell))).toContain('more than one way')
  })
})

describe('plain transfers', () => {
  it('are described, and never safe because nobody covers addresses on TON', async () => {
    const result = await check(request(connect([msg(FRIEND, 5n * ONE, comment('rent for May'))])))
    expect(result).toMatchObject({
      chain: 'ton', sender: uq(WALLET), requestType: 'ton_connect', walletVersion: 'v4r2', verdict: 'warn', complete: false,
      providers: { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' },
      messages: [{ to: uq(FRIEND), amount: '5000000000', mode: 3, operation: 'transfer with comment', comment: 'rent for May' }],
      simulation: { mode: 'simulate', success: true, revertReason: null, assetChanges: [{ asset: 'GRAM', from: uq(WALLET), to: uq(FRIEND), amount: '5000000000' }], approvals: [] },
      coverage: { tokenReputation: 'not_needed', addressReputation: 'missing', simulation: 'ok', accountState: 'ok', unchecked: [uq(FRIEND)] },
    })
    expect(codes(result)).toEqual(['ton_transfer', 'token_data_unavailable'])
    expect(result.summary).toContain('5 GRAM')
    expect(result.explanation).toContain('incomplete')
  })

  it('to the own wallet are safe', async () => {
    const result = await check(request(connect([msg(WALLET, 5n * ONE)])))
    expect(result).toMatchObject({ verdict: 'safe', complete: true, score: 100, reasons: [], coverage: { addressReputation: 'not_needed', unchecked: [] } })
    expect(result.summary).toContain('your own wallet')
  })

  it('are judged by their share of the balance, over all messages', async () => {
    for (const [amounts, code, severity] of [[[49n], null, null], [[50n], 'large_outflow', 'warn'], [[30n, 30n], 'large_outflow', 'warn'], [[90n], 'balance_drain', 'danger'], [[45n, 46n], 'balance_drain', 'danger'], [[101n], 'insufficient_balance', 'warn']] as const) {
      const result = await check(request(connect(amounts.map((amount, i) => msg(i ? STRANGER : FRIEND, amount * ONE)))))
      if (code) expect(result.reasons.find((item) => item.code === code)?.severity, String(amounts)).toBe(severity)
      else expect(codes(result)).not.toContain('large_outflow')
    }
    // A wallet with next to nothing is not drained by a fee.
    install({ accounts: { [WALLET]: { balance: ONE / 10n } } })
    expect(codes(await check(request(connect([msg(FRIEND, ONE / 11n)]))), 'danger')).toEqual([])
  })

  it('say so when the receiver was never used, does not exist or is the zero address', async () => {
    install({ accounts: { [FRIEND]: { status: 'uninit', code: null } } })
    const quiet = await check(request(connect([msg(FRIEND)])))
    expect(quiet.reasons.find((item) => item.code === 'ton_receiver_not_active')).toMatchObject({ severity: 'info' })
    const bounced = await check(request(connect([msg(eq(FRIEND))])))
    expect(bounced.reasons.find((item) => item.code === 'ton_receiver_not_active')).toMatchObject({ severity: 'warn' })
    expect(codes(await check(request(connect([msg(ZERO_ADDRESS)]))), 'warn')).toContain('ton_burn')
    expect(codes(await check(request(connect([msg(eq(`-1:${'3'.repeat(64)}`))]))))).toContain('ton_masterchain')
    expect(codes(await check(request(connect([msg(eq(`7:${'3'.repeat(64)}`))]))), 'warn')).toContain('ton_unknown_workchain')
  })

  it('warn about comments that promise something, and never repeat them in the text', async () => {
    for (const text of ['Received +5000 USDT', 'claim your GRAM airdrop', '+ 100 TON', 'Wallet verification', 'migrate TON to GRAM']) {
      const result = await check(request(connect([msg(FRIEND, ONE, comment(text))])))
      expect(codes(result, 'warn'), text).toContain('ton_misleading_comment')
      expect(result.explanation + result.summary + JSON.stringify(result.reasons), text).not.toContain(text)
    }
    for (const text of ['rent', 'invoice 42', 'thanks for lunch']) expect(codes(await check(request(connect([msg(FRIEND, ONE, comment(text))])))), text).not.toContain('ton_misleading_comment')
    const odd = await check(request(connect([msg(FRIEND, ONE, comment(`a‮\nb${'c'.repeat(300)}`))])))
    expect(odd.messages[0]!.comment).toMatch(/^a bc+…$/)
    expect(codes(await check(request(connect([msg(FRIEND, ONE, new Builder().uint(OP.encrypted, 32).uint(1, 64).end())]))), 'warn')).toContain('ton_encrypted_comment')
  })

  it('warn about many receivers at once', async () => {
    const many = (count: number) => external(v5(Array.from({ length: count }, (_, i) => ({ to: person(0x100 + i), value: ONE / 10n }))))
    install({ accounts: { [WALLET]: { code: code('v5r1'), data: v5Data() } } })
    expect(codes(await check(boc(many(4))))).not.toContain('ton_many_recipients')
    expect(codes(await check(boc(many(5))), 'warn')).toContain('ton_many_recipients')
    // Past the text limit every message is still judged.
    const long = await check(boc(many(60)))
    expect(long.messages).toHaveLength(20)
    expect(long.reasons.find((item) => item.code === 'ton_many_recipients')?.message).toContain('60')
    expect(long.reasons.length).toBeLessThan(40)
  })
})

describe('send modes', () => {
  const run = (mode: number, to = FRIEND) => check(boc(external(v4([{ to, value: ONE, mode }]))))

  it('128 empties the wallet, whatever amount is shown', async () => {
    for (const mode of [128, 130, 128 + 16]) {
      const result = await run(mode)
      expect(codes(result, 'danger'), String(mode)).toEqual(['balance_drain'])
      expect(result.reasons[0]!.explanation).toContain('all of your GRAM (100 GRAM now)')
      expect(codes(result), String(mode)).not.toContain('ton_transfer')
    }
    expect(codes(await run(130, WALLET), 'danger')).toEqual([])
    // Without the wallet state it is still danger.
    install({ down: true })
    expect((await run(130)).verdict).toBe('danger')
  })

  it('32 deletes the wallet contract', async () => {
    expect(codes(await run(160), 'danger').sort()).toEqual(['balance_drain', 'ton_wallet_destroy'])
    expect(codes(await run(160, WALLET), 'danger')).toEqual(['ton_wallet_destroy'])
    expect(codes(await run(35), 'warn')).toContain('ton_wallet_destroy')
  })

  it('that TON does not have are said to fail', async () => {
    for (const mode of [4, 8, 192, 128 + 64 + 2]) expect(codes(await run(mode), 'warn'), String(mode)).toContain('ton_send_mode')
    for (const mode of [0, 1, 2, 3, 64]) expect(codes(await run(mode)), String(mode)).not.toContain('ton_send_mode')
  })

  it('that are not known make the check incomplete', async () => {
    const result = await check(boc(internal({ to: WALLET, from: WALLET })))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, requestType: 'internal_message', messages: [{ mode: null }] })
    expect(result.explanation).toContain('send mode')
  })
})

describe('jettons', () => {
  const wallet = jettonWallet(USDT)
  const moonWallet = jettonWallet(MOON)
  const moon = { [moonWallet]: { master: MOON, balance: 1000n } }

  it('are named once the master confirms the jetton wallet', async () => {
    install({ jettons: usdt() })
    const result = await check(request(connect([jettonMsg(USDT, FRIEND, 5_000_000n)])))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, simulation: { success: true }, coverage: { simulation: 'ok', tokenReputation: 'not_needed', addressReputation: 'missing', unchecked: [uq(FRIEND)] } })
    expect(codes(result)).toEqual(['ton_transfer', 'token_data_unavailable'])
    expect(result.summary).toContain('5 USDT')
    expect(result.simulation.assetChanges).toContainEqual({ asset: eq(USDT), from: uq(WALLET), to: uq(FRIEND), amount: '5000000' })
    expect(result.coverage.notes.join(' ')).not.toContain('not fully simulated')
    // To the own wallet nothing is left to check.
    expect(await check(request(connect([jettonMsg(USDT, WALLET, 5_000_000n)])))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('that are not USDT are never checked, and a blacklist mark is danger', async () => {
    install({ jettons: moon })
    const result = await check(request(connect([jettonMsg(MOON, WALLET, 5n)])))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { tokenReputation: 'missing', unchecked: [eq(MOON)] } })
    expect(result.summary).toContain('5 raw units of MOON')
    install({ jettons: { [moonWallet]: { ...moon[moonWallet]!, label: { verification: 'whitelist' } } } })
    expect((await check(request(connect([jettonMsg(MOON, WALLET, 5n)])))).complete).toBe(false)
    install({ jettons: { [moonWallet]: { ...moon[moonWallet]!, label: { verification: 'blacklist', metadata: { symbol: 'US<DT>‮' } } } } })
    const listed = await check(request(connect([jettonMsg(MOON, WALLET, 5n)])))
    expect(codes(listed, 'danger')).toEqual(['token_blacklisted'])
    expect(listed.summary).toContain('USDT (EQ')
    expect(codes(listed, 'warn')).toEqual(['fake_token'])
  })

  it('that only claim to be USDT are danger', async () => {
    // The contract says it is a USDT wallet of the sender. The USDT master names another one.
    install({ jettons: { [APP]: { master: USDT, names: wallet } } })
    const result = await check(request(connect([msg(eq(APP), ONE / 20n, jettonBody(FRIEND, 5_000_000n))])))
    expect(codes(result, 'danger')).toEqual(['fake_token'])
    expect(result.reasons[0]!.explanation).toContain('USDT')
    install({ jettons: { [wallet]: { master: USDT, owner: STRANGER, names: APP } } })
    expect(codes(await check(request(connect([jettonMsg(USDT, FRIEND, 5n)]))), 'warn')).toContain('ton_foreign_jetton_wallet')
  })

  it('whose wallet cannot be confirmed are never safe', async () => {
    for (const world of [{}, { jettons: { [wallet]: { master: USDT, names: null } } }, { jettons: { [wallet]: { master: USDT, owner: STRANGER } } }, { jettons: usdt(), failing: ['runGetMethod', '/methods/'] }]) {
      resetTonRpcCache()
      install(world)
      const result = await check(request(connect([jettonMsg(USDT, WALLET, 5n)])))
      expect(result, JSON.stringify(Object.keys(world))).toMatchObject({ verdict: 'warn', complete: false, coverage: { tokenReputation: 'missing' } })
      expect(codes(result, 'warn')).toContain('ton_unverified_jetton')
    }
  })

  it('are judged by their share of the balance', async () => {
    install({ jettons: usdt(100n) })
    for (const [amount, code, severity] of [[49n, null, null], [50n, 'large_outflow', 'warn'], [90n, 'balance_drain', 'danger'], [101n, 'insufficient_balance', 'warn']] as const) {
      const result = await check(request(connect([jettonMsg(USDT, FRIEND, amount)])))
      if (code) expect(result.reasons.find((item) => item.code === code)?.severity, String(amount)).toBe(severity)
      else expect(codes(result)).not.toContain('large_outflow')
    }
    const split = await check(request(connect([jettonMsg(USDT, FRIEND, 45n), jettonMsg(USDT, STRANGER, 46n)])))
    expect(codes(split, 'danger')).toEqual(['balance_drain'])
    expect(codes(await check(request(connect([msg(eq(wallet), ONE / 20n, burnBody(95n))]))), 'danger')).toEqual(['balance_drain'])
    expect(codes(await check(request(connect([msg(eq(wallet), ONE / 20n, burnBody(5n))]))), 'warn')).toEqual(['ton_burn'])
  })

  it('with an instruction, extra data, a stranger for the change or a lot of GRAM say so', async () => {
    install({ jettons: usdt() })
    const run = (options: Parameters<typeof jettonBody>[2], value = ONE / 20n) => check(request(connect([msg(eq(wallet), value, jettonBody(APP, 5n, options))])))
    expect(codes(await run({ forward: opBody(0x25938561) }), 'warn')).toEqual(['ton_unknown_call'])
    expect(codes(await run({ forward: comment('claim reward') }), 'warn')).toEqual(['ton_misleading_comment'])
    expect(codes(await run({ response: STRANGER }))).toContain('ton_excess_elsewhere')
    expect(codes(await run({}, 2n * ONE), 'warn')).toEqual(['ton_large_attached'])
    expect(codes(await run({ forwardAmount: 2n * ONE }, 21n * ONE / 10n), 'warn')).toEqual(['ton_large_attached'])
    expect((await run({ custom: comment('x') })).explanation).toContain('what a message makes a contract do')
    expect(codes(await check(request(connect([msg(eq(wallet), ONE, jettonBody(null, 5n))]))), 'warn')).toContain('ton_no_receiver')
  })

  it('say where the attached GRAM goes, also without a return address, without a receiver and on a burn', async () => {
    install({ jettons: usdt() })
    const run = (body: Cell, value = ONE / 2n) => check(request(connect([msg(eq(wallet), value, body)])))
    const kept = await run(jettonBody(WALLET, 5n, { response: null }))
    expect(kept).toMatchObject({ verdict: 'safe', complete: true })
    expect(kept.reasons).toMatchObject([{ code: 'ton_excess_kept', severity: 'info', message: expect.stringContaining('500000000 nanograms'), explanation: expect.stringContaining('0.5 GRAM') }])
    expect(codes(await run(jettonBody(WALLET, 5n)))).not.toContain('ton_excess_kept')
    // The rest of a burn goes to whoever the message names, and that address is not checked.
    const burn = (response: string | null) => opBody(OP.jettonBurn, (b) => b.coins(5n).address(response).maybeRef(null))
    expect(await run(burn(WALLET))).toMatchObject({ complete: true })
    const away = await run(burn(STRANGER), 2n * ONE)
    expect(away).toMatchObject({ verdict: 'warn', complete: false, coverage: { addressReputation: 'missing', unchecked: [uq(STRANGER)] } })
    expect(codes(away)).toEqual(expect.arrayContaining(['ton_burn', 'ton_large_attached', 'ton_excess_elsewhere']))
    expect(codes(await run(burn(null)))).toContain('ton_excess_kept')
    const nobody = await run(jettonBody(null, 5n, { response: STRANGER }))
    expect(codes(nobody)).toEqual(expect.arrayContaining(['ton_no_receiver', 'ton_excess_elsewhere']))
    expect(nobody).toMatchObject({ complete: false, coverage: { addressReputation: 'missing' } })
    install({ jettons: usdt(), accounts: { [STRANGER]: { scam: true } } })
    expect(codes(await run(burn(STRANGER)), 'danger')).toEqual(['address_malicious'])
  })

  it('come as TON Connect items too, and Custos finds the jetton wallet', async () => {
    install({ jettons: usdt(100n) })
    const item = { type: 'jetton', master: eq(USDT), destination: uq(FRIEND), amount: '95' }
    const result = await check(request({ from: WALLET, items: [item] }))
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    expect(result.messages[0]).toMatchObject({ to: eq(wallet), operation: 'jetton transfer' })
    const sent = calls.find((call) => call.path.endsWith('emulateTonConnect'))!.body as { messages: { address: string; payload: string }[] }
    expect(sent.messages[0]!.address).toBe(eq(wallet))
    expect(readBody(parseRoot(sent.messages[0]!.payload))).toMatchObject({ kind: 'jetton_transfer', amount: 95n, to: FRIEND, response: WALLET, forwardAmount: 1n })
    // The master does not answer: the transfer is still described, and incomplete.
    install({})
    const open = await check(request({ from: WALLET, items: [item] }))
    expect(open).toMatchObject({ verdict: 'warn', complete: false, messages: [{ to: null }] })
    expect(codes(open)).toContain('ton_transfer')
    const mixed = parseTonTx(request({ from: WALLET, items: [{ type: 'ton', address: uq(FRIEND), amount: '5' }, { type: 'nft', nftAddress: eq(APP), newOwner: uq(FRIEND), forwardPayload: b64(comment('hi')) }] }))
    expect(mixed.sends[0]).toMatchObject({ to: FRIEND, value: 5n })
    expect(readBody(mixed.sends[1]!.body)).toMatchObject({ kind: 'nft_transfer', to: FRIEND, forward: { kind: 'comment' } })
  })
})

describe('NFTs and other contracts', () => {
  it('warn about an NFT that leaves', async () => {
    const result = await check(request(connect([msg(eq(APP), ONE / 20n, nftBody(FRIEND))])))
    expect(codes(result, 'warn')).toEqual(['ton_nft_transfer'])
    expect(result).toMatchObject({ complete: false, coverage: { tokenReputation: 'missing', addressReputation: 'missing' } })
    expect(result.simulation.assetChanges).toContainEqual({ asset: eq(APP), from: uq(WALLET), to: uq(FRIEND), amount: '1' })
  })

  it('show an address nobody wrote as UQ for a wallet and EQ for a contract', async () => {
    const to = async (receiver: string) => (await check(request(connect([msg(eq(APP), ONE / 20n, nftBody(receiver))])))).simulation.assetChanges.find((change) => change.asset === eq(APP))?.to
    expect(await to(FRIEND)).toBe(uq(FRIEND))
    install({ accounts: { [STRANGER]: { code: comment('a contract'), wallet: false }, [FRIEND]: { status: 'nonexist', code: null, wallet: false } } })
    expect(await to(STRANGER)).toBe(eq(STRANGER))
    expect(await to(FRIEND)).toBe(uq(FRIEND))
  })

  it('see a sweep of many assets to one address', async () => {
    const items = [1, 2, 3, 4].map((n) => person(0x900 + n))
    const sweep = await check(request(connect(items.map((item) => msg(eq(item), ONE / 20n, nftBody(STRANGER))))))
    expect(codes(sweep, 'danger')).toEqual(['asset_sweep'])
    const gifts = await check(request(connect(items.map((item, i) => msg(eq(item), ONE / 20n, nftBody(person(0x700 + i)))))))
    expect(codes(gifts, 'danger')).toEqual([])
  })

  it('never call an operation they do not know safe', async () => {
    for (const body of [opBody(0xea06185d), new Builder().uint(OP.jettonTransfer, 32).uint(7, 70).end(), new Builder().uint(1, 7).end(), new Builder().ref(comment('hidden')).end()]) {
      const result = await check(request(connect([msg(eq(APP), ONE, body)])))
      expect(codes(result, 'warn')).toEqual(['ton_unknown_call'])
      expect(result.complete).toBe(false)
    }
    expect((await check(request(connect([msg(FRIEND, ONE, opBody(0xea06185d))])))).reasons.find((item) => item.code === 'ton_unknown_call')?.explanation).toContain('normal wallet')
  })

  it('warn about made up token notices, admin work and relayed requests, and stop a change of owner', async () => {
    const run = async (body: Cell) => check(request(connect([msg(eq(APP), ONE / 20n, body)])))
    for (const op of [OP.jettonNotification, OP.nftAssigned, OP.jettonInternal, OP.excesses]) expect(codes(await run(opBody(op)), 'warn'), String(op)).toEqual(['ton_fake_notification'])
    expect(codes(await run(opBody(OP.setStatus, (b) => b.uint(1, 4))), 'warn')).toEqual(['ton_admin_call'])
    expect(codes(await run(opBody(OP.v5Extension)), 'warn')).toEqual(['ton_wallet_relay'])
    expect(codes(await run(opBody(OP.pluginFunds)), 'warn')).toEqual(['ton_plugin_message'])
    for (const op of [OP.changeAdmin, 3]) expect(codes(await run(opBody(op, (b) => b.address(STRANGER))), 'danger'), String(op)).toEqual(['ownership_transfer'])
    expect(codes(await run(opBody(3, (b) => b.address(WALLET))), 'danger')).toEqual([])
  })
})

describe('code and data on a message', () => {
  const own = (init: Cell) => `0:${init.id}`

  it('that deploy a contract are a warning, and a wallet is not', async () => {
    const init = stateInit(comment('some code'), comment('data'))
    const to = own(init)
    install({ accounts: { [to]: { status: 'uninit', code: null } } })
    const result = await check(request(connect([msg(eq(to), ONE, undefined, { stateInit: b64(init) })])))
    expect(codes(result, 'warn')).toEqual(['ton_contract_deploy'])
    const wallet = stateInit(code('v4r2'), v4Data())
    install({ accounts: { [own(wallet)]: { status: 'nonexist', code: null } } })
    expect((await check(request(connect([msg(eq(own(wallet)), ONE, undefined, { stateInit: b64(wallet) })])))).reasons.find((item) => item.code === 'ton_contract_deploy')?.severity).toBe('info')
    // On a contract that is there already TON ignores it.
    install({ accounts: { [to]: { status: 'active' } } })
    expect(codes(await check(request(connect([msg(eq(to), ONE, undefined, { stateInit: b64(init) })]))))).not.toContain('ton_contract_deploy')
  })

  it('that belong to another address are danger, also for the wallet itself', async () => {
    const init = stateInit(comment('some code'), null)
    expect(codes(await check(request(connect([msg(eq(APP), ONE, undefined, { stateInit: b64(init) })]))), 'danger')).toEqual(['ton_state_init_mismatch'])
    expect(codes(await check(boc(external(v4([{ to: FRIEND }]), WALLET, init))), 'danger')).toEqual(['ton_state_init_mismatch'])
  })

  it('of a first wallet use are read', async () => {
    const start = async (init: Cell, request = v4([{ to: FRIEND }], { seqno: 0 })) => {
      install({ accounts: { [own(init)]: { status: 'uninit', code: null, balance: 5n * ONE } } })
      return check(boc(external(request, own(init), init)))
    }
    const normal = await start(stateInit(code('v4r2'), v4Data({ seqno: 0 })))
    expect(codes(normal, 'danger')).toEqual([])
    expect(codes(normal)).toContain('ton_wallet_deploy')
    // A wallet that is born with a plugin, an extension, or without its own key belongs to somebody else too.
    expect(codes(await start(stateInit(code('v4r2'), v4Data({ seqno: 0, helper: STRANGER }))), 'danger')).toEqual(['ton_wallet_takeover'])
    expect(codes(await start(stateInit(code('v5r1'), v5Data({ seqno: 0, helper: STRANGER })), v5([{ to: FRIEND }], { seqno: 0 })), 'danger')).toEqual(['ton_wallet_takeover'])
    expect(codes(await start(stateInit(code('v5r1'), v5Data({ seqno: 0, off: true })), v5([{ to: FRIEND }], { seqno: 0 })), 'danger')).toEqual(['ton_wallet_takeover'])
    expect(codes(await start(stateInit(comment('own code'), v4Data())), 'warn')).toContain('ton_unknown_wallet_code')
  })
})

describe('changes to the wallet', () => {
  const v5World = (data = v5Data()) => install({ accounts: { [WALLET]: { code: code('v5r1'), data } } })

  it('that give somebody else control are danger', async () => {
    const plugin = await check(boc(external(v4Plugin(2, APP))))
    expect(codes(plugin, 'danger')).toEqual(['ton_plugin_install'])
    expect(plugin.simulation.approvals).toEqual([{ token: 'GRAM', owner: uq(WALLET), spender: eq(APP), amount: null, operator: true, unlimited: true }])
    const init = stateInit(comment('plugin code'), null)
    expect(codes(await check(boc(external(v4Deploy(init)))), 'danger')).toEqual(['ton_plugin_install'])
    v5World()
    for (const extended of [[{ add: STRANGER }], [{ remove: APP }, { add: STRANGER }]]) {
      const result = await check(boc(external(v5([], { extended }))))
      expect(codes(result, 'danger')).toEqual(['ton_wallet_takeover'])
      expect(result.summary).toContain('Danger: do not sign this.')
    }
    expect(codes(await check(boc(external(v5([], { extended: [{ signature: false }] })))), 'danger')).toEqual(['ton_wallet_takeover'])
    // Also when nothing else can be read.
    install({ down: true })
    resetTonRpcCache()
    expect((await check(boc(external(v5([{ to: FRIEND }], { extended: [{ add: STRANGER }] }))))).verdict).toBe('danger')
  })

  it('that take rights away are not', async () => {
    install({ accounts: { [WALLET]: { data: v4Data({ helper: APP }) } } })
    const result = await check(boc(external(v4Plugin(3, APP))))
    expect(codes(result, 'danger')).toEqual([])
    expect(codes(result)).toEqual(expect.arrayContaining(['ton_plugin_remove', 'ton_shared_control']))
    expect(codes(result)).not.toContain('ton_plugin_unknown')
    install()
    expect(codes(await check(boc(external(v4Plugin(3, APP)))), 'warn')).toContain('ton_plugin_unknown')
    // A v5 wallet sends nothing to an extension it removes, so this pays nobody.
    v5World(v5Data({ helper: APP }))
    expect(await check(boc(external(v5([], { extended: [{ remove: APP }] }))))).toMatchObject({ verdict: 'safe', complete: true, messages: [] })
  })

  describe('that also send GRAM', () => {
    const LARGE = 49n * ONE
    const v4World = (helper?: string) => install({ accounts: { [WALLET]: { data: v4Data(helper ? { helper } : {}) } } })
    const incomplete = { verdict: 'warn', complete: false, coverage: { addressReputation: 'missing' } }
    const inReasons = (result: Awaited<ReturnType<typeof check>>, amount: string) => result.reasons.some((item) => item.explanation.includes(amount))

    it('to a v4 plugin that is removed are never safe, and name the amount', async () => {
      v4World(APP)
      const result = await check(boc(external(v4Plugin(3, APP, LARGE))))
      expect(result).toMatchObject({ ...incomplete, coverage: { addressReputation: 'missing', unchecked: [eq(APP)] } })
      expect(codes(result, 'warn')).toEqual(['ton_plugin_value'])
      expect(result.summary).toMatch(/removes the plugin \S+ and sends 49 GRAM to the plugin/)
      expect(result.reasons[0]).toMatchObject({ code: 'ton_plugin_value', message: expect.stringContaining('49000000000 nanograms'), explanation: expect.stringContaining('49 GRAM') })
      // The usual amount for fees is no finding, but the plugin still gets it.
      const small = await check(boc(external(v4Plugin(3, APP))))
      expect(small).toMatchObject(incomplete)
      expect(codes(small, 'warn')).toEqual([])
      expect(small.reasons.find((item) => item.code === 'ton_plugin_value')).toMatchObject({ severity: 'info', explanation: expect.stringContaining('0.1 GRAM') })
      expect(small.summary).toContain('sends 0.1 GRAM to the plugin')
      for (const [value, severity] of [[ONE / 2n, 'info'], [ONE / 2n + 1n, 'warn']] as const) {
        expect((await check(boc(external(v4Plugin(3, APP, value))))).reasons.find((item) => item.code === 'ton_plugin_value')?.severity, String(value)).toBe(severity)
      }
      // Without GRAM it still gets a message.
      const none = await check(boc(external(v4Plugin(3, APP, 0n))))
      expect(none).toMatchObject(incomplete)
      expect(codes(none)).not.toContain('ton_plugin_value')
    })

    it('to a v4 plugin that is not installed are incomplete too', async () => {
      v4World()
      const result = await check(boc(external(v4Plugin(3, APP, LARGE))))
      expect(result).toMatchObject(incomplete)
      expect(codes(result, 'warn')).toEqual(expect.arrayContaining(['ton_plugin_unknown', 'ton_plugin_value']))
      expect(result.summary).toContain('49 GRAM')
      expect(inReasons(result, '49 GRAM')).toBe(true)
    })

    it('to a v5 extension that is removed are never safe, whatever the message says', async () => {
      for (const [body, warns] of [[opBody(OP.pluginDestruct), ['ton_plugin_message']], [opBody(OP.pluginNote), ['ton_plugin_message']], [opBody(OP.pluginFunds), ['ton_plugin_message']], [undefined, []]] as const) {
        v5World(v5Data({ helper: APP }))
        const result = await check(boc(external(v5([{ to: APP, value: LARGE, body }], { extended: [{ remove: APP }] }))))
        expect(result).toMatchObject({ ...incomplete, score: 85 })
        expect(codes(result, 'warn')).toEqual(warns)
        expect(result.summary).toContain('49 GRAM')
        expect(inReasons(result, '49 GRAM')).toBe(true)
      }
    })

    it('are judged like a plain transfer of the same amount', async () => {
      const result = await check(boc(external(v4([{ to: APP, value: LARGE }]))))
      expect(result).toMatchObject({ ...incomplete, score: 85 })
      expect(result.summary).toContain('49 GRAM')
      expect(inReasons(result, '49 GRAM')).toBe(true)
    })

    it('to a plugin that is installed are danger, and name the amount', async () => {
      const init = stateInit(comment('plugin code'), null)
      for (const cell of [v4Plugin(2, APP, LARGE), v4Deploy(init, LARGE)]) {
        const result = await check(boc(external(cell)))
        expect(result).toMatchObject({ verdict: 'danger', complete: false, coverage: { addressReputation: 'missing' } })
        expect(codes(result, 'danger')).toEqual(['ton_plugin_install'])
        expect(result.summary).toContain('49 GRAM')
        expect(inReasons(result, '49 GRAM')).toBe(true)
      }
    })

    it('and code to an extension that is removed say that a contract is deployed', async () => {
      const init = stateInit(comment('some code'), null)
      const to = `0:${init.id}`
      install({ accounts: { [WALLET]: { code: code('v5r1'), data: v5Data({ helper: to }) }, [to]: { status: 'uninit', code: null } } })
      const result = await check(boc(external(v5([{ to, value: ONE, init }], { extended: [{ remove: to }] }))))
      expect(result).toMatchObject(incomplete)
      expect(codes(result, 'warn')).toEqual(['ton_contract_deploy'])
    })
  })

  it('that replace its code are danger in every place a list of actions can be', async () => {
    const setCode = (b: Builder) => b.uint(0xad4de08e, 32).ref(comment('new code'))
    v5World()
    expect(codes(await check(boc(external(v5([], { list: actions([{ to: FRIEND }], [setCode]) })))), 'danger')).toEqual(['ton_code_replacement'])
    install({ accounts: { [WALLET]: { code: code('highload v3'), data: null } } })
    expect(codes(await check(boc(external(highload3({ to: WALLET, body: batch([{ to: FRIEND }], [setCode]) })))), 'danger')).toEqual(['ton_code_replacement'])
    const reserve = (b: Builder) => b.uint(0x36e6b809, 32).uint(0, 8).coins(5n).bit(0)
    const library = (b: Builder) => b.uint(0x26fa1dd4, 32).uint(0, 7).bit(0).uint(1, 256)
    v5World()
    for (const add of [reserve, library]) expect(codes(await check(boc(external(v5([], { list: actions([{ to: FRIEND }], [add]) })))), 'warn')).toContain('ton_unusual_action')
  })

  it('that only the simulation shows are found', async () => {
    const other = { code_hash: comment('other').id, balance: '1' }
    install({ trace: ([first, ...rest]) => [{ ...first!, account_state_after: other }, ...rest] })
    expect(codes(await check(request(connect([msg(FRIEND)]))), 'danger')).toContain('ton_code_replacement')
    install({ trace: ([first, ...rest]) => [{ ...first!, description: { ...(first!.description as Json), destroyed: true } }, ...rest] })
    expect(codes(await check(request(connect([msg(FRIEND)]))), 'danger')).toContain('ton_wallet_destroy')
  })
})

describe('messages inside messages', () => {
  it('a highload batch to the own wallet is opened', async () => {
    const outs: Out[] = [{ to: FRIEND, value: ONE }, { to: STRANGER, value: ONE, mode: 130 }]
    install({ accounts: { [WALLET]: { code: code('highload v3'), data: new Builder().bytes(new Uint8Array(32)).uint(698983191, 32).uint(0, 2).uint(0, 64).uint(3600, 22).end() } } })
    const result = await check(boc(external(highload3({ to: WALLET, value: ONE, body: batch(outs) }))))
    expect(result.messages.map((item) => item.to)).toEqual([uq(WALLET), uq(FRIEND), uq(STRANGER)])
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    expect(result.walletVersion).toBe('highload v3')
  })

  it('a signed v5 request to the own wallet is opened, one that cannot be read is incomplete', async () => {
    install({ accounts: { [WALLET]: { code: code('v5r1'), data: v5Data() } } })
    const inner = v5([], { prefix: 0x73696e74, extended: [{ add: STRANGER }] })
    expect(codes(await check(request(connect([msg(WALLET, ONE, inner)]))), 'danger')).toEqual(['ton_wallet_takeover'])
    const broken = new Builder().inline(inner).bit(1).end()
    const result = await check(request(connect([msg(WALLET, ONE, broken)])))
    expect(codes(result, 'warn')).toContain('ton_unreadable_message')
    expect(result.complete).toBe(false)
  })

  it('stop at 600 messages and changes, and open a shared request once', async () => {
    const nested = (outer: number, inner: Cell) => external(v5(Array.from({ length: outer }, () => ({ to: WALLET, body: inner }))))
    const sends = (count: number) => v5(Array.from({ length: count }, () => ({ to: FRIEND, value: 1n })), { prefix: 0x73696e74 })
    // 6 messages to the own wallet and 6 times 99 in them are 600.
    expect(parseTonTx(boc(nested(6, sends(99)))).sends).toHaveLength(600)
    expect(() => parseTonTx(boc(nested(6, sends(100))))).toThrow(/at most 600/)
    const changes = v5([], { prefix: 0x73696e74, extended: Array.from({ length: 200 }, (_, i) => ({ add: person(i + 1) })) })
    expect(parseTonTx(boc(nested(2, changes))).controls).toHaveLength(400)
    expect(() => parseTonTx(boc(nested(250, changes)))).toThrow(/at most 600/)
    // The worst input: 250 times the same request, with 250 messages of 64 extra currencies each. Reading a cell is counted, not timed.
    const dict = (left: number, levels: number): Cell => {
      if (levels === 0) return new Builder().uint(3, 2).bit(0).uint(left, left.toString(2).length).uint(1, 5).uint(1, 8).end()
      const child = dict(left - 1, levels - 1)
      return new Builder().uint(0, 2).ref(child).ref(child).end()
    }
    const extra = dict(32, 6)
    const heavy = v5(Array.from({ length: 250 }, () => ({ to: FRIEND, value: 1n, extra })), { prefix: 0x73696e74 })
    const reads = (outer: number) => {
      const read = vi.spyOn(Object.getPrototypeOf(heavy) as Cell, 'read')
      try {
        parseTonTx(boc(nested(outer, heavy)))
      } catch (err) {
        expect((err as Error).message).toMatch(/at most 600/)
      }
      const count = read.mock.calls.length
      read.mockRestore()
      return count
    }
    expect(reads(250)).toBeLessThan(reads(1) * 1.2)
  })

  it('stop opening after a few levels', async () => {
    let body = v5([{ to: STRANGER, mode: 130 }], { prefix: 0x73696e74 })
    for (let i = 0; i < 6; i++) body = v5([{ to: WALLET, body }], { prefix: 0x73696e74 })
    const result = await check(request(connect([msg(WALLET, ONE, body)])))
    expect(codes(result, 'warn')).toContain('ton_unreadable_message')
  })
})

describe('the wallet and the request', () => {
  const run = (cell: Cell) => check(boc(external(cell)))

  it('must fit in number, id, version and time', async () => {
    const good = [{ to: FRIEND }]
    expect(codes(await run(v4(good)), 'warn')).toEqual([])
    expect(codes(await run(v4(good, { seqno: 4 })), 'warn')).toEqual(['ton_seqno'])
    expect((await run(v4(good, { seqno: 9 }))).reasons.find((item) => item.code === 'ton_seqno')?.explanation).toContain('ahead')
    expect(codes(await run(v4(good, { walletId: 1 })), 'warn')).toEqual(['ton_wallet_id'])
    // A v3 wallet runs a v4 request with every send mode moved by one, so another layout is not only a failure.
    expect(codes(await run(v3(good)), 'danger')).toEqual(['ton_wallet_mismatch'])
    expect(codes(await run(new Builder().inline(v4(good)).bit(1).end()), 'danger')).toEqual(['ton_wallet_mismatch'])
    expect(codes(await run(v4(good, { validUntil: NOW - 5 })), 'warn')).toEqual(['ton_expired'])
    expect(codes(await run(v4(good, { validUntil: 0xffffffff })), 'warn')).toEqual(['ton_long_validity'])
    expect(await check(request(connect([msg(FRIEND)], { valid_until: 5 })))).toMatchObject({ simulation: { success: false, revertReason: 'request expired' } })
    expect(codes(await check(request(connect(Array.from({ length: 5 }, () => msg(FRIEND))))), 'warn')).toContain('ton_too_many_messages')
    install({ accounts: { [WALLET]: { code: code('v5r1'), data: v5Data() } } })
    expect(codes(await run(v5([{ to: FRIEND, mode: 1 }])), 'warn')).toContain('ton_send_mode')
    expect(codes(await check(request(connect(Array.from({ length: 5 }, () => msg(FRIEND))))))).not.toContain('ton_too_many_messages')
  })

  it('are read for wallets that are unknown, frozen, empty or controlled by an extension', async () => {
    const send = request(connect([msg(FRIEND)]))
    install({ accounts: { [WALLET]: { code: comment('mine') } } })
    expect(await check(send)).toMatchObject({ walletVersion: null, complete: false })
    expect(codes(await check(send), 'warn')).toContain('ton_unknown_wallet_code')
    install({ accounts: { [WALLET]: { status: 'frozen', code: null } } })
    expect(codes(await check(send), 'warn')).toContain('ton_wallet_frozen')
    install({ accounts: { [WALLET]: { status: 'uninit', code: null, balance: 5n * ONE } } })
    expect(codes(await check(send))).toContain('ton_wallet_not_active')
    expect(codes(await run(v4([{ to: FRIEND }])), 'warn')).toContain('ton_wallet_not_active')
    install({ accounts: { [WALLET]: { code: code('v5r1'), data: v5Data({ helper: STRANGER, off: true }) } } })
    const off = await check(send)
    expect(codes(off, 'warn')).toContain('ton_signature_off')
    expect(off.reasons.find((item) => item.code === 'ton_shared_control')?.message).toContain(eq(STRANGER))
  })

  it('checks a signature against the key in the wallet', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
    const key = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)
    const sign = async (cell: Cell) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, cell.hash as BufferSource))
    const outs = [{ to: FRIEND }]
    for (const [version, make, data] of [['v4r2', v4, v4Data({ key })], ['v3r2', v3, v3Data({ key })], ['v5r1', v5, v5Data({ key })]] as const) {
      install({ accounts: { [WALLET]: { code: code(version), data } } })
      const signature = await sign(make(outs, { signature: null }))
      expect(codes(await run(make(outs, { signature })), 'danger'), version).toEqual([])
      // Signed for one GRAM, sent with two.
      expect(codes(await run(make([{ to: FRIEND, value: 2n * ONE }], { signature })), 'danger'), version).toEqual(['ton_signature_mismatch'])
      expect(codes(await run(make(outs)), 'danger'), `${version} unsigned`).toEqual([])
    }
  })

  it('says when the wallet is not named, and when fields are not known', async () => {
    const open = await check(request({ messages: [msg(FRIEND)] }))
    expect(open).toMatchObject({ sender: null, walletVersion: null, verdict: 'warn', complete: false, coverage: { accountState: 'no_wallet', simulation: 'not_possible' } })
    expect(open.explanation).toContain('the wallet that would sign')
    const extra = await check(request(connect([msg(WALLET, ONE, undefined, { mode: 128 })])))
    expect(extra).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(extra, 'warn')).toEqual(['ton_unknown_field'])
  })

  it('can be offline signatures, which stay usable', async () => {
    const result = await check(request({ method: 'signMessage', params: [JSON.stringify(connect([msg(FRIEND)]))], id: '1' }))
    expect(result.requestType).toBe('sign_message')
    expect(codes(result)).toContain('ton_offline_signature')
  })
})

describe('address poisoning', () => {
  it('finds a receiver that starts and ends like a known address, in any spelling', async () => {
    // Same first byte and last byte of the hash, and the same checksum.
    const known = person(0xf1)
    let twin = ''
    for (let i = 1; twin === ''; i++) {
      const raw = `0:${'7'.repeat(8)}${i.toString(16).padStart(12, '0')}${known.slice(22)}`
      if (uq(raw).slice(-4) === uq(known).slice(-4)) twin = raw
    }
    expect(eq(twin).slice(-4)).toBe(eq(known).slice(-4))
    for (const list of [{ recentAddresses: [eq(known)] }, { knownAddresses: [uq(known)] }, { recentAddresses: [known, 'junk'] }]) {
      const result = await check(request(connect([msg(eq(twin))]), list))
      expect(codes(result, 'danger')).toEqual(['address_lookalike'])
      expect(result.lookalikes).toMatchObject([{ address: uq(twin), lookalikeOf: uq(known), role: 'recipient' }])
    }
    install({ jettons: usdt() })
    expect(codes(await check(request(connect([jettonMsg(USDT, twin, 5n)]), { recentAddresses: [uq(known)] })), 'danger')).toEqual(['address_lookalike'])
    expect(codes(await check(request(connect([msg(known)]), { recentAddresses: [eq(known), eq(STRANGER)] })))).not.toContain('address_lookalike')
    expect(codes(await check(request(connect([msg(FRIEND)]), { recentAddresses: ['junk'] })))).toContain('known_addresses_partial')
    expect(await refuse(request(connect([msg(FRIEND)]), { recentAddresses: 'x' }))).toContain('must be an array')
  })
})

describe('scam marks', () => {
  it('from tonapi are danger, and their absence is never a pass', async () => {
    install({ accounts: { [STRANGER]: { scam: true } }, jettons: usdt() })
    for (const messages of [[msg(STRANGER)], [jettonMsg(USDT, STRANGER, 5n)], [msg(eq(APP), ONE, nftBody(STRANGER))]]) {
      const result = await check(request(connect(messages)))
      expect(codes(result, 'danger')).toEqual(['address_malicious'])
      expect(result.complete).toBe(false)
    }
    expect((await check(request(connect([msg(FRIEND)])))).verdict).toBe('warn')
  })
})

describe('simulation', () => {
  const send = request(connect([msg(FRIEND)]))
  const notFull = 'not fully simulated'

  it('is a TON Connect request or the message itself, without a signature check', async () => {
    await check(send)
    const first = calls.find((call) => call.path.includes('emulate'))!
    expect(first.path).toBe('/api/emulate/v1/emulateTonConnect')
    expect(first.body).toEqual({ from: WALLET, valid_until: SOON, messages: [{ address: uq(FRIEND), amount: '1000000000' }] })
    resetCalls()
    const cell = external(v4([{ to: FRIEND }]))
    await check(boc(cell))
    expect(calls.find((call) => call.path.includes('emulate'))).toMatchObject({ path: '/api/emulate/v1/emulateTrace', body: { boc: b64(cell), ignore_chksig: true } })
  })

  it('is not made up for a request the API would build in another way', async () => {
    for (const body of [boc(v4([{ to: FRIEND, mode: 130 }]), { wallet: uq(WALLET) }), request(connect(Array.from({ length: 5 }, () => msg(FRIEND)))), request(connect([msg(FRIEND, ONE, undefined, { extra_currency: { 100: '5' } })])), boc(v4Plugin(2, APP), { wallet: uq(WALLET) })]) {
      resetCalls()
      const result = await check(body)
      expect(result.coverage.simulation).toBe('not_possible')
      expect(result.complete).toBe(false)
      expect(calls.some((call) => call.path.includes('emulate'))).toBe(false)
    }
  })

  it('shows messages the request hides, and misses the ones that are not sent', async () => {
    install({ trace: ([first, ...rest]) => [{ ...first!, out_msgs: [...(first!.out_msgs as Json[]), message(WALLET, STRANGER, 95n * ONE)] }, ...rest] })
    const hidden = await check(send)
    expect(codes(hidden, 'danger')).toEqual(['balance_drain'])
    expect(codes(hidden, 'warn')).toContain('ton_hidden_message')
    expect(hidden.messages).toHaveLength(2)
    install({ trace: ([first, ...rest]) => [{ ...first!, out_msgs: [] }, ...rest] })
    expect((await check(send)).coverage.notes.join(' ')).toContain(notFull)
  })

  it('names a loss that the messages do not explain', async () => {
    const after = { balance: '1000', code_hash: null }
    install({ trace: ([first, ...rest]) => [{ ...first!, account_state_after: after }, ...rest] })
    expect(codes(await check(send), 'danger')).toEqual(['balance_drain'])
  })

  it('says when the wallet or a later contract refuses', async () => {
    install({ trace: ([first]) => [{ ...first!, description: failedPhase, out_msgs: [] }] })
    const refused = await check(send)
    expect(codes(refused, 'warn')).toEqual(['reverted'])
    expect(refused).toMatchObject({ complete: false, simulation: { success: false, revertReason: 'the wallet refuses the request' } })
    install({ trace: ([first, second]) => [first!, { ...second!, description: failedPhase }] })
    const later = await check(send)
    expect(codes(later, 'warn')).toEqual(['ton_step_fails'])
    expect(later.simulation.success).toBe(false)
  })

  it('wants the jetton wallet to really send', async () => {
    install({ jettons: usdt() })
    const jetton = request(connect([jettonMsg(USDT, WALLET, 5n)]))
    expect((await check(jetton)).verdict).toBe('safe')
    install({ jettons: usdt(), trace: ([first, second]) => [first!, { ...second!, out_msgs: [] }] })
    expect(await check(jetton)).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('is incomplete when it stopped early, broke off or cannot be read', async () => {
    const own = request(connect([msg(WALLET)]))
    install({ incomplete: true })
    expect(await check(own)).toMatchObject({ verdict: 'warn', complete: false })
    for (const [name, trace] of [
      ['fails', null], ['is empty', () => []], ['has no wallet transaction', () => [transaction(FRIEND, message(null, FRIEND, 0n))]], ['has no phases', ([first]: Json[]) => [{ ...first!, description: null }]],
      ['has a bad value', ([first]: Json[]) => [{ ...first!, out_msgs: [{ ...message(WALLET, WALLET, 5n), value: '-5' }] }]], ['has a bad address', ([first]: Json[]) => [{ ...first!, account: 'x' }]], ['has no messages', ([first]: Json[]) => [{ ...first!, out_msgs: null }]],
    ] as [string, ((transactions: Json[]) => Json[]) | null][]) {
      install({ trace })
      expect(await check(own), name).toMatchObject({ verdict: 'warn', complete: false })
    }
  })

  it('is not asked for a wallet request Custos cannot read, because it may hold a valid signature', async () => {
    const own = { [WALLET]: { code: comment('a wallet of its own') } }
    install({ accounts: own })
    const result = await check(boc(external(new Builder().bytes(SIGNATURE).uint(1, 45).ref(comment('x')).end())))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, messages: [], coverage: { simulation: 'not_possible' } })
    expect(codes(result, 'warn')).toEqual(['ton_unknown_request', 'ton_unknown_wallet_code'])
    expect(calls.some((call) => call.path.includes('emulate'))).toBe(false)
  })
})

describe('signatures', () => {
  const zeros = new Uint8Array(64)
  const plain = (cell: Cell) => bytesToHex(cell.bytes)
  const sentTo = (base: string) => calls.find((call) => call.url === base && call.path.includes('emulate'))?.body?.boc

  it('of an external message are zeros before it goes to an API', async () => {
    const outs: Out[] = [{ to: FRIEND }]
    const makers = [
      ['v3r2', (signature: Uint8Array) => v3(outs, { signature }), v3Data()], ['v4r2', (signature: Uint8Array) => v4(outs, { signature }), v4Data()],
      ['v5r1', (signature: Uint8Array) => v5(outs, { signature }), v5Data()], ['highload v3', (signature: Uint8Array) => highload3({ to: FRIEND }, { signature }), null],
    ] as const
    for (const [version, make, data] of makers) {
      install({ accounts: { [WALLET]: { code: code(version), data } } })
      for (const down of [[], [TONCENTER]]) {
        resetCalls()
        resetTonRpcCache()
        install({ accounts: { [WALLET]: { code: code(version), data } }, down })
        const result = await check(boc(external(make(SIGNATURE))))
        expect(result.coverage.simulation, version).toBe('ok')
        expect(sentTo(down.length > 0 ? TONAPI : TONCENTER), version).toBe(b64(external(make(zeros))))
        for (const call of calls) expect(JSON.stringify(call.body) + call.path, version).not.toContain(b64(external(make(SIGNATURE))))
      }
    }
  })

  it('are zeros in real messages of every version, and nothing else in them changes', () => {
    let seen = 0
    for (const { name, boc: text } of REAL_MESSAGES) {
      if (name === 'v5beta') continue
      const parsed = parseTonTx(request(text))
      if (name === 'walletTg') {
        expect(parsed.boc, name).toBeNull()
        continue
      }
      seen += 1
      const again = parseTonTx(request(parsed.boc!))
      expect(parsed.request!.signed, name).toBe(true)
      expect(again.request!.signed, name).toBe(false)
      expect(plain(parseRoot(parsed.boc!)), name).not.toContain(bytesToHex(parsed.request!.signature!))
      // What was signed, the code that comes with it and the receiver are the same.
      expect(bytesToHex(again.request!.signedHash), name).toBe(bytesToHex(parsed.request!.signedHash))
      expect([again.sender, again.deploy?.id, again.sends.length], name).toEqual([parsed.sender, parsed.deploy?.id, parsed.sends.length])
    }
    expect(seen).toBeGreaterThan(5)
  })

  it('are found in a body that is written into the message itself', async () => {
    const write = (signature: Uint8Array) => new Builder().uint(2, 2).uint(0, 2).address(WALLET).coins(0n).bit(0).bit(0).inline(v4([{ to: FRIEND }], { signature })).end()
    const result = await check(boc(write(SIGNATURE)))
    expect(result.coverage.simulation).toBe('ok')
    expect(sentTo(TONCENTER)).toBe(b64(write(zeros)))
  })

  it('inside another message are never sent on', async () => {
    const inner = (signature: Uint8Array) => v5([{ to: WALLET }], { prefix: 0x73696e74, signature })
    const unread = new Builder().inline(inner(SIGNATURE)).bit(1).end()
    const world = { accounts: { [WALLET]: { code: code('v5r1'), data: v5Data() } } }
    for (const [name, body] of [
      ['TON Connect', request(connect([msg(WALLET, ONE, inner(SIGNATURE))]))], ['for another wallet', request(connect([msg(eq(APP), ONE, inner(SIGNATURE))]))], ['external', boc(external(v5([{ to: WALLET, body: inner(SIGNATURE) }])))],
      ['relayed', boc(internal({ to: APP, from: WALLET, body: inner(SIGNATURE) }), { wallet: uq(WALLET) })], ['not readable', request(connect([msg(WALLET, ONE, unread)]))],
    ] as const) {
      resetCalls()
      install(world)
      const result = await check(body)
      expect(result, name).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'not_possible' } })
      expect(calls.some((call) => call.path.includes('emulate')), name).toBe(false)
    }
    // Without a signature there is nothing to keep back.
    install(world)
    expect((await check(request(connect([msg(WALLET, ONE, inner(zeros))])))).coverage.simulation).toBe('ok')
  })
})

describe('APIs', () => {
  const own = request(connect([msg(WALLET)]))
  const bases = () => [...new Set(calls.map((call) => call.url))]

  it('are used only after their first block is the one of mainnet', async () => {
    await check(own)
    expect(calls[0]).toMatchObject({ url: TONCENTER, path: '/api/v2/getMasterchainInfo' })
    await check(request(connect([msg(FRIEND)])))
    expect(calls.filter((call) => call.path.toLowerCase().includes('masterchain')).map((call) => call.url).sort()).toEqual([TONAPI, TONCENTER])
    resetTonRpcCache()
    install({ wrongChain: true })
    const result = await check(own)
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { accountState: 'wrong_chain', simulation: 'wrong_chain' } })
    expect(codes(result)).toContain('ton_rpc_wrong_chain')
  })

  it('fall back from TON_RPC_URL to TON Center to tonapi', async () => {
    const on = () => env(new Kv(), { TON_RPC_URL: `${CUSTOM}/` })
    expect((await check(own, on())).verdict).toBe('safe')
    expect(bases()).toEqual([CUSTOM])
    for (const flag of ['down', 'wrongChain'] as const) {
      resetCalls()
      resetTonRpcCache()
      install({ [flag]: [CUSTOM] })
      expect((await check(own, on())).verdict, flag).toBe('safe')
      expect(bases()).toEqual([CUSTOM, TONCENTER])
    }
    // tonapi has the wallet, the jetton methods and the simulation of a whole message, but no TON Connect simulation.
    resetTonRpcCache()
    install({ down: [TONCENTER], jettons: usdt() })
    const message = await check(boc(external(v4([{ to: jettonWallet(USDT), value: ONE / 20n, body: jettonBody(WALLET, 5n) }]))))
    expect(message).toMatchObject({ walletVersion: 'v4r2', coverage: { simulation: 'ok', accountState: 'ok', tokenReputation: 'not_needed' } })
    expect(await check(request(connect([msg(WALLET)])))).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'unavailable', accountState: 'ok' } })
  })

  it('that are all down leave a warning, and what the request says is still judged', async () => {
    install({ down: true })
    const result = await check(own)
    expect(result).toMatchObject({ verdict: 'warn', complete: false, simulation: { success: false, mode: 'call' }, coverage: { accountState: 'unavailable', simulation: 'unavailable' } })
    expect(codes(result)).toContain('provider_failed')
    for (const [cell, code] of [[v4Plugin(2, APP), 'ton_plugin_install'], [v4([{ to: FRIEND, mode: 130 }]), 'balance_drain']] as const) expect(codes(await check(boc(external(cell))), 'danger')).toEqual([code])
  })

  it('that lack one answer make the check incomplete', async () => {
    for (const failing of [['accountStates', '/v2/blockchain/accounts/'], ['emulate']]) {
      resetTonRpcCache()
      install({ failing })
      expect(await check(own), failing[0]).toMatchObject({ verdict: 'warn', complete: false })
    }
    install({ accounts: { [WALLET]: { data: comment('not a wallet') } } })
    expect(await check(own)).toMatchObject({ verdict: 'warn', complete: false })
    install({ accounts: { [WALLET]: null } })
    expect(await check(own)).toMatchObject({ verdict: 'warn', complete: false, coverage: { accountState: 'unavailable' } })
  })

  it('that limit calls are asked once more', async () => {
    install({ limited: { accountStates: 1 } })
    expect((await check(own)).verdict).toBe('safe')
    expect(calls.filter((call) => call.path.includes('accountStates'))).toHaveLength(2)
  })

  it('are not waited for once the check was stopped', async () => {
    const stop = new AbortController()
    let asked = 0
    globalThis.fetch = async () => {
      asked += 1
      stop.abort()
      return new Response('slow down', { status: 429 })
    }
    const pauses = vi.spyOn(globalThis, 'setTimeout')
    expect(await readAccounts(session(env(), stop.signal), [WALLET])).toEqual({ kind: 'unavailable' })
    expect(asked).toBe(1)
    expect(pauses.mock.calls.filter(([, ms]) => (ms ?? 0) >= 1_000)).toEqual([])
    pauses.mockRestore()
  })

  it('that hang do not hold back what is known', async () => {
    install({ accounts: { [STRANGER]: { scam: true } } })
    const mocked = globalThis.fetch
    globalThis.fetch = (target, init) => String(target).startsWith(TONAPI)
      ? mocked(target, init)
      : new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 50)
    const { runTonCheck } = await import('../src/ton/check')
    const result = await runTonCheck(env(), parseTonTx(request(connect([msg(STRANGER)]))), stop.signal)
    expect(codes(result, 'danger')).toEqual(['address_malicious'])
    expect(result.complete).toBe(false)
  })

  it('get their own key in a header only, and no redirect is followed', async () => {
    const on = env(new Kv(), { TON_RPC_URL: CUSTOM, TONCENTER_API_KEY: 'center-secret', TONAPI_KEY: 'api-secret' })
    install({ down: [CUSTOM] })
    const lines: string[] = []
    const log = console.log
    console.log = (line: string) => void lines.push(line)
    let answer: unknown
    try {
      answer = await check(request(connect([msg(FRIEND, ONE, comment('private note'))])), on)
    } finally {
      console.log = log
    }
    expect(bases().sort()).toEqual([CUSTOM, TONAPI, TONCENTER].sort())
    for (const call of calls) {
      expect(call.headers['X-API-Key'], call.url).toBe(call.url === TONCENTER ? 'center-secret' : undefined)
      expect(call.headers.authorization, call.url).toBe(call.url === TONAPI ? 'Bearer api-secret' : undefined)
      expect(call.init?.redirect).toBe('manual')
      expect(call.url + call.path + JSON.stringify(call.body)).not.toContain('secret')
    }
    expect(JSON.stringify(answer) + lines.join('\n')).not.toContain('secret')
    expect(lines.join('\n')).not.toMatch(/private note|[UE]Q[A-Za-z0-9_-]{46}|0:[0-9a-f]{64}/)
    expect(lines.join('\n')).toContain('"chain":"ton"')
  })

  it('are asked once a minute for the same request, and never kept when one was down', async () => {
    const kv = new Kv()
    const stored = () => [...kv.store.keys()].filter((key) => key.startsWith('check:ton:')).length
    install({ down: true })
    await check(own, env(kv))
    expect(stored()).toBe(0)
    install()
    await check(own, env(kv))
    expect(stored()).toBe(1)
    resetCalls()
    await check(own, env(kv))
    expect(calls).toHaveLength(0)
    await check({ ...own, recentAddresses: [uq(STRANGER)] }, env(kv))
    await check(request(connect([msg(WALLET, 2n * ONE)])), env(kv))
    expect(stored()).toBe(3)
  })
})

describe('USD prices', () => {
  it('are never asked for, and a drain keeps its verdict without them', async () => {
    install({ jettons: usdt() })
    const mocked = globalThis.fetch
    const asked: string[] = []
    globalThis.fetch = (target, init) => {
      asked.push(new URL(String(target)).hostname)
      return mocked(target, init)
    }
    for (const extra of [{}, { COINGECKO_API_KEY: 'demo' }, { COINGECKO_PRO_API_KEY: 'pro' }]) {
      for (const send of [msg(APP, 95n * ONE), jettonMsg(USDT, APP, 950_000_000n)]) {
        const result = await check(request(connect([send])), env(new Kv(), extra))
        expect(result.verdict).toBe('danger')
        expect(codes(result, 'danger')).toEqual(['balance_drain'])
        expect(codes(result)).not.toContain('value_mismatch')
        expect(result).not.toHaveProperty('valueUsd')
      }
    }
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.filter((host) => host.includes('coingecko'))).toEqual([])
  })
})

describe('EVM-only routes, telemetry and hosted MCP', () => {
  it('refuse TON with a plain 400', async () => {
    const get = (path: string) => new Request(`https://api.test${path}`)
    for (const target of [
      get(`/token/ton/${eq(USDT)}`), get(`/approvals/ton/${uq(WALLET)}`), get(`/reputation/ton/${uq(WALLET)}`), get(`/policy/ton/${uq(WALLET)}`), get(`/report/${uq(WALLET)}?chainId=ton`), get(`/status/${uq(WALLET)}?chain=TON`),
      post({ chainId: 'ton', owner: uq(WALLET), items: 'all' }, '/approvals/revoke'), post({ chain: 'ton' }, '/log-check'), post({ chainId: 'ton' }, '/policy/message'), post({ chain: 'ton', method: 'personal_sign', message: 'hi' }, '/check-signature'),
    ]) {
      const response = await handle(target, env())
      expect(response.status, target.url).toBe(400)
      expect(((await response.json()) as { error: string }).error, target.url).toContain('not supported on TON yet')
    }
  })

  it('count checks under ton, and older counters read as zero', async () => {
    const kv = new Kv()
    const work: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => void work.push(promise) }
    await handle(post(request(connect([msg(FRIEND)]))), env(kv), ctx)
    await handle(post(request({ messages: [msg(FRIEND)] })), env(kv), ctx)
    await Promise.all(work)
    expect(await readUsage(kv)).toMatchObject({ uniqueAgents: 1, chains: { ton: expect.any(Number), sui: 0 } })
    expect((await readUsage(kv))!.chains.ton).toBeGreaterThan(0)
    expect(JSON.stringify([...kv.store].filter(([key]) => key.startsWith('stats:')))).not.toContain(WALLET.slice(2))
    kv.store.set(counterKey(0), JSON.stringify({ total: 1, verdicts: { safe: 1, warn: 0, danger: 0 }, chains: { 56: 1, 97: 0, 8453: 0 } }))
    expect(normalizeChains({ 56: 1, 97: 0, 8453: 0 }).ton).toBe(0)
  })

  const rpc = async (method: string, params: unknown) => ((await (await handle(post({ jsonrpc: '2.0', id: 1, method, params }, '/mcp'), env())).json()) as { result: Json }).result

  it('answer custos_check with the declared fields only, for a JSON string and a BOC', async () => {
    for (const transaction of [JSON.stringify(connect([msg(FRIEND, 95n * ONE)])), b64(external(v4([{ to: FRIEND, mode: 130 }])))]) {
      const result = await rpc('tools/call', { name: 'custos_check', arguments: request(transaction, { wallet: uq(WALLET) }) })
      expect(Object.keys(result.structuredContent as Json).sort()).toEqual(['complete', 'explanation', 'providers', 'reasons', 'summary', 'verdict'])
      expect(result.structuredContent).toMatchObject({ verdict: 'danger', complete: false })
    }
    const tools = (await rpc('tools/list', {})).tools as { name: string; description: string; inputSchema: { properties: Record<string, Json> } }[]
    const tool = tools.find((item) => item.name === 'custos_check')!
    expect(tool.description).toContain('TON mainnet has its own shape')
    expect(tool.inputSchema.properties.chain!.enum).toContain('ton')
    const pattern = new RegExp(tool.inputSchema.properties.wallet!.pattern as string)
    for (const form of [uq(WALLET), eq(WALLET), WALLET]) expect(pattern.test(form), form).toBe(true)
    expect(pattern.test('0x1234')).toBe(false)
  })

  it('refuse TON on every other tool', async () => {
    for (const [name, args] of [
      ['custos_report', { address: uq(WALLET), chainId: 'ton' }], ['custos_list_approvals', { owner: uq(WALLET), chainId: 'ton' }], ['custos_get_reputation', { address: uq(WALLET), chainId: 'ton' }],
      ['custos_log_check', { chain: 'ton' }], ['custos_check_signature', { chain: 'ton' }],
    ] as const) {
      const result = await rpc('tools/call', { name, arguments: args })
      expect(result.isError, name).toBe(true)
      expect((result.content as { text: string }[])[0]?.text, name).toContain('not supported on TON yet')
    }
  })
})
