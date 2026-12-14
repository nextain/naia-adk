// Selection popup position helper shared by docs and the embedded quote action.

export interface RectLike {
  top: number
  bottom: number
  left: number
  right: number
}

export interface SelectionPopupPositionInput {
  /** Last line rect of the selection, in viewport coordinates. */
  rect: RectLike
  viewportWidth: number
  viewportHeight: number
  buttonWidth?: number
  buttonHeight?: number
  /** Gap below the selection so the button clears the selection handles. */
  gap?: number
  margin?: number
}

export const SELECTION_POPUP_WIDTH = 112
export const SELECTION_POPUP_HEIGHT = 40
export const SELECTION_POPUP_GAP = 36
export const SELECTION_POPUP_MARGIN = 8

/** Viewport-clamped `position: fixed` coordinates for an action below a selection. */
export function computeSelectionPopupPosition(input: SelectionPopupPositionInput): { top: number; left: number } {
  const w = input.buttonWidth ?? SELECTION_POPUP_WIDTH
  const h = input.buttonHeight ?? SELECTION_POPUP_HEIGHT
  const gap = input.gap ?? SELECTION_POPUP_GAP
  const margin = input.margin ?? SELECTION_POPUP_MARGIN
  const { rect, viewportWidth, viewportHeight } = input

  const maxTop = Math.max(margin, viewportHeight - h - margin)
  const top = Math.min(Math.max(rect.bottom + gap, margin), maxTop)

  const center = (rect.left + rect.right) / 2
  const maxLeft = Math.max(margin, viewportWidth - w - margin)
  const left = Math.min(Math.max(center - w / 2, margin), maxLeft)

  return { top: Math.round(top), left: Math.round(left) }
}
