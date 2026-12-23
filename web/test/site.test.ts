import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import { ANALYTICS_PLACEHOLDER, cfAnalyticsSnippet, DEFAULT_CF_ANALYTICS_TOKEN } from '../src/analytics'
import { applyAddressPaste, buildCheckRequest, EXAMPLE_SENDER, parseCheckResponse, parseReportResponse, parseTokenResponse, reportUrl, tokenUrl, severityClass } from '../src/api'
import { validateReportTarget } from '../src/chain'
import { API_BASE, CHAIN_IDS, CHAINS, chainHex, contractsReady, isChainId } from '../src/config'
import { CHECK_CURL, CHECK_FETCH, HOOK_SETTINGS, MCP_CURSOR, MCP_REMOTE_URL, VERDICT_RULES } from '../src/snippets'
import { shouldAddChain, transactionCall } from '../src/wallet'

describe('addresses', () => {
  it('fills mainnet hub and registry and keeps testnet in its own roles', () => {
    expect(CHAINS[56].hub).toBe(getAddress('0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945'))
    expect(CHAINS[56].registry).toBe(getAddress('0x062D0452187094C1B2dd546B6a793A50eBDBfd06'))
    expect(CHAINS[56].agentId).toBe(getAddress('0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F'))
    expect(CHAINS[56].agentIdHasHandle).toBe(true)
    expect(contractsReady(56)).toBe(true)

    expect(CHAINS[97].agentId).toBe(getAddress('0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945'))
    expect(CHAINS[97].hub).toBe(getAddress('0x062D0452187094C1B2dd546B6a793A50eBDBfd06'))
    expect(CHAINS[97].registry).toBe(getAddress('0x14df99CEa96C8f0980cA0aF46CB5d30de782353A'))
    expect(CHAINS[97].agentIdHasHandle).toBe(false)
    expect(contractsReady(97)).toBe(true)

    expect(CHAINS[8453].hub).toBeNull()
    expect(CHAINS[8453].registry).toBeNull()
    expect(CHAINS[8453].agentId).toBeNull()
    expect(CHAINS[8453].native.symbol).toBe('ETH')
    expect(contractsReady(8453)).toBe(false)
  })
})

describe('check request', () => {
  it('posts only the five API fields', () => {
    const body = buildCheckRequest({
      chainId: 97,
      from: EXAMPLE_SENDER,
      to: CHAINS[97].hub ?? EXAMPLE_SENDER,
      data: '0x',
      value: '0',
    })
    expect(Object.keys(body)).toEqual(['chainId', 'from', 'to', 'data', 'value'])
    expect(body.chainId).toBe(97)
    expect(buildCheckRequest({ chainId: 8453, from: EXAMPLE_SENDER, to: EXAMPLE_SENDER, data: '0x', value: '0' }).chainId).toBe(8453)
  })

  it('fills a pasted token into to and shows the example sender', () => {
    const next = applyAddressPaste(
      { chainId: 56, from: '', to: '', data: '', value: '' },
      '0x062d0452187094c1b2dd546b6a793a50ebdbfd06',
    )
    expect(next).toEqual({
      chainId: 56,
      from: EXAMPLE_SENDER,
      to: getAddress('0x062D0452187094C1B2dd546B6a793A50eBDBfd06'),
      data: '0x',
      value: '0',
    })
  })

  it('builds the registry lookup URL', () => {
    const registry = CHAINS[97].registry
    expect(registry).toBeTruthy()
    expect(reportUrl(registry ?? '', 97)).toBe(
      `https://api.custosprotocol.com/report/${registry?.toLowerCase()}?chainId=97`,
    )
  })

  it('rejects the zero address', () => {
    expect(() => buildCheckRequest({
      chainId: 97,
      from: '0x0000000000000000000000000000000000000000',
      to: EXAMPLE_SENDER,
      data: '0x',
      value: '0',
    })).toThrow(/zero address/)
  })
})

