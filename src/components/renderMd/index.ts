/**
 * renderMd 落地页的对外出口。
 *
 * 组件按需加载：这段代码只服务于 URL 以 `renderMd` 结尾的落地页，
 * 常规工作台（agent / 工作流 / git-tree / 文档）启动时不该为它付出解析成本。
 */
import { defineAsyncComponent } from 'vue'

export const RenderMdPage = defineAsyncComponent(
  () => import('@/components/renderMd/RenderMdPage.vue'),
)

export { renderRenderMdMarkdown, extractHeadings } from '@/components/renderMd/markdown'
export { fetchMdDocument, MD_DOCUMENT_API } from '@/components/renderMd/document-api'
export {
  mdDocumentPasswordHash,
  md5HexUtf8Fallback,
  MD_DOCUMENT_PASSWORD_SALT,
  MD5_HEX_PATTERN,
} from '@/components/renderMd/password-hash'
export type { RenderMdHeading } from '@/components/renderMd/markdown'
export type { MdDocumentResult } from '@/components/renderMd/document-api'
