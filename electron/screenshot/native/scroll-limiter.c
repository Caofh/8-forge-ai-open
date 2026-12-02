// 限速器（原生）。由主进程在滚动截屏开始时拉起、结束时杀掉。
//
// 用途：滚动截屏要求「相邻两帧必须有重叠」，也就是真实滚动速度必须有上限 ——
// 一帧的时间窗内滚过的距离不能接近帧高，否则中间那段内容系统从未缓存过，
// 任何算法都补不回来。
//
// 为什么必须用原生而不是 osascript(JXA)：JXA 里 `CGEventTapCreate` 会返回成功，
// 但回调永远收不到事件（C 函数指针无法从 JXA 传入）。实测 JXA 版本 SEEN=0，
// 原生版本 SEEN=20/CLAMPED=20。
//
// 用法：scroll-limited <最大速度px/s> <允许的突增px>
//   stdout 打印 "READY" 表示已开始拦截；SIGTERM 退出。
//   带 OUR_MAGIC 标记的事件是自动滚动自己注入的，**直接放行**（否则会把自己的注入掐掉）。
#include <ApplicationServices/ApplicationServices.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/** 与主进程约定的标记：`kCGEventSourceUserData` 低 32 位等于它 → 我们自己的注入。 */
static const int64_t OUR_MAGIC = 0x464F5247; /* 'FORG' */

/**
 * 长驻的滚轮注入器。
 *
 * ── 为什么注入要搬到这里 ────────────────────────────────────────────────
 * 旧实现每次注入都 fork 一个 `osascript`（JXA + `CGEventPostToPid`），由
 * `forwardWheel` 按 100ms 的节拍驱动。那条路有两个无法回避的缺陷：
 *
 * 1. **抑制间隔设不住**。CoreGraphics 在每投递一个 Quartz 事件后，会在随后一段时间里
 *    丢弃用户真实的本地硬件事件（鼠标移动 / 键盘）。系统查的是**全局**默认值
 *    （`CGSetLocalEventsSuppressionInterval`，默认 0.25 秒）。旧实现只把它设在
 *    一个 `kCGEventSourceStatePrivate` 的 source 上，而那个 source 属于一个只活 30ms
 *    的子进程 —— 进程退出，设置一起消失。250ms > 100ms 的注入间隔，抑制窗口首尾
 *    重叠、永不结束，用户在这段时间里甩鼠标，移动事件被系统连续吞掉：
 *    **指针看着还在，但完全不动**，停止注入后还要等最后几个窗口过期 —— 就是那 1~2 秒。
 * 2. **100ms 一个进程**。实测单次 30ms、峰值 RSS 20MB；在 10Hz 下持续制造 fork 抖动，
 *    而这恰好发生在抓帧最吃紧的时候。
 *
 * 现在注入走这个常驻进程：抑制间隔在启动时**全局**归零一次，滚轮通过 stdin 的
 * 一行命令触发（`W <pid> <x> <y> <pixels>`），不再有任何 per-injection 的进程开销。
 *
 * ── 为什么用 `CGEventPostToPid` 而不是 `CGEventPost(kCGHIDEventTap)` ──────
 * 后者会把事件携带的坐标当成新的**物理光标位置**（实测：warp 到 700,500 后连发 5 次，
 * 光标被拽到事件坐标 140,140）。用户会看到指针被从手里抢走。定向投递绕开
 * 「光标在哪」这件事。
 */
static CGEventSourceRef gInjSource = NULL;

/**
 * 限速参数。`volatile`：`R` 命令在 stdin 线程里写、`onScroll` 的 tap 回调在主线程里读。
 * 单个 double 的赋值在 arm64 / x86-64 上不会撕裂，因此不需要锁。
 */
static volatile double gRate = 300.0;
static volatile double gBurst = 120.0;
static volatile double gBudget = 120.0;
static CFTimeInterval gLast = 0;
static volatile sig_atomic_t gStop = 0;

