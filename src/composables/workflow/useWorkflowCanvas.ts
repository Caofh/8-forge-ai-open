import { computed, onBeforeUnmount, ref, toRaw, type Ref } from 'vue'
import type { WorkflowEdge, WorkflowNode, WorkflowPosition } from '@shared/workflow/types'
import { defaultNodeData, getNodeTypeMeta, getNodeOutputHandles } from '@shared/workflow/node-meta'
import {
  WF_NODE_MIN_HEIGHT,
  WF_NODE_WIDTH,
  WF_PORT_CENTER_Y,
  wfPortInX,
  wfPortInY,
  wfPortOutX,
  wfPortOutY,
} from '@shared/workflow/canvas-layout'

const DEFAULT_SCALE = 0.9
const MIN_SCALE = 0.5
const MAX_SCALE = 1.6
const NODE_WIDTH = WF_NODE_WIDTH
const NODE_HEIGHT = WF_NODE_MIN_HEIGHT
const LAYOUT_PADDING = 40
const LAYOUT_LAYER_ROW_GAP = 48
const LAYOUT_COMPONENT_GAP = 72
const LAYOUT_H_GAP = 72
const LAYOUT_V_GAP = 48
const EDGE_WRAP_Y_THRESHOLD = 28
const EDGE_ROUTE_GUTTER = 64
const PASTE_OFFSET = 40

interface WorkflowNodeClipboard {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

function clonePlainRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(toRaw(value)))
}

function cloneWorkflowNode(node: WorkflowNode): WorkflowNode {
  const raw = toRaw(node)
  const cloned: WorkflowNode = {
    id: raw.id,
    type: raw.type,
    label: raw.label,
    position: { x: raw.position.x, y: raw.position.y },
    data: clonePlainRecord(raw.data),
  }
  if (raw.templateVersion !== undefined) cloned.templateVersion = raw.templateVersion
  if (raw.templateId !== undefined) cloned.templateId = raw.templateId
  return cloned
}

function cloneWorkflowEdge(edge: WorkflowEdge): WorkflowEdge {
  const raw = toRaw(edge)
  return {
    id: raw.id,
    source: raw.source,
    target: raw.target,
    sourceHandle: raw.sourceHandle,
    targetHandle: raw.targetHandle,
  }
}

interface LayoutViewport {
  width: number
  height: number
}

function layoutBlockSize(cols: number, rows: number) {
  const cellW = NODE_WIDTH + LAYOUT_H_GAP
  const cellH = NODE_HEIGHT + LAYOUT_V_GAP
  return {
    width: cols * cellW - LAYOUT_H_GAP,
    height: rows * cellH - LAYOUT_V_GAP,
    cellW,
    cellH,
  }
}

/** 同行正向：水平 S 形贝塞尔 */
function buildForwardEdgePath(sx: number, sy: number, tx: number, ty: number) {
  const cx = sx + (tx - sx) * 0.5
  return `M ${sx} ${sy} C ${cx} ${sy}, ${cx} ${ty}, ${tx} ${ty}`
}

/**
 * 换行 / 折返：Coze 风格右侧 U 形曲线
 * 从源节点右侧输出 → 沿右侧下行 → 从左侧进入目标输入端口
 */
function buildWrapEdgePath(sx: number, sy: number, tx: number, ty: number) {
  const routeX = sx + EDGE_ROUTE_GUTTER
  return `M ${sx} ${sy} C ${routeX} ${sy}, ${routeX} ${ty}, ${tx} ${ty}`
}

function buildWorkflowEdgePath(sx: number, sy: number, tx: number, ty: number) {
  const dy = ty - sy

  // 仅「目标在下方 + 输入端口在源输出左侧」时用 Coze U 形折返
  // 目标在右上方 / 右下方 / 同行 → S 曲线，避免出现向左绕圈
  const needsWrapBack = dy > EDGE_WRAP_Y_THRESHOLD && tx < sx - 20

  if (needsWrapBack) {
    return buildWrapEdgePath(sx, sy, tx, ty)
  }

  return buildForwardEdgePath(sx, sy, tx, ty)
}

function branchHandleOrder(parent: WorkflowNode, handle: string | undefined): number {
  if (parent.type === 'condition') {
    if (handle === 'true') return 0
    if (handle === 'false') return 1
    return 2
  }
  if (parent.type === 'loop') {
    if (handle === 'body') return 0
    if (handle === 'done') return 1
    return 2
  }
  if (parent.type === 'parallel') {
    const match = /^branch-(\d+)$/.exec(handle ?? '')
    return match ? Number(match[1]) : 0
  }
  return 0
}

function isBranchLayoutNode(type: WorkflowNode['type']) {
  return type === 'condition' || type === 'parallel' || type === 'loop'
}

function sharedBranchParent(
  bucket: WorkflowNode[],
  nodes: WorkflowNode[],
  parentsOf: Map<string, string[]>,
): WorkflowNode | null {
  if (bucket.length < 2) return null
  const firstParents = parentsOf.get(bucket[0].id) ?? []
  if (firstParents.length !== 1) return null
  const parentId = firstParents[0]
  const parent = nodes.find((node) => node.id === parentId)
  if (!parent || !isBranchLayoutNode(parent.type)) return null
  const allShare = bucket.every((node) => {
    const ps = parentsOf.get(node.id) ?? []
    return ps.length === 1 && ps[0] === parentId
  })
  return allShare ? parent : null
}

function averagePositionY(
  nodeIds: string[],
  positions: Map<string, WorkflowPosition>,
): number | null {
  const ys: number[] = []
  for (const id of nodeIds) {
    const pos = positions.get(id)
    if (pos) ys.push(pos.y)
  }
  if (!ys.length) return null
  return ys.reduce((sum, y) => sum + y, 0) / ys.length
}

function yAlignedToBranchPort(
  parent: WorkflowNode,
  edge: WorkflowEdge | undefined,
  positions: Map<string, WorkflowPosition>,
  fallbackY: number,
): number {
  const parentPos = positions.get(parent.id)
  if (!parentPos) return fallbackY
  const handles = getNodeOutputHandles(parent)
  const portY = wfPortOutY(edge?.sourceHandle, handles)
  return parentPos.y + portY - WF_PORT_CENTER_Y
}