describe('response shape', () => {
  it('rejects a check body that is missing the simulation', () => {
    expect(() => parseCheckResponse({ verdict: 'safe', score: 100, reasons: [], explanation: 'x' })).toThrow(/expected shape/)
  })

  it('keeps a well formed check and ignores a bad reason', () => {
    const parsed = parseCheckResponse({
      verdict: 'warn',
      score: 85,
      complete: false,
      explanation: 'Verdict: warn.',
      checkedAt: '2026-11-25T00:00:00.000Z',
      reasons: [{ code: 'provider_failed', severity: 'info', message: 'GoPlus did not answer.' }, { code: 1 }],
      simulation: { mode: 'simulate', success: true, revertReason: null },
    })
    expect(parsed.complete).toBe(false)
    expect(parsed.reasons).toHaveLength(1)
    expect(parsed.simulation.mode).toBe('simulate')
  })

  it('rejects a registry body without reason counts', () => {
    expect(() => parseReportResponse({ address: EXAMPLE_SENDER, chainId: 97, configured: true, reportCount: '0' })).toThrow(/expected shape/)
  })

  it('allowlists severity class names', () => {
    expect(severityClass('warn')).toBe('warn')
    expect(severityClass('danger')).toBe('danger')
    expect(severityClass('"><img>')).toBe('neutral')
  })
})

