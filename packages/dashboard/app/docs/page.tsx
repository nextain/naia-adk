"use client"

import React, { Suspense, useEffect, useRef, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { orderSources } from "./markdown"
import {
  computeActiveTab,
  docHref,
  firstCurrentDoc,
  resolveActiveUnitId,
  searchApiUrl,
  sectionsForTab,
  sectionsForUnitTab,
  shouldAutoOpenFirstDoc,
  type DocTab,
  type PortalUnit,
} from "./tabs"
import {
  canEditDoc,
  determineDocViewMode,
  inferKindFromPath,
  type DocNoteItem,
  type FavoriteItem,
  type FileKind,
  type FolderGridEntry,
} from "./kinds"
import { addFavorite, removeFavorite } from "./Favorites"
import { DocsView, type SearchHit, type Source } from "./DocsView"
import { canNavigateWithDiscardConfirm, loadDocsViewState } from "./docs-handlers"
import {
  DOC_POLL_INTERVAL_MS,
  checkDocVersion,
  clampRestoredScrollY,
  fetchDocFresh,
  isVersionStale,
  resolveReloadGuard,
  shouldSkipPollTick,
} from "./doc-reload"
import { useDocumentPublish } from "./use-publish-document"
import { formatMessage } from "../i18n/index.ts"
import { useLocale, useT } from "../i18n/provider.tsx"
import type { LedgerCardItem } from "../work/work-ledger-view"

interface PortalResponse {
  sources: Source[]
  board: { port: number } | null
  units?: PortalUnit[]
}

function DocsViewer() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const locale = useLocale()
  const t = useT()

  const sourceParam = searchParams.get("source")
  const pathParam = searchParams.get("path")
  const tabParam = searchParams.get("tab")
  const queryParam = searchParams.get("q") ?? ""
  const searching = queryParam.trim().length > 0
  const includeArchived = searchParams.get("archived") === "1"

  const [portalStatus, setPortalStatus] = useState<"loading" | "ok" | "error">("loading")
  const [portal, setPortal] = useState<PortalResponse | null>(null)
  const sources = orderSources(portal?.sources || [])
  const activeTab: DocTab = computeActiveTab(tabParam, sourceParam, pathParam, sources)

  // 보기 모드 및 출처 탭 결정
  const currentSourceObj = sources.find((s) => s.id === sourceParam)
  const currentSourceTab = currentSourceObj?.tab

  const initialKind = pathParam ? inferKindFromPath(pathParam) : undefined
  const initialViewMode = determineDocViewMode({ path: pathParam, kind: initialKind })
  const [viewMode, setViewMode] = useState<"grid" | "doc" | "file">(initialViewMode)

  // 문서 데이터
  const [docContent, setDocContent] = useState<string | null>(null)
  const [docBaseHash, setDocBaseHash] = useState<string>("")
  const [docLoading, setDocLoading] = useState(false)
  const [docError, setDocError] = useState<string | null>(null)
  const [isEditing, setIsEditing] = useState(false)
  const [editContent, setEditContent] = useState<string | null>(null)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [starError, setStarError] = useState<string | null>(null)
  const [groupFavoriteError, setGroupFavoriteError] = useState<string | null>(null)
  const pendingUploadsRef = useRef(0)
  const [pendingUploads, setPendingUploads] = useState(0)

  // 더러운 편집 상태 판정
  const isDirty = isEditing && editContent !== null && editContent !== docContent

  // 단일 이동 함수 (확인 취소 시 고친 글 유지, 확인 승인 또는 미수정 시 이동)
  const handleNavigate = (targetHref: string): boolean => {
    return canNavigateWithDiscardConfirm({
      isDirty: isDirty || (isEditing && pendingUploadsRef.current > 0),
      targetHref,
      locale,
      confirmFn: (msg) => (typeof window !== "undefined" ? window.confirm(msg) : true),
      navigateFn: (url) => {
        setIsEditing(false)
        setEditContent(null)
        pendingUploadsRef.current = 0
        setPendingUploads(0)
        setSaveMessage(null)
        setStarError(null)
        router.push(url)
      },
    })
  }

  const isEditingRef = useRef(isEditing)
  isEditingRef.current = isEditing
  const handleNavigateRef = useRef(handleNavigate)
  handleNavigateRef.current = handleNavigate
  const lastAddressRef = useRef<string | null>(null)

  // 문서 새로고침·판 감시 상태 (doc-reload)
  const [docReloading, setDocReloading] = useState(false)
  const [hasNewVersion, setHasNewVersion] = useState(false)
  const [reloadError, setReloadError] = useState<string | null>(null)
  const [pollSuspended, setPollSuspended] = useState(false)
  const [reloadCommitTick, setReloadCommitTick] = useState(0)
  const [pollResetTick, setPollResetTick] = useState(0)
  const [isNoteComposing, setIsNoteComposing] = useState(false)
  const docRequestSeqRef = useRef(0)
  const docRequestAbortRef = useRef<AbortController | null>(null)
  const activeAddressRef = useRef("")
  const docReloadingRef = useRef(false)
  docReloadingRef.current = docReloading
  const isNoteComposingRef = useRef(false)
  isNoteComposingRef.current = isNoteComposing
  const docBaseHashRef = useRef(docBaseHash)
  docBaseHashRef.current = docBaseHash
  const isPublishReviewOpen = Boolean(searchParams.get("publishReview"))
  const isPublishReviewOpenRef = useRef(isPublishReviewOpen)
  isPublishReviewOpenRef.current = isPublishReviewOpen

  // 폴더 격자 데이터
  const [folderData, setFolderData] = useState<{
    entries: FolderGridEntry[]
    total: number
    truncated: boolean
  } | null>(null)

  // 파일 데이터
  const [fileData, setFileData] = useState<{
    kind?: FileKind
    size?: number
    textContent?: string | null
    textTruncated?: boolean
  } | null>(null)

  // 메모 데이터
  const [notes, setNotes] = useState<DocNoteItem[]>([])
  const [allOpenNotes, setAllOpenNotes] = useState<DocNoteItem[]>([])
  const [noteCounts, setNoteCounts] = useState<Record<string, number>>({})
  const [selectedQuote, setSelectedQuote] = useState<string | null>(null)

  // 즐겨찾기 데이터
  const [favorites, setFavorites] = useState<FavoriteItem[]>([])

  // 연결된 업무 장부 카드
  const [linkedCards, setLinkedCards] = useState<LedgerCardItem[]>([])

  // 권한 제한 여부 (SP-06 403)
  const [forbidden, setForbidden] = useState(false)

  // 검색 상태
  const [queryInput, setQueryInput] = useState(queryParam)
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [archivedHidden, setArchivedHidden] = useState(0)
  const [searchError, setSearchError] = useState<string | null>(null)

  // 모바일 사이드바
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false)

  const lastApplied = useRef(queryParam)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 1. 포털 정보 불러오기
  const refreshPortal = () => {
    setPortalStatus("loading")
    fetch("/api/portal")
      .then((res) => {
        if (!res.ok) throw new Error(t("docs.portalFailed"))
        return res.json()
      })
      .then((data: PortalResponse) => {
        setPortal(data)
        setPortalStatus("ok")
      })
      .catch(() => {
        setPortal(null)
        setPortalStatus("error")
      })
  }

  useEffect(() => {
    refreshPortal()
  }, [])

  // 2. 전체 메모 및 카운트 불러오기
  const refreshNotes = () => {
    // 트리 카운트
    fetch("/api/portal/notes/counts")
      .then((res) => (res.ok ? res.json() : {}))
      .then((counts) => setNoteCounts(counts))
      .catch(() => {})

    // 전체 열린 메모 (배너용)
    fetch("/api/portal/notes?status=open")
      .then((res) => (res.ok ? res.json() : { notes: [] }))
      .then((data) => setAllOpenNotes(data.notes || []))
      .catch(() => {})

    // 현재 문서 메모
    if (sourceParam && pathParam && viewMode === "doc") {
      fetch(`/api/portal/notes?source=${encodeURIComponent(sourceParam)}&path=${encodeURIComponent(pathParam)}`)
        .then((res) => (res.ok ? res.json() : { notes: [] }))
        .then((data) => setNotes(data.notes || []))
        .catch(() => {})
    } else {
      setNotes([])
    }
  }

  useEffect(() => {
    refreshNotes()
  }, [sourceParam, pathParam, viewMode])

  // 3. 즐겨찾기 목록 불러오기
  const refreshFavorites = () => {
    fetch("/api/portal/favorites")
      .then((res) => {
        if (res.status === 403) {
          setForbidden(true)
          return { items: [] }
        }
        return res.ok ? res.json() : { items: [] }
      })
      .then((data) => setFavorites(data.items || []))
      .catch(() => {})
  }

  useEffect(() => {
    refreshFavorites()
  }, [])

  // 현재 문서를 결과로 걸고 있는 업무 장부 카드 조회 (문서↔카드 연결)
  useEffect(() => {
    if (!sourceParam || !pathParam || viewMode === "grid") {
      setLinkedCards([])
      return
    }
    const controller = new AbortController()
    fetch(`/api/portal/ledger?source=${encodeURIComponent(sourceParam)}&path=${encodeURIComponent(pathParam)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { configured?: boolean; items?: LedgerCardItem[] } | null) => {
        if (controller.signal.aborted) return
        setLinkedCards(data?.configured && Array.isArray(data.items) ? data.items : [])
      })
      .catch((err) => {
        if (err?.name !== "AbortError") setLinkedCards([])
      })
    return () => controller.abort()
  }, [sourceParam, pathParam, viewMode])

  // 4. 주소에 따른 보기 상태 및 데이터 통합 로딩 (loadDocsViewState, 1·2번 보강)
  useEffect(() => {
    const currentAddress = (sourceParam ?? "") + "\u0000" + (pathParam ?? "")
    activeAddressRef.current = currentAddress
    const addressChanged = lastAddressRef.current !== currentAddress
    lastAddressRef.current = currentAddress

    if (addressChanged) {
      setIsEditing(false)
      setEditContent(null)
      pendingUploadsRef.current = 0
      setPendingUploads(0)
      setSaveMessage(null)
      setHasNewVersion(false)
      setReloadError(null)
      setDocReloading(false)
      docReloadingRef.current = false
      setPollSuspended(false)
      setIsNoteComposing(false)
      isNoteComposingRef.current = false
    }
    setStarError(null)
    setGroupFavoriteError(null)

    if (portalStatus === "loading") {
      setDocLoading(true)
      return
    }

    if (!sourceParam) {
      setViewMode("grid")
      setFolderData(null)
      setDocContent(null)
      setDocBaseHash("")
      setDocError(null)
      setFileData(null)
      setDocLoading(false)
      return
    }

    setDocLoading(true)

    // 수동 새로고침과 같은 조정자를 나눈다: 뒤늦은 응답이 새 주소를 덮지 않는다
    const seq = ++docRequestSeqRef.current
    docRequestAbortRef.current?.abort()
    const controller = new AbortController()
    docRequestAbortRef.current = controller

    loadDocsViewState({
      tab: activeTab,
      source: sourceParam,
      path: pathParam,
      sources,
      locale,
      signal: controller.signal,
    })
      .then((state) => {
        if (controller.signal.aborted || seq !== docRequestSeqRef.current || currentAddress !== activeAddressRef.current) return
        setViewMode(state.viewMode)
        setFolderData(state.folderData)
        const skipDocContent = (isEditing || isEditingRef.current) && !addressChanged
        if (!skipDocContent) {
          setDocContent(state.docContent)
          setDocBaseHash(state.docBaseHash)
        }
        setDocError(state.docError)
        setFileData(state.fileData)
        if (state.forbidden) setForbidden(true)
        setDocLoading(false)
      })
      .catch((err) => {
        if (controller.signal.aborted || seq !== docRequestSeqRef.current || currentAddress !== activeAddressRef.current) return
        if (err?.name === "AbortError") return
        setDocError(err?.message || t("docs.dataFailed"))
        setDocLoading(false)
      })

    return () => {
      controller.abort()
    }
  }, [sourceParam, pathParam, portal, activeTab, portalStatus, locale, t])

  // 문서 수동 새로고침: 본문만 바꾸고 스크롤을 유지한다 (doc-reload)
  const handleReloadDoc = async () => {
    if (!sourceParam || !pathParam) return
    const guard = resolveReloadGuard({
      isEditing: isEditingRef.current,
      isPublishReviewOpen: isPublishReviewOpenRef.current,
      isNoteComposing: isNoteComposingRef.current,
    })
    if (guard === "block-editing" || guard === "block-publish-review") return
    if (guard === "confirm-note") {
      if (typeof window !== "undefined" && !window.confirm(t("docs.reloadWhileNoteConfirm"))) return
    }
    const targetKey = activeAddressRef.current
    const seq = ++docRequestSeqRef.current
    docRequestAbortRef.current?.abort()
    const controller = new AbortController()
    docRequestAbortRef.current = controller
    setDocReloading(true)
    docReloadingRef.current = true
    setReloadError(null)
    setPollSuspended(false)
    try {
      const res = await fetchDocFresh({ source: sourceParam, path: pathParam, signal: controller.signal, locale })
      if (controller.signal.aborted || seq !== docRequestSeqRef.current || targetKey !== activeAddressRef.current) return
      if (isEditingRef.current || isPublishReviewOpenRef.current) return
      if (res.ok === false) {
        if (!res.error) return
        setReloadError(res.error)
        if (res.status === 403) setForbidden(true)
        return
      }
      const savedScrollY = typeof window !== "undefined" ? window.scrollY : 0
      setDocContent(res.content)
      setDocBaseHash(res.hash)
      setHasNewVersion(false)
      setReloadError(null)
      setReloadCommitTick((n) => n + 1)
      setPollResetTick((n) => n + 1)
      if (typeof window !== "undefined" && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          window.scrollTo({
            top: clampRestoredScrollY(savedScrollY, document.documentElement.scrollHeight, window.innerHeight),
            behavior: "instant" as ScrollBehavior,
          })
        })
      }
    } catch (err) {
      if (controller.signal.aborted) return
      if (err instanceof Error && err.name === "AbortError") return
      setReloadError(t("docs.reloadFailed"))
    } finally {
      if (seq === docRequestSeqRef.current) {
        setDocReloading(false)
        docReloadingRef.current = false
      }
    }
  }

  // 60초 판 감시: 보일 때만 HEAD 로 판을 가볍게 확인한다 (doc-reload)
  useEffect(() => {
    if (viewMode !== "doc" || docLoading || docError || pollSuspended) return
    if (!sourceParam || !pathParam || !docBaseHash) return
    if (typeof document === "undefined") return
    const targetKey = activeAddressRef.current
    let timerId: ReturnType<typeof setInterval> | null = null
    let pollController: AbortController | null = null
    let lastCheckAt = Date.now()
    let stopped = false
    const stopTimer = () => {
      if (timerId !== null) {
        clearInterval(timerId)
        timerId = null
      }
      pollController?.abort()
      pollController = null
    }
    const runPoll = async () => {
      if (shouldSkipPollTick({ visibilityState: document.visibilityState, docReloading: docReloadingRef.current })) return
      pollController?.abort()
      const pc = new AbortController()
      pollController = pc
      lastCheckAt = Date.now()
      let res
      try {
        res = await checkDocVersion({ source: sourceParam, path: pathParam, signal: pc.signal })
      } catch {
        return
      }
      if (stopped || pc.signal.aborted || targetKey !== activeAddressRef.current) return
      if (res.authBlocked) {
        setPollSuspended(true)
        stopTimer()
        return
      }
      if (res.ok && isVersionStale(docBaseHashRef.current, res.hash)) {
        setHasNewVersion(true)
      }
    }
    const startTimer = () => {
      if (timerId !== null) return
      if (document.visibilityState !== "visible") return
      timerId = setInterval(() => void runPoll(), DOC_POLL_INTERVAL_MS)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopTimer()
        return
      }
      if (Date.now() - lastCheckAt >= DOC_POLL_INTERVAL_MS) void runPoll()
      startTimer()
    }
    startTimer()
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      stopped = true
      stopTimer()
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [viewMode, docLoading, docError, pollSuspended, sourceParam, pathParam, docBaseHash, pollResetTick])

  // 7. 검색 쿼리 적용 (주소 변경 시 이동 확인 함수 경유)
  const applyQuery = (value: string) => {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = null
    }
    const params = new URLSearchParams(window.location.search)
    if (value.trim()) params.set("q", value)
    else params.delete("q")
    if (!params.get("tab")) params.set("tab", activeTab)
    const targetHref = `/docs?${params.toString()}`

    const ok = handleNavigateRef.current(targetHref)
    if (!ok) {
      setQueryInput(queryParam)
      return
    }
    lastApplied.current = value.trim() ? value : ""
  }

  useEffect(() => {
    if (queryParam === lastApplied.current) return
    lastApplied.current = queryParam
    setQueryInput(queryParam)
  }, [queryParam])

  useEffect(() => {
    if (queryInput === lastApplied.current) return
    const timer = setTimeout(() => applyQuery(queryInput), 300)
    debounceTimer.current = timer
    return () => {
      clearTimeout(timer)
      if (debounceTimer.current === timer) debounceTimer.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryInput])

  useEffect(() => {
    if (!searching) {
      setHits(null)
      setArchivedHidden(0)
      setSearchError(null)
      return
    }
    const controller = new AbortController()
    setHits(null)
    setArchivedHidden(0)
    setSearchError(null)
    fetch(searchApiUrl(queryParam, includeArchived), { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(formatMessage(t("docs.searchFailed"), { status: res.status }))
        return res.json()
      })
      .then((data: { results: SearchHit[]; archivedHidden?: number }) => {
        setHits(data.results)
        setArchivedHidden(data.archivedHidden ?? 0)
      })
      .catch((err) => {
        if (err.name !== "AbortError") setSearchError(err.message)
      })
    return () => controller.abort()
  }, [queryParam, searching, includeArchived, t])

  // 8. 첫 문서 자동 열기
  useEffect(() => {
    if (portalStatus !== "ok" || !portal || !shouldAutoOpenFirstDoc({ query: queryParam, sourceId: sourceParam, docPath: pathParam, portalLoaded: true })) return
    const sections = sectionsForTab(orderSources(portal.sources), activeTab)
    const section = sections.find((s) => s.sourceId.startsWith("company:")) ?? sections[0]
    const first = section ? firstCurrentDoc(section.tree) : null
    if (section && first) {
      router.replace(docHref(activeTab, section.sourceId, first))
    }
  }, [portalStatus, portal, sourceParam, pathParam, queryParam, activeTab, router])

  // 즐겨찾기 판정 및 토글 (alert 제거, 실패 시 별 근처 안내, docError 오염 방지)
  const isFavorite = favorites.some((f) => f.source === sourceParam && (f.path || "") === (pathParam || ""))
  const handleToggleFavorite = async () => {
    if (!sourceParam) return
    if (forbidden) {
      setStarError(t("docs.forbidden"))
      return
    }
    setStarError(null)
    const currentP = pathParam || ""
    if (isFavorite) {
      const res = await removeFavorite({ source: sourceParam, path: currentP, locale })
      if (res.ok) refreshFavorites()
      else setStarError(res.error || t("docs.favRemoveFailed"))
    } else {
      const res = await addFavorite({ source: sourceParam, path: currentP, locale })
      if (res.ok) refreshFavorites()
      else setStarError(res.error || t("docs.favAddFailed"))
    }
  }

  const handleRemoveFavorite = async (src: string, p: string) => {
    setGroupFavoriteError(null)
    const res = await removeFavorite({ source: src, path: p, locale })
    if (res.ok) refreshFavorites()
    else setGroupFavoriteError(res.error || t("docs.favRemoveFailed"))
  }

  const portalUnits = portal?.units && portal.units.length > 0 ? portal.units : undefined
  const activeUnitId = resolveActiveUnitId(tabParam, sourceParam, pathParam, portalUnits)
  const tabSections = portalUnits && activeUnitId
    ? sectionsForUnitTab(sources, portalUnits, activeUnitId, locale)
    : sectionsForTab(sources, activeTab, undefined, locale)
  const hasCompanySource = sources.some((s) => s.id.startsWith("company:"))

  const publish = useDocumentPublish({
    source: sourceParam, path: pathParam, savedRevision: docBaseHash,
    enabled: viewMode === "doc" && !docLoading && !docError && typeof docContent === "string",
    canEdit: !forbidden && canEditDoc(sourceParam, Boolean(currentSourceObj?.readOnly || sourceParam?.startsWith("data:")), currentSourceObj?.missing),
    isDirty, pendingUploads, reviewId: searchParams.get("publishReview"), revisionId: searchParams.get("publishRevision"), onNavigate: handleNavigate,
  })

  return (
    <DocsView
      portalStatus={portalStatus}
      activeTab={activeTab}
      units={portalUnits}
      activeUnitId={activeUnitId}
      sources={sources}
      tabSections={tabSections}
      currentSource={sourceParam}
      currentPath={pathParam}
      sourceTab={currentSourceTab}
      noteCounts={noteCounts}
      mobileTreeOpen={mobileTreeOpen}
      onToggleMobileTree={() => setMobileTreeOpen(!mobileTreeOpen)}
      allOpenNotes={allOpenNotes}
      favorites={favorites}
      onRemoveFavorite={handleRemoveFavorite}
      isFavorite={isFavorite}
      onToggleFavorite={handleToggleFavorite}
      starError={starError}
      groupFavoriteError={groupFavoriteError}
      onNavigate={handleNavigate}
      editContent={editContent}
      onChangeEditContent={setEditContent}
      onUploadPendingChange={(count) => { pendingUploadsRef.current = count; setPendingUploads(count) }}
      publishActions={publish.actions}
      publishNotice={publish.notice}
      publishReview={publish.review}
      queryInput={queryInput}
      searching={searching}
      hits={hits}
      includeArchived={includeArchived}
      archivedHidden={archivedHidden}
      searchError={searchError}
      onQueryChange={setQueryInput}
      onSearchSubmit={() => applyQuery(queryInput)}
      onToggleArchived={(on) => {
        const params = new URLSearchParams(window.location.search)
        if (on) params.set("archived", "1")
        else params.delete("archived")
        if (!params.get("tab")) params.set("tab", activeTab)
        handleNavigate(`/docs?${params.toString()}`)
      }}
      onCloseSearch={() => {
        const params = new URLSearchParams(window.location.search)
        params.delete("q")
        if (!params.get("tab")) params.set("tab", activeTab)
        handleNavigate(`/docs?${params.toString()}`)
      }}
      viewMode={viewMode}
      forbidden={forbidden}
      folderData={folderData}
      docContent={docContent}
      docBaseHash={docBaseHash}
      docLoading={docLoading}
      docError={docError}
      isEditing={isEditing}
      saveMessage={saveMessage}
      onStartEdit={() => {
        if (forbidden) return
        setIsEditing(true)
        setEditContent(docContent)
        pendingUploadsRef.current = 0
        setPendingUploads(0)
        setSaveMessage(null)
      }}
      onRestoreDraft={(draftContent) => {
        if (forbidden) return
        setIsEditing(true)
        setEditContent(draftContent)
        pendingUploadsRef.current = 0
        setPendingUploads(0)
        setSaveMessage(null)
      }}
      onCancelEdit={() => {
        // 편집 취소 뒤에도 새 판 알림을 살린다: 바로 다시 눌러 새 판을 볼 수 있다
        setIsEditing(false)
        setEditContent(null)
        pendingUploadsRef.current = 0
        setPendingUploads(0)
      }}
      onSaveDocSuccess={(newContent, newHash) => {
        setDocContent(newContent)
        setDocBaseHash(newHash)
        setEditContent(null)
        setIsEditing(false)
        pendingUploadsRef.current = 0
        setPendingUploads(0)
        setSaveMessage(t("docs.saved"))
        setHasNewVersion(false)
        setPollResetTick((n) => n + 1)
      }}
      onReloadDoc={handleReloadDoc}
      hasNewVersion={hasNewVersion}
      docReloading={docReloading}
      reloadError={reloadError}
      reloadCommitTick={reloadCommitTick}
      onNoteComposingChange={(active) => {
        setIsNoteComposing(active)
        isNoteComposingRef.current = active
      }}
      notes={notes}
      selectedQuote={selectedQuote}
      onQuoteSelect={(q) => setSelectedQuote(q)}
      onClearQuote={() => setSelectedQuote(null)}
      onNotesChange={refreshNotes}
      fileData={fileData}
      hasCompanySource={hasCompanySource}
      linkedCards={linkedCards}
    />
  )
}

export default function DocsPage() {
  const t = useT()
  return (
    <Suspense fallback={<div className="text-neutral-500 py-12 text-center text-sm">{t("docs.portalLoadingLong")}</div>}>
      <DocsViewer />
    </Suspense>
  )
}