function nodeLayerSortKey(
  node: WorkflowNode,
  parentsOf: Map<string, string[]>,
  positions: Map<string, WorkflowPosition>,
): [number, number, string] {
  let typeOrder = 2
  if (node.type === 'start') typeOrder = 0
  else if (isBranchLayoutNode(node.type)) typeOrder = 1
  else if (node.type === 'end') typeOrder = 4
  else typeOrder = 3

  const parents = parentsOf.get(node.id) ?? []
  let parentY = 0
  if (parents.length) {
    const avg = averagePositionY(parents, positions)
    parentY = avg ?? 0
  }

  return [typeOrder, parentY, node.label]
}

function compareLayerSortKeys(a: [number, number, string], b: [number, number, string]) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] === b[index]) continue
    return a[index] < b[index] ? -1 : 1
  }
  return 0
}

function finalizeEndNodeLayers(
  nodes: WorkflowNode[],
  parentsOf: Map<string, string[]>,
  layer: Map<string, number>,
) {
  for (const node of nodes) {
    if (node.type !== 'end') continue
    const parents = parentsOf.get(node.id) ?? []
    if (!parents.length) continue

    let maxParentLayer = 0
    for (const parentId of parents) {
      maxParentLayer = Math.max(maxParentLayer, layer.get(parentId) ?? 0)
    }
    layer.set(node.id, Math.max(layer.get(node.id) ?? 0, maxParentLayer + 1))
  }
}

function enforceForwardEdgeLayout(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  positions: Map<string, WorkflowPosition>,
) {
  const cellW = NODE_WIDTH + LAYOUT_H_GAP
  const maxPasses = Math.max(1, edges.length + 1)

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let moved = false
    for (const edge of edges) {
      const sourcePos = positions.get(edge.source)
      const targetPos = positions.get(edge.target)
      if (!sourcePos || !targetPos) continue

      const minTargetX = sourcePos.x + cellW
      if (targetPos.x < minTargetX - 0.5) {
        positions.set(edge.target, { ...targetPos, x: minTargetX })
        moved = true
      }
    }
    if (!moved) break
  }
}

function alignBranchSpine(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  positions: Map<string, WorkflowPosition>,
) {
  for (const node of nodes) {
    if (!isBranchLayoutNode(node.type)) continue
    const pos = positions.get(node.id)
    if (!pos) continue

    const childIds = edges
      .filter((edge) => edge.source === node.id)
      .map((edge) => edge.target)
    const childY = averagePositionY(childIds, positions)
    if (childY !== null) {
      positions.set(node.id, { ...pos, y: childY })
    }
  }

  for (const node of nodes) {
    if (node.type !== 'start') continue
    const pos = positions.get(node.id)
    if (!pos) continue

    const childIds = edges
      .filter((edge) => edge.source === node.id)
      .map((edge) => edge.target)
    if (childIds.length === 1) {
      const childY = positions.get(childIds[0])?.y
      if (childY !== undefined) {
        positions.set(node.id, { ...pos, y: childY })
      }
    }
  }
}