describe('site copy and chain marks', () => {
  it('does not attribute the site to a hackathon', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..')
    const files = walk(join(root, 'src')).concat(join(root, 'index.html'))
    const hits = files.flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return text.toLowerCase().includes('hackathon') ? [file] : []
    })
    expect(hits).toEqual([])
  })

  it('points use cases and docs at the live check API', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..')
    const pages = readFileSync(join(root, 'src', 'pages.ts'), 'utf8')
    const main = readFileSync(join(root, 'src', 'main.ts'), 'utf8')
    expect(pages).toContain("text: 'Use cases'")
    expect(pages).toContain('renderDocs')
    expect(main).toContain("'/docs'")
    expect(CHECK_CURL).toContain(`${API_BASE}/check`)
    expect(CHECK_FETCH).toContain(`${API_BASE}/check`)
    expect(CHECK_CURL).toContain('"chainId":97')
    expect(MCP_CURSOR).toContain('npx')
    expect(MCP_CURSOR).toContain('["-y", "custosprotocol-mcp"]')
    expect(MCP_REMOTE_URL).toBe(`${API_BASE}/mcp`)
    expect(pages).toContain('Add to ChatGPT / Claude')
    expect(pages).toContain('developer mode')
    expect(pages).toContain('Add custom connector')
    expect(pages).toContain('Advanced settings')
    expect(pages).toContain('Admin settings')
    expect(pages).toContain('one custom connector')
    expect(VERDICT_RULES.map((rule) => rule.id)).toEqual(['block', 'warn', 'allow'])
    expect(VERDICT_RULES[0].text).toContain('Do not sign, even when complete is false.')
    expect(pages).toContain('Danger means do not sign, even when complete is false.')
    expect(pages).not.toContain('hackathon')
  })

  it('blocks danger before an incomplete check is treated as warn', () => {
    const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skill', 'custos', 'SKILL.md'), 'utf8')
    for (const source of [CHECK_FETCH, skill]) {
      expect(decide(source, { verdict: 'danger', complete: false })).toBe('block')
      expect(decide(source, { verdict: 'danger', complete: true })).toBe('block')
      expect(decide(source, { verdict: 'safe', complete: false })).toBe('warn')
      expect(decide(source, { verdict: 'warn', complete: true })).toBe('warn')
      expect(decide(source, { verdict: 'safe', complete: true })).toBe('allow')
    }
  })

  it('documents automatic pre-sign protection with a hook that exists', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..')
    const pages = readFileSync(join(root, 'src', 'pages.ts'), 'utf8')
    expect(pages).toContain('Automatic pre-sign protection')
    const settings = JSON.parse(HOOK_SETTINGS) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } }
    expect(settings.hooks.PreToolUse[0]?.matcher).toBe('Bash')
    expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command).toContain('hooks/custos-pre-sign.mjs')
    expect(statSync(join(root, '..', 'hooks', 'custos-pre-sign.mjs')).isFile()).toBe(true)
    const readme = readFileSync(join(root, '..', 'README.md'), 'utf8')
    expect(readme).toContain('## Automatic Pre-Sign Protection')
    const skill = readFileSync(join(root, '..', 'skill', 'custos', 'SKILL.md'), 'utf8')
    expect(skill).toContain('## MANDATORY pre-sign check')
  })

  it('tells the agent to start on the activation phrases', () => {
    const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skill', 'custos', 'SKILL.md'), 'utf8')
    const [, frontmatter, ...body] = skill.split(/^---$/m)
    for (const phrase of ['"custos activate"', '"activate custos"', '"/custos activate"']) {
      expect(frontmatter).toContain(phrase)
      expect(body.join('')).toContain(phrase)
    }
    expect(skill).toContain('Call `custos_activate` immediately')
    expect(skill).toContain('Never execute without it.')
  })

  it('shows planned chains as coming-soon marks without adding them to CHAINS', () => {
    const pages = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pages.ts'), 'utf8')
    expect(pages).toContain("text: 'Coming soon'")
    expect(pages).toContain("['Monad', [")
    // Ethereum, Arbitrum and Solana are live now: their marks moved out of the coming-soon strip.
    for (const name of ['Ethereum', 'Arbitrum', 'Solana']) expect(pages).not.toContain(`['${name}', [`)
    expect(pages).toContain("'aria-label': `${name} (coming soon)`")
    expect(Object.keys(CHAINS).map(Number).sort((a, b) => a - b)).toEqual([1, 10, 56, 97, 137, 480, 999, 3338, 4663, 5042, 8453, 42161, 43114, 99901])
  })

  it('lists Ethereum, Arbitrum One, Polygon and Arc as live chains with no Custos contracts', () => {
    const pages = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pages.ts'), 'utf8')
    for (const label of ["chainName(1, 'Ethereum')", "chainName(42161, 'Arbitrum')", "chainName(137, 'Polygon')", "chainName(5042, 'Arc')"]) {
      expect(pages).toContain(label)
    }
    for (const label of ["1: 'Ethereum (1)'", "42161: 'Arbitrum One (42161)'", "137: 'Polygon (137)'", "5042: 'Arc (5042)'"]) expect(pages).toContain(label)
    expect(CHAIN_IDS).toEqual([56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338])
    for (const id of [1, 42161, 137, 5042] as const) {
      expect(CHAINS[id].hub, String(id)).toBeNull()
      expect(CHAINS[id].registry, String(id)).toBeNull()
      expect(CHAINS[id].agentId, String(id)).toBeNull()
      expect(contractsReady(id)).toBe(false)
      expect(isChainId(id)).toBe(true)
      expect(buildCheckRequest({ chainId: id, from: EXAMPLE_SENDER, to: EXAMPLE_SENDER, data: '0x', value: '0' }).chainId).toBe(id)
    }
    expect(CHAINS[1].native.symbol).toBe('ETH')
    expect(CHAINS[42161].native.symbol).toBe('ETH')
    expect(CHAINS[137].native.symbol).toBe('POL')
    expect(CHAINS[5042].native.symbol).toBe('USDC')
    expect(CHAINS[5042].rpc).toBe('https://rpc.mainnet.arc.io')
    expect([1, 42161, 137, 5042].map((id) => chainHex(id as 1))).toEqual(['0x1', '0xa4b1', '0x89', '0x13b2'])
    expect(chainHex(56)).toBe('0x38')
    expect(chainHex(97)).toBe('0x61')
    expect(chainHex(8453)).toBe('0x2105')
    expect(isChainId(5042002)).toBe(false)
  })

  it('lists Elysium (99901) as a live chain with HYPE, no Custos contracts and the official logo', () => {
    const pages = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pages.ts'), 'utf8')
    expect(pages).toContain("chainName(99901, 'Elysium')")
    expect(pages).toContain("99901: 'Elysium (99901)'")
    expect(pages).toMatch(/\[97, 56, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338\] as const/)
    expect(pages).toMatch(/^\s*99901: \[elysiumMark, 400, 400, 'chain-logo-round'\]/m)
    expect(CHAINS[99901].name).toBe('Elysium')
    expect(CHAINS[99901].native.symbol).toBe('HYPE')
    expect(CHAINS[99901].rpc).toBe('https://rpc.elysium.kinetiq.xyz')
    expect(CHAINS[99901].explorer).toBe('https://elysium.kinetiq.xyz/explorer')
    expect(CHAINS[99901].hub).toBeNull()
    expect(CHAINS[99901].registry).toBeNull()
    expect(CHAINS[99901].agentId).toBeNull()
    expect(contractsReady(99901)).toBe(false)
    expect(isChainId(99901)).toBe(true)
    expect(chainHex(99901)).toBe('0x1863d')
    expect(buildCheckRequest({ chainId: 99901, from: EXAMPLE_SENDER, to: EXAMPLE_SENDER, data: '0x', value: '0' }).chainId).toBe(99901)
    for (const id of [99801, 1339]) expect(isChainId(id)).toBe(false)
  })

  it('lists HyperEVM, Avalanche, Optimism and World Chain as live chains with no Custos contracts', () => {
    const pages = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pages.ts'), 'utf8')
    for (const label of ["chainName(999, 'HyperEVM')", "chainName(43114, 'Avalanche')", "chainName(10, 'Optimism')", "chainName(480, 'World Chain')", "999: 'HyperEVM (999)'", "43114: 'Avalanche (43114)'", "10: 'Optimism (10)'", "480: 'World Chain (480)'"]) {
      expect(pages).toContain(label)
    }
    const expected = {
      999: ['HyperEVM', 'HYPE', 'https://rpc.hyperliquid.xyz/evm', 'https://hyperevmscan.io', '0x3e7'],
      43114: ['Avalanche', 'AVAX', 'https://api.avax.network/ext/bc/C/rpc', 'https://snowtrace.io', '0xa86a'],
      10: ['Optimism', 'ETH', 'https://mainnet.optimism.io', 'https://explorer.optimism.io', '0xa'],
      480: ['World Chain', 'ETH', 'https://worldchain-mainnet.g.alchemy.com/public', 'https://worldscan.org', '0x1e0'],
    } as const
    for (const [id, [name, symbol, rpc, explorer, hex]] of Object.entries(expected)) {
      const chainId = Number(id) as 999 | 43114 | 10 | 480
      expect(isChainId(chainId)).toBe(true)
      expect(CHAINS[chainId].name).toBe(name)
      expect(CHAINS[chainId].native.symbol).toBe(symbol)
      expect(CHAINS[chainId].rpc).toBe(rpc)
      expect(CHAINS[chainId].explorer).toBe(explorer)
      expect(CHAINS[chainId].hub).toBeNull()
      expect(CHAINS[chainId].registry).toBeNull()
      expect(CHAINS[chainId].agentId).toBeNull()
      expect(contractsReady(chainId)).toBe(false)
      expect(chainHex(chainId)).toBe(hex)
      expect(buildCheckRequest({ chainId, from: EXAMPLE_SENDER, to: EXAMPLE_SENDER, data: '0x', value: '0' }).chainId).toBe(chainId)
    }
    expect(isChainId(43113)).toBe(false)
  })

  it('lists peaq (3338) with PEAQ, no Custos contracts, Subscan and the official logo', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
    const pages = readFileSync(join(dir, 'pages.ts'), 'utf8')
    expect(pages).toContain("chainName(3338, 'peaq')")
    expect(pages).toContain("3338: 'peaq (3338)'")
    expect(pages).toContain("import peaqMark from './assets/peaq.png'")
    expect(pages).toMatch(/^\s*3338: \[peaqMark, 256, 256\],/m)
    const png = readFileSync(join(dir, 'assets', 'peaq.png'))
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    expect(png.readUInt32BE(16)).toBe(256)
    expect(png.readUInt32BE(20)).toBe(256)
    expect(isChainId(3338)).toBe(true)
    expect(isChainId(9990)).toBe(false)
    expect(CHAINS[3338].name).toBe('peaq')
    expect(CHAINS[3338].native.symbol).toBe('PEAQ')
    expect(CHAINS[3338].rpc).toBe('https://peaq-rpc.publicnode.com')
    expect(CHAINS[3338].explorer).toBe('https://peaq.subscan.io')
    expect(CHAINS[3338].hub).toBeNull()
    expect(CHAINS[3338].registry).toBeNull()
    expect(CHAINS[3338].agentId).toBeNull()
    expect(contractsReady(3338)).toBe(false)
    expect(chainHex(3338)).toBe('0xd0a')
    expect(buildCheckRequest({ chainId: 3338, from: EXAMPLE_SENDER, to: EXAMPLE_SENDER, data: '0x', value: '0' }).chainId).toBe(3338)
  })

  it('wires the official HyperEVM, Avalanche, Optimism and World Chain logos', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
    const pages = readFileSync(join(dir, 'pages.ts'), 'utf8')
    const css = readFileSync(join(dir, 'styles.css'), 'utf8')
    expect(pages).toContain('const CHAIN_LOGOS: Record<ChainId,')
    expect(pages).toMatch(/^\s*999: \[hyperevmMark, 200, 200\]/m)
    expect(pages).toMatch(/^\s*43114: \[avalancheMark, 32, 32\]/m)
    expect(pages).toMatch(/^\s*10: \[optimismMark, 817, 817\]/m)
    expect(pages).toMatch(/^\s*480: \[worldchainMark, 1024, 1024, 'chain-logo-light'\]/m)
    expect(css).toMatch(/\.chain-logo-light \{[^}]*border-radius: 50%;[^}]*background: #fff;/)
  })

  it('lists Robinhood Chain (4663) by its full name, with ETH, no Custos contracts and the official logo', () => {
    const pages = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'pages.ts'), 'utf8')
    expect(pages).toContain("chainName(4663, 'Robinhood Chain')")
    expect(pages).toContain("4663: 'Robinhood Chain (4663)'")
    expect(pages).toContain("import robinhoodMark from './assets/robinhood.jpg'")
    expect(pages).toMatch(/^\s*4663: \[robinhoodMark, 1000, 1000\],/m)
    // Robinhood's brand guidelines rule out the short form.
    expect(pages).not.toMatch(/(?<!Robin)Hood Chain/i)
    expect(CHAINS[4663].name).toBe('Robinhood Chain')
    expect(CHAINS[4663].short).toBe('Robinhood Chain')
    expect(CHAINS[4663].native.symbol).toBe('ETH')
    expect(CHAINS[4663].rpc).toBe('https://rpc.mainnet.chain.robinhood.com')
    expect(CHAINS[4663].explorer).toBe('https://robinhoodchain.blockscout.com')
    expect(CHAINS[4663].hub).toBeNull()
    expect(CHAINS[4663].registry).toBeNull()
    expect(CHAINS[4663].agentId).toBeNull()
    expect(contractsReady(4663)).toBe(false)
    expect(isChainId(4663)).toBe(true)
    expect(isChainId(46630)).toBe(false)
    expect(chainHex(4663)).toBe('0x1237')
    expect(buildCheckRequest({ chainId: 4663, from: EXAMPLE_SENDER, to: EXAMPLE_SENDER, data: '0x', value: '0' }).chainId).toBe(4663)
    const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'assets')
    expect(createHash('sha256').update(readFileSync(join(assets, 'robinhood.jpg'))).digest('hex')).toBe('d480c7cbcfa79f017a6bff8d6482cd1e85c98e5fe70dc5491588e3153274a4c5')
  })

  it('uses the official logo files for every live chain', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const pages = readFileSync(join(here, '..', 'src', 'pages.ts'), 'utf8')
    for (const file of ['bnb-chain.svg', 'base-square.svg', 'ethereum.svg', 'arbitrum.svg', 'polygon.svg', 'arc.png', 'elysium.jpg', 'robinhood.jpg']) {
      expect(pages).toContain(`from './assets/${file}'`)
    }
    expect(pages).not.toContain('LIVE_MARKS')
    const assets = join(here, '..', 'src', 'assets')
    expect(readFileSync(join(assets, 'ethereum.svg'), 'utf8')).toContain('#8a92b2')
    expect(readFileSync(join(assets, 'arbitrum.svg'), 'utf8')).toContain('#12AAFF')
    expect(readFileSync(join(assets, 'polygon.svg'), 'utf8')).toContain('#670de5')
    expect(readFileSync(join(assets, 'arc.png')).subarray(1, 4).toString()).toBe('PNG')
    expect(createHash('sha256').update(readFileSync(join(assets, 'elysium.jpg'))).digest('hex')).toBe('9f8613c92098650e7a4641c672b4916b0a34b893caac10c65b403ec2af40fc20')
    const css = readFileSync(join(here, '..', 'src', 'styles.css'), 'utf8')
    expect(css).toMatch(/\.chain-logo-round \{[^}]*border-radius: 50%;[^}]*object-fit: cover;/)
  })

  it('keeps the official BNB yellow and Base blue marks unchanged', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'assets')
    const bnb = readFileSync(join(root, 'bnb-chain.svg'), 'utf8')
    const base = readFileSync(join(root, 'base-square.svg'), 'utf8')
    expect(bnb).toContain('fill="#F0B90B"')
    expect(base).toContain('fill: blue')
    expect(base).not.toContain('#ff4d5e')
    expect(bnb).not.toContain('#ff4d5e')
  })
})