static void onSignal(int sig) {
  (void)sig;
  gStop = 1;
}

static CGEventRef onScroll(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *refcon) {
  if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
    /* 系统会把响应慢的 tap 关掉：必须重新启用，否则限速静默失效。 */
    CGEventTapEnable((CFMachPortRef)refcon, true);
    return event;
  }
  if (type != kCGEventScrollWheel) return event;

  int64_t userData = CGEventGetIntegerValueField(event, kCGEventSourceUserData);
  if ((userData & 0xFFFFFFFFLL) == (OUR_MAGIC & 0xFFFFFFFFLL)) return event;

  CFTimeInterval now = CFAbsoluteTimeGetCurrent();
  double elapsed = now - gLast;
  if (elapsed < 0) elapsed = 0;
  gLast = now;
  gBudget += elapsed * gRate;
  if (gBudget > gBurst) gBudget = gBurst;

  int64_t pointDelta = CGEventGetIntegerValueField(event, kCGScrollWheelEventPointDeltaAxis1);
  double need = fabs((double)pointDelta);
  /* 没有 point delta（老式鼠标只给行数）→ 不能判断，放行以免把正常滚动全掐死。 */
  if (need < 1e-6) return event;

  if (need <= gBudget) {
    gBudget -= need;
    return event;
  }

  /* 超出预算：只放行预算允许的那部分，剩下的像素直接扣掉。 */
  int64_t sign = pointDelta > 0 ? 1 : -1;
  int64_t allowed = (int64_t)floor(gBudget);
  gBudget = 0;
  if (allowed <= 0) {
    /* 预算耗尽 → 这一次滚动整个吞掉（返回 NULL 即不再向下传递）。 */
    return NULL;
  }
  CGEventSetIntegerValueField(event, kCGScrollWheelEventPointDeltaAxis1, sign * allowed);
  CGEventSetIntegerValueField(event, kCGScrollWheelEventFixedPtDeltaAxis1,
                              (int64_t)llround((double)(sign * allowed) * 65536.0));
  /* line-based delta 也要同步缩放，否则部分 App（按行滚动的）仍会按原速滚。 */
  int64_t lineDelta = CGEventGetIntegerValueField(event, kCGScrollWheelEventDeltaAxis1);
  if (lineDelta != 0) {
    int64_t lineAllowed = (int64_t)llround(fabs((double)lineDelta) * ((double)allowed / need));
    if (lineAllowed < 1) lineAllowed = 1;
    CGEventSetIntegerValueField(event, kCGScrollWheelEventDeltaAxis1,
                                lineDelta > 0 ? lineAllowed : -lineAllowed);
  }
  return event;
}

/**
 * 注入一次滚轮。
 *
 * 必须在**主线程**上调用：CoreGraphics 的事件投递与 RunLoop 绑定，从别的线程发虽然
 * 也能送达，但抑制窗口的计时归属会变得不可预期。
 *
 * `pixels` 沿用 DOM 约定（正 = 向下），CoreGraphics 的滚轮符号与之相反，所以取负。
 */
static void injectWheel(pid_t pid, double x, double y, double pixels) {
  if (pid <= 0 || pixels == 0) return;
  /**
   * 像素单位而不是行单位：行单位会让系统按行高二次换算，注入量就不等于真实滚动量。
   * `-pixels` 是符号适配（见函数说明）。
   */
  CGEventRef event = CGEventCreateScrollWheelEvent(gInjSource, kCGScrollEventUnitPixel, 1,
                                                  (int32_t)(-pixels));
  if (!event) return;
  /**
   * 事件坐标给一个位于选区里的点：部分应用（分栏布局）会用它决定滚哪个子视图。
   * 定向投递不会把它变成光标位置 —— 这正是必须用 `CGEventPostToPid` 的原因。
   */
  CGPoint point = { x, y };
  CGEventSetLocation(event, point);
  /** 打 OUR_MAGIC 标记：万一这条事件也流经我们自己的 tap，不会被自己掐掉。 */
  CGEventSetIntegerValueField(event, kCGEventSourceUserData, OUR_MAGIC);
  CGEventPostToPid(pid, event);
  CFRelease(event);
}

