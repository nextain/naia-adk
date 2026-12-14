import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  computeSelectionPopupPosition,
  SELECTION_POPUP_GAP,
  SELECTION_POPUP_HEIGHT,
  SELECTION_POPUP_MARGIN,
  SELECTION_POPUP_WIDTH,
} from "./selection-popup.ts"

describe("selection-popup (인용 동작 위치)", () => {
  it("선택 글 아래 가운데에 단추를 두고 화면 밖으로 나가지 않는다", () => {
    const pos = computeSelectionPopupPosition({
      rect: { top: 100, bottom: 120, left: 200, right: 300 },
      viewportWidth: 800,
      viewportHeight: 600,
    })
    assert.equal(pos.top, 120 + SELECTION_POPUP_GAP)
    assert.equal(pos.left, Math.round(250 - SELECTION_POPUP_WIDTH / 2))
  })

  it("오른쪽·아래 가장자리에서는 안쪽으로 가둔다", () => {
    const pos = computeSelectionPopupPosition({
      rect: { top: 580, bottom: 595, left: 750, right: 795 },
      viewportWidth: 800,
      viewportHeight: 600,
    })
    assert.ok(pos.top <= 600 - SELECTION_POPUP_HEIGHT - SELECTION_POPUP_MARGIN)
    assert.ok(pos.left <= 800 - SELECTION_POPUP_WIDTH - SELECTION_POPUP_MARGIN)
    assert.ok(pos.top >= SELECTION_POPUP_MARGIN)
    assert.ok(pos.left >= SELECTION_POPUP_MARGIN)
  })

  it("왼쪽·위 가장자리에서는 margin 안쪽에 둔다", () => {
    const pos = computeSelectionPopupPosition({
      rect: { top: 0, bottom: 4, left: 0, right: 10 },
      viewportWidth: 800,
      viewportHeight: 600,
    })
    assert.ok(pos.top >= SELECTION_POPUP_MARGIN)
    assert.ok(pos.left >= SELECTION_POPUP_MARGIN)
  })
})
