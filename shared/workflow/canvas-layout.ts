/** 画布节点/端口布局常量（与 WorkflowCanvas.vue 样式保持一致） */
export const WF_NODE_WIDTH = 180
export const WF_NODE_MIN_HEIGHT = 72
export const WF_PORT_SIZE = 12
/** .workflow-node border-left */
export const WF_NODE_BORDER_LEFT = 3
/** .workflow-node 其余边 border-width */
export const WF_NODE_BORDER_SIDE = 1
export const WF_PORT_CENTER_Y = 36
export const WF_PORT_SPACING = 18

/** 输入端口圆心 X（贴节点左缘） */
export function wfPortInX(nodeX: number) {
  return nodeX
}

/** 输出端口圆心 X（贴节点右缘） */
export function wfPortOutX(nodeX: number) {
  return nodeX + WF_NODE_WIDTH
}

export function wfPortInY() {
  return WF_PORT_CENTER_Y
}

export function wfPortOutY(handle: string | undefined, outputHandles: string[]) {
  if (!outputHandles.length) return WF_PORT_CENTER_Y
  if (outputHandles.length === 1) return WF_PORT_CENTER_Y
  const index = Math.max(0, outputHandles.indexOf(handle ?? outputHandles[0]))
  const startY = WF_PORT_CENTER_Y - ((outputHandles.length - 1) * WF_PORT_SPACING) / 2
  return startY + index * WF_PORT_SPACING
}

/** 端口 CSS 定位（相对节点 padding box） */
export const WF_PORT_IN_LEFT = -(WF_NODE_BORDER_LEFT + WF_PORT_SIZE / 2)
export const WF_PORT_OUT_LEFT = `calc(100% + ${WF_NODE_BORDER_SIDE}px - ${WF_PORT_SIZE / 2}px)`
