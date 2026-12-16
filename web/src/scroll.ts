/**
 * Scrolling to an in-page anchor (/#how). When the landing page's smooth scroller (Lenis) is running it
 * registers itself here, so anchor navigation goes through it instead of fighting it with native smooth scroll.
 */
type Scroller = (target: HTMLElement) => void

let scroller: Scroller | null = null

/** Returns an unregister function. */
export function setScroller(next: Scroller): () => void {
  scroller = next
  return () => {
    if (scroller === next) scroller = null
  }
}

export function scrollToTarget(target: HTMLElement, reduceMotion: boolean): void {
  if (scroller && !reduceMotion) scroller(target)
  else target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
}
