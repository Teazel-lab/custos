/**
 * White line drawings for the black pages: a one-wheeled robot agent, the scams that Custos catches, and one drawing
 * per page. Original art, made for Custos. They are pictures only, so whatever they say is also in the text.
 */
import { el } from './dom'
import bait from './assets/doodles/bait.svg'
import book from './assets/doodles/book.svg'
import chart from './assets/doodles/chart.svg'
import coins from './assets/doodles/coins.svg'
import drainer from './assets/doodles/drainer.svg'
import honeypot from './assets/doodles/honeypot.svg'
import hook from './assets/doodles/hook.svg'
import lens from './assets/doodles/lens.svg'
import links from './assets/doodles/links.svg'
import lock from './assets/doodles/lock.svg'
import megaphone from './assets/doodles/megaphone.svg'
import monitor from './assets/doodles/monitor.svg'
import plane from './assets/doodles/plane.svg'
import plug from './assets/doodles/plug.svg'
import robotShield from './assets/doodles/robot-shield.svg'
import robotSign from './assets/doodles/robot-sign.svg'
import robotThink from './assets/doodles/robot-think.svg'
import rug from './assets/doodles/rug.svg'
import scissors from './assets/doodles/scissors.svg'
import scroll from './assets/doodles/scroll.svg'
import sign from './assets/doodles/sign.svg'
import sparks from './assets/doodles/sparks.svg'
import write from './assets/doodles/write.svg'
import zig from './assets/doodles/zig.svg'

/** [file, width, height] */
const DOODLES = {
  bait: [bait, 150, 200],
  book: [book, 250, 200],
  chart: [chart, 238, 212],
  coins: [coins, 240, 206],
  drainer: [drainer, 236, 214],
  honeypot: [honeypot, 240, 214],
  hook: [hook, 130, 310],
  lens: [lens, 222, 218],
  links: [links, 250, 142],
  lock: [lock, 226, 222],
  megaphone: [megaphone, 240, 200],
  monitor: [monitor, 240, 214],
  plane: [plane, 210, 150],
  plug: [plug, 252, 176],
  'robot-shield': [robotShield, 240, 240],
  'robot-sign': [robotSign, 232, 238],
  'robot-think': [robotThink, 212, 246],
  rug: [rug, 300, 236],
  scissors: [scissors, 246, 206],
  scroll: [scroll, 226, 220],
  sign: [sign, 210, 150],
  sparks: [sparks, 230, 170],
  write: [write, 190, 150],
  zig: [zig, 210, 120],
} as const satisfies Record<string, readonly [string, number, number]>

export type DoodleName = keyof typeof DOODLES

export function doodle(name: DoodleName, className = ''): HTMLImageElement {
  const [src, width, height] = DOODLES[name]
  return el('img', {
    class: `doodle ${className}`.trim(),
    attrs: { src, alt: '', width: String(width), height: String(height), decoding: 'async' },
  })
}

/** The drawing beside the title of a page. An unknown page gets the puzzled robot. */
const PAGE_DOODLES: Record<string, DoodleName> = {
  '/activate': 'robot-shield',
  '/billing': 'coins',
  '/connect': 'plug',
  '/dashboard': 'monitor',
  '/docs': 'book',
  '/policies': 'lock',
  '/privacy': 'scroll',
  '/report': 'megaphone',
  '/revoke': 'scissors',
  '/scanner': 'lens',
  '/stats': 'chart',
  '/terms': 'scroll',
}

export function pageDoodle(path: string): HTMLImageElement {
  const name = PAGE_DOODLES[path] ?? (path.startsWith('/wallet/') ? 'lens' : path.startsWith('/agent/') ? 'robot-shield' : 'robot-think')
  return doodle(name, 'page-doodle')
}
