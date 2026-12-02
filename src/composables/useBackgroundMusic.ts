import { computed, nextTick, ref } from "vue";
import { i18n } from "@/i18n";
import { translateError } from "@/i18n/utils/translate";
import { useToast } from "@/composables/useToast";
import { bridge } from "@/bridge";
import { isIpcAvailable } from "@/bridge/client";
import { DEFAULT_OFFICIAL_MUSIC } from "@shared/music/default-tracks";
import { MUSIC_FILE_EXTENSIONS } from "@shared/music/file-types";
import type {
  MusicTrack,
  MyMusicAddInput,
  MyMusicAddResult,
  MyMusicRecord,
  MyMusicUpdateInput,
  OfficialMusicTrack,
} from "@shared/music/types";

/**
 * 本文件是模块级单例（不在组件 setup 作用域内），拿不到 `useI18n()` 的 composer，
 * 因此复用 `@/i18n` 导出的全局实例做错误翻译：
 * translateError 的入参类型是按 setup 内 composer 泛型声明的，这里做一次显式桥接，
 * 不改动既有工具函数的签名（其余调用方继续按原类型使用）。
 */
const errorComposer = i18n.global as unknown as Parameters<
  typeof translateError
>[0];

/**
 * 会话区背景音乐 —— 全局单例播放器。
 *
 * 为什么要做成全局：顶部 tab（Agent / 工作流 / Git-tree / 环境-软件 / 文档-写作）在
 * App.vue 里是 `v-if / v-else-if` 切换的，模块组件会被真实卸载。若把 `<audio>` 放在
 * 某个模块内部，一切 tab 就会连带销毁播放器、音乐立刻中断。因此这里把
 * 「曲目列表 + 播放状态 + 单击/双击判定」收进模块级单例，音频元素本身挂在应用根部
 * （App.vue，整个窗口生命周期只创建一次），任何 tab 切换都不影响播放；
 * 会话区浮动列里的音乐按钮只是这个单例的「遥控器」（组件重新挂载后图标仍与真实播放状态一致）。
 *
 * ---- 曲目来源（两个真实数据源）----
 *
 *  1. 「官方推荐」：线上表 `8ForgeAi_md_music`（服务端 `8ForgeAi/music` 控制器），
 *     主进程拉取（IPC `music:list-official`）。接口不通时主进程退回内置的 8 首
 *     （shared/music/default-tracks.ts）并标记 `source='fallback'`，这里不重复兜底逻辑。
 *     这一栏是「候选池」：只能**试听**、或点「应用」收进我的音乐。
 *  2. 「我的音乐」：本机 SQLite（`~/8-forge-ai/agents/sql-DB/music.sqlite` 的 `my_music` 表），
 *     主进程独占地读写（IPC `music:list-mine` / `add-mine` / `add-mine-custom` / `remove-mine`）。
 *
 * ---- 「播放」只认我的音乐 ----
 *
 * 会话区那个音乐按钮的单击 / 双击都**只在「我的音乐」里选曲**，官方推荐不进播放队列：
 *  - 单击：播放 / 暂停我的音乐；
 *  - 双击：在我的音乐里随机换一首；
 *  - 我的音乐为空时，单击直接弹出提示弹窗（引导用户三击打开详情去添加），而不是
 *    偷偷放官方推荐的歌 —— 否则用户「自己的」列表是空的却听到声音，会以为删除没生效。
 * 官方曲目想听只能点它那行的「试听」（一次性预览，播完即停，不会接着随机下去）。
 *
 * 播放列表条目的 `id` 是**播放列表内唯一**标识：官方条目 = `trackKey`，
 * 我的音乐 = `mine-<行id>`。这样同一首歌在左右两栏各自高亮各自的行走，
 * 不会出现「点右边却亮左边」。
 */

/** 播放列表（官方全部 + 我的音乐全部），播放器与面板共用这一份。 */
const playlist = ref<MusicTrack[]>(
  DEFAULT_OFFICIAL_MUSIC.map((track) => toOfficialTrackData(track)),
);
/** 官方推荐（线上，含兜底标记）—— 面板左栏渲染用。 */
const officialTracks = ref<OfficialMusicTrack[]>(DEFAULT_OFFICIAL_MUSIC.slice());
/** 我的音乐（本机 SQLite）—— 面板右栏渲染用。 */
const myMusicRecords = ref<MyMusicRecord[]>([]);
/** 官方列表是否已从线上取过一次（避免重复请求）。 */
const officialLoaded = ref(false);
/** 官方列表当前是否为兜底数据；空串表示本次取的是线上数据。 */
const officialFallbackMessage = ref("");
/** 我的音乐是否已从库里读过一次。 */
const mineLoaded = ref(false);

