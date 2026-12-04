import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DocEditor, type DocEditorProps } from "./DocEditor"
import { DocsView, type Source } from "./DocsView"
import { type RichDocEditorProps } from "./RichDocEditor"
import { I18nProvider } from "../i18n/provider.tsx"
import { tFor } from "../i18n/index.ts"
import type { Locale } from "../i18n/types.ts"
import { sectionsForTab } from "./tabs"
import {
  clearDocDraft,
  DOC_DRAFT_PREFIX,
  docDraftKey,
  loadDocDraft,
  saveDocDraft,
} from "./doc-draft"

const BASE_HASH = "a".repeat(64)
const NEXT_HASH = "b".repeat(64)
const ORIGINAL = "# 원본 제목\n\n원본 본문입니다.\n"

type Element = React.ReactElement<Record<string, any>>

function elements(node: React.ReactNode): Element[] {
  if (!React.isValidElement<Record<string, any>>(node)) return []
  const element = node as Element
  return [element, ...React.Children.toArray(element.props.children).flatMap(elements)]
}

function findByTestId(tree: React.ReactNode, testId: string): Element | undefined {
  return elements(tree).find((el) => el.props["data-testid"] === testId)
}

function button(tree: React.ReactNode, name: string): Element {
  const found = elements(tree).find((el) => el.type === "button" && el.props.children === name)
  assert.ok(found, `${name} 버튼이 있어야 한다`)
  return found
}

function FakeRichEditor({ content }: RichDocEditorProps) {
  return <div data-testid="fake-rich-editor">{content}</div>
}

function richProps(tree: React.ReactNode): RichDocEditorProps {
  const found = elements(tree).find((el) => el.type === FakeRichEditor)
  assert.ok(found, "서식 편집기가 있어야 한다")
  return found.props as unknown as RichDocEditorProps
}

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
    removeItem(key: string) {
      map.delete(key)
    },
  }
}

function createMockWindow() {
  const listeners = new Map<string, Set<EventListener>>()
  const win = {
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn)
    },
    confirm() {
      return true
    },
    listeners,
  }
  return win
}

