import React, { useMemo, useState } from "react"
import type { PersonalScheduleItem } from "@naia-adk/core/src/personal-schedule"
import { ScheduleCalendarGrid } from "../schedule/ScheduleCalendarGrid.tsx"
import {
  buildCalendarCells,
  formatUtcDate,
  layoutCalendarWeeks,
  parseDateParts,
  placeScheduleOnCalendar,
  type CalendarCellEvent,
  type CalendarDayCell,
} from "../schedule/schedule-calendar.ts"
import { tFor, type Locale } from "../i18n/index.ts"
import { Calendar, ChevronLeft, ChevronRight, Clock, FileText, Plus, Trash2, X } from "../components/icons.tsx"
import type { AxDashboardAdapter, EmbedScheduleItem } from "./adapter.ts"
import type { AxEmbedController } from "./controller.ts"

export interface EmbedSchedulePaneProps {
  items: EmbedScheduleItem[]
  locale: Locale
  controller: AxEmbedController
  adapter: AxDashboardAdapter
}

const btn =
  "inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-xs text-neutral-100 hover:bg-neutral-700 transition-colors"

function getTodayDateStr(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

function shiftMonth(anchorDate: string, deltaMonths: number): string {
  const p = parseDateParts(anchorDate) ?? { year: 2026, month: 11, day: 1 }
  const dt = new Date(Date.UTC(p.year, p.month - 1 + deltaMonths, 1))
  return formatUtcDate(dt)
}

function formatMonthLabel(anchorDate: string, locale: Locale): string {
  const p = parseDateParts(anchorDate) ?? { year: 2026, month: 11, day: 1 }
  if (locale === "en") {
    return `${p.year}-${String(p.month).padStart(2, "0")}`
  }
  return `${p.year}년 ${p.month}월`
}

function toPersonalScheduleItem(it: EmbedScheduleItem): PersonalScheduleItem {
  return {
    id: it.id,
    title: it.title,
    start: it.start,
    end: it.end || it.start,
    allDay: it.allDay,
    memo: it.memo,
    beforeMinutes: it.beforeMinutes ?? 0,
  }
}

export function EmbedSchedulePane({ items, locale, controller, adapter }: EmbedSchedulePaneProps) {
  const t = tFor(locale)
  const todayDate = getTodayDateStr()
  const [anchorDate, setAnchorDate] = useState<string>(() => {
    if (items.length > 0) {
      const todayCells = buildCalendarCells(todayDate, "month", todayDate)
      const first = todayCells[0]?.date ?? todayDate
      const last = todayCells[todayCells.length - 1]?.date ?? todayDate
      const hasInCurrentGrid = items.some((it) => {
        const d = it.start.slice(0, 10)
        return d >= first && d <= last
      })
      if (!hasInCurrentGrid) {
        const firstDate = items[0].start.slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(firstDate)) return firstDate
      }
    }
    return todayDate
  })

  const [selectedItem, setSelectedItem] = useState<EmbedScheduleItem | null>(null)
  const [dayListCell, setDayListCell] = useState<CalendarDayCell | null>(null)
  const [addModalOpen, setAddModalOpen] = useState(false)
  const [newTitle, setNewTitle] = useState("")
  const [newStart, setNewStart] = useState(`${todayDate}T09:00`)
  const [newEnd, setNewEnd] = useState(`${todayDate}T10:00`)
  const [newAllDay, setNewAllDay] = useState(false)
  const [newMemo, setNewMemo] = useState("")
  const [submitting, setSubmitting] = useState(false)

  const itemById = useMemo(() => {
    const map = new Map<string, EmbedScheduleItem>()
    for (const it of items) map.set(it.id, it)
    return map
  }, [items])

  const weeks = useMemo(() => {
    const baseCells = buildCalendarCells(anchorDate, "month", todayDate)
    const personalItems = items.map(toPersonalScheduleItem)
    const placedCells = placeScheduleOnCalendar(baseCells, {
      layers: { personal: true, company: false, work: false, milestone: false, queue: false },
      personalItems,
      locale,
    })
    return layoutCalendarWeeks(placedCells, { unit: "month" })
  }, [anchorDate, todayDate, items, locale])

  const openAddForDate = (dateStr: string) => {
    setNewTitle("")
    setNewStart(`${dateStr}T09:00`)
    setNewEnd(`${dateStr}T10:00`)
    setNewAllDay(false)
    setNewMemo("")
    setAddModalOpen(true)
  }

  const handleSelectEvent = (ev: CalendarCellEvent) => {
    const found = itemById.get(ev.id)
    if (found) {
      setSelectedItem(found)
      setDayListCell(null)
    }
  }

  const handleSaveNew = async (e: React.FormEvent | React.MouseEvent) => {
    e?.preventDefault?.()
    if (!adapter.schedule.saveScheduleItem || !newTitle.trim()) return
    setSubmitting(true)
    try {
      const id = `sched-${Date.now()}`
      const item: EmbedScheduleItem = {
        id,
        title: newTitle.trim(),
        start: newAllDay ? newStart.slice(0, 10) : newStart,
        end: newAllDay ? (newEnd || newStart).slice(0, 10) : newEnd || newStart,
        allDay: newAllDay,
        memo: newMemo.trim(),
      }
      await adapter.schedule.saveScheduleItem(item)
      setAddModalOpen(false)
      await controller.reload()
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (id: string) => {
    if (!adapter.schedule.deleteScheduleItem) return
    await adapter.schedule.deleteScheduleItem(id)
    setSelectedItem(null)
    await controller.reload()
  }

  return (
    <div className="space-y-4">
      {/* Month navigation bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="embed-schedule-prev"
            aria-label={locale === "en" ? "Previous month" : "이전 달"}
            onClick={() => setAnchorDate((d) => shiftMonth(d, -1))}
            className={btn}
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          <span
            data-testid="embed-schedule-month-label"
            className="min-w-[110px] text-center text-sm font-semibold text-white"
          >
            {formatMonthLabel(anchorDate, locale)}
          </span>
          <button
            type="button"
            data-testid="embed-schedule-next"
            aria-label={locale === "en" ? "Next month" : "다음 달"}
            onClick={() => setAnchorDate((d) => shiftMonth(d, 1))}
            className={btn}
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="embed-schedule-today"
            onClick={() => setAnchorDate(todayDate)}
            className={btn}
          >
            <Calendar className="w-3.5 h-3.5" />
            <span>{locale === "en" ? "Today" : "오늘"}</span>
          </button>
        </div>

        {adapter.schedule.saveScheduleItem && (
          <button
            type="button"
            data-testid="embed-schedule-add-btn"
            onClick={() => openAddForDate(todayDate)}
            className="inline-flex items-center gap-1.5 rounded bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-600 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{locale === "en" ? "Add Event" : "일정 추가"}</span>
          </button>
        )}
      </div>

      {/* Canonical ScheduleCalendarGrid */}
      <ScheduleCalendarGrid
        weeks={weeks}
        unit="month"
        canMutatePersonal={Boolean(adapter.schedule.saveScheduleItem)}
        onAddPersonal={openAddForDate}
        onSelectEvent={handleSelectEvent}
        onOpenDayList={setDayListCell}
      />

      {/* Event detail modal */}
      {selectedItem && (
        <div
          data-testid="embed-schedule-detail-modal"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-neutral-700 bg-neutral-900 p-4 space-y-3 shadow-xl">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-base font-semibold text-white">{selectedItem.title}</h3>
              <button
                type="button"
                aria-label="close"
                onClick={() => setSelectedItem(null)}
                className="p-1 rounded text-neutral-400 hover:bg-neutral-800 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex items-center gap-1.5 text-xs font-mono text-neutral-400">
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>
                {selectedItem.start}
                {selectedItem.end && selectedItem.end !== selectedItem.start ? ` ~ ${selectedItem.end}` : ""}
              </span>
            </div>
            {selectedItem.memo && (
              <p className="text-xs text-neutral-300 whitespace-pre-wrap rounded border border-neutral-800 bg-neutral-950 p-2.5">
                {selectedItem.memo}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-neutral-800">
              {selectedItem.docPath && (
                <button
                  type="button"
                  onClick={() => {
                    const p = selectedItem.docPath!
                    setSelectedItem(null)
                    void controller.openDoc(p)
                  }}
                  className={btn}
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>{locale === "en" ? "Open Related Doc" : "관련 문서 열기"}</span>
                </button>
              )}
              {adapter.schedule.deleteScheduleItem && (
                <button
                  type="button"
                  data-testid="embed-schedule-delete-btn"
                  onClick={() => void handleDelete(selectedItem.id)}
                  className="inline-flex items-center gap-1 rounded border border-rose-800 bg-rose-950/60 px-2.5 py-1 text-xs text-rose-200 hover:bg-rose-900/70"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{locale === "en" ? "Delete" : "삭제"}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Day list popup (+N more) */}
      {dayListCell && (
        <div
          data-testid="embed-schedule-day-modal"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-sm rounded-xl border border-neutral-700 bg-neutral-900 p-4 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">{dayListCell.date}</h3>
              <button
                type="button"
                aria-label="close"
                onClick={() => setDayListCell(null)}
                className="p-1 rounded text-neutral-400 hover:bg-neutral-800 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <ul className="space-y-1.5 max-h-64 overflow-y-auto">
              {dayListCell.events.map((ev) => (
                <li key={ev.key}>
                  <button
                    type="button"
                    onClick={() => handleSelectEvent(ev)}
                    className="w-full text-left rounded border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100 hover:border-emerald-600"
                  >
                    <div className="font-medium truncate">{ev.title}</div>
                    <div className="text-[10px] font-mono text-neutral-400">{ev.timeLabel}</div>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Add schedule modal */}
      {addModalOpen && adapter.schedule.saveScheduleItem && (
        <div
          data-testid="embed-schedule-add-modal"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-neutral-700 bg-neutral-900 p-4 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                {locale === "en" ? "New Event" : "새 일정 추가"}
              </h3>
              <button
                type="button"
                aria-label="close"
                onClick={() => setAddModalOpen(false)}
                className="p-1 rounded text-neutral-400 hover:bg-neutral-800 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-2.5 text-xs">
              <label className="block space-y-1">
                <span className="text-neutral-400">{locale === "en" ? "Title" : "제목"}</span>
                <input
                  type="text"
                  data-testid="embed-schedule-add-title"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  className="w-full rounded border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-neutral-100 focus:border-blue-500 focus:outline-none"
                />
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label className="block space-y-1">
                  <span className="text-neutral-400">{locale === "en" ? "Start" : "시작"}</span>
                  <input
                    type={newAllDay ? "date" : "datetime-local"}
                    data-testid="embed-schedule-add-start"
                    value={newAllDay ? newStart.slice(0, 10) : newStart}
                    onChange={(e) => setNewStart(e.target.value)}
                    className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-neutral-100 font-mono"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-neutral-400">{locale === "en" ? "End" : "종료"}</span>
                  <input
                    type={newAllDay ? "date" : "datetime-local"}
                    data-testid="embed-schedule-add-end"
                    value={newAllDay ? newEnd.slice(0, 10) : newEnd}
                    onChange={(e) => setNewEnd(e.target.value)}
                    className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-neutral-100 font-mono"
                  />
                </label>
              </div>
              <label className="inline-flex items-center gap-1.5 text-neutral-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newAllDay}
                  onChange={(e) => setNewAllDay(e.target.checked)}
                />
                <span>{locale === "en" ? "All day" : "종일"}</span>
              </label>
              <label className="block space-y-1">
                <span className="text-neutral-400">{locale === "en" ? "Memo" : "메모"}</span>
                <textarea
                  rows={3}
                  value={newMemo}
                  onChange={(e) => setNewMemo(e.target.value)}
                  className="w-full rounded border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-neutral-100"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-neutral-800">
              <button type="button" onClick={() => setAddModalOpen(false)} className={btn}>
                {locale === "en" ? "Cancel" : "취소"}
              </button>
              <button
                type="button"
                data-testid="embed-schedule-add-submit"
                disabled={submitting || !newTitle.trim()}
                onClick={(e) => void handleSaveNew(e)}
                className="rounded bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {locale === "en" ? "Save" : "저장"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compact upcoming schedule list (preserves embed-schedule-* testids) */}
      {items.length === 0 ? (
        <p className="text-sm text-neutral-500">{t("embed.noItems")}</p>
      ) : (
        <ul className="space-y-2">
          {items.map((it) => (
            <li
              key={it.id}
              data-testid={`embed-schedule-${it.id}`}
              className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-medium text-white truncate">{it.title}</div>
                <div className="text-[11px] font-mono text-neutral-400">
                  {it.start}
                  {it.end ? ` ~ ${it.end}` : ""}
                </div>
                {it.memo && <p className="text-xs text-neutral-400 whitespace-pre-wrap">{it.memo}</p>}
              </div>
              {it.docPath && (
                <button
                  type="button"
                  className={`${btn} shrink-0 self-start sm:self-center`}
                  data-testid={`embed-schedule-doc-${it.id}`}
                  onClick={() => void controller.openDoc(it.docPath!)}
                >
                  {t("embed.openDoc")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