function findConnectedComponents(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowNode[][] {
  const adj = new Map<string, Set<string>>()
  for (const node of nodes) adj.set(node.id, new Set())
  for (const edge of edges) {
    adj.get(edge.source)?.add(edge.target)
    adj.get(edge.target)?.add(edge.source)
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const visited = new Set<string>()
  const components: WorkflowNode[][] = []

  for (const node of nodes) {
    if (visited.has(node.id)) continue
    const queue = [node.id]
    visited.add(node.id)
    const component: WorkflowNode[] = []

    while (queue.length) {
      const id = queue.shift()!
      const current = nodeById.get(id)
      if (current) component.push(current)
      for (const neighbor of adj.get(id) ?? []) {
        if (visited.has(neighbor)) continue
        visited.add(neighbor)
        queue.push(neighbor)
      }
    }

    components.push(component)
  }

  return components
}

function componentLayoutRank(component: WorkflowNode[]): number {
  if (component.some((node) => node.type === 'start')) return 0
  if (component.some((node) => node.type === 'loop')) return 1
  if (component.some((node) => node.type === 'end')) return 3
  return 2
}

function layoutComponentPositions(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  maxColsInRow: number,
  worldW: number,
) {
  if (!nodes.length) return new Map<string, WorkflowPosition>()

  const parentsOf = new Map<string, string[]>()
  for (const node of nodes) parentsOf.set(node.id, [])
  for (const edge of edges) {
    parentsOf.get(edge.target)?.push(edge.source)
  }

  const layer = new Map<string, number>()
  for (const node of nodes) layer.set(node.id, 0)

  let changed = true
  let guard = 0
  while (changed && guard < nodes.length * 3) {
    changed = false
    guard += 1
    for (const edge of edges) {
      const nextLayer = (layer.get(edge.source) ?? 0) + 1
      const currentLayer = layer.get(edge.target) ?? 0
      if (nextLayer > currentLayer) {
        layer.set(edge.target, nextLayer)
        changed = true
      }
    }
  }

  for (const node of nodes) {
    if (node.type === 'start') layer.set(node.id, 0)
  }
  finalizeEndNodeLayers(nodes, parentsOf, layer)

  const byLayer = new Map<number, WorkflowNode[]>()
  for (const node of nodes) {
    const level = layer.get(node.id) ?? 0
    const bucket = byLayer.get(level) ?? []
    bucket.push(node)
    byLayer.set(level, bucket)
  }

  const positions = new Map<string, WorkflowPosition>()
  const sortedLayers = [...byLayer.keys()].sort((a, b) => a - b)

  let layoutX = 0
  let layoutY = 0
  let bandMaxHeight = 0

  for (const level of sortedLayers) {
    const bucket = byLayer.get(level) ?? []

    bucket.sort((a, b) => {
      const diff = compareLayerSortKeys(
        nodeLayerSortKey(a, parentsOf, positions),
        nodeLayerSortKey(b, parentsOf, positions),
      )
      if (diff !== 0) return diff
      return a.label.localeCompare(b.label, 'zh-CN')
    })

    const branchParent = sharedBranchParent(bucket, nodes, parentsOf)
    const cellW = NODE_WIDTH + LAYOUT_H_GAP
    const cellH = NODE_HEIGHT + LAYOUT_V_GAP

    if (layoutX + NODE_WIDTH > worldW - LAYOUT_PADDING && layoutX > 0) {
      layoutY += bandMaxHeight + LAYOUT_LAYER_ROW_GAP
      layoutX = 0
      bandMaxHeight = 0
    }

    if (branchParent) {
      bucket.sort((a, b) => {
        const edgeA = edges.find((edge) => edge.target === a.id && edge.source === branchParent.id)
        const edgeB = edges.find((edge) => edge.target === b.id && edge.source === branchParent.id)
        const orderA = branchHandleOrder(branchParent, edgeA?.sourceHandle)
        const orderB = branchHandleOrder(branchParent, edgeB?.sourceHandle)
        if (orderA !== orderB) return orderA - orderB
        return a.label.localeCompare(b.label, 'zh-CN')
      })

      const blockH = bucket.length * cellH - LAYOUT_V_GAP
      bucket.forEach((node, index) => {
        positions.set(node.id, {
          x: layoutX,
          y: layoutY + index * cellH,
        })
      })

      layoutX += cellW
      bandMaxHeight = Math.max(bandMaxHeight, blockH)
      continue
    }

    if (bucket.length === 1) {
      const node = bucket[0]
      const parents = parentsOf.get(node.id) ?? []
      let y = layoutY

      if (parents.length > 1) {
        const avgY = averagePositionY(parents, positions)
        if (avgY !== null) y = avgY
      } else if (parents.length === 1) {
        const parent = nodes.find((item) => item.id === parents[0])
        if (parent && isBranchLayoutNode(parent.type)) {
          const edge = edges.find((item) => item.target === node.id && item.source === parent.id)
          y = yAlignedToBranchPort(parent, edge, positions, y)
        }
      }

      positions.set(node.id, { x: layoutX, y })
      layoutX += cellW
      bandMaxHeight = Math.max(bandMaxHeight, NODE_HEIGHT)
      continue
    }

    const count = bucket.length
    const cols = Math.min(count, maxColsInRow)
    const rows = Math.ceil(count / cols)
    const { width: blockW, height: blockH } = layoutBlockSize(cols, rows)

    bucket.forEach((node, index) => {
      const col = index % cols
      const row = Math.floor(index / cols)
      positions.set(node.id, {
        x: layoutX + col * cellW,
        y: layoutY + row * cellH,
      })
    })

    layoutX += blockW + LAYOUT_H_GAP
    bandMaxHeight = Math.max(bandMaxHeight, blockH)
  }

  alignBranchSpine(nodes, edges, positions)
  enforceForwardEdgeLayout(nodes, edges, positions)
  return positions
}

function computeAutoLayoutPositions(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  viewport?: LayoutViewport,
) {
  if (!nodes.length) return new Map<string, WorkflowPosition>()

  const refScale = DEFAULT_SCALE
  const worldW = viewport ? viewport.width / refScale : 960
  const worldH = viewport ? viewport.height / refScale : 640
  const maxColsInRow = Math.max(
    1,
    Math.floor((worldW - LAYOUT_PADDING * 2) / (NODE_WIDTH + LAYOUT_H_GAP)),
  )

  const components = findConnectedComponents(nodes, edges)
  components.sort((a, b) => {
    const avgY = (component: WorkflowNode[]) =>
      component.reduce((sum, node) => sum + node.position.y, 0) / component.length
    const yDiff = avgY(a) - avgY(b)
    if (Math.abs(yDiff) > 8) return yDiff
    const rankDiff = componentLayoutRank(a) - componentLayoutRank(b)
    if (rankDiff !== 0) return rankDiff
    return b.length - a.length
  })

  const positions = new Map<string, WorkflowPosition>()
  let stackY = 0

  for (const component of components) {
    const componentIds = new Set(component.map((node) => node.id))
    const componentEdges = edges.filter(
      (edge) => componentIds.has(edge.source) && componentIds.has(edge.target),
    )
    const partial = layoutComponentPositions(component, componentEdges, maxColsInRow, worldW)
    if (!partial.size) continue

    let minX = Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const pos of partial.values()) {
      minX = Math.min(minX, pos.x)
      minY = Math.min(minY, pos.y)
      maxY = Math.max(maxY, pos.y + NODE_HEIGHT)
    }

    for (const [id, pos] of partial) {
      positions.set(id, {
        x: pos.x - minX + LAYOUT_PADDING,
        y: pos.y - minY + stackY + LAYOUT_PADDING,
      })
    }

    stackY += maxY - minY + LAYOUT_COMPONENT_GAP
  }

  if (positions.size) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity

    for (const pos of positions.values()) {
      minX = Math.min(minX, pos.x)
      minY = Math.min(minY, pos.y)
      maxX = Math.max(maxX, pos.x + NODE_WIDTH)
      maxY = Math.max(maxY, pos.y + NODE_HEIGHT)
    }

    const layoutW = maxX - minX
    const layoutH = maxY - minY
    const offsetX = LAYOUT_PADDING + Math.max(0, (worldW - LAYOUT_PADDING * 2 - layoutW) / 2) - minX
    const offsetY = LAYOUT_PADDING + Math.max(0, (worldH - LAYOUT_PADDING * 2 - layoutH) / 2) - minY

    for (const [id, pos] of positions) {
      positions.set(id, { x: pos.x + offsetX, y: pos.y + offsetY })
    }
  }

  return positions
}

type CanvasSnapshot = {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

const LAYOUT_HISTORY_LIMIT = 50

function serializeCanvasSnapshot(snapshot: CanvasSnapshot): string {
  return JSON.stringify({
    nodes: snapshot.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      label: node.label,
      position: node.position,
      data: node.data,
      templateVersion: node.templateVersion,
      templateId: node.templateId,
    })),
    edges: snapshot.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
    })),
  })
}

function canvasSnapshotsEqual(a: CanvasSnapshot, b: CanvasSnapshot) {
  return serializeCanvasSnapshot(a) === serializeCanvasSnapshot(b)
}

function getCanvasRect(canvasEl: HTMLElement | null) {
  return canvasEl?.getBoundingClientRect() ?? null
}

