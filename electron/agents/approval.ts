import { BrowserWindow, ipcMain } from 'electron'
import { recordRuntimeEvent } from './runtime/recorder'

export interface AgentApprovalRequestPayload {
  id: string
  threadId: string
  turnId: string
  toolName: string
  toolInput: string
}

export interface AgentApprovalResponsePayload {
  id: string
  approved: boolean
}

type PendingApproval = {
  resolve: (approved: boolean) => void
  timeout: ReturnType<typeof setTimeout>
}

const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000
const pendingApprovals = new Map<string, PendingApproval>()

function publishApprovalRequest(payload: AgentApprovalRequestPayload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('agent:approval-requested', payload)
    }
  }
}

export function requestAgentApproval(
  payload: Omit<AgentApprovalRequestPayload, 'id'> & { id?: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const id = payload.id ?? crypto.randomUUID()
  const request: AgentApprovalRequestPayload = { ...payload, id }

  recordRuntimeEvent({
    kind: 'approval_requested',
    threadId: request.threadId,
    turnId: request.turnId,
    itemId: id,
    detail: {
      approvalId: id,
      toolName: request.toolName,
      toolInput: request.toolInput,
    },
  })
  publishApprovalRequest(request)

  return new Promise((resolve) => {
    const cleanup = (approved: boolean) => {
      const pending = pendingApprovals.get(id)
      if (pending) {
        clearTimeout(pending.timeout)
        pendingApprovals.delete(id)
      }
      signal?.removeEventListener('abort', abortHandler)
      recordRuntimeEvent({
        kind: 'approval_resolved',
        threadId: request.threadId,
        turnId: request.turnId,
        itemId: id,
        detail: {
          approvalId: id,
          approved,
          toolName: request.toolName,
          toolInput: request.toolInput,
        },
      })
      resolve(approved)
    }

    const abortHandler = () => cleanup(false)
    const timeout = setTimeout(() => cleanup(false), APPROVAL_TIMEOUT_MS)
    pendingApprovals.set(id, { resolve: cleanup, timeout })
    signal?.addEventListener('abort', abortHandler, { once: true })
  })
}

export function registerAgentApprovalHandlers() {
  ipcMain.on('agent:approval-response', (_event, payload: AgentApprovalResponsePayload) => {
    if (!payload?.id) return
    pendingApprovals.get(payload.id)?.resolve(Boolean(payload.approved))
  })
}
