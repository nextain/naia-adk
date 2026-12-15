"use client"

import React, { useState } from "react"
import { approvalCodeMatches } from "../messages/messenger"
import { useT } from "../i18n/provider.tsx"

export interface ApprovalCodeConfirmProps {
  /** 항목에서 얻은 기대 코드("plan step" 또는 plan). 없으면 비어 있지 않은 입력만 요구하고 서버가 최종 판정. */
  expectedCode: string | null
  busy: boolean
  testIdPrefix: string
  onConfirm: (typedCode: string) => void
  onCancel: () => void
}

/**
 * 결재 보관함 승인 확인 칸: 승인은 한 번 터치로 되지 않고, 승인 코드를 직접 입력해야
 * '승인 확정'이 켜진다(메신저 ApprovalCard 와 같은 꼴, 모바일 오터치 방지).
 */
export function ApprovalCodeConfirm({ expectedCode, busy, testIdPrefix, onConfirm, onCancel }: ApprovalCodeConfirmProps) {
  const t = useT()
  const [typed, setTyped] = useState("")
  const codeOk = expectedCode
    ? approvalCodeMatches({ plan_code: expectedCode, step_code: "" }, typed)
    : typed.trim() !== ""
  return (
    <div data-testid={`${testIdPrefix}-confirm`} className="mt-2 flex w-full flex-col gap-1.5">
      <label htmlFor={`${testIdPrefix}-confirm-input`} className="text-[0.6875rem] text-neutral-400">
        {t("msg.approvalConfirmPrompt")}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={`${testIdPrefix}-confirm-input`}
          data-testid={`${testIdPrefix}-confirm-input`}
          type="text"
          value={typed}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder={t("msg.approvalConfirmPlaceholder")}
          onChange={(e) => setTyped(e.target.value)}
          className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-100"
        />
        <button
          type="button"
          data-testid={`${testIdPrefix}-confirm-submit`}
          disabled={busy || !codeOk}
          onClick={() => {
            if (busy || !codeOk) return
            onConfirm(typed)
          }}
          className="rounded bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
        >
          {t("msg.approvalConfirm")}
        </button>
        <button
          type="button"
          data-testid={`${testIdPrefix}-confirm-cancel`}
          onClick={onCancel}
          className="rounded border border-neutral-700 bg-neutral-900 px-3 py-1 text-xs text-neutral-200 hover:bg-neutral-800"
        >
          {t("msg.approvalConfirmCancel")}
        </button>
      </div>
    </div>
  )
}
