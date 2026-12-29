/**
 * Blitz 的 flatbuffers 协议最小移植（对应 blitz-asar 的
 * src/gameHandlers/flatbuffers/{index.js, generated/flatbuffers-lol/*}）。
 *
 * 只移植我们用的三种消息，线格式与 Blitz 逐字节一致（同一个 flatbuffers 25.1.24）：
 *  - "1000"/"1004"：generateJson —— JSON 文本塞进 JsonCommand 表，identifier 作为
 *    buffer 的根表名写进头部（Blitz 的 generateJson 原样移植）；
 *  - "1001"：generateOverlaySettings —— Configs 完整表（36 字段 + 14 张间接表）。
 *    Blitz 即使全关也显式写每个字段；schema 里 enabled 的默认值是 true，而「缺表」
 *    会让 DLL 读到 null —— 实测（2026-12-29 DLL 日志）缺表会让 DLL 在游戏 running
 *    时去初始化 ward_recommended 等特性、抛异常把整个覆盖层退出（quit_blitz_overlay），
 *    评级永远画不出来。所以照 Blitz 全写，只有 arenaAugments 跟参数走。
 * 读侧（parseJson / parseArenaAugmentsSettings）只给单测做往返验证用。
 *
 * 字段编号依据（Blitz 生成代码）：
 *  - JsonCommand：startObject(1)，字段 0 = rawText(string)，vtable 偏移 4；
 *  - ArenaAugments：startObject(1)，字段 0 = enabled(int8，默认 true)，vtable 偏移 4；
 *  - Configs：startObject(36)，arenaAugments = addFieldOffset(14, ...)，vtable 偏移 4+2*14=32。
 */
import flatbuffers from 'flatbuffers';

const { Builder, ByteBuffer } = flatbuffers;

/** flatbuffers 是 CJS 包（Object.defineProperty 导出），用默认导入；实例类型反推 */
type BuilderInstance = InstanceType<typeof Builder>;

/** flatbuffers 25.1.24 的 .d.ts 缺这几个 Builder 方法（运行时存在），补声明；
 *  布尔字面量也要写成 0/1（.d.ts 里参数是 number） */
interface BuilderExtras {
  startVector(elemSize: number, numElems: number, alignment: number): void;
  endVector(): number;
  addFieldInt32(id: number, value: number, defaultValue: number): void;
  addFieldFloat32(id: number, value: number, defaultValue: number): void;
}
type BuilderFull = BuilderInstance & BuilderExtras;

/** JsonCommand.createJsonCommand 移植 */
const createJsonCommand = (builder: BuilderInstance, rawTextOffset: number): number => {
  builder.startObject(1);
  builder.addFieldOffset(0, rawTextOffset, 0);
  return builder.endObject();
};

/** ArenaAugments.createArenaAugments 移植 */
const createArenaAugments = (builder: BuilderInstance, enabled: boolean): number => {
  builder.startObject(1);
  builder.addFieldInt8(0, enabled ? 1 : 0, 1);
  return builder.endObject();
};

/** 与 Blitz 的 dataBuffer().bytes().slice(position()) 完全一致 */
const finishSliced = (builder: BuilderInstance, rootOffset: number, identifier: string): Uint8Array => {
  builder.finish(rootOffset, identifier);
  return builder.dataBuffer().bytes().slice(builder.dataBuffer().position());
};

/**
 * JSON 数据消息（"1000" offsets / "1004" augments）。对应 Blitz 的 generateJson。
 * 数据为空时返回 null（Blitz 同样跳过发送）。
 */
export const generateJson = (identifier: string, jsonData: unknown): Uint8Array | null => {
  if (!jsonData) {
    return null;
  }
  const builder = new Builder();
  const root = createJsonCommand(builder, builder.createString(JSON.stringify(jsonData)));
  return finishSliced(builder, root, identifier);
};

/**
 * 空字节向量（元素宽 1：int8/uint8）
 */
const createEmptyByteVector = (builder: BuilderFull): number => {
  builder.startVector(1, 0, 1);
  return builder.endVector();
};

/** 空字向量（元素宽 4：int32/offset） */
const createEmptyWordVector = (builder: BuilderFull): number => {
  builder.startVector(4, 0, 4);
  return builder.endVector();
};

