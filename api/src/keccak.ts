// mcp/src/keccak.ts is the same for the npm package. mcp/test/logcheck.test.ts compares the two.
// Keccak-256 as Ethereum uses it (0x01 padding, not the 0x06 of SHA-3). No dependency, because the Worker
// has no keccak and a package for 60 lines is not worth the supply chain.

const MASK = (1n << 64n) - 1n
const RATE = 136

const rotl = (x: bigint, n: number): bigint => {
  const k = BigInt(n % 64)
  return ((x << k) | (x >> (64n - k))) & MASK
}

function permute(a: bigint[]): void {
  let r = 1
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => a[x]! ^ a[x + 5]! ^ a[x + 10]! ^ a[x + 15]! ^ a[x + 20]!)
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5]! ^ rotl(c[(x + 1) % 5]!, 1)
      for (let y = 0; y < 25; y += 5) a[x + y] = a[x + y]! ^ d
    }
    let x = 1
    let y = 0
    let current = a[1]!
    for (let t = 0; t < 24; t++) {
      ;[x, y] = [y, (2 * x + 3 * y) % 5]
      const next = a[x + 5 * y]!
      a[x + 5 * y] = rotl(current, ((t + 1) * (t + 2)) / 2)
      current = next
    }
    for (let row = 0; row < 25; row += 5) {
      const line = a.slice(row, row + 5)
      for (let i = 0; i < 5; i++) a[row + i] = line[i]! ^ (~line[(i + 1) % 5]! & MASK & line[(i + 2) % 5]!)
    }
    for (let j = 0; j < 7; j++) {
      r = ((r << 1) ^ ((r >> 7) * 0x71)) % 256
      if (r & 2) a[0] = a[0]! ^ (1n << BigInt((1 << j) - 1))
    }
  }
}

/** Keccak-256 of `input`, as a lowercase 0x-prefixed hex string. */
export function keccak256(input: Uint8Array): string {
  const padded = new Uint8Array(Math.ceil((input.length + 1) / RATE) * RATE)
  padded.set(input)
  padded[input.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80
  const state: bigint[] = new Array<bigint>(25).fill(0n)
  for (let offset = 0; offset < padded.length; offset += RATE) {
    for (let lane = 0; lane < RATE / 8; lane++) {
      let word = 0n
      for (let b = 7; b >= 0; b--) word = (word << 8n) | BigInt(padded[offset + lane * 8 + b]!)
      state[lane] = state[lane]! ^ word
    }
    permute(state)
  }
  let out = ''
  for (let lane = 0; lane < 4; lane++) {
    for (let b = 0; b < 8; b++) out += Number((state[lane]! >> BigInt(8 * b)) & 0xffn).toString(16).padStart(2, '0')
  }
  return '0x' + out
}

export function hexToBytes(hex: string): Uint8Array {
  const body = hex.startsWith('0x') ? hex.slice(2) : hex
  const out = new Uint8Array(body.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16)
  return out
}