/**
 * 连击判定间隔（毫秒）：单击（播放/暂停）、双击（切歌）、三击（打开音乐库）
 * 共用同一个计时窗口 —— 每次点击都先攒计数，静默超过该间隔才结算动作，
 * 这样三击不会被中途冒出来的双击事件抢先执行。
 */
const MUSIC_MULTI_CLICK_DELAY = 280;

/** 全局唯一的播放器元素引用（由 App.vue 根部那一个 `<audio>` 注册）。 */
const musicAudioEl = ref<HTMLAudioElement | null>(null);
/**
 * 当前**已装入播放器**的曲目快照（而不是「列表里的第几个」）。
 *
 * 为什么必须是快照：<audio> 的 src 是绑在它上面的。若 src 由「列表索引」推导，
 * 那么任何一次列表重建（新增/删除我的音乐、线上列表刷新）都会重算索引 ——
 * 用户删掉正在播放的那一首时，索引会指向别的行甚至越界，src 一变，正在放的歌就断了。
 * 存成快照后，列表怎么变都不影响这一首：要换歌只有明确的播放动作才会改它。
 */
const playingTrack = ref<MusicTrack | null>(null);
const musicPlaying = ref(false);
const musicLoading = ref(false);

/**
 * 默认音量：15%。
 * 背景音乐是「边听边干」的底噪，不该一开口就盖过语音播报与打字声；
 * 用户自己拖到哪里就记到哪里（下次启动沿用）。想改默认值只动这一处。
 */
const DEFAULT_MUSIC_VOLUME = 0.15;
/** 音量落盘键：下次启动沿用用户上次调好的音量。 */
const MUSIC_VOLUME_STORAGE_KEY = "8-forge-ai-music-volume";

/** 读上次存的音量（非法值 / 存储不可用时退回默认值，不抛错）。 */
function readStoredMusicVolume() {
  try {
    const raw = window.localStorage.getItem(MUSIC_VOLUME_STORAGE_KEY);
    if (raw === null) return DEFAULT_MUSIC_VOLUME;
    const value = Number(raw);
    if (!Number.isFinite(value)) return DEFAULT_MUSIC_VOLUME;
    return Math.min(1, Math.max(0, value));
  } catch {
    return DEFAULT_MUSIC_VOLUME;
  }
}

const musicVolume = ref(readStoredMusicVolume());
/** 静音前的音量：点一下静音图标、再点一下要回到原来的响度，而不是回到默认值。 */
let musicVolumeBeforeMute =
  musicVolume.value > 0 ? musicVolume.value : DEFAULT_MUSIC_VOLUME;
/** 是否静音。不做独立开关：音量拖到 0 就是静音，避免「静音了但滑杆还停在某个非零值」两套真相。 */
const musicMuted = computed(() => musicVolume.value <= 0);
/**
 * 背景音乐是否由「当前窗口」负责 —— 只有窗口 1 为 true。
 *
 * 同一进程内多开的窗口（顶部「打开新窗口」）是彼此独立的渲染进程，
 * 每个进程都会各自创建自己的 `<audio>`；若每个窗口都能播放，
 * 用户会听到多路音乐互相叠加（同一首歌错位重播）。
 * 因此这里在单例层做开关：窗口 2+ 既不显示音乐按钮、也不渲染播放器元素，
 * 并且在控制方法上再挡一道，避免（调试钩子等）绕过 UI 在非窗口 1 触发播放。
 *
 * 默认 true：非 Electron（浏览器直开）与窗口元信息尚未返回时保持原有行为，
 * 等主进程返回 windowNumber > 1 时再由 App.vue 关闭（见 loadWindowMeta）。
 */
const musicControlEnabled = ref(true);
/**
 * 是否已经选过歌（即已经开始播放过一次）。
 * 用来区分「首次播放」（随机挑一首开始，不固定第 1 首）与
 * 「暂停后继续」（保持当前曲目与进度，不重新选歌）。
 */
let musicTrackChosen = false;
/**
 * 当前播放的是不是「试听」（官方推荐的曲目）。
 *
 * 试听与「我的音乐」的区别只在播完之后：试听是临时预览，放完就停；
 * 我的音乐放完接着随机下一首（列表循环）。
 * 若试听也接着随机下去，用户关掉弹窗后会发现应用在放他并没有添加过的歌。
 */
let musicPreviewMode = false;
/** 连击结算定时器：把单击（播放/暂停）、双击（切歌）、三击（打开音乐库）攒到一起再判定。 */
let musicClickTimer: number | null = null;
/** 当前连击累计次数（结算后被清零）。 */
let musicClickCount = 0;
/** 正在拉取官方列表的进行中 Promise（并发打开面板时复用同一次请求）。 */
let officialLoading: Promise<void> | null = null;
/**
 * 「音乐」底部弹窗是否打开。
 * 放在单例里而不是组件内部：弹窗挂在 App 根部（切 tab 不会销毁），
 * 触发它的按钮却在 AgentPanel 里，两者必须共享同一份开关。
 */