function decide(source: string, result: { verdict: string; complete: boolean }): string {
  const match = /const action = ([\s\S]*?);/.exec(source)
  if (!match?.[1]) throw new Error('snippet has no action')
  return new Function('result', `return (${match[1]});`)(result) as string
}

function walk(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else if (/\.(ts|css|html|svg)$/.test(name)) files.push(path)
  }
  return files
}

describe('favicons and social image', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')

  it('serves the Custos mark from the site itself', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8')
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />')
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="any" />')
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />')
    expect(html).toContain('<link rel="manifest" href="/site.webmanifest" />')
    expect(html).toContain('<meta name="theme-color" content="#12030a" />')
    expect(html).toContain('property="og:title"')
    expect(html).toContain('property="og:description"')
    expect(html).toContain('content="https://custosprotocol.com/og.png"')
    expect(html).toContain('name="twitter:image" content="https://custosprotocol.com/og.png"')

    const svg = readFileSync(join(root, 'public', 'favicon.svg'), 'utf8')
    expect(svg).toContain('#ff4d5e')
    expect(svg).toContain('#ff9a5a')
    expect(svg).toContain('#1a060c')
    expect(svg).toContain('#fff6f4')

    const manifest = JSON.parse(readFileSync(join(root, 'public', 'site.webmanifest'), 'utf8')) as {
      name: string
      theme_color: string
    }
    expect(manifest.name).toBe('Custos')
    expect(manifest.theme_color).toBe('#12030a')
    expect(pngSize(join(root, 'public', 'apple-touch-icon.png'))).toEqual([180, 180])
    expect(pngSize(join(root, 'public', 'icon-192.png'))).toEqual([192, 192])
    expect(pngSize(join(root, 'public', 'icon-512.png'))).toEqual([512, 512])
    expect(pngSize(join(root, 'public', 'og.png'))).toEqual([1200, 630])

    const ico = readFileSync(join(root, 'public', 'favicon.ico'))
    expect(ico.readUInt16LE(2)).toBe(1)
    expect(ico.readUInt16LE(4)).toBe(3)
    expect([ico[6], ico[22], ico[38]]).toEqual([16, 32, 48])

    const csp = readFileSync(join(root, 'public', '_headers'), 'utf8')
    expect(csp).toContain("img-src 'self'")
    expect(csp).not.toMatch(/manifest-src[^;]*https?:/)
  })
})

