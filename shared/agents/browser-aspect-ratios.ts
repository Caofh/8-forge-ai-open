export type BrowserAspectRatioGroup = 'PC' | 'H5' | '平板' | '折叠屏' | '桌面设备'

export interface BrowserAspectRatioOption {
  id: string
  label: string
  group: BrowserAspectRatioGroup
  width: number
  height: number
}

/** 浏览器面板与 AI 工具共用的可选窗口比例。 */
export const BROWSER_ASPECT_RATIO_OPTIONS: BrowserAspectRatioOption[] = [
  { id: 'auto', label: '自适应', group: 'PC', width: 0, height: 0 },
  { id: '16-9', label: '16:9 · PC 宽屏', group: 'PC', width: 16, height: 9 },
  { id: '16-10', label: '16:10 · PC', group: 'PC', width: 16, height: 10 },
  { id: '4-3', label: '4:3 · PC', group: 'PC', width: 4, height: 3 },
  { id: '3-2', label: '3:2 · PC', group: 'PC', width: 3, height: 2 },
  { id: '9-16', label: '9:16 · H5 竖屏', group: 'H5', width: 9, height: 16 },
  { id: '3-4', label: '3:4 · H5', group: 'H5', width: 3, height: 4 },
  { id: '10-16', label: '10:16 · H5', group: 'H5', width: 10, height: 16 },
  { id: 'iphone-se', label: 'iPhone SE', group: 'H5', width: 375, height: 667 },
  { id: 'iphone-xr', label: 'iPhone XR', group: 'H5', width: 414, height: 896 },
  { id: 'iphone-12-pro', label: 'iPhone 12 Pro', group: 'H5', width: 390, height: 844 },
  { id: 'iphone-14-pro-max', label: 'iPhone 14 Pro Max', group: 'H5', width: 430, height: 932 },
  { id: 'iphone-15-pro-max', label: 'iPhone 15 Pro Max', group: 'H5', width: 430, height: 932 },
  { id: 'iphone-16-pro-max', label: 'iPhone 16 Pro Max', group: 'H5', width: 440, height: 956 },
  { id: 'pixel-7', label: 'Pixel 7', group: 'H5', width: 412, height: 915 },
  { id: 'pixel-8', label: 'Pixel 8', group: 'H5', width: 412, height: 915 },
  { id: 'pixel-9', label: 'Pixel 9', group: 'H5', width: 412, height: 915 },
  { id: 'pixel-10', label: 'Pixel 10', group: 'H5', width: 412, height: 915 },
  { id: 'samsung-galaxy-s8-plus', label: 'Samsung Galaxy S8+', group: 'H5', width: 360, height: 740 },
  { id: 'samsung-galaxy-s20-ultra', label: 'Samsung Galaxy S20 Ultra', group: 'H5', width: 412, height: 915 },
  { id: 'samsung-galaxy-a51-a71', label: 'Samsung Galaxy A51/71', group: 'H5', width: 412, height: 914 },
  { id: 'ipad-mini', label: 'iPad Mini', group: '平板', width: 768, height: 1024 },
  { id: 'ipad-air', label: 'iPad Air', group: '平板', width: 820, height: 1180 },
  { id: 'ipad-pro', label: 'iPad Pro', group: '平板', width: 1024, height: 1366 },
  { id: 'surface-pro-7', label: 'Surface Pro 7', group: '平板', width: 912, height: 1368 },
  { id: 'surface-duo', label: 'Surface Duo', group: '折叠屏', width: 540, height: 720 },
  { id: 'galaxy-z-fold-5', label: 'Galaxy Z Fold 5', group: '折叠屏', width: 344, height: 882 },
  { id: 'asus-zenbook-fold', label: 'Asus Zenbook Fold', group: '折叠屏', width: 853, height: 1280 },
  { id: 'nest-hub', label: 'Nest Hub', group: '桌面设备', width: 1024, height: 600 },
  { id: 'nest-hub-max', label: 'Nest Hub Max', group: '桌面设备', width: 1280, height: 800 },
]

export const BROWSER_ASPECT_RATIO_IDS = BROWSER_ASPECT_RATIO_OPTIONS.map((option) => option.id)

export function findBrowserAspectRatioOption(id?: string) {
  return BROWSER_ASPECT_RATIO_OPTIONS.find((option) => option.id === id) ?? BROWSER_ASPECT_RATIO_OPTIONS[0]
}