const musicLibraryOpen = ref(false);
/**
 * 「我的音乐是空的，单击无法播放」的提示弹窗是否打开。
 *
 * 需求：我的音乐为空时，单击音乐按钮不该静默无声、也不该擅自播官方推荐的歌 ——
 * 而是明确告诉用户「先三击打开详情添加我的音乐」。
 * 这个开关同样放在单例里：弹窗挂在 App 根部（与曲库弹窗同一处），
 * 触发它的却是会话区那个按钮。
 */
const emptyMinePromptOpen = ref(false);
/** 「添加我的音乐」弹窗是否打开（曲库弹窗右栏的「添加」按钮触发）。 */
const addMusicOpen = ref(false);
/**
 * 正在编辑的「我的音乐」记录（null 表示这次打开是「新增」）。
 *
 * 为什么和 `addMusicOpen` 共用同一个弹窗而不是再做一张：
 * 两种操作的字段（名称 / 作者 / 模式 / 地址 / 文件）完全一样，只是标题、按钮文案
 * 与「提交后调哪个接口」不同 —— 复制一份表单组件，只会让后续每次改字段都得改两处。
 * 因此开关共用一个，靠这个 ref 区分「新增」还是「编辑」。
 *
 * 只有用户**手动添加**的曲目会进到这里（`user-url-*` / `user-file-*`，判据见
 * shared/music/track-key.ts）；从官方推荐「应用」过来的那一行界面上不给编辑按钮。
 */
const editingMusicRecord = ref<MyMusicRecord | null>(null);

/** 官方接口条目 → 播放列表条目。 */
function toOfficialTrackData(track: OfficialMusicTrack): MusicTrack {
  return {
    id: track.trackKey,
    trackKey: track.trackKey,
    name: track.name,
    artist: track.artist,
    url: track.url,
    source: "official",
  };
}

/** 「我的音乐」记录 → 播放列表条目（id 带 `mine-` 前缀，与官方条目区分开）。 */
function toMineTrackData(record: MyMusicRecord): MusicTrack {
  return {
    id: `mine-${record.id}`,
    trackKey: record.trackKey,
    name: record.name,
    artist: record.artist,
    url: record.url,
    source: "mine",
  };
}

/**
 * 重建播放列表：官方全部 + 我的音乐全部。
 *
 * 同一首歌在两边都出现时保留**两个条目**：面板左右两栏各自高亮自己那一行，
 * 这是用户能直接看懂的行为。随机切歌时靠 URL 去重（见 pickRandomMusicIndex），
 * 因此不会出现「连着放两遍同一首歌」。
 *
 * 注意：这份列表只用于「高亮 / 查找条目」，**不是播放队列**。
 * 真正的播放队列只有我的音乐（见 minePlaylist）—— 官方推荐只能试听。
 */
function rebuildPlaylist() {
  playlist.value = [
    ...officialTracks.value.map(toOfficialTrackData),
    ...myMusicRecords.value.map(toMineTrackData),
  ];
}

/**
 * 播放队列：只有「我的音乐」。
 *
 * 会话区音乐按钮的单击 / 双击都在这份列表里选曲。之所以不用上面那份合并列表：
 * 需求明确「单击/双击按本地 SQLite 的我的音乐播放」，官方推荐只是候选池；
 * 若混在一起，用户把官方曲目全部删掉后仍会听到声音，与他的操作预期相反。
 */
const minePlaylist = computed<MusicTrack[]>(() =>
  myMusicRecords.value.map(toMineTrackData),
);

/**
 * 当前曲目的播放列表 id（面板高亮用）。
 * 取的是「已装入播放器那一首」的 id，而不是列表索引 —— 列表增删不会让它漂移。
 */
const currentMusicKey = computed(() => playingTrack.value?.id ?? "");
/** 当前曲目的音频地址（绑到 App.vue 根部的 `<audio :src>`）。 */
const currentMusicUrl = computed(() => playingTrack.value?.url ?? "");

/** 把某一首设为「当前曲目」（只改快照，不涉及播放动作）。 */
function setPlayingTrack(track: MusicTrack) {
  playingTrack.value = track;
  musicTrackChosen = true;
  // 试听标记跟着曲目来源走：官方推荐=试听，我的音乐=正常循环。
  musicPreviewMode = track.source === "official";
}

const { show: showToast } = useToast();

/** 播放器元素注册（模板函数 ref）。 */
function setMusicAudioEl(el: unknown) {
  musicAudioEl.value = el instanceof HTMLAudioElement ? el : null;
  // 元素可能晚于音量设置到位（面板先渲染、<audio> 后挂载；或切窗口重建），
  // 因此注册时补一次同步，避免「滑杆显示 40% 但实际满音量」。
  if (musicAudioEl.value) musicAudioEl.value.volume = musicVolume.value;
}

