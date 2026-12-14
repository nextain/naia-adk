// Section scrolling for the docs view (dependency-free).
// After the doc body renders, an address hash (`#...`) or a `&section=N`
// param scrolls to the matching heading and flashes it briefly. Misses are
// silent no-ops: the reader stays at the top.

export const SECTION_FLASH_CLASS = "doc-section-flash"
export const SECTION_FLASH_MS = 2400

export interface SectionScrollRoot {
  querySelectorAll: (selector: string) => ArrayLike<Element> | Iterable<Element>
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .slice(0, 120)
}

function headingText(el: Element): string {
  return (el.textContent || "").trim()
}

function findHeading(
  root: SectionScrollRoot | null | undefined,
  target: { hash?: string | null; section?: string | null },
): Element | null {
  if (!root) return null
  const hash = (target.hash || "").replace(/^#/, "").trim()
  const section = (target.section || "").trim()
  if (!hash && !section) return null
  const elements = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6")) as HTMLElement[]
  if (elements.length === 0) return null

  if (hash) {
    const decoded = (() => {
      try {
        return decodeURIComponent(hash)
      } catch {
        return hash
      }
    })()
    const byId = elements.find((el) => el.id === hash || el.id === decoded)
    if (byId) return byId
    const bySlug = elements.find((el) => slugify(headingText(el)) === slugify(decoded))
    if (bySlug) return bySlug
  }

  if (section) {
    const normalized = section.replace(/-/g, ".")
    const byPrefix = elements.find((el) => {
      const text = headingText(el)
      return text.startsWith(`${section}.`) || text.startsWith(`${section} `) || text.startsWith(normalized)
    })
    if (byPrefix) return byPrefix
  }

  return null
}

export function findSectionElement(
  root: SectionScrollRoot | null | undefined,
  target: { hash?: string | null; section?: string | null },
): HTMLElement | null {
  return findHeading(root, target) as HTMLElement | null
}

// Scroll to the heading and flash it. Returns true when a target was found.
export function scrollToSection(
  root: SectionScrollRoot | null | undefined,
  target: { hash?: string | null; section?: string | null },
): boolean {
  const el = findHeading(root, target) as HTMLElement | null
  if (!el) return false
  if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "start" })
  el.classList.remove(SECTION_FLASH_CLASS)
  void el.offsetWidth
  el.classList.add(SECTION_FLASH_CLASS)
  for (const other of Array.from((root as SectionScrollRoot).querySelectorAll("[data-section-target]")) as HTMLElement[]) {
    if (other !== el) other.removeAttribute("data-section-target")
  }
  el.setAttribute("data-section-target", "1")
  setTimeout(() => {
    el.classList.remove(SECTION_FLASH_CLASS)
  }, SECTION_FLASH_MS)
  return true
}