/** 单布尔字段的表（SupportItem / ItemDifference）：字段 0 enabled，关 */
const createEnabledTable = (builder: BuilderFull): number => {
  builder.startObject(1);
  builder.addFieldInt8(0, 0, 1);
  return builder.endObject();
};

/** FeatureTimer{enabled, alwaysVisible}：关 */
const createFeatureTimer = (builder: BuilderFull): number => {
  builder.startObject(2);
  builder.addFieldInt8(0, 0, 1);
  builder.addFieldInt8(1, 1, 1);
  return builder.endObject();
};

/** PlayerDifference{enabled, showAllies, yourPerspective}：关 */
const createPlayerDifference = (builder: BuilderFull): number => {
  builder.startObject(3);
  builder.addFieldInt8(0, 0, 1);
  builder.addFieldInt8(1, 1, 1);
  builder.addFieldInt8(2, 1, 1);
  return builder.endObject();
};

/** SkillRecommended{enabled, displayType, order 向量}：关 + 空向量 */
const createSkillRecommended = (builder: BuilderFull): number => {
  const orderOffset = createEmptyByteVector(builder);
  builder.startObject(3);
  builder.addFieldInt8(0, 0, 1);
  builder.addFieldInt8(1, 0, 0);
  builder.addFieldOffset(2, orderOffset, 0);
  return builder.endObject();
};

/** JunglePath{enabled, path 向量, displayType}：关 + 空向量 + detailed(1) */
const createJunglePath = (builder: BuilderFull): number => {
  const pathOffset = createEmptyWordVector(builder);
  builder.startObject(3);
  builder.addFieldInt8(0, 0, 1);
  builder.addFieldOffset(1, pathOffset, 0);
  builder.addFieldInt8(2, 1, 1);
  return builder.endObject();
};

/** ObjectiveNotifications{enabled, durationMs, reminderTimesMs 向量, size}：关 + 空向量 + large(2) */
const createObjectiveNotifications = (builder: BuilderFull): number => {
  const reminderOffset = createEmptyWordVector(builder);
  builder.startObject(4);
  builder.addFieldInt8(0, 0, 1);
  builder.addFieldInt32(1, 10000, 10000);
  builder.addFieldOffset(2, reminderOffset, 0);
  builder.addFieldInt8(3, 2, 2);
  return builder.endObject();
};

/** Benchmark{championTexture 向量, playerRole, playerVersusType, playerVersusIndex}：空向量 + top(0) + none(0) + 0 */
const createBenchmark = (builder: BuilderFull): number => {
  const textureOffset = createEmptyByteVector(builder);
  builder.startObject(4);
  builder.addFieldOffset(0, textureOffset, 0);
  builder.addFieldInt8(1, 0, 0);
  builder.addFieldInt8(2, 0, 0);
  builder.addFieldInt32(3, 0, 0);
  return builder.endObject();
};

/** BenchmarkSettings{enabled + 6 个显示开关 + csDisplayType/Unit}：全关 + detailed(2)/per_min(1) */
const createBenchmarkSettings = (builder: BuilderFull): number => {
  builder.startObject(9);
  builder.addFieldInt8(0, 0, 0);
  builder.addFieldInt8(1, 0, 0);
  builder.addFieldInt8(2, 0, 0);
  builder.addFieldInt8(3, 0, 0);
  builder.addFieldInt8(4, 0, 0);
  builder.addFieldInt8(5, 0, 0);
  builder.addFieldInt8(6, 0, 0);
  builder.addFieldInt8(7, 2, 2);
  builder.addFieldInt8(8, 1, 1);
  return builder.endObject();
};

/** WardRecommended{enabled, standard, range, alwaysVisible}：关，其余取 schema 默认值 */
const createWardRecommended = (builder: BuilderFull): number => {
  builder.startObject(4);
  builder.addFieldInt8(0, 0, 1);
  builder.addFieldInt8(1, 1, 1);
  builder.addFieldFloat32(2, 3000.0, 3000.0);
  builder.addFieldInt8(3, 1, 1);
  return builder.endObject();
};