/**
 * 设置背景音乐音量（0–1，面板右侧音量滑杆调用）。
 *
 * 只改 `<audio>.volume` 与单例里的状态，不涉及播放 / 暂停：
 * 用户只是调响度，不该顺带把暂停中的音乐放出来，也不该把正在播的关掉。
 *
 * `persist` 为 false 时只改内存（拖拽中每帧都会调用，没必要每帧写一次 localStorage），
 * 松手时由 commitMusicVolume 统一落盘。
 */
function setMusicVolume(value: number, persist = false) {
  const next = Math.min(1, Math.max(0, Number(value) || 0));
  if (next > 0) musicVolumeBeforeMute = next;
  musicVolume.value = next;
  if (musicAudioEl.value) musicAudioEl.value.volume = next;
  if (persist) commitMusicVolume();
}

/** 把当前音量写进 localStorage（拖动结束 / 点静音时调用）。 */
function commitMusicVolume() {
  try {
    window.localStorage.setItem(MUSIC_VOLUME_STORAGE_KEY, String(musicVolume.value));
  } catch {
    // 存储不可用（隐私模式等）时只影响「下次启动记不住音量」，不影响本次播放。
  }
}

/** 静音 / 取消静音：取消时回到静音前那一档响度。 */
function toggleMusicMute() {
  setMusicVolume(musicMuted.value ? musicVolumeBeforeMute : 0, true);
}

/**
 * 设置「本窗口是否负责背景音乐」（App.vue 拿到 windowNumber 后调用）。
 * 关闭时立即停播并释放音频，避免窗口 2+ 残留声音。
 */
function setMusicControlEnabled(enabled: boolean) {
  if (musicControlEnabled.value === enabled) return;
  musicControlEnabled.value = enabled;
  if (!enabled) {
    const audio = musicAudioEl.value;
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    musicPlaying.value = false;
    musicTrackChosen = false;
  }
}

/** 同步播放/暂停状态（音频被系统、其它组件或加载失败打断时保持图标正确）。 */
function syncMusicState() {
  const audio = musicAudioEl.value;
  musicPlaying.value = Boolean(audio && !audio.paused && !audio.ended);
}

/* -------------------------------------------------------- 数据加载 */

/**
 * 拉取官方推荐列表（线上）。
 *
 * 并发保护：面板可以反复开关，同一时刻只发一次请求；已成功取过线上数据则不再重复拉
 * （`force` 用于「打开面板时刷新」以外的场景，比如用户重新打开面板想看到最新曲目）。
 */
async function loadOfficialTracks(force = false): Promise<void> {
  if (!isIpcAvailable()) return;
  if (officialLoading) return officialLoading;
  if (officialLoaded.value && !force) return;

  officialLoading = (async () => {
    try {
      const result = await bridge.music.listOfficial();
      if (Array.isArray(result?.tracks) && result.tracks.length) {
        officialTracks.value = result.tracks;
      }
      // 兜底时把原因留在界面上（例如「接口不可用：HTTP 500」「线上列表为空」）。
      officialFallbackMessage.value =
        result?.source === "fallback" ? result.message || "" : "";
      officialLoaded.value = true;
    } catch (error) {
      // IPC 本身失败（主进程未注册该通道等）：保留内置 8 首，不打断任何功能，
      // 但把原因记下来，面板上能看出来「这不是线上数据」。
      officialFallbackMessage.value =
        error instanceof Error ? error.message : String(error);
    } finally {
      officialLoading = null;
      rebuildPlaylist();
    }
  })();

  return officialLoading;
}

/** 读取「我的音乐」（本机 SQLite）。失败只是让右栏空着，不影响播放。 */
async function loadMyMusic(): Promise<void> {
  if (!isIpcAvailable()) return;
  try {
    const records = await bridge.music.listMine();
    myMusicRecords.value = Array.isArray(records) ? records : [];
    mineLoaded.value = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return;
  }
  rebuildPlaylist();
}

/**
 * 打开弹窗 / 启动时预热曲库。
 *
 * 两栏并行拉：官方要走网络，本地库几乎瞬时，串行会让右栏白等一次网络往返。
 */
async function loadMusicLibrary(force = false): Promise<void> {
  await Promise.all([loadOfficialTracks(force), loadMyMusic()]);
}

/* -------------------------------------------------------- 播放控制 */

/**
 * 从「我的音乐」里随机挑一个曲目索引。
 *
 * 去重按**音频地址**而不是条目 id：同一首歌可能被用户用不同名字加了两次
 * （或者一次手填地址、一次选本地文件），按 id 去重会把它们当成两首，
 * 于是出现「随机切歌却切到同一首歌」。没有别的地址可选时（列表里只有一首）退化为原地重播。
 *
 * `avoidCurrent` 为 true 时会排除「当前正在播放那一首」（按 id 与 url 双重排除），
 * 保证双击切歌每次都真的换一首。
 */
