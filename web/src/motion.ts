/**
 * Landing-page motion: Lenis smooth scrolling and a few subtle GSAP reveals. Loaded with a dynamic import from
 * renderLanding only, and only when the visitor has not asked for reduced motion, so no other route downloads it.
 * Reveals are triggered by an IntersectionObserver (it sees the real scroll position Lenis drives), which keeps
 * GSAP's ScrollTrigger plugin out of the bundle. The returned function undoes everything; it runs in the landing
 * page's render cleanup on route change.
 */
import { gsap } from 'gsap'
import Lenis from 'lenis'
import { setScroller } from './scroll'

const REVEAL = '.sheet > .grid-3 > *, .sheet > .panel, .split > .panel, #use-cases .section-head, .use-card'

export function startLandingMotion(root: HTMLElement): () => void {
  const lenis = new Lenis({
    autoRaf: false,
    lerp: 0.12,
    // Never hijack scrolling inside the terms dialog or an element that scrolls on its own (code blocks).
    prevent: (node) => node.closest('.terms-overlay, pre') !== null,
  })
  const raf = (time: number) => lenis.raf(time * 1000)
  gsap.ticker.add(raf)

  // The terms modal locks page scroll with body.terms-open. Pause Lenis while it is open.
  const syncLock = () => (document.body.classList.contains('terms-open') ? lenis.stop() : lenis.start())
  const lockWatch = new MutationObserver(syncLock)
  lockWatch.observe(document.body, { attributes: true, attributeFilter: ['class'] })
  syncLock()

  const unregister = setScroller((target) => lenis.scrollTo(target, { duration: 1 }))

  const ctx = gsap.context(() => {})
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      observer.unobserve(entry.target)
      ctx.add(() => gsap.to(entry.target, { opacity: 1, y: 0, duration: 0.7, ease: 'power2.out', clearProps: 'opacity,transform' }))
    }
  }, { rootMargin: '0px 0px -8% 0px' })
  ctx.add(() => {
    for (const node of root.querySelectorAll<HTMLElement>(REVEAL)) {
      // Only what is still below the fold: content already on screen is never hidden and faded back in.
      if (node.getBoundingClientRect().top < window.innerHeight) continue
      // .reveal lets the print stylesheet force it visible (styles.css) if the page is printed before it scrolls in.
      node.classList.add('reveal')
      gsap.set(node, { opacity: 0, y: 24 })
      observer.observe(node)
    }
  })

  return () => {
    unregister()
    lockWatch.disconnect()
    observer.disconnect()
    ctx.revert()
    for (const node of root.querySelectorAll('.reveal')) node.classList.remove('reveal')
    gsap.ticker.remove(raf)
    lenis.destroy()
  }
}