/**
 * 覆盖层设置消息（"1001"）：完整 Configs 表（对应 Blitz 的 generateOverlaySettings）。
 * 36 个字段 + 14 张间接表全部显式写入 —— 缺表时 DLL 读到 null、实测会当「默认开」去
 * 初始化特性并抛异常退出整个覆盖层（见文件头注释）；只有 arenaAugments 跟参数走，
 * 其余特性全关。
 *
 * 标量必须跟 Blitz 实发值一致（2026-12-29 第五次验证）：Blitz 的 ui_scale 应用默认
 * 1.0、bgTransparency 应用默认 85、game_resolution_x/y 是游戏窗口实际尺寸（asar
 * overlaySettings.js L175-182）。注意 flatbuffers 的 addField*(id, value, defaultValue)
 * 在 value==defaultValue 时跳过字段，而这几项的 schema 默认值都是 0（configs.js）——
 * 写 0 或被跳过会让 DLL 读到 0：评级徽章缩成零尺寸/坐标映射失效，查找全部命中
 * （无 Invalid augment 日志）但屏幕上什么都看不见。
 */
export const generateOverlaySettings = (
  identifier: string,
  arenaAugmentsEnabled: boolean,
  gameResolution: { width: number; height: number } | null = null
): Uint8Array => {
  const builder = new Builder() as unknown as BuilderFull;
  // 子表先建（父表用偏移引用），与 Blitz 的构造顺序一致
  const arena = createArenaAugments(builder, arenaAugmentsEnabled);
  const benchmark = createBenchmark(builder);
  const benchmarkSettings = createBenchmarkSettings(builder);
  const support = createEnabledTable(builder);
  const skill = createSkillRecommended(builder);
  const playerDifference = createPlayerDifference(builder);
  const healthTimers = createFeatureTimer(builder);
  const jungleTimers = createFeatureTimer(builder);
  const ultimateTimers = createFeatureTimer(builder);
  const trinketReminder = createFeatureTimer(builder);
  const junglePath = createJunglePath(builder);
  const objectiveNotifications = createObjectiveNotifications(builder);
  const wardRecommended = createWardRecommended(builder);
  const itemDifference = createEnabledTable(builder);
  // 父表：36 个字段全部显式写
  builder.startObject(36);
  builder.addFieldInt8(0, 0, 0); // userPro
  builder.addFieldInt32(1, 0, 0); // mainHotkey
  builder.addFieldInt8(2, 0, 0); // mainWindowHideSimplified
  builder.addFieldInt8(3, 1, 1); // mainWindowAlwaysVisible
  builder.addFieldInt8(4, 1, 1); // mainWindowClickThrough
  builder.addFieldInt32(5, 5000, 5000); // mainWindowFadeTime
  builder.addFieldFloat32(6, 85.0, 0.0); // bgTransparency（Blitz 应用默认 85；schema 默认 0，必须显式写）
  builder.addFieldFloat32(7, 0.0, 0.0); // bgHoverTransparency（应用默认也是 0，跳过等价）
  builder.addFieldFloat32(8, 1.0, 0.0); // uiScale（Blitz 应用默认 1.0；schema 默认 0 —— 写 0 或缺字段都会让徽章缩成零尺寸）
  builder.addFieldInt8(9, 0, 0); // uiLock
  builder.addFieldInt32(10, 0, 0); // uiPositionX
  builder.addFieldInt32(11, 0, 0); // uiPositionY
  builder.addFieldInt32(12, gameResolution?.width ?? 0, 0); // gameResolutionX（schema 默认 0；拿到实际窗口尺寸就显式写）
  builder.addFieldInt32(13, gameResolution?.height ?? 0, 0); // gameResolutionY
  builder.addFieldOffset(14, arena, 0); // arenaAugments
  builder.addFieldOffset(15, benchmark, 0); // benchmark
  builder.addFieldOffset(16, benchmarkSettings, 0); // benchmarkSettings
  builder.addFieldOffset(17, support, 0); // supportItem
  builder.addFieldOffset(18, skill, 0); // skillRecommended
  builder.addFieldOffset(19, playerDifference, 0); // playerDifference
  builder.addFieldOffset(20, healthTimers, 0); // healthTimers
  builder.addFieldOffset(21, jungleTimers, 0); // jungleTimers
  builder.addFieldOffset(22, ultimateTimers, 0); // ultimateTimers
  builder.addFieldOffset(23, trinketReminder, 0); // trinketReminder
  builder.addFieldOffset(24, junglePath, 0); // junglePath
  builder.addFieldOffset(25, objectiveNotifications, 0); // objectiveNotifications
  builder.addFieldOffset(26, wardRecommended, 0); // wardRecommended
  builder.addFieldOffset(27, itemDifference, 0); // itemDifference
  builder.addFieldInt8(28, 0, 0); // skillUi
  builder.addFieldInt8(29, 0, 0); // skillUiAram
  builder.addFieldInt8(30, 0, 0); // skillUiLock
  builder.addFieldInt32(31, 0, 0); // skillUiPositionX
  builder.addFieldInt32(32, 0, 0); // skillUiPositionY
  builder.addFieldInt32(33, 0, 0); // skillUiHotkeyInteractive
  builder.addFieldInt8(34, 0, 0); // skillUiAlwaysVisible
  builder.addFieldInt32(35, 0, 0); // skillUiAlwaysInteractive
  const root = builder.endObject();
  return finishSliced(builder, root, identifier);
};