function pickRandomMusicIndex(avoidCurrent = true) {
  const list = minePlaylist.value;
  const total = list.length;
  if (total <= 0) return -1;
  if (total === 1) return 0;
  if (!avoidCurrent) return Math.floor(Math.random() * total);

  const currentId = playingTrack.value?.id ?? "";
  const currentUrl = playingTrack.value?.url ?? "";
  const candidates: number[] = [];
  for (let i = 0; i < total; i += 1) {
    if (currentId && list[i].id === currentId) continue;
    if (currentUrl && list[i].url === currentUrl) continue;
    candidates.push(i);
  }
  // 列表里只有「当前这一首」的不同重复条目时，退化为任意一首（至少还能出声）。
  if (!candidates.length) return Math.floor(Math.random() * total);
  return candidates[Math.floor(Math.random() * candidates.length)];
}

/** 加载当前曲目但不自动播放（用于切换音乐后保持暂停状态）。 */
function resetMusicSource() {
  const audio = musicAudioEl.value;
  if (!audio) return;
  audio.load();
  musicPlaying.value = false;
}

/** 播放当前曲目（取最新元素引用），失败只提示、不打断会话。 */
async function playCurrentMusic() {
  const audio = musicAudioEl.value;
  if (!audio) return;
  if (!audio.getAttribute("src")) return;
  musicLoading.value = true;
  try {
    await audio.play();
    musicTrackChosen = true;
  } catch (e) {
    // 播放失败（网络 / 解码 / 自动播放策略）不打断会话，仅提示。
    const message = e instanceof Error ? e.message : String(e);
    showToast(translateError(errorComposer, message), "error");
  } finally {
    musicLoading.value = false;
  }
  syncMusicState();
}

/**
 * 换到「我的音乐」里的随机一首。
 * `resume` 为 true 时换歌后继续播放（保持「音乐不停」），
 * 为 false 时只换源、保持暂停，等用户下次点击再播。
 */
function switchToRandomMusic(resume: boolean) {
  // 我的音乐为空时双击同样给引导弹窗（否则用户会觉得「双击没反应」）。
  if (!minePlaylist.value.length) {
    emptyMinePromptOpen.value = true;
    return;
  }
  const index = pickRandomMusicIndex();
  if (index < 0) return;
  const nextTrack = minePlaylist.value[index];
  if (!nextTrack) return;
  setPlayingTrack(nextTrack);
  void nextTick(() => {
    if (!musicAudioEl.value) return;
    if (!resume) {
      resetMusicSource();
      return;
    }
    void playCurrentMusic();
  });
}

/**
 * 单击入口：播放 / 暂停「我的音乐」。
 *
 * 三种情况：
 *  1. 正在播 → 暂停；
 *  2. 暂停中且当前就是我的音乐里的某一首 → 沿原进度继续（不重新选歌）；
 *  3. 首次播放 / 上一首是「试听」的官方曲目 → 从我的音乐里随机挑一首开始。
 *
 * 「我的音乐为空」时不再静默失败，也不拿官方推荐顶上，而是弹出引导弹窗
 * （见 emptyMinePromptOpen）：用户需要知道「要先添加才能播」，否则只会以为功能坏了。
 */
async function toggleMusicPlayback() {
  if (!musicControlEnabled.value) return;
  const audio = musicAudioEl.value;
  if (!audio) return;
  if (audio.paused || audio.ended) {
    // 列表还没读过就先读一次：否则「刚启动就点播放」会被误判成「我的音乐是空的」，
    // 用户明明加过歌却收到引导弹窗。
    if (!mineLoaded.value) await loadMyMusic();
    if (!minePlaylist.value.length) {
      emptyMinePromptOpen.value = true;
      return;
    }
    const currentIsMine = playingTrack.value?.source === "mine";
    if (!musicTrackChosen || !playingTrack.value || !currentIsMine) {
      const index = pickRandomMusicIndex(false);
      const first = index >= 0 ? minePlaylist.value[index] : null;
      if (first) setPlayingTrack(first);
      await nextTick();
    }
    await playCurrentMusic();
  } else {
    audio.pause();
    syncMusicState();
  }
}

/**
 * 双击：在我的音乐里随机换一首（播放中继续播，暂停中只换源）。
 *
 * 只调用 switchToRandomMusic，**不再在这里重复判断 musicControlEnabled**：
 * 已有两道防线（App.vue 不传 src 给播放器 + toggleMusicPlayback 早退），
 * 再叠一层只是冗余（每次改动都要在多个入口同步维护同一个开关，反而更容易漏）。
 */
function switchMusicTrack() {
  // 双击也要先把列表读到：否则「启动后直接双击」会被误判成空列表而弹引导窗。
  if (!mineLoaded.value) {
    void loadMyMusic().then(() => switchMusicTrackInner());
    return;
  }
  switchMusicTrackInner();
}