/**
 * 读 stdin 的命令行。
 *
 * 协议（一行一条，空格分隔）：
 *   `W <pid> <x> <y> <pixels>`  注入一次滚轮
 *   `R <rate> <burst>`          运行时改限速值与 burst
 *   `Q`                          退出（与 SIGTERM 等价）
 *
 * 用 `getline` 阻塞读取：这个线程除了等命令什么都不做，阻塞是它应有的状态。
 * 主线程继续跑 RunLoop 处理 event tap 与注入计时，两者互不干扰。
 */
static void *commandLoop(void *arg) {
  (void)arg;
  char *line = NULL;
  size_t cap = 0;
  ssize_t len;
  while ((len = getline(&line, &cap, stdin)) > 0) {
    if (len == 0) continue;
    if (line[0] == 'Q') break;
    /**
     * `R <rate> <burst>`：运行时改限速。
     *
     * ── 为什么必须支持运行时改 ────────────────────────────────────────────
     * 限速值原本在 `spawn` 时按「帧高」定死，前提是「真实周期 = 抓帧间隔 + 固定的
     * 25ms 处理耗时」。但实测处理耗时随画布高度从 43ms 涨到 159ms（预览编码是主因），
     * 于是真实周期远超设计值，每帧实际滚过 40~57% 帧高（预算 35%），重叠塌陷。
     *
     * 主进程现在每帧量一次处理耗时并据此重算速率，用这条命令下发。两个值都在主线程
     * 之外的 tap 回调里读，故用 volatile 的 double 写入 + 直接赋值（单个 double 的
     * 撕裂在 arm64/x86-64 上不会发生）。
     */
    if (line[0] == 'R') {
      double newRate = 0, newBurst = 0;
      if (sscanf(line + 1, "%lf %lf", &newRate, &newBurst) != 2) continue;
      if (!(newRate > 0) || !(newBurst > 0)) continue;
      gRate = newRate;
      gBurst = newBurst;
      /** 预算按新 burst 重新夹紧，避免旧的超额预算让「改完之后第一下」仍然太大。 */
      if (gBudget > gBurst) gBudget = gBurst;
      continue;
    }
    if (line[0] != 'W') continue;
    long pid = 0;
    double x = 0, y = 0, pixels = 0;
    /**
     * 解析失败就跳过这一条，不退出：主进程偶尔发一条坏命令（例如退出竞态里写了一半）
     * 不该把整个限速器带走 —— 那会让滚动瞬间恢复到不受限的速度。
     */
    if (sscanf(line + 1, "%ld %lf %lf %lf", &pid, &x, &y, &pixels) != 4) continue;
    /**
     * `injectWheel` 必须在主线程调用（见它的注释），这里把调用**派发**过去而不是
     * 直接调用。用 `CFRunLoopPerformBlock` 而不是 `dispatch_async`：前者排进主线程
     * 已经跑着的那个 RunLoop，不需要额外引入 libdispatch。
     */
    double *args = malloc(sizeof(double) * 4);
    if (!args) continue;
    args[0] = (double)pid;
    args[1] = x;
    args[2] = y;
    args[3] = pixels;
    CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, ^{
      injectWheel((pid_t)args[0], args[1], args[2], args[3]);
      free(args);
    });
    CFRunLoopWakeUp(CFRunLoopGetMain());
  }
  free(line);
  gStop = 1;
  CFRunLoopStop(CFRunLoopGetMain());
  return NULL;
}