// ===================== 读侧（仅单测） =====================

const normalizeIdentifier = (raw: string | null): string | null => {
  if (!raw) {
    return null;
  }
  const cleaned = raw.replace(/\0+$/, '').trim();
  return cleaned || null;
};

/** 解析 JsonCommand 消息：buffer identifier + JSON 文本 */
export const parseJson = (buffer: Uint8Array): { identifier: string | null; text: string | null } => {
  const bb = new ByteBuffer(buffer);
  const identifier = normalizeIdentifier(bb.getBufferIdentifier());
  const rootPos = bb.readInt32(bb.position()) + bb.position();
  const offset = bb.__offset(rootPos, 4); // 字段 0（rawText）的 vtable 偏移
  return { identifier, text: offset ? bb.__string(rootPos + offset) : null };
};

/** 解析设置消息：arenaAugments.enabled + 间接表在不在 + 关键标量（单测验证） */
export const parseArenaAugmentsSettings = (
  buffer: Uint8Array
): {
  identifier: string | null;
  enabled: boolean | null;
  /** 字段 26（wardRecommended）/ 字段 20（healthTimers）的间接表在不在 */
  wardTablePresent: boolean;
  healthTablePresent: boolean;
  /** 字段 8（uiScale）/ 字段 12、13（gameResolutionX/Y）：必须与 Blitz 实发一致 */
  uiScale: number | null;
  gameResolutionX: number | null;
  gameResolutionY: number | null;
} => {
  const bb = new ByteBuffer(buffer);
  const identifier = normalizeIdentifier(bb.getBufferIdentifier());
  const rootPos = bb.readInt32(bb.position()) + bb.position();
  const offset = bb.__offset(rootPos, 32); // 字段 14（arenaAugments）的 vtable 偏移
  const wardOffset = bb.__offset(rootPos, 56); // 字段 26（wardRecommended）
  const healthOffset = bb.__offset(rootPos, 44); // 字段 20（healthTimers）
  const uiScaleOffset = bb.__offset(rootPos, 20); // 字段 8（uiScale）
  const resXOffset = bb.__offset(rootPos, 28); // 字段 12（gameResolutionX）
  const resYOffset = bb.__offset(rootPos, 30); // 字段 13（gameResolutionY）
  const uiScale = uiScaleOffset ? bb.readFloat32(rootPos + uiScaleOffset) : null;
  const gameResolutionX = resXOffset ? bb.readInt32(rootPos + resXOffset) : null;
  const gameResolutionY = resYOffset ? bb.readInt32(rootPos + resYOffset) : null;
  if (!offset) {
    return {
      identifier,
      enabled: null,
      wardTablePresent: !!wardOffset,
      healthTablePresent: !!healthOffset,
      uiScale,
      gameResolutionX,
      gameResolutionY
    };
  }
  const tablePos = bb.__indirect(rootPos + offset);
  const enabledOffset = bb.__offset(tablePos, 4); // ArenaAugments 字段 0（enabled）
  return {
    identifier,
    enabled: enabledOffset ? !!bb.readInt8(tablePos + enabledOffset) : true,
    wardTablePresent: !!wardOffset,
    healthTablePresent: !!healthOffset,
    uiScale,
    gameResolutionX,
    gameResolutionY
  };
};
