import type { RuntimeEvent } from '../../../shared/runtime/events'

/**
 * 运行时事件的批量落盘器。
 *
 * 背景：AI 对话流式输出时，每个 model chunk 都会触发一次 recordRuntimeEvent → 同步写 SQLite。
 * 思考/文本分片密集时，主线程被无数个小同步写库叠加拖成持续转圈。这里把落盘改为：
 *  - 内存缓冲 + 定时/定量批量 flush（避免每 chunk 一次同步 IO）
 *  - 所有 DB 操作统一在同一个后台队列中串行执行，绝不阻塞主线程
 *  - 失败时退避重试，降低瞬时锁竞争导致的事件丢失
 *
 * 注意：seq 分配与 live fan-out 仍在调用方（recordRuntimeEvent）同步完成，
 * 本类只负责「落盘」这一可延迟的部分，因此不会改变事件顺序语义。
 */

export type BatchFlushSink = (events: RuntimeEvent[]) => void

const DEFAULT_FLUSH_INTERVAL_MS = 120
const DEFAULT_MAX_BUFFER = 256
const DEFAULT_MAX_RETRIES = 3
const RETRY_BASE_DELAY_MS = 12

export class RuntimeEventWriter {
  private buffer: RuntimeEvent[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushing = false
  private pendingFlush: Promise<void> | null = null
  private disposed = false
  private paused = false
  private retries = 0

  private readonly sink: BatchFlushSink
  private readonly flushIntervalMs: number
  private readonly maxBuffer: number
  private readonly maxRetries: number

  constructor(options: {
    sink: BatchFlushSink
    flushIntervalMs?: number
    maxBuffer?: number
    maxRetries?: number
  }) {
    this.sink = options.sink
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  }

  /** 入队一个事件；达到缓冲阈值时立即触发一次 flush。 */
  push(event: RuntimeEvent): void {
    if (this.disposed) return
    this.buffer.push(event)
    // 清理期间只缓冲、不调度落盘：连接正在被切换，此刻写库会落到旧库文件上。
    if (this.paused) return
    if (this.buffer.length >= this.maxBuffer) {
      this.scheduleFlush(0)
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.flush()
      }, this.flushIntervalMs)
    }
  }

  /** 立即把当前缓冲写入 DB（幂等；若正在 flush 则返回当前 flush 的 Promise）。 */
  flush(): Promise<void> {
    if (this.pendingFlush) return this.pendingFlush
    if (this.disposed || this.paused) return Promise.resolve()

    this.clearTimer()
    const batch = this.buffer
    this.buffer = []
    if (!batch.length) return Promise.resolve()

    this.flushing = true
    this.pendingFlush = this.runSink(batch)
      .catch((error) => {
        // 彻底失败时回填缓冲，避免事件丢失；下一次 flush 会重试。
        if (!this.disposed && this.buffer.length < this.maxBuffer) {
          this.buffer.unshift(...batch)
        }
        console.warn('[runtime-event-writer] flush failed:', error)
      })
      .finally(() => {
        this.flushing = false
        this.pendingFlush = null
        if (this.buffer.length && !this.disposed) {
          this.scheduleFlush(this.flushIntervalMs)
        }
      })
    return this.pendingFlush
  }

  /** 排空所有缓冲（async）+ 强制落盘，供进程退出前调用。 */
  async drainAndFlush(): Promise<void> {
    await this.flush()
  }

  /**
   * 同步强制落盘当前缓冲。因为 sink 是同步调用，这里可以直接写入，不引入异步等待。
   * 用途：在读取/重放事件（loadRuntimeEventsSince / highestRuntimeSeq）前，
   * 确保刚生产但尚未触发后台定时 flush 的事件立即可见，避免读到旧 seq 索引。
   */
  flushSync(): void {
    if (this.disposed) return
    this.clearTimer()
    const batch = this.buffer
    this.buffer = []
    if (!batch.length) return
    try {
      this.sink(batch)
      this.retries = 0
    } catch (error) {
      if (!this.disposed && this.buffer.length < this.maxBuffer) {
        this.buffer.unshift(...batch)
      }
      console.warn('[runtime-event-writer] flushSync failed:', error)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
  }

  /**
   * 暂停落盘：「清除缓存」换库期间必须停止一切 DB 写入。
   *
   * 换库会关闭当前连接并让新库占位，若此时后台定时器恰好触发 flush，
   * 就会写到已被改名的旧库上，甚至把刚清掉的日志写回新库。
   * 暂停期间事件仍留在缓冲里（seq 已在调用方分配），恢复后照常落地。
   */
  pauseForClear(): void {
    this.paused = true
    this.clearTimer()
  }

  /** 清理完成、库已重新打开后恢复落盘。 */
  resumeAfterClear(): void {
    this.paused = false
    if (this.buffer.length && !this.disposed) this.scheduleFlush(this.flushIntervalMs)
  }

  get size(): number {
    return this.buffer.length
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, delayMs)
  }

  private clearTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }

  private runSink(batch: RuntimeEvent[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let attempt = 0
      const attemptOnce = (): void => {
        attempt += 1
        try {
          this.sink(batch)
          this.retries = 0
          resolve()
        } catch (error) {
          if (attempt >= this.maxRetries) {
            this.retries = 0
            reject(error)
            return
          }
          setTimeout(attemptOnce, RETRY_BASE_DELAY_MS * attempt)
        }
      }
      attemptOnce()
    })
  }
}