function switchMusicTrackInner() {
  const audio = musicAudioEl.value;
  // 切换前记录播放状态：播放中 → 换歌后继续播；暂停中 → 只换源不自动播。
  switchToRandomMusic(Boolean(audio && !audio.paused && !audio.ended));
}

/**
 * 单曲自然播放结束。
 * 这里刻意不用 `<audio loop>`：loop 会把同一首反复重播、且不再触发 ended，
 * 与「每次都随机从列表中选择歌曲」冲突。改为播完随机换一首接着播，
 * 实现整个列表的循环播放（音乐不停），每一首都是随机选出来的。
 *
 * 例外：官方推荐的**试听**播完就停（见 musicPreviewMode）。试听是「我听一下这首」，
 * 放完接着随机放用户没添加过的歌，会让人以为播放器自己乱播。
 */
function handleMusicEnded() {
  musicPlaying.value = false;
  if (!musicAudioEl.value) return;
  if (musicPreviewMode) {
    musicPreviewMode = false;
    return;
  }
  // 播完发现列表已被清空（用户边听边删）：安静停下，不要在这种时刻弹引导窗 ——
  // 引导窗对应的是「用户主动点了播放」，而这里是自动续播失败。
  if (!minePlaylist.value.length) return;
  switchToRandomMusic(true);
}

/* -------------------------------------------------------- 曲库面板 */

/**
 * 打开 / 关闭「音乐」底部弹窗（三击音乐按钮触发）。
 * 三击的第三次点击在 handleMusicButtonClick 结算时直接走这里，
 * 因此不会在这次点击后补一个「播放/暂停」（结算时已按 count >= 3 提前 return）。
 *
 * 打开时刷新一次列表：官方曲目由线上表维护，运营改完不需要用户重启应用。
 */
function openMusicLibrary() {
  musicLibraryOpen.value = true;
  void loadMusicLibrary(true);
}

function closeMusicLibrary() {
  musicLibraryOpen.value = false;
}

/** 关闭「我的音乐为空」引导弹窗。 */
function closeEmptyMinePrompt() {
  emptyMinePromptOpen.value = false;
}

/**
 * 「我的音乐为空」弹窗里点「去添加」：关掉提示、直接打开曲库弹窗。
 *
 * 需求文案说的是「三击打开详情」，但弹窗里给一个直达入口更省事，
 * 用户不必再记手势（三击仍然有效，两处都能到）。
 */
function goToMusicLibraryFromPrompt() {
  emptyMinePromptOpen.value = false;
  openMusicLibrary();
  // 走「新增」而不是直接置 true：这条路径是从「列表为空」进来的，
  // 必须确保没有残留的编辑目标（否则弹窗会以编辑模式打开一条已不存在的记录）。
  openAddMusic();
}

function openAddMusic() {
  // 打开「添加」时清掉编辑目标：同一个弹窗要能从「编辑」状态干净地回到「新增」。
  editingMusicRecord.value = null;
  addMusicOpen.value = true;
}

/**
 * 打开「编辑我的音乐」（我的音乐行内「编辑」按钮触发，仅用户手动添加的曲目有入口）。
 *
 * 传 null 等价于「关掉编辑目标」，这里只接受真实记录：
 * 编辑弹窗要靠它回填全部字段（名称 / 作者 / 模式 / 地址），
 * 缺了就只能靠界面自己记一份 —— 那又会和单例里的列表不同步。
 */
function openEditMusic(record: MyMusicRecord) {
  editingMusicRecord.value = record;
  addMusicOpen.value = true;
}

function closeAddMusic() {
  addMusicOpen.value = false;
  editingMusicRecord.value = null;
}

/**
 * 指定播放列表里的某一首（面板里点曲名 / 「试听」时调用）。
 * `autoplay` 为 true 时立即播放；为 false 时只换源保持暂停（用户显式暂停过就不擅自出声）。
 *
 * 「试听」不需要额外参数：试听标记由 `setPlayingTrack` 按曲目来源（official / mine）自动决定，
 * 这里再传一个 preview 只会出现「来源说一套、调用方说另一套」的两种真相。
 */
function playMusicTrack(trackId: string, autoplay = true) {
  const track = playlist.value.find((item) => item.id === trackId);
  if (!track) return;
  setPlayingTrack(track);
  void nextTick(() => {
    if (!musicAudioEl.value) return;
    if (!autoplay) {
      resetMusicSource();
      return;
    }
    void playCurrentMusic();
  });
}

/**
 * 官方推荐行的「试听 / 暂停」按钮（二者互斥）。
 *
 * 判定只有两种：
 *  - 这一行正在响 → 暂停；
 *  - 其它情况（别的曲目 / 同一首但已暂停或已放完）→ 播放它。
 *
 * 同一首暂停后点「继续」也走 playMusicTrack：它只是把「当前曲目」再指一次同一首，
 * `<audio>` 的 src 没变，因此不会重新加载、进度还在原处。
 * 这样「恢复」与「换歌」只有一条路径，不必再维护分支里的状态差异。
 */