describe('web analytics', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')

  it('injects the Cloudflare Web Analytics beacon once, at the end of the body, from the build-time token', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8')
    const snippet = `<!-- Cloudflare Web Analytics --><script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "d98c0bf69e20493abab792f75fd18a93"}'></script><!-- End Cloudflare Web Analytics -->`
    expect(html.split(ANALYTICS_PLACEHOLDER)).toHaveLength(2)
    expect(html).toMatch(/<!-- cf-web-analytics -->\s*<\/body>/)
    expect(cfAnalyticsSnippet(undefined)).toBe(snippet)
    expect(DEFAULT_CF_ANALYTICS_TOKEN).toBe('d98c0bf69e20493abab792f75fd18a93')
    expect(cfAnalyticsSnippet('abcdef0123456789abcdef0123456789')).toContain('"token": "abcdef0123456789abcdef0123456789"')
    expect(cfAnalyticsSnippet('')).toBe('')
    expect(() => cfAnalyticsSnippet(`x'"><script>`)).toThrow(/letters and digits/)
  })

  it('lets the beacon load and report under the content security policy', () => {
    const headers = readFileSync(join(root, 'public', '_headers'), 'utf8')
    const policy = /Content-Security-Policy:(.*)/.exec(headers)?.[1] ?? ''
    const sources = (name: string) =>
      policy.split(';').map((part) => part.trim().split(/\s+/)).find(([directive]) => directive === name)?.slice(1) ?? []
    expect(sources('script-src')).toContain('https://static.cloudflareinsights.com')
    expect(sources('connect-src')).toContain('https://cloudflareinsights.com')
  })
})