function clientToWorld(
  clientX: number,
  clientY: number,
  canvasEl: HTMLElement | null,
  pan: { x: number; y: number },
  scale: number,
) {
  const rect = getCanvasRect(canvasEl)
  if (!rect) return { x: 0, y: 0 }
  return {
    x: (clientX - rect.left - pan.x) / scale,
    y: (clientY - rect.top - pan.y) / scale,
  }
}

function nodesInWorldRect(
  nodes: WorkflowNode[],
  x1: number,
  y1: number,
  x2: number,
  y2: number,
) {
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  const minY = Math.min(y1, y2)
  const maxY = Math.max(y1, y2)
  return nodes.filter((node) =>
    node.position.x + NODE_WIDTH >= minX
    && node.position.x <= maxX
    && node.position.y + NODE_HEIGHT >= minY
    && node.position.y <= maxY,
  ).map((node) => node.id)
}

export type WorkflowCanvasConnectRejectReason = 'self'

export type WorkflowCanvasCopyResult = 'ok' | 'none' | 'restricted' | 'partial'

export interface ConnectDropMenuState {
  clientX: number
  clientY: number
  world: { x: number; y: number }
  from: { nodeId: string; handle: string }
}

export interface WorkflowCanvasOptions {
  onConnectRejected?: (reason: WorkflowCanvasConnectRejectReason) => void
}