async function toggleOfficialPreview(track: OfficialMusicTrack) {
  if (!musicControlEnabled.value) return;
  // 官方条目的播放列表 id 就是 trackKey（见 toOfficialTrackData），这里不另设映射。
  const trackId = track.trackKey;
  const audio = musicAudioEl.value;
  if (currentMusicKey.value === trackId && audio && !audio.paused && !audio.ended) {
    audio.pause();
    syncMusicState();
    return;
  }
  playMusicTrack(trackId, true);
}

/** 当前这首是不是指定的曲目（面板列表里高亮「正在播放」用）。 */
function isCurrentMusicTrack(trackId: string) {
  return currentMusicKey.value === trackId;
}

/* -------------------------------------------------------- 我的音乐读写 */

/**
 * 把官方曲目加入「我的音乐」。
 * 返回 true=新加入，false=本来就有（按 trackKey 去重，与库里的唯一索引一致）。
 */
async function addTrackToMyMusic(track: OfficialMusicTrack): Promise<boolean> {
  if (!isIpcAvailable()) return false;
  const payload = {
    trackKey: track.trackKey,
    name: track.name,
    artist: track.artist,
    url: track.url,
  };
  try {
    const added = await bridge.music.addMine(payload);
    if (added) await loadMyMusic();
    return Boolean(added);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return false;
  }
}

/**
 * 从「我的音乐」移除一条。
 *
 * 如果被删的正是当前正在播放的那一首，只解除「当前条目」的绑定、
 * **不打断播放**：用户删的是列表项，不是「把音乐关掉」。
 * 播放器已加载的 src 保持不变，下一次切歌才会离开这首。
 */
async function removeTrackFromMyMusic(id: number): Promise<boolean> {
  if (!isIpcAvailable()) return false;
  try {
    const removed = await bridge.music.removeMine(id);
    if (removed > 0) await loadMyMusic();
    return removed > 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return false;
  }
}

/** 批量移除；返回实际删掉的条数。 */
async function removeTracksFromMyMusic(ids: number[]): Promise<number> {
  if (!isIpcAvailable() || !ids.length) return 0;
  try {
    const removed = await bridge.music.removeMineBatch(ids);
    if (removed > 0) await loadMyMusic();
    return removed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return 0;
  }
}

/** 官方曲目是否已经在「我的音乐」里（面板上「应用 / 已应用」按钮的判定）。 */
function isTrackInMyMusic(trackKey: string) {
  return myMusicRecords.value.some((record) => record.trackKey === trackKey);
}

/**
 * 自定义添加一首（「添加我的音乐」弹窗提交）。
 *
 * 文件模式下这里先弹系统选择框拿绝对路径，再连同名称一起交给主进程去复制入库 ——
 * 不能让渲染层的 `<input type=file>` 来干这件事：浏览器给的 `File` 没有稳定路径，
 * 主进程没法可靠地把它复制进应用数据目录（这也是需求要求「复制到软件根目录」的关键）。
 *
 * 返回 `{ ok, message }`：调用方（弹窗）据此决定关闭还是就地展示错误。
 */
