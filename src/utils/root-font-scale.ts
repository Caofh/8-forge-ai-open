/** 设计基准窗口尺寸；小于等于此尺寸时 root 保持最小字号 */
const REFERENCE_WIDTH = 1280
const REFERENCE_HEIGHT = 800

/** root 字号范围（px） */
export const ROOT_FONT_MIN_PX = 14
export const ROOT_FONT_MAX_PX = 16

/** 窗口放大时字号跟随比例；0.35 表示仅吸收 35% 的尺寸增幅，避免放大过猛 */
const SCALE_DAMPING = 0.35

export function computeRootFontSizePx(width: number, height: number): number {
  const widthRatio = width / REFERENCE_WIDTH
  const heightRatio = height / REFERENCE_HEIGHT
  const ratio = (widthRatio + heightRatio) / 2
  if (ratio <= 1) return ROOT_FONT_MIN_PX

  const scale = 1 + (ratio - 1) * SCALE_DAMPING
  return Math.min(ROOT_FONT_MAX_PX, ROOT_FONT_MIN_PX * scale)
}

export function applyRootFontScale() {
  const px = computeRootFontSizePx(window.innerWidth, window.innerHeight)
  document.documentElement.style.setProperty('--font-size-root', `${px}px`)
}

export function initRootFontScale() {
  applyRootFontScale()
  window.addEventListener('resize', applyRootFontScale, { passive: true })
}
