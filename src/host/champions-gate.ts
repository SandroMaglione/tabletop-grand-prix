/**
 * The launch gate for Tabletop Champions (`https://tabletop-champions.typeonce.games/`):
 * shown on arrival over the dimmed live scene with an 8-second countdown to the new public
 * demo, and replaced by a slim top-centre reminder pill if the player explicitly cancels to
 * stay on Tabletop Grand Prix for this browser session.
 *
 * No corner close button, no Escape or backdrop-click dismissal: staying requires clicking
 * the small cancel control at the bottom. While open, game input is paused (`modal()`) and
 * non-shortcut keys are kept from the board (`L`, `Esc`) and the car: the dialog holds focus and
 * stops them on itself.
 */
import { el, setHudColours } from "./panels-dom.ts"
import "./champions-gate.css"

const targetBase = "https://tabletop-champions.typeonce.games/"
const targetUrl = (content: "gate-cta" | "gate-auto" | "top-pill"): string =>
  `${targetBase}?utm_source=tabletop-grand-prix&utm_medium=referral&utm_campaign=demo-launch&utm_content=${content}`
const sessionKey = "tgp:champions-gate:dismissed"
const countdownMs = 8000

export interface ChampionsGate {
  /** Whether the arrival dialog is currently covering the race. */
  modal(): boolean
  /** Call once the loading screen starts leaving so the 8s countdown begins on a visible page. */
  ready(): void
  /** Once per drawn frame: fades the post-dismiss reminder pill while a lap is running. */
  update(running: boolean): void
}

const wasDismissed = (): boolean => {
  try {
    return window.sessionStorage.getItem(sessionKey) === "1"
  } catch {
    return false
  }
}

const rememberDismissed = (): void => {
  try {
    window.sessionStorage.setItem(sessionKey, "1")
  } catch {
    // Private or sandboxed storage: dismissal still lasts for the current page load.
  }
}

export const createChampionsGate = (): ChampionsGate => {
  let open = !wasDismissed()
  let started = false
  let remainingMs = countdownMs
  let lastTick = 0
  let rafId = 0

  // ── arrival dialog ─────────────────────────────────────────────────────
  const scrim = el("div", "tgp-gate")
  setHudColours(scrim)
  scrim.setAttribute("role", "dialog")
  scrim.setAttribute("aria-modal", "true")
  scrim.setAttribute("aria-label", "Tabletop Champions demo available")
  scrim.hidden = !open

  const card = el("div", "tgp-gate-card")

  const hero = el("div", "tgp-gate-hero")
  const img = el("img", "tgp-gate-hero-img")
  img.src = "./champions-demo.webp"
  img.alt = "Tabletop Champions race gameplay"
  img.decoding = "async"
  const heroScrim = el("div", "tgp-gate-hero-scrim")
  const logo = el("div", "tgp-gate-logo")
  logo.setAttribute("aria-label", "Tabletop Champions")
  logo.append(el("span", "tgp-gate-logo-top", "Tabletop"), el("span", "tgp-gate-logo-main", "Champions"))
  hero.append(img, heroScrim, logo)

  const body = el("div", "tgp-gate-body")
  const sub = el("p", "tgp-gate-sub", "Free demo out now")

  const cta = el("a", "tgp-gate-cta")
  cta.href = targetUrl("gate-cta")
  const ctaText = el("span", "", `PLAY NOW (${Math.ceil(countdownMs / 1000)}s)`)
  const ctaArrow = el("span", "tgp-gate-cta-arrow", "→")
  ctaArrow.setAttribute("aria-hidden", "true")
  const cdTrack = el("div", "tgp-gate-cd-track")
  const cdFill = el("div", "tgp-gate-cd-fill")
  cdTrack.appendChild(cdFill)
  cta.append(ctaText, ctaArrow, cdTrack)
  body.append(sub, cta)

  const footer = el("div", "tgp-gate-footer")
  const stay = el("button", "tgp-gate-stay", "Cancel & stay here")
  stay.type = "button"
  footer.appendChild(stay)

  card.append(hero, body, footer)
  scrim.appendChild(card)
  document.body.appendChild(scrim)

  // ── post-dismiss top-centre reminder pill ──────────────────────────────
  const pill = el("a", "tgp-gate-pill")
  setHudColours(pill)
  pill.href = targetUrl("top-pill")
  pill.title = "Play the Tabletop Champions demo"
  pill.tabIndex = -1
  pill.hidden = open
  const pillBrand = el("span", "tgp-gate-pill-brand")
  pillBrand.append("TABLETOP ", el("b", "", "CHAMPIONS"))
  pill.append(pillBrand, el("span", "tgp-gate-pill-cta", "PLAY DEMO ↗"))
  document.body.appendChild(pill)

  const stopTimer = (): void => {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
  }

  const go = (content: "gate-cta" | "gate-auto"): void => {
    stopTimer()
    window.location.assign(targetUrl(content))
  }

  const dismiss = (): void => {
    if (!open) return
    open = false
    stopTimer()
    rememberDismissed()
    scrim.hidden = true
    pill.hidden = false
    scrim.removeEventListener("keydown", onKeyDown)
    if (document.activeElement instanceof HTMLElement && scrim.contains(document.activeElement)) {
      document.activeElement.blur()
    }
  }

  const renderCountdown = (): void => {
    const secs = Math.max(1, Math.ceil(remainingMs / 1000))
    ctaText.textContent = `PLAY NOW (${secs}s)`
    cdFill.style.transform = `scaleX(${Math.max(0, Math.min(1, remainingMs / countdownMs))})`
  }

  const tick = (now: number): void => {
    if (!open) return
    const dt = lastTick === 0 ? 0 : Math.min(100, Math.max(0, now - lastTick))
    lastTick = now
    if (!document.hidden) {
      remainingMs -= dt
      if (remainingMs <= 0) {
        cdFill.style.transform = "scaleX(0)"
        go("gate-auto")
        return
      }
      renderCountdown()
    }
    rafId = requestAnimationFrame(tick)
  }

  const startCountdown = (): void => {
    if (!open || started) return
    started = true
    lastTick = 0
    renderCountdown()
    rafId = requestAnimationFrame(tick)
    cta.focus({ preventScroll: true })
  }

  // While open, keep Escape / L / driving keys from reaching the board or the car, while
  // letting Tab and browser shortcuts work normally. The dialog keeps focus while it is open
  // (it takes it at once, a click on it lands on it, and `ready` moves it to the CTA), so its
  // keys arrive at its own listener, which keeps them from the page's listeners on `window`.
  // The car's `Keyboard.actions` already leaves every key alone while an `aria-modal` is shown.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!open || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === "Tab") return
    if (event.key === "Enter" && !event.repeat && document.activeElement !== stay) {
      event.preventDefault()
      event.stopPropagation()
      go("gate-cta")
      return
    }
    if (event.key === "Enter" && document.activeElement === stay) return
    event.preventDefault()
    event.stopPropagation()
  }

  cta.addEventListener("click", () => stopTimer())
  stay.addEventListener("pointerdown", (event) => event.preventDefault())
  stay.addEventListener("click", () => dismiss())
  pill.addEventListener("pointerdown", (event) => event.preventDefault())
  scrim.tabIndex = -1
  scrim.addEventListener("keydown", onKeyDown)
  if (open) scrim.focus({ preventScroll: true })

  return {
    modal: () => open,
    ready() {
      startCountdown()
    },
    update(running) {
      if (!open) pill.classList.toggle("tgp-faded", running)
    }
  }
}