int main(int argc, char **argv) {
  if (argc >= 2) gRate = atof(argv[1]);
  if (argc >= 3) gBurst = atof(argv[2]);
  if (gRate <= 0 || gBurst <= 0) {
    fprintf(stderr, "bad args\n");
    return 1;
  }
  gBudget = gBurst;
  gLast = CFAbsoluteTimeGetCurrent();
  signal(SIGTERM, onSignal);
  signal(SIGINT, onSignal);

  /**
   * ── 抑制间隔必须在这里、全局地归零 ────────────────────────────────────
   * 这一句是这个进程存在的**首要理由**（完整动机见文件顶部 `gInjSource` 那段注释）。
   *
   * 两个都设：
   *   1. `CGSetLocalEventsSuppressionInterval(0)` —— 全局默认值。系统在「注入之后要不要
   *      压掉本地硬件事件」这件事上查的就是它，而不是某个 source 自己的属性。
   *   2. 注入用的 source 也设一遍，并显式放行本地鼠标 / 键盘 —— 不同 macOS 版本对
   *      「source 属性是否覆盖全局值」的处理不一致，两步都做且都无副作用。
   *
   * 不设的后果是可观测的：注入节拍 100ms、抑制窗口 250ms，窗口首尾重叠永不结束，
   * 用户一滚鼠标就完全不跟手，停手后还要再等 1~2 秒。
   */
  CGSetLocalEventsSuppressionInterval(0.0);
  gInjSource = CGEventSourceCreate(kCGEventSourceStatePrivate);
  if (gInjSource) {
    CGEventSourceSetLocalEventsSuppressionInterval(gInjSource, 0.0);
    CGEventSourceSetLocalEventsFilterDuringSuppressionState(
        gInjSource,
        kCGEventFilterMaskPermitLocalMouseEvents | kCGEventFilterMaskPermitLocalKeyboardEvents,
        kCGEventSuppressionStateSuppressionInterval);
  }

  CFMachPortRef tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap,
                                       kCGEventTapOptionDefault,
                                       CGEventMaskBit(kCGEventScrollWheel), onScroll, NULL);
  /**
   * ── tap 建不起来不等于「这个进程没用」──────────────────────────────────
   * 旧实现在这里直接 `return 2`。但本进程现在还要承担**滚轮注入**（见 `injectWheel`），
   * 而注入与限速是两件独立的事：限速靠 `CGEventTap`（需要辅助功能权限），注入靠
   * `CGEventPostToPid`（同样需要权限，但由系统单独判定）。
   *
   * 直接退出会让「权限刚好够注入、不够 tap」这类情形彻底失去转发能力 —— 而转发是
   * 滚动截屏的核心动作（光标停在预览/遮罩上滚动时必须能把滚动送给目标应用）。
   * 所以这里降级：报 `LIMIT_OFF` 让主进程知道「只注入、不限速」，然后继续跑。
   */
  int limiting = 1;
  if (!tap) {
    limiting = 0;
    printf("LIMIT_OFF\n");
    fflush(stdout);
  } else {
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, tap, 0);
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
    CGEventTapEnable(tap, true);
  }
  /**
   * 命令线程在 READY 之前起：主进程一收到 READY 就可能立刻发 `W` 命令，
   * 那时读线程必须已经就位，否则第一下会在管道里等（容量够，不会丢，但没必要）。
   */
  pthread_t cmdThread;
  int threadErr = pthread_create(&cmdThread, NULL, commandLoop, NULL);
  if (threadErr != 0) {
    /**
     * 线程起不来就等于「注入不可用」。此时**仍然要报 READY**：限速是独立的功能，
     * 不能因为注入不可用就让滚动完全不限速（那会让拼接更容易丢内容）。
     * 主进程侧靠 `W` 命令的返回发现注入不可用并降级。
     */
    fprintf(stderr, "CMDLINE_UNAVAILABLE\n");
  }
  printf("READY\n");
  fflush(stdout);

  while (!gStop) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, false);
  }
  if (threadErr == 0) pthread_join(cmdThread, NULL);
  if (gInjSource) CFRelease(gInjSource);
  return 0;
}
