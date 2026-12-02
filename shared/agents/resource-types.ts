export interface ProjectResourceMeta {
  /** File name relative to ~/8-forge-ai/resources/<projectId>/. */
  id: string
  name: string
  /** User-maintained description for the resource. */
  description: string
  extension: string
  size: number
  updatedAt: string
  /** Whether the file can be read as UTF-8 text for preview. */
  editable: boolean
  /** Only Markdown resources created in the app allow content editing. */
  contentEditable: boolean
}

export interface ProjectResourceDetail extends ProjectResourceMeta {
  /** UTF-8 text content. Binary and oversized files return null. */
  content: string | null
}

export interface ProjectResourceDownload {
  name: string
  /** Absolute local path of the resource file. */
  path: string
  mimeType: string
  /** Base64 encoded file content. */
  data: string
}

export interface ProjectResourceCreatePayload {
  name: string
  description?: string
  content?: string
  /** Absolute local file path selected by the user. */
  sourcePath?: string
}

export interface ProjectResourceUpdatePayload {
  id: string
  name: string
  description: string
  /** Only app-created Markdown resources may include content. */
  content?: string
}