export function useWorkflowCanvas(
  nodes: Ref<WorkflowNode[]>,
  edges: Ref<WorkflowEdge[]>,
  selectedNodeIds: Ref<string[]>,
  selectedEdgeId: Ref<string | null>,
  canvasEl: Ref<HTMLElement | null>,
  options?: WorkflowCanvasOptions,
) {
  const pan = ref({ x: 0, y: 0 })
  const scale = ref(DEFAULT_SCALE)
  const connectingFrom = ref<{ nodeId: string; handle: string } | null>(null)
  const connectingPointer = ref<{ x: number; y: number } | null>(null)
  const connectingSnapTargetId = ref<string | null>(null)
  const connectDropMenu = ref<ConnectDropMenuState | null>(null)

  const undoStack = ref<CanvasSnapshot[]>([])
  const redoStack = ref<CanvasSnapshot[]>([])
  const canUndoLayout = computed(() => undoStack.value.length > 0)
  const canRedoLayout = computed(() => redoStack.value.length > 0)

  const spacePanning = ref(false)
  type MarqueeMode = 'replace' | 'add' | 'subtract'
  const marquee = ref<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const marqueeMode = ref<MarqueeMode>('replace')
  const marqueeActive = computed(() => marquee.value !== null)

  const draggingNodeId = ref<string | null>(null)
  const dragNodeStarts = ref<Map<string, WorkflowPosition>>(new Map())
  const dragStart = ref({ mouseX: 0, mouseY: 0 })
  const canvasBeforeDrag = ref<CanvasSnapshot | null>(null)
  const dragMoved = ref(false)

  const panning = ref(false)
  const panStart = ref({ x: 0, y: 0, panX: 0, panY: 0 })

  const edgePaths = computed(() =>
    edges.value.map((edge) => {
      const source = nodes.value.find((node) => node.id === edge.source)
      const target = nodes.value.find((node) => node.id === edge.target)
      if (!source || !target) return null

      const sx = wfPortOutX(source.position.x)
      const sy = source.position.y + wfPortOutY(
        edge.sourceHandle,
        getNodeOutputHandles(source),
      )
      const tx = wfPortInX(target.position.x)
      const ty = target.position.y + wfPortInY()
      return {
        id: edge.id,
        d: buildWorkflowEdgePath(sx, sy, tx, ty),
      }
    }).filter((item): item is { id: string; d: string } => item !== null),
  )

  const CONNECT_SNAP_RADIUS = 36

  function findNearestInputPort(worldX: number, worldY: number, excludeNodeId: string) {
    let best: { nodeId: string; x: number; y: number; dist: number } | null = null
    for (const node of nodes.value) {
      if (node.id === excludeNodeId) continue
      const meta = getNodeTypeMeta(node.type)
      if (!meta?.inputs) continue
      const x = wfPortInX(node.position.x)
      const y = node.position.y + wfPortInY()
      const dist = Math.hypot(worldX - x, worldY - y)
      if (dist <= CONNECT_SNAP_RADIUS && (!best || dist < best.dist)) {
        best = { nodeId: node.id, x, y, dist }
      }
    }
    return best
  }

  const connectingPreviewPath = computed(() => {
    const from = connectingFrom.value
    const pointer = connectingPointer.value
    if (!from || !pointer) return null

    const source = nodes.value.find((node) => node.id === from.nodeId)
    if (!source) return null

    const sx = wfPortOutX(source.position.x)
    const sy = source.position.y + wfPortOutY(from.handle, getNodeOutputHandles(source))
    const snap = findNearestInputPort(pointer.x, pointer.y, from.nodeId)
    const tx = snap?.x ?? pointer.x
    const ty = snap?.y ?? pointer.y
    return buildWorkflowEdgePath(sx, sy, tx, ty)
  })

  function nodePortY(node: WorkflowNode, handle: string | undefined, side: 'in' | 'out') {
    if (side === 'in') return wfPortInY()
    return wfPortOutY(handle, getNodeOutputHandles(node))
  }

  function snapshotCanvas(): CanvasSnapshot {
    return {
      nodes: nodes.value.map((node) => cloneWorkflowNode(node)),
      edges: edges.value.map((edge) => cloneWorkflowEdge(edge)),
    }
  }

  function applyCanvasSnapshot(snapshot: CanvasSnapshot) {
    nodes.value = snapshot.nodes.map((node) => cloneWorkflowNode(node))
    edges.value = snapshot.edges.map((edge) => cloneWorkflowEdge(edge))
    const nodeIds = new Set(nodes.value.map((node) => node.id))
    setSelectedNodeIds(selectedNodeIds.value.filter((id) => nodeIds.has(id)))
    if (selectedEdgeId.value && !edges.value.some((edge) => edge.id === selectedEdgeId.value)) {
      selectedEdgeId.value = null
    }
  }

  function commitLayoutHistory(before: CanvasSnapshot) {
    const after = snapshotCanvas()
    if (canvasSnapshotsEqual(before, after)) return
    undoStack.value = [...undoStack.value.slice(-(LAYOUT_HISTORY_LIMIT - 1)), before]
    redoStack.value = []
  }

  function pushLayoutHistoryBeforeMutation() {
    undoStack.value = [...undoStack.value.slice(-(LAYOUT_HISTORY_LIMIT - 1)), snapshotCanvas()]
    redoStack.value = []
  }

  function undoLayout() {
    if (!undoStack.value.length) return
    const current = snapshotCanvas()
    const previous = undoStack.value[undoStack.value.length - 1]
    undoStack.value = undoStack.value.slice(0, -1)
    redoStack.value = [...redoStack.value.slice(-(LAYOUT_HISTORY_LIMIT - 1)), current]
    applyCanvasSnapshot(previous)
  }

  function redoLayout() {
    if (!redoStack.value.length) return
    const current = snapshotCanvas()
    const next = redoStack.value[redoStack.value.length - 1]
    redoStack.value = redoStack.value.slice(0, -1)
    undoStack.value = [...undoStack.value.slice(-(LAYOUT_HISTORY_LIMIT - 1)), current]
    applyCanvasSnapshot(next)
  }

  function clearLayoutHistory() {
    undoStack.value = []
    redoStack.value = []
  }

  function setSelectedNodeIds(ids: string[]) {
    selectedNodeIds.value = [...new Set(ids)]
  }

  function toggleNodeSelection(nodeId: string) {
    if (selectedNodeIds.value.includes(nodeId)) {
      setSelectedNodeIds(selectedNodeIds.value.filter((id) => id !== nodeId))
    } else {
      setSelectedNodeIds([...selectedNodeIds.value, nodeId])
    }
  }

  function marqueeModeFromEvent(event: MouseEvent): MarqueeMode {
    if (event.altKey) return 'subtract'
    if (event.shiftKey) return 'add'
    return 'replace'
  }

  function applyMarqueeSelection(ids: string[], mode: MarqueeMode) {
    const boxIds = new Set(ids)
    if (mode === 'add') {
      setSelectedNodeIds([...new Set([...selectedNodeIds.value, ...ids])])
    } else if (mode === 'subtract') {
      setSelectedNodeIds(selectedNodeIds.value.filter((id) => !boxIds.has(id)))
    } else {
      setSelectedNodeIds(ids)
    }
    selectedEdgeId.value = null
  }

  function updateNodePosition(nodeId: string, x: number, y: number) {
    const index = nodes.value.findIndex((item) => item.id === nodeId)
    if (index === -1) return
    const node = nodes.value[index]
    nodes.value[index] = {
      ...node,
      position: { x, y },
    }
  }

  function onDocumentMouseMove(event: MouseEvent) {
    if (panning.value) {
      pan.value = {
        x: panStart.value.panX + (event.clientX - panStart.value.x),
        y: panStart.value.panY + (event.clientY - panStart.value.y),
      }
      return
    }

    if (marquee.value) {
      const world = clientToWorld(event.clientX, event.clientY, canvasEl.value, pan.value, scale.value)
      marquee.value = {
        ...marquee.value,
        x2: world.x,
        y2: world.y,
      }
      return
    }

    if (!draggingNodeId.value || !dragNodeStarts.value.size) return

    const dx = (event.clientX - dragStart.value.mouseX) / scale.value
    const dy = (event.clientY - dragStart.value.mouseY) / scale.value
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) dragMoved.value = true

    for (const [nodeId, start] of dragNodeStarts.value) {
      updateNodePosition(nodeId, start.x + dx, start.y + dy)
    }
  }

  function resetPointerDragState() {
    panning.value = false
    draggingNodeId.value = null
    dragNodeStarts.value = new Map()
    canvasBeforeDrag.value = null
    dragMoved.value = false
    marquee.value = null
    marqueeMode.value = 'replace'
    stopDragListeners()
  }

  function rejectSelfConnect() {
    options?.onConnectRejected?.('self')
    cancelConnect()
  }

  function completeConnectToTarget(targetNodeId: string) {
    if (!connectingFrom.value) {
      cancelConnect()
      return
    }
    if (connectingFrom.value.nodeId === targetNodeId) {
      rejectSelfConnect()
      return
    }

    const from = connectingFrom.value
    const exists = edges.value.some(
      (edge) =>
        edge.source === from.nodeId
        && edge.target === targetNodeId
        && edge.sourceHandle === from.handle,
    )
    if (!exists) {
      edges.value = [
        ...edges.value,
        {
          id: crypto.randomUUID(),
          source: from.nodeId,
          sourceHandle: from.handle,
          target: targetNodeId,
        },
      ]
    }
    cancelConnect()
  }

  function dismissConnectDropMenu() {
    connectDropMenu.value = null
    connectingFrom.value = null
    connectingPointer.value = null
    connectingSnapTargetId.value = null
  }

  function cancelConnect() {
    dismissConnectDropMenu()
    stopConnectListeners()
  }

  function onConnectMouseMove(event: MouseEvent) {
    if (!connectingFrom.value) return
    connectingPointer.value = clientToWorld(
      event.clientX,
      event.clientY,
      canvasEl.value,
      pan.value,
      scale.value,
    )
    const snap = findNearestInputPort(
      connectingPointer.value.x,
      connectingPointer.value.y,
      connectingFrom.value.nodeId,
    )
    connectingSnapTargetId.value = snap?.nodeId ?? null
  }

  function onConnectMouseUp(event: MouseEvent) {
    if (!connectingFrom.value) return

    const from = connectingFrom.value
    let targetNodeId: string | null = null

    const portEl = (event.target as HTMLElement).closest('.workflow-port-in')
    const nodeEl = portEl?.closest('[data-node-id]') as HTMLElement | null
    if (nodeEl?.dataset.nodeId) {
      targetNodeId = nodeEl.dataset.nodeId
    } else if (connectingPointer.value) {
      const snap = findNearestInputPort(
        connectingPointer.value.x,
        connectingPointer.value.y,
        from.nodeId,
      )
      if (snap) targetNodeId = snap.nodeId
    }

    if (targetNodeId) {
      if (targetNodeId === from.nodeId) {
        rejectSelfConnect()
      } else {
        completeConnectToTarget(targetNodeId)
      }
    } else if (isClientInCanvas(event.clientX, event.clientY)) {
      connectDropMenu.value = {
        clientX: event.clientX,
        clientY: event.clientY,
        world: connectingPointer.value ?? clientToWorld(
          event.clientX,
          event.clientY,
          canvasEl.value,
          pan.value,
          scale.value,
        ),
        from: { ...from },
      }
      connectingFrom.value = null
      connectingPointer.value = null
      connectingSnapTargetId.value = null
      stopConnectListeners()
      return
    } else {
      cancelConnect()
    }

    resetPointerDragState()
  }

  function stopConnectListeners() {
    document.removeEventListener('mousemove', onConnectMouseMove)
    document.removeEventListener('mouseup', onConnectMouseUp, true)
  }

  function startConnectListeners() {
    stopConnectListeners()
    document.addEventListener('mousemove', onConnectMouseMove)
    document.addEventListener('mouseup', onConnectMouseUp, true)
  }

  function onSelectStart(event: Event) {
    event.preventDefault()
  }

  function stopDragListeners() {
    document.removeEventListener('mousemove', onDocumentMouseMove)
    document.removeEventListener('mouseup', onDocumentMouseUp)
    document.removeEventListener('selectstart', onSelectStart)
  }

  function finishMarqueeSelection() {
    if (!marquee.value) return
    const { x1, y1, x2, y2 } = marquee.value
    const width = Math.abs(x2 - x1)
    const height = Math.abs(y2 - y1)
    const mode = marqueeMode.value
    if (width > 4 || height > 4) {
      applyMarqueeSelection(
        nodesInWorldRect(nodes.value, x1, y1, x2, y2),
        mode,
      )
    } else if (mode === 'replace') {
      setSelectedNodeIds([])
      selectedEdgeId.value = null
    }
    marquee.value = null
    marqueeMode.value = 'replace'
  }

  function onDocumentMouseUp() {
    if (marquee.value) finishMarqueeSelection()

    if (draggingNodeId.value && canvasBeforeDrag.value && dragMoved.value) {
      commitLayoutHistory(canvasBeforeDrag.value)
    }

    resetPointerDragState()
  }

  function startDragListeners() {
    stopDragListeners()
    window.getSelection()?.removeAllRanges()
    document.addEventListener('mousemove', onDocumentMouseMove)
    document.addEventListener('mouseup', onDocumentMouseUp)
    document.addEventListener('selectstart', onSelectStart)
  }

  function onSpaceKeyDown(event: KeyboardEvent) {
    if (event.code === 'Space' && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || (event.target instanceof HTMLElement && event.target.isContentEditable))) {
      spacePanning.value = true
    }
  }

  function onSpaceKeyUp(event: KeyboardEvent) {
    if (event.code === 'Space') spacePanning.value = false
  }

  function onCanvasEscapeKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    if (!connectingFrom.value) return
    cancelConnect()
    resetPointerDragState()
  }

  onBeforeUnmount(() => {
    stopDragListeners()
    stopConnectListeners()
    window.removeEventListener('keydown', onSpaceKeyDown)
    window.removeEventListener('keyup', onSpaceKeyUp)
    window.removeEventListener('keydown', onCanvasEscapeKey)
  })

  window.addEventListener('keydown', onSpaceKeyDown)
  window.addEventListener('keyup', onSpaceKeyUp)
  window.addEventListener('keydown', onCanvasEscapeKey)

  function focusCanvas() {
    canvasEl.value?.focus({ preventScroll: true })
  }

  function onCanvasMouseDown(event: MouseEvent) {
    if (event.button !== 0 && event.button !== 1) return
    if ((event.target as HTMLElement).closest('.workflow-canvas-toolbar, .workflow-node, .workflow-port, .workflow-edge-hit')) return

    cancelConnect()

    const usePan = event.button === 1 || spacePanning.value
    if (usePan) {
      event.preventDefault()
      panning.value = true
      panStart.value = {
        x: event.clientX,
        y: event.clientY,
        panX: pan.value.x,
        panY: pan.value.y,
      }
      startDragListeners()
      return
    }

    event.preventDefault()
    focusCanvas()
    marqueeMode.value = marqueeModeFromEvent(event)
    const world = clientToWorld(event.clientX, event.clientY, canvasEl.value, pan.value, scale.value)
    marquee.value = { x1: world.x, y1: world.y, x2: world.x, y2: world.y }
    startDragListeners()
  }

  function onCanvasMouseMove(event: MouseEvent) {
    onDocumentMouseMove(event)
  }

  function onCanvasMouseUp() {
    onDocumentMouseUp()
  }

  function onNodeMouseDown(event: MouseEvent, node: WorkflowNode) {
    if ((event.target as HTMLElement).closest('.workflow-port')) return
    if (connectingFrom.value) return

    event.stopPropagation()
    event.preventDefault()
    focusCanvas()
    panning.value = false
    marquee.value = null
    selectedEdgeId.value = null
    cancelConnect()

    if (event.shiftKey) {
      toggleNodeSelection(node.id)
    } else if (!selectedNodeIds.value.includes(node.id)) {
      setSelectedNodeIds([node.id])
    }

    const moveIds = selectedNodeIds.value.includes(node.id)
      ? [...selectedNodeIds.value]
      : [node.id]

    canvasBeforeDrag.value = snapshotCanvas()
    dragMoved.value = false
    draggingNodeId.value = node.id
    dragStart.value = { mouseX: event.clientX, mouseY: event.clientY }

    const starts = new Map<string, WorkflowPosition>()
    for (const id of moveIds) {
      const item = nodes.value.find((entry) => entry.id === id)
      if (item) starts.set(id, { ...item.position })
    }
    dragNodeStarts.value = starts
    startDragListeners()
  }

  function selectEdge(event: MouseEvent, edgeId: string) {
    event.stopPropagation()
    focusCanvas()
    panning.value = false
    marquee.value = null
    cancelConnect()
    setSelectedNodeIds([])
    selectedEdgeId.value = edgeId
  }

  function beginMarqueeSelection(clientX: number, clientY: number, mode: MarqueeMode = 'replace') {
    cancelConnect()
    focusCanvas()
    marqueeMode.value = mode
    const world = clientToWorld(clientX, clientY, canvasEl.value, pan.value, scale.value)
    marquee.value = { x1: world.x, y1: world.y, x2: world.x, y2: world.y }
    startDragListeners()
  }

  function onEdgeHitMouseDown(event: MouseEvent, edgeId: string) {
    event.stopPropagation()
    const startX = event.clientX
    const startY = event.clientY
    const modeAtStart = marqueeModeFromEvent(event)
    let marqueeStarted = false

    function onMove(moveEvent: MouseEvent) {
      if (marqueeStarted) return
      if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) return
      marqueeStarted = true
      beginMarqueeSelection(startX, startY, modeAtStart)
      onDocumentMouseMove(moveEvent)
    }

    function onUp(upEvent: MouseEvent) {
      if (!marqueeStarted) {
        selectEdge(upEvent, edgeId)
      }
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp, true)
    }

    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp, true)
  }

  function removeEdge(edgeId: string) {
    if (!edges.value.some((edge) => edge.id === edgeId)) return
    pushLayoutHistoryBeforeMutation()
    edges.value = edges.value.filter((edge) => edge.id !== edgeId)
    if (selectedEdgeId.value === edgeId) selectedEdgeId.value = null
  }

  function removeSelectedEdge() {
    if (!selectedEdgeId.value) return
    removeEdge(selectedEdgeId.value)
  }

  function startConnect(event: MouseEvent, nodeId: string, handle: string) {
    event.stopPropagation()
    event.preventDefault()
    resetPointerDragState()
    connectingFrom.value = { nodeId, handle }
    connectingPointer.value = clientToWorld(
      event.clientX,
      event.clientY,
      canvasEl.value,
      pan.value,
      scale.value,
    )
    startConnectListeners()
  }

  function removeSelectedNodes() {
    const ids = new Set(
      selectedNodeIds.value.filter((id) => {
        const node = nodes.value.find((item) => item.id === id)
        return node && node.type !== 'start' && node.type !== 'end'
      }),
    )
    if (!ids.size) return
    pushLayoutHistoryBeforeMutation()
    nodes.value = nodes.value.filter((item) => !ids.has(item.id))
    edges.value = edges.value.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target))
    setSelectedNodeIds([])
  }

  function removeSelectedNode() {
    removeSelectedNodes()
  }

  const nodeClipboard = ref<WorkflowNodeClipboard | null>(null)
  let pasteGeneration = 0

  function getCopyableSelectedNodeIds() {
    return selectedNodeIds.value.filter((id) => {
      const node = nodes.value.find((item) => item.id === id)
      return node && node.type !== 'start' && node.type !== 'end'
    })
  }

  function hasRestrictedCopySelection() {
    return selectedNodeIds.value.some((id) => {
      const node = nodes.value.find((item) => item.id === id)
      return node && (node.type === 'start' || node.type === 'end')
    })
  }

  function clearNodeClipboard() {
    nodeClipboard.value = null
    pasteGeneration = 0
  }

  function copySelectedNodes(): WorkflowCanvasCopyResult {
    const ids = new Set(getCopyableSelectedNodeIds())
    const hasRestricted = hasRestrictedCopySelection()

    if (!ids.size) {
      if (hasRestricted) {
        clearNodeClipboard()
        return 'restricted'
      }
      return 'none'
    }

    try {
      const copiedNodes = nodes.value
        .filter((node) => ids.has(node.id))
        .map((node) => cloneWorkflowNode(node))
      const copiedEdges = edges.value
        .filter((edge) => ids.has(edge.source) && ids.has(edge.target))
        .map((edge) => cloneWorkflowEdge(edge))

      nodeClipboard.value = { nodes: copiedNodes, edges: copiedEdges }
      pasteGeneration = 0
      return hasRestricted ? 'partial' : 'ok'
    } catch {
      clearNodeClipboard()
      return 'none'
    }
  }

  function pasteNodes() {
    if (!nodeClipboard.value?.nodes.length) return false

    pasteGeneration += 1
    const offset = PASTE_OFFSET * pasteGeneration

    const idMap = new Map<string, string>()
    const newNodes: WorkflowNode[] = []

    for (const node of nodeClipboard.value.nodes) {
      const newId = crypto.randomUUID()
      idMap.set(node.id, newId)
      newNodes.push({
        ...cloneWorkflowNode(node),
        id: newId,
        position: {
          x: node.position.x + offset,
          y: node.position.y + offset,
        },
      })
    }

    const newEdges: WorkflowEdge[] = nodeClipboard.value.edges.map((edge) => ({
      id: crypto.randomUUID(),
      source: idMap.get(edge.source)!,
      target: idMap.get(edge.target)!,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
    }))

    pushLayoutHistoryBeforeMutation()
    nodes.value = [...nodes.value, ...newNodes]
    edges.value = [...edges.value, ...newEdges]
    setSelectedNodeIds(newNodes.map((node) => node.id))
    selectedEdgeId.value = null
    return true
  }

  const canCopySelectedNodes = computed(() => getCopyableSelectedNodeIds().length > 0)
  const canPasteNodes = computed(() => (nodeClipboard.value?.nodes.length ?? 0) > 0)

  function addNode(
    type: WorkflowNode['type'],
    label: string,
    centerWorld?: { x: number; y: number },
  ): string | null {
    const meta = getNodeTypeMeta(type)
    if (!meta) return null
    const position = centerWorld
      ? {
          x: centerWorld.x - NODE_WIDTH / 2,
          y: centerWorld.y - NODE_HEIGHT / 2,
        }
      : {
          x: (280 - pan.value.x) / scale.value,
          y: (180 - pan.value.y) / scale.value,
        }
    const node: WorkflowNode = {
      id: crypto.randomUUID(),
      type,
      label,
      position,
      data: defaultNodeData(type),
    }
    pushLayoutHistoryBeforeMutation()
    nodes.value = [...nodes.value, node]
    setSelectedNodeIds([node.id])
    return node.id
  }

  function pickConnectDropNode(type: WorkflowNode['type'], label: string): string | null {
    const menu = connectDropMenu.value
    if (!menu) return null

    const nodeId = addNode(type, label, menu.world)
    if (!nodeId) {
      dismissConnectDropMenu()
      return null
    }

    const from = menu.from
    const exists = edges.value.some(
      (edge) =>
        edge.source === from.nodeId
        && edge.target === nodeId
        && edge.sourceHandle === from.handle,
    )
    if (!exists) {
      edges.value = [
        ...edges.value,
        {
          id: crypto.randomUUID(),
          source: from.nodeId,
          sourceHandle: from.handle,
          target: nodeId,
        },
      ]
    }

    dismissConnectDropMenu()
    return nodeId
  }

  function worldFromClient(clientX: number, clientY: number) {
    return clientToWorld(clientX, clientY, canvasEl.value, pan.value, scale.value)
  }

  function isClientInCanvas(clientX: number, clientY: number) {
    const rect = getCanvasRect(canvasEl.value)
    if (!rect) return false
    return (
      clientX >= rect.left
      && clientX <= rect.right
      && clientY >= rect.top
      && clientY <= rect.bottom
    )
  }

  function getNodesBounds() {
    if (!nodes.value.length) return null

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity

    for (const node of nodes.value) {
      minX = Math.min(minX, node.position.x)
      minY = Math.min(minY, node.position.y)
      maxX = Math.max(maxX, node.position.x + NODE_WIDTH)
      maxY = Math.max(maxY, node.position.y + NODE_HEIGHT)
    }

    const width = maxX - minX
    const height = maxY - minY
    return {
      minX,
      minY,
      maxX,
      maxY,
      width,
      height,
      centerX: minX + width / 2,
      centerY: minY + height / 2,
    }
  }

  function resetView(canvasWidth: number, canvasHeight: number) {
    scale.value = DEFAULT_SCALE
    const bounds = getNodesBounds()
    if (!bounds || canvasWidth <= 0 || canvasHeight <= 0) {
      pan.value = { x: 0, y: 0 }
      return
    }

    pan.value = {
      x: canvasWidth / 2 - bounds.centerX * DEFAULT_SCALE,
      y: canvasHeight / 2 - bounds.centerY * DEFAULT_SCALE,
    }
  }

  function setScale(nextScale: number, anchor?: { x: number; y: number }) {
    const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale))
    if (clamped === scale.value) return

    if (anchor) {
      const worldX = (anchor.x - pan.value.x) / scale.value
      const worldY = (anchor.y - pan.value.y) / scale.value
      pan.value = {
        x: anchor.x - worldX * clamped,
        y: anchor.y - worldY * clamped,
      }
    }

    scale.value = clamped
  }

  function zoom(delta: number, anchor?: { x: number; y: number }) {
    setScale(scale.value + delta, anchor)
  }

  function onCanvasWheel(event: WheelEvent) {
    const el = event.currentTarget as HTMLElement | null
    if (!el) return

    // macOS 触摸板双指捏合会触发带 ctrlKey 的 wheel 事件
    if (event.ctrlKey) {
      event.preventDefault()
      const rect = el.getBoundingClientRect()
      const anchor = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      }
      const factor = Math.exp(-event.deltaY * 0.008)
      setScale(scale.value * factor, anchor)
      return
    }

    if (event.deltaX !== 0 || event.deltaY !== 0) {
      event.preventDefault()
      pan.value = {
        x: pan.value.x - event.deltaX,
        y: pan.value.y - event.deltaY,
      }
    }
  }

  function fitViewToNodes(canvasWidth: number, canvasHeight: number, padding = 40) {
    const bounds = getNodesBounds()
    if (!bounds || bounds.width <= 0 || bounds.height <= 0 || canvasWidth <= 0 || canvasHeight <= 0) {
      pan.value = { x: 0, y: 0 }
      return
    }

    const scaleX = (canvasWidth - padding * 2) / bounds.width
    const scaleY = (canvasHeight - padding * 2) / bounds.height
    const fitScale = Math.min(scaleX, scaleY)
    const fitMinScale = 0.25
    const nextScale = Math.min(DEFAULT_SCALE, Math.max(fitMinScale, fitScale))

    scale.value = nextScale
    pan.value = {
      x: canvasWidth / 2 - bounds.centerX * nextScale,
      y: canvasHeight / 2 - bounds.centerY * nextScale,
    }
  }

  function autoLayout(canvasWidth?: number, canvasHeight?: number) {
    pushLayoutHistoryBeforeMutation()
    const viewport = canvasWidth && canvasHeight
      ? { width: canvasWidth, height: canvasHeight }
      : undefined
    const positions = computeAutoLayoutPositions(nodes.value, edges.value, viewport)
    nodes.value = nodes.value.map((node) => {
      const position = positions.get(node.id)
      return position ? { ...node, position } : node
    })
  }

  const marqueeStyle = computed(() => {
    if (!marquee.value) return null
    const { x1, y1, x2, y2 } = marquee.value
    const left = Math.min(x1, x2)
    const top = Math.min(y1, y2)
    return {
      left: `${left}px`,
      top: `${top}px`,
      width: `${Math.abs(x2 - x1)}px`,
      height: `${Math.abs(y2 - y1)}px`,
    }
  })

  return {
    pan,
    scale,
    connectingFrom,
    connectingSnapTargetId,
    connectingPreviewPath,
    connectDropMenu,
    edgePaths,
    marqueeStyle,
    marqueeActive,
    marqueeMode,
    canUndoLayout,
    canRedoLayout,
    onCanvasMouseDown,
    onCanvasMouseMove,
    onCanvasMouseUp,
    onNodeMouseDown,
    selectEdge,
    onEdgeHitMouseDown,
    removeEdge,
    removeSelectedEdge,
    startConnect,
    pickConnectDropNode,
    dismissConnectDropMenu,
    removeSelectedNode,
    removeSelectedNodes,
    copySelectedNodes,
    pasteNodes,
    canCopySelectedNodes,
    canPasteNodes,
    addNode,
    worldFromClient,
    isClientInCanvas,
    zoom,
    setScale,
    minScale: MIN_SCALE,
    maxScale: MAX_SCALE,
    resetView,
    fitViewToNodes,
    autoLayout,
    undoLayout,
    redoLayout,
    clearLayoutHistory,
    onCanvasWheel,
    focusCanvas,
    nodePortY,
    isNodeSelected(nodeId: string) {
      return selectedNodeIds.value.includes(nodeId)
    },
  }
}