interface EffectEntry {
  deps?: readonly unknown[]
  cleanup?: () => void
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function mountEditor(overrides: Partial<DocEditorProps> = {}, locale: Locale = "ko") {
  const storage = overrides.storage === undefined ? createMemoryStorage() : overrides.storage
  const props: DocEditorProps = {
    source: "adk",
    path: "guides/autosave.md",
    initialContent: ORIGINAL,
    initialBaseHash: BASE_HASH,
    richEditorComponent: FakeRichEditor,
    storage,
    draftDebounceMs: 20,
    ...overrides,
  }
  const stateValues: unknown[] = []
  const effectEntries: EffectEntry[] = []
  const pendingEffects: { index: number; create: () => void | (() => void); deps?: readonly unknown[] }[] = []
  const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const i18nValue = { locale, setLocale: () => {}, t: tFor(locale) }

  return {
    props,
    storage,
    render() {
      let cursor = 0
      let effectCursor = 0
      pendingEffects.length = 0
      const previous = internals.H
      internals.H = {
        useState(initial: unknown) {
          const index = cursor++
          if (!(index in stateValues)) {
            stateValues[index] = typeof initial === "function" ? (initial as () => unknown)() : initial
          }
          return [
            stateValues[index],
            (next: unknown) => {
              stateValues[index] = typeof next === "function" ? (next as (prev: unknown) => unknown)(stateValues[index]) : next
            },
          ]
        },
        useRef(initial: unknown) {
          const index = cursor++
          if (!(index in stateValues)) stateValues[index] = { current: initial }
          return stateValues[index]
        },
        useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
          const index = effectCursor++
          const prev = effectEntries[index]
          if (!prev || depsChanged(prev.deps, deps)) {
            pendingEffects.push({ index, create, deps })
          }
        },
        useContext() {
          return i18nValue
        },
      }
      let tree: React.ReactNode
      try {
        tree = DocEditor(props)
      } finally {
        internals.H = previous
      }
      for (const eff of pendingEffects) {
        effectEntries[eff.index]?.cleanup?.()
        const cleanup = eff.create()
        effectEntries[eff.index] = {
          deps: eff.deps,
          cleanup: typeof cleanup === "function" ? cleanup : undefined,
        }
      }
      return tree
    },
    unmount() {
      for (const entry of effectEntries) {
        entry?.cleanup?.()
      }
      effectEntries.length = 0
    },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("docDraftKey는 ax-doc-draft:v1:${source}:${path} 형식을 사용한다", () => {
  assert.equal(DOC_DRAFT_PREFIX, "ax-doc-draft:v1:")
  assert.equal(docDraftKey("adk", "guides/a.md"), "ax-doc-draft:v1:adk:guides/a.md")
})

test("편집 내용이 원본과 달라지면 디바운스 후 localStorage에 자동 임시저장되고, 저장 성공 시 키가 제거된다", async (context) => {
  const prevWin = (globalThis as any).window
  const mockWin = createMockWindow()
  ;(globalThis as any).window = mockWin
  try {
    context.mock.method(globalThis, "fetch", async () => Response.json({ sha256: NEXT_HASH }))
    const store = createMemoryStorage()
    const editor = mountEditor({ storage: store, draftDebounceMs: 25 })
    const key = docDraftKey("adk", "guides/autosave.md")

    let tree = editor.render()
    // 초기 미수정 상태에서는 저장되지 않음
    await sleep(40)
    assert.equal(store.getItem(key), null)

    // 내용 수정 -> 디바운스 전에는 아직 저장 안 됨
    const edited = "# 수정된 제목\n\n임시저장 본문\n"
    richProps(tree).onChange(edited)
    tree = editor.render()
    assert.equal(store.getItem(key), null)

    // 디바운스 경과 후 JSON { content, savedAt, baseHash }로 저장됨
    await sleep(45)
    const raw = store.getItem(key)
    assert.ok(raw, "디바운스 후 임시저장 키가 생성되어야 한다")
    const parsed = JSON.parse(raw)
    assert.equal(parsed.content, edited)
    assert.equal(parsed.baseHash, BASE_HASH)
    assert.equal(typeof parsed.savedAt, "string")
    assert.ok(parsed.savedAt.length > 0)

    // PUT 저장 성공 시 해당 키 제거
    await button(tree, "저장").props.onClick()
    editor.render()
    assert.equal(store.getItem(key), null, "저장 성공 후 임시저장 키가 제거되어야 한다")

    editor.unmount()
  } finally {
    ;(globalThis as any).window = prevWin
  }
})

test("409 Conflict 또는 네트워크 오류로 저장 실패 시 임시저장본이 유지되고 재진입 시 복구 배너에서 복구/버리기가 동작한다", async (context) => {
  const prevWin = (globalThis as any).window
  ;(globalThis as any).window = createMockWindow()
  try {
    const store = createMemoryStorage()
    const key = docDraftKey("adk", "guides/autosave.md")
    const edited = "# 충돌 전 작성한 글\n\n꼭 살려야 함\n"

    // 1) 409 Conflict 실패 시 (디바운스 전 즉시 저장 눌러도) 임시저장본 유지
    context.mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ error: "changed" }), { status: 409, headers: { "Content-Type": "application/json" } }),
    )
    const first = mountEditor({ storage: store, draftDebounceMs: 500 })
    let tree = first.render()
    richProps(tree).onChange(edited)
    tree = first.render()
    await button(tree, "저장").props.onClick()
    first.render()
    const savedAfter409 = loadDocDraft("adk", "guides/autosave.md", store)
    assert.ok(savedAfter409, "409 충돌 후 임시저장본이 유지되어야 한다")
    assert.equal(savedAfter409.content, edited)
    first.unmount()

    // 2) 새로고침/재진입(ko) -> 복구 배너 표시 & [복구] 클릭 시 본문 복구
    const reopenedKo = mountEditor({ storage: store }, "ko")
    tree = reopenedKo.render()
    const bannerKo = findByTestId(tree, "doc-draft-banner")
    assert.ok(bannerKo, "재진입 시 임시저장 복구 배너가 표시되어야 한다")
    const htmlKo = renderToStaticMarkup(tree)
    assert.match(htmlKo, /저장되지 않은 임시본이 있습니다/)
    assert.ok(findByTestId(tree, "doc-draft-restore"))
    assert.ok(findByTestId(tree, "doc-draft-discard"))

    findByTestId(tree, "doc-draft-restore")!.props.onClick()
    tree = reopenedKo.render()
    assert.equal(richProps(tree).content, edited, "복구 클릭 시 임시저장 본문이 편집기에 복원되어야 한다")
    assert.equal(findByTestId(tree, "doc-draft-banner"), undefined, "복구 후 배너가 닫혀야 한다")
    reopenedKo.unmount()

    // 3) 영문(en) 재진입 -> 영문 배너 & [버리기] 클릭 시 키 제거
    const reopenedEn = mountEditor({ storage: store }, "en")
    tree = reopenedEn.render()
    const htmlEn = renderToStaticMarkup(tree)
    assert.match(htmlEn, /Unsaved draft available/)
    assert.equal(findByTestId(tree, "doc-draft-restore")!.props.children, "Restore")
    assert.equal(findByTestId(tree, "doc-draft-discard")!.props.children, "Discard")

