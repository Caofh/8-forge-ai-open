/** Renderer 工作过程面板的内容块 */

export type ProcessBlock =
  | { kind: 'reasoning'; id: string; text: string }
  | {
      kind: 'tool'
      id: string
      name: string
      input: string
      output?: string
      status: 'running' | 'success' | 'error' | 'denied'
    }

export function isProcessToolBlock(
  block: ProcessBlock,
): block is Extract<ProcessBlock, { kind: 'tool' }> {
  return block.kind === 'tool'
}
