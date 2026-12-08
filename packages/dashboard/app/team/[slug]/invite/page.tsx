"use client"

import React, { Suspense } from "react"
import { useParams, useSearchParams } from "next/navigation"
import { useI18n } from "../../../i18n/provider"
import { TeamInviteAcceptView } from "./TeamInviteAcceptView"

function TeamInvitePageInner() {
  const params = useParams<{ slug?: string }>()
  const searchParams = useSearchParams()
  const slug = typeof params?.slug === "string" ? params.slug : ""
  const token = searchParams?.get("token") ?? ""
  const { locale } = useI18n()

  return <TeamInviteAcceptView slug={slug} token={token} locale={locale} />
}

export default function TeamInvitePage() {
  return (
    <Suspense fallback={<div style={{ padding: "2rem", textAlign: "center" }}>초대 정보를 불러오는 중...</div>}>
      <TeamInvitePageInner />
    </Suspense>
  )
}