    findByTestId(tree, "doc-draft-discard")!.props.onClick()
    tree = reopenedEn.render()
    assert.equal(store.getItem(key), null, "버리기 클릭 시 임시저장 키가 제거되어야 한다")
    assert.equal(findByTestId(tree, "doc-draft-banner"), undefined, "버리기 후 배너가 닫혀야 한다")
    reopenedEn.unmount()

    // 4) 네트워크 오류 시에도 임시저장본 유지
    context.mock.reset()
    context.mock.method(globalThis, "fetch", async () => {
      throw new TypeError("Failed to fetch")
    })
    const netEditor = mountEditor({ storage: store, draftDebounceMs: 500 })
    tree = netEditor.render()
    const netEdited = "# 네트워크 끊김 전 수정본\n"
    richProps(tree).onChange(netEdited)
    tree = netEditor.render()
    await button(tree, "저장").props.onClick()
    netEditor.render()
    assert.equal(loadDocDraft("adk", "guides/autosave.md", store)?.content, netEdited)
    netEditor.unmount()
  } finally {
    ;(globalThis as any).window = prevWin
  }
})

test("임시저장 본문이 현재 서버 본문과 같으면 복구 배너를 표시하지 않는다", () => {
  const prevWin = (globalThis as any).window
  ;(globalThis as any).window = createMockWindow()
  try {
    const store = createMemoryStorage()
    saveDocDraft("adk", "guides/autosave.md", { content: ORIGINAL, baseHash: BASE_HASH }, store)
    const editor = mountEditor({ storage: store })
    const tree = editor.render()
    assert.equal(findByTestId(tree, "doc-draft-banner"), undefined)
    editor.unmount()
  } finally {
    ;(globalThis as any).window = prevWin
  }
})