function pngSize(path: string): [number, number] {
  const data = readFileSync(path)
  expect(data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  return [data.readUInt32BE(16), data.readUInt32BE(20)]
}

describe('wallet guards', () => {
  it('rejects the zero address before a report is built', () => {
    expect(() => validateReportTarget('0x0000000000000000000000000000000000000000')).toThrow(/zero address/)
    expect(validateReportTarget(EXAMPLE_SENDER)).toBe(getAddress(EXAMPLE_SENDER))
  })

  it('puts the chain id on the transaction the wallet confirms', () => {
    const call = transactionCall(getAddress(EXAMPLE_SENDER), getAddress(EXAMPLE_SENDER), '0x', 97)
    expect(call.chainId).toBe('0x61')
    expect(call.value).toBe('0x0')
    expect(transactionCall(getAddress(EXAMPLE_SENDER), getAddress(EXAMPLE_SENDER), '0x', 56).chainId).toBe('0x38')
    expect(transactionCall(getAddress(EXAMPLE_SENDER), getAddress(EXAMPLE_SENDER), '0x', 8453).chainId).toBe('0x2105')
  })

  it('treats a nested 4902 as an unknown chain', () => {
    expect(shouldAddChain({ code: 4902 })).toBe(true)
    expect(shouldAddChain({ code: -32603, data: { originalError: { code: 4902 } } })).toBe(true)
    expect(shouldAddChain({ code: 4001 })).toBe(false)
  })
})

describe('token scan client', () => {
  const report = {
    chainId: 56, address: '0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe', score: 100, verdict: 'danger',
    reasons: [{ code: 'TOKEN_HONEYPOT', severity: 'danger', message: 'x' }, { bad: true }],
    signals: { honeypot: true }, sources: { goplus: 'ok', rpc: 'ok', registry: 'ok' }, updatedAt: '2026-01-01T00:00:00Z',
  }

  it('builds the token URL with a lowercase address and rejects a bad one', () => {
    expect(tokenUrl(getAddress('0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe'), 56)).toBe(
      'https://api.custosprotocol.com/token/56/0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe',
    )
    expect(() => tokenUrl('nope', 56)).toThrow(/20-byte/)
  })

  it('parses a report, dropping malformed reasons, and rejects a wrong shape', () => {
    expect(parseTokenResponse(report).reasons).toHaveLength(1)
    expect(() => parseTokenResponse({ ...report, verdict: 'maybe' })).toThrow(/expected shape/)
    expect(() => parseTokenResponse(null)).toThrow(/expected shape/)
  })
})
