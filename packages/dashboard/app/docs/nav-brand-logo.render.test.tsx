import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Nav, resolveBrandLogoUrl } from "../components/Nav"

describe("Nav 멀티테넌트 브랜드 로고 렌더", () => {
  it("brandLogo 미전달 시 기존 workspaceDisplayName 텍스트를 렌더링한다", () => {
    const html = renderToStaticMarkup(
      <Nav initialTheme="dark" workspaceDisplayName="Sample Workspace" />,
    )
    assert.match(html, />Sample Workspace<\/a>/)
    assert.doesNotMatch(html, /<img\b/)
  })

  it("brandLogo가 null이거나 빈 객체면 기존 workspaceDisplayName 텍스트를 렌더링한다", () => {
    const htmlNull = renderToStaticMarkup(
      <Nav initialTheme="light" workspaceDisplayName="Sample Workspace" brandLogo={null} />,
    )
    assert.match(htmlNull, />Sample Workspace<\/a>/)
    assert.doesNotMatch(htmlNull, /<img\b/)

    const htmlEmpty = renderToStaticMarkup(
      <Nav initialTheme="light" workspaceDisplayName="Sample Workspace" brandLogo={{}} />,
    )
    assert.match(htmlEmpty, />Sample Workspace<\/a>/)
    assert.doesNotMatch(htmlEmpty, /<img\b/)
  })

  it("brandLogo 전달 시 현재 테마에 맞는 <img>(alt=workspaceDisplayName)를 렌더링한다", () => {
    const logo = {
      lightUrl: "/api/portal/brand-logo/light",
      darkUrl: "/api/portal/brand-logo/dark",
    }

    const lightHtml = renderToStaticMarkup(
      <Nav initialTheme="light" workspaceDisplayName="Sample Workspace" brandLogo={logo} />,
    )
    assert.match(lightHtml, /<img[^>]*src="\/api\/portal\/brand-logo\/light"/)
    assert.match(lightHtml, /<img[^>]*alt="Sample Workspace"/)
    assert.match(lightHtml, /<img[^>]*class="[^"]*h-6[^"]*w-auto[^"]*max-w-\[140px\][^"]*object-contain[^"]*"/)

    const darkHtml = renderToStaticMarkup(
      <Nav initialTheme="dark" workspaceDisplayName="Sample Workspace" brandLogo={logo} />,
    )
    assert.match(darkHtml, /<img[^>]*src="\/api\/portal\/brand-logo\/dark"/)
    assert.match(darkHtml, /<img[^>]*alt="Sample Workspace"/)
  })

  it("단일 variant만 존재할 때 반대 테마에서도 존재하는 로고 URL로 폴백한다", () => {
    const lightOnly = { lightUrl: "/api/portal/brand-logo/light" }
    const darkHtml = renderToStaticMarkup(
      <Nav initialTheme="dark" workspaceDisplayName="Sample Workspace" brandLogo={lightOnly} />,
    )
    assert.match(darkHtml, /<img[^>]*src="\/api\/portal\/brand-logo\/light"/)

    assert.equal(resolveBrandLogoUrl({ darkUrl: "/api/portal/brand-logo/dark" }, "light"), "/api/portal/brand-logo/dark")
    assert.equal(resolveBrandLogoUrl({ lightUrl: "  " }, "light"), null)
  })

  it("이미지 로드 실패(onError) 시 기존 workspaceDisplayName 텍스트로 폴백한다", () => {
    const holder = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown }
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const prevDispatcher = holder.H
    const slots: Array<{ value: unknown }> = []
    let idx = 0
    holder.H = {
      useState(initial: unknown) {
        const i = idx++
        if (!slots[i]) {
          slots[i] = { value: typeof initial === "function" ? (initial as () => unknown)() : initial }
        }
        const slot = slots[i]
        return [
          slot.value,
          (next: unknown) => {
            slot.value = typeof next === "function" ? (next as (p: unknown) => unknown)(slot.value) : next
          },
        ]
      },
      useContext() {
        return null
      },
      useEffect() {},
      useRef(initial: unknown) {
        const i = idx++
        if (!slots[i]) slots[i] = { value: initial }
        return slots[i]
      },
      useMemo(fn: () => unknown) {
        return fn()
      },
      useCallback(fn: unknown) {
        return fn
      },
    }

    function findElement(node: unknown, predicate: (el: React.ReactElement<any>) => boolean): React.ReactElement<any> | null {
      if (!node || typeof node !== "object") return null
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findElement(item, predicate)
          if (found) return found
        }
        return null
      }
      if (React.isValidElement<any>(node)) {
        if (predicate(node)) return node
        return findElement(node.props?.children, predicate)
      }
      return null
    }

    try {
      const logo = { lightUrl: "/api/portal/brand-logo/light", darkUrl: "/api/portal/brand-logo/dark" }
      idx = 0
      const firstTree = Nav({ initialTheme: "light", workspaceDisplayName: "Sample Workspace", brandLogo: logo })
      const imgEl = findElement(firstTree, (el) => el.type === "img")
      assert.ok(imgEl, "초기 렌더에는 <img> 요소가 있어야 한다")
      assert.equal(imgEl.props.src, "/api/portal/brand-logo/light")
      assert.equal(typeof imgEl.props.onError, "function")

      // Trigger image load failure
      imgEl.props.onError()

      idx = 0
      const fallbackTree = Nav({ initialTheme: "light", workspaceDisplayName: "Sample Workspace", brandLogo: logo })
      assert.equal(findElement(fallbackTree, (el) => el.type === "img"), null, "onError 후에는 <img>가 제거되어야 한다")
      const brandLink = findElement(fallbackTree, (el) => el.props?.href === "/messages")
      assert.ok(brandLink)
      assert.equal(brandLink.props.children, "Sample Workspace")
    } finally {
      holder.H = prevDispatcher
    }
  })
})