test("DocsView 읽기 모드에서도 복구 가능한 임시저장본이 있으면 한/영 배너를 표시한다", () => {
  const store = createMemoryStorage()
  const draftContent = "# 읽기 모드에서 발견된 임시본\n"
  saveDocDraft("adk", "guides/autosave.md", { content: draftContent, baseHash: BASE_HASH }, store)

  const sources: Source[] = [
    {
      id: "adk",
      title: "ADK",
      tree: [{ name: "autosave.md", path: "guides/autosave.md", type: "file", kind: "doc" }],
    },
  ]
  const tabSections = sectionsForTab(sources, "common")

  const htmlKo = renderToStaticMarkup(
    <I18nProvider initialLocale="ko">
      <DocsView
        activeTab="common"
        sources={sources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="guides/autosave.md"
        viewMode="doc"
        docContent={ORIGINAL}
        docBaseHash={BASE_HASH}
        isEditing={false}
        storage={store}
        onStartEdit={() => {}}
        onRestoreDraft={() => {}}
      />
    </I18nProvider>,
  )
  assert.match(htmlKo, /저장되지 않은 임시본이 있습니다/)
  assert.match(htmlKo, /doc-draft-restore/)
  assert.match(htmlKo, /doc-draft-discard/)

  const htmlEn = renderToStaticMarkup(
    <I18nProvider initialLocale="en">
      <DocsView
        activeTab="common"
        sources={sources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="guides/autosave.md"
        viewMode="doc"
        docContent={ORIGINAL}
        docBaseHash={BASE_HASH}
        isEditing={false}
        storage={store}
        onStartEdit={() => {}}
        onRestoreDraft={() => {}}
      />
    </I18nProvider>,
  )
  assert.match(htmlEn, /Unsaved draft available/)
  assert.match(htmlEn, /Restore/)
  assert.match(htmlEn, /Discard/)
})

test("DocsView 읽기 모드에서 storage prop을 생략해도 window.localStorage 폴백으로 한/영 복구 배너를 표시한다", () => {
  const prevWin = (globalThis as any).window
  const store = createMemoryStorage()
  ;(globalThis as any).window = { ...createMockWindow(), localStorage: store }
  try {
    const draftContent = "# 프로덕션 page.tsx 배선(storage 미전달) 임시본\n"
    saveDocDraft("adk", "guides/autosave.md", { content: draftContent, baseHash: BASE_HASH })

    const sources: Source[] = [
      {
        id: "adk",
        title: "ADK",
        tree: [{ name: "autosave.md", path: "guides/autosave.md", type: "file", kind: "doc" }],
      },
    ]
    const tabSections = sectionsForTab(sources, "common")

    // storage prop 생략 (실제 page.tsx <DocsView> 호출과 동일)
    const htmlKo = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocsView
          activeTab="common"
          sources={sources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="guides/autosave.md"
          viewMode="doc"
          docContent={ORIGINAL}
          docBaseHash={BASE_HASH}
          isEditing={false}
          onStartEdit={() => {}}
          onRestoreDraft={() => {}}
        />
      </I18nProvider>,
    )
    assert.match(htmlKo, /저장되지 않은 임시본이 있습니다/)
    assert.match(htmlKo, /doc-draft-restore/)
    assert.match(htmlKo, /doc-draft-discard/)

    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <DocsView
          activeTab="common"
          sources={sources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="guides/autosave.md"
          viewMode="doc"
          docContent={ORIGINAL}
          docBaseHash={BASE_HASH}
          isEditing={false}
          onStartEdit={() => {}}
          onRestoreDraft={() => {}}
        />
      </I18nProvider>,
    )
    assert.match(htmlEn, /Unsaved draft available/)
    assert.match(htmlEn, /Restore/)
    assert.match(htmlEn, /Discard/)

    // storage={null} 명시 전달 시에는 window.localStorage로 폴백하지 않음
    const htmlNull = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocsView
          activeTab="common"
          sources={sources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="guides/autosave.md"
          viewMode="doc"
          docContent={ORIGINAL}
          docBaseHash={BASE_HASH}
          isEditing={false}
          storage={null}
          onStartEdit={() => {}}
          onRestoreDraft={() => {}}
        />
      </I18nProvider>,
    )
    assert.doesNotMatch(htmlNull, /doc-draft-banner/)
  } finally {
    ;(globalThis as any).window = prevWin
  }
})

test("localStorage가 SecurityError 또는 QuotaExceededError를 던져도 앱이 깨지지 않고 조용히 폴백한다", async () => {
  const prevWin = (globalThis as any).window
  ;(globalThis as any).window = createMockWindow()
  try {
    const securityStorage = {
      getItem() {
        const err = new Error("Access denied")
        err.name = "SecurityError"
        throw err
      },
      setItem() {
        const err = new Error("Quota exceeded")
        err.name = "QuotaExceededError"
        throw err
      },
      removeItem() {
        const err = new Error("Access denied")
        err.name = "SecurityError"
        throw err
      },
    }

    assert.equal(loadDocDraft("adk", "guides/autosave.md", securityStorage), null)
    assert.equal(saveDocDraft("adk", "guides/autosave.md", { content: "x", baseHash: BASE_HASH }, securityStorage), false)
    assert.doesNotThrow(() => clearDocDraft("adk", "guides/autosave.md", securityStorage))

    const editor = mountEditor({ storage: securityStorage, draftDebounceMs: 10 })
    let tree = editor.render()
    richProps(tree).onChange("# 예외 폴백 테스트\n")
    tree = editor.render()
    await sleep(30)
    assert.ok(renderToStaticMarkup(tree).includes("예외 폴백 테스트"))
    editor.unmount()
  } finally {
    ;(globalThis as any).window = prevWin
  }
})

test("beforeunload는 dirty 또는 저장 실패 상태에서 등록되고, 저장 성공 후 해제된다", async (context) => {
  const prevWin = (globalThis as any).window
  const mockWin = createMockWindow()
  ;(globalThis as any).window = mockWin
  try {
    let shouldFail = true
    context.mock.method(globalThis, "fetch", async () => {
      if (shouldFail) {
        return new Response(JSON.stringify({ error: "changed" }), { status: 409, headers: { "Content-Type": "application/json" } })
      }
      return Response.json({ sha256: NEXT_HASH })
    })

    const store = createMemoryStorage()
    const editor = mountEditor({ storage: store, draftDebounceMs: 20 })
    let tree = editor.render()

    // 1) 초기 미수정 상태: beforeunload 미등록
    assert.equal(mockWin.listeners.get("beforeunload")?.size ?? 0, 0)

    // 2) 내용 수정(dirty): beforeunload 등록 및 preventDefault 호출 확인
    richProps(tree).onChange("# 변경됨\n")
    tree = editor.render()
    const activeAfterEdit = mockWin.listeners.get("beforeunload")
    assert.equal(activeAfterEdit?.size, 1, "dirty 상태에서 beforeunload가 등록되어야 한다")
    let prevented = false
    const fakeEvent = {
      preventDefault() {
        prevented = true
      },
      returnValue: "",
    } as unknown as BeforeUnloadEvent
    const handler = Array.from(activeAfterEdit!)[0]
    handler(fakeEvent)
    assert.equal(prevented, true)
    assert.ok(String(fakeEvent.returnValue).length > 0)

    // 3) 409 저장 실패: beforeunload 계속 등록 유지
    await button(tree, "저장").props.onClick()
    tree = editor.render()
    assert.equal(mockWin.listeners.get("beforeunload")?.size, 1, "저장 실패 상태에서 beforeunload가 유지되어야 한다")

    // 4) 저장 성공: beforeunload 해제
    shouldFail = false
    await button(tree, "저장").props.onClick()
    tree = editor.render()
    assert.equal(mockWin.listeners.get("beforeunload")?.size ?? 0, 0, "저장 성공 후 beforeunload가 해제되어야 한다")

    editor.unmount()
  } finally {
    ;(globalThis as any).window = prevWin
  }
})