async function addMusicCustom(input: MyMusicAddInput): Promise<MyMusicAddResult> {
  if (!isIpcAvailable()) {
    return { ok: false, message: "当前环境不支持添加音乐", record: null };
  }
  try {
    const result = await bridge.music.addMineCustom(input);
    if (result?.ok) await loadMyMusic();
    return result ?? { ok: false, message: "添加失败", record: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return { ok: false, message, record: null };
  }
}

/**
 * 编辑「我的音乐」的一条（仅用户手动添加的曲目）。
 *
 * 与新增的差异都在主进程处理（换源 / 换文件 / 旧副本清理），这里只负责
 * 调接口 + 重新读库 + 让播放器与界面上的高亮跟着新的名称 / 地址走。
 *
 * 编辑的正好是**正在播放的那一首**时要分两种情况：
 *  - 只改名 / 作者 → 不碰播放器，歌继续放（用户点的是「改个名字」，不该顺手把音乐停掉）；
 *  - 换了地址 / 文件 → 必须跟着换 src：主进程已经把旧副本删了（换源时那份文件已无人引用），
 *    播放器继续指向旧地址只会放不出来。此时按「原先是播是停」恢复，不是从头硬播。
 */
async function updateMusicCustom(id: number, input: MyMusicUpdateInput): Promise<MyMusicAddResult> {
  if (!isIpcAvailable()) {
    return { ok: false, message: "当前环境不支持编辑音乐", record: null };
  }
  try {
    const result = await bridge.music.updateMine(id, input);
    if (result?.ok) {
      await loadMyMusic();
      const current = playingTrack.value;
      const record = result.record;
      if (current && record && current.id === `mine-${id}`) {
        const sourceChanged = current.url !== record.url;
        playingTrack.value = {
          ...current,
          trackKey: record.trackKey,
          name: record.name,
          artist: record.artist,
          url: record.url,
        };
        if (sourceChanged) {
          const audio = musicAudioEl.value;
          const wasPlaying = Boolean(audio && !audio.paused && !audio.ended);
          void nextTick(() => {
            if (!musicAudioEl.value) return;
            if (wasPlaying) void playCurrentMusic();
            else resetMusicSource();
          });
        }
      }
    }
    return result ?? { ok: false, message: "编辑失败", record: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return { ok: false, message, record: null };
  }
}

/**
 * 弹系统文件选择框挑一首本地音频，返回绝对路径（用户取消返回空串）。
 *
 * 后缀白名单来自共享层（shared/music/file-types.ts）：主进程入库校验用的是同一份，
 * 两处各写一份必然会在某次改动后不一致（选了能通过对话框但被入库拒绝的文件）。
 */
async function pickLocalMusicFile(): Promise<string> {
  if (!isIpcAvailable()) return "";
  try {
    const picked = await bridge.app.pickFile({
      filters: [{ name: "音频文件", extensions: MUSIC_FILE_EXTENSIONS }],
    });
    return typeof picked === "string" ? picked : "";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(translateError(errorComposer, message), "error");
    return "";
  }
}

/* -------------------------------------------------------- 连击入口 */

/**
 * 音乐按钮的单击 / 双击 / 三击统一入口。
 *
 * 为什么不直接依赖原生 @dblclick：三击时浏览器会先派发一次 dblclick，
 * 双击动作（切歌）就会抢在第三下之前执行。这里改为自己攒点击次数：
 * 每次点击计数 +1 并重置计时器，静默超过判定间隔后按最终次数结算 ——
 * 1 次＝播放/暂停，2 次＝随机切歌，3 次（及以上）＝打开音乐库。
 */
function handleMusicButtonClick() {
  musicClickCount += 1;
  if (musicClickTimer !== null) window.clearTimeout(musicClickTimer);
  musicClickTimer = window.setTimeout(() => {
    musicClickTimer = null;
    const count = musicClickCount;
    musicClickCount = 0;
    if (count >= 3) {
      openMusicLibrary();
      return;
    }
    if (count === 2) {
      switchMusicTrack();
      return;
    }
    void toggleMusicPlayback();
  }, MUSIC_MULTI_CLICK_DELAY);
}

/**
 * 保留原「双击」入口做兼容：等价于再补一次点击计数。
 * 模板已去掉 @dblclick（统一走 handleMusicButtonClick 攒次数），这里的实现
 * 保证老调用方（调试钩子等）仍然表现为「切歌」语义。
 */
function handleMusicButtonDoubleClick() {
  if (musicClickTimer !== null) {
    window.clearTimeout(musicClickTimer);
    musicClickTimer = null;
  }
  musicClickCount = 0;
  switchMusicTrack();
}

/**
 * 全局背景音乐控制器：所有调用方共享同一份状态与同一个播放器元素
 * （App.vue 的根部 `<audio>` 注册进来；各模块的按钮只是遥控器）。
 */
export function useBackgroundMusic() {
  return {
    playlist,
    minePlaylist,
    officialTracks,
    myMusicRecords,
    officialLoaded,
    officialFallbackMessage,
    mineLoaded,
    musicPlaying,
    musicLoading,
    musicVolume,
    musicMuted,
    musicControlEnabled,
    musicLibraryOpen,
    emptyMinePromptOpen,
    addMusicOpen,
    editingMusicRecord,
    currentMusicUrl,
    currentMusicKey,
    setMusicAudioEl,
    setMusicVolume,
    commitMusicVolume,
    toggleMusicMute,
    setMusicControlEnabled,
    syncMusicState,
    toggleMusicPlayback,
    switchMusicTrack,
    handleMusicEnded,
    pickRandomMusicIndex,
    handleMusicButtonClick,
    handleMusicButtonDoubleClick,
    openMusicLibrary,
    closeMusicLibrary,
    closeEmptyMinePrompt,
    goToMusicLibraryFromPrompt,
    openAddMusic,
    openEditMusic,
    closeAddMusic,
    playMusicTrack,
    toggleOfficialPreview,
    isCurrentMusicTrack,
    loadMusicLibrary,
    loadOfficialTracks,
    loadMyMusic,
    addTrackToMyMusic,
    addMusicCustom,
    updateMusicCustom,
    pickLocalMusicFile,
    removeTrackFromMyMusic,
    removeTracksFromMyMusic,
    isTrackInMyMusic,
  };
}
