/**
 * Device compatibility preferences.
 * Settings are stored locally per origin/device. They never grant Android permissions or
 * invent unsupported native APIs; they only adjust layout and opt out of optional modules.
 */

export const DEVICE_COMPATIBILITY_KEY = "float.device-compatibility.v1";
export const DEVICE_COMPATIBILITY_UPDATED_EVENT = "float-device-compatibility-updated";

export type CompatibilityFeature =
  | "notifications"
  | "callOverlay"
  | "deviceActions"
  | "perception"
  | "calendar"
  | "screenshot"
  | "widgets";

export type DeviceCompatibilitySettings = {
  layoutMode: "auto" | "manual";
  screenWidth: number;
  screenHeight: number;
  screenUnit: "css" | "physical";
  uiScale: number;
  disabledFeatures: CompatibilityFeature[];
};

/**
 * 大屏触屏档（平板 / 折叠屏展开态）的布局下限。
 *
 * 桌面要放下「状态栏 + 6 行图标网格 + 92px 底栏 + 上下留白」，逻辑高度至少要
 * 有 700px。旧实现只按宽度算缩放（z = 视口宽 / 390），平板横屏（如 1180×820）
 * 会得到 z≈3.03、逻辑高度只剩 270px，图标/组件/底栏全被压进 270px 里挤成一坨。
 * 所以这里同时约束高度下限；约束生效时不再横向铺满，而是让壳居中显示。
 */
const LARGE_SCREEN_MIN_LOGICAL_HEIGHT = 700;
/** 大屏触屏档的逻辑宽度上限：超过就停止拉宽，改为水平居中（两侧由页面底色填充）。 */
const LARGE_SCREEN_MAX_LOGICAL_WIDTH = 520;
/** 大屏触屏档的宽度基准（设计稿等效宽度）。 */
const LARGE_SCREEN_DESIGN_WIDTH = 390;

export const DEFAULT_DEVICE_COMPATIBILITY_SETTINGS: DeviceCompatibilitySettings = {
  layoutMode: "auto",
  screenWidth: 0,
  screenHeight: 0,
  screenUnit: "css",
  uiScale: 1,
  disabledFeatures: [],
};

const FEATURES: CompatibilityFeature[] = [
  "notifications", "callOverlay", "deviceActions", "perception", "calendar", "screenshot", "widgets",
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function loadDeviceCompatibilitySettings(): DeviceCompatibilitySettings {
  if (typeof window === "undefined") return { ...DEFAULT_DEVICE_COMPATIBILITY_SETTINGS, disabledFeatures: [] };
  try {
    const raw = window.localStorage.getItem(DEVICE_COMPATIBILITY_KEY);
    if (!raw) return { ...DEFAULT_DEVICE_COMPATIBILITY_SETTINGS, disabledFeatures: [] };
    const parsed = JSON.parse(raw) as Partial<DeviceCompatibilitySettings>;
    const disabled = Array.isArray(parsed.disabledFeatures)
      ? parsed.disabledFeatures.filter((item): item is CompatibilityFeature => FEATURES.includes(item as CompatibilityFeature))
      : [];
    return {
      layoutMode: parsed.layoutMode === "manual" ? "manual" : "auto",
      screenWidth: Number.isFinite(Number(parsed.screenWidth)) ? clamp(Number(parsed.screenWidth), 0, 10000) : 0,
      screenHeight: Number.isFinite(Number(parsed.screenHeight)) ? clamp(Number(parsed.screenHeight), 0, 20000) : 0,
      screenUnit: parsed.screenUnit === "physical" ? "physical" : "css",
      uiScale: Number.isFinite(Number(parsed.uiScale)) ? clamp(Number(parsed.uiScale), 0.75, 1.25) : 1,
      disabledFeatures: [...new Set(disabled)],
    };
  } catch {
    return { ...DEFAULT_DEVICE_COMPATIBILITY_SETTINGS, disabledFeatures: [] };
  }
}

export function saveDeviceCompatibilitySettings(settings: DeviceCompatibilitySettings): void {
  if (typeof window === "undefined") return;
  const next: DeviceCompatibilitySettings = {
    layoutMode: settings.layoutMode === "manual" ? "manual" : "auto",
    screenWidth: clamp(Number(settings.screenWidth) || 0, 0, 10000),
    screenHeight: clamp(Number(settings.screenHeight) || 0, 0, 20000),
    screenUnit: settings.screenUnit === "physical" ? "physical" : "css",
    uiScale: clamp(Number(settings.uiScale) || 1, 0.75, 1.25),
    disabledFeatures: [...new Set(settings.disabledFeatures.filter((item) => FEATURES.includes(item)))],
  };
  window.localStorage.setItem(DEVICE_COMPATIBILITY_KEY, JSON.stringify(next));
  applyDeviceCompatibilitySettings(next);
  window.dispatchEvent(new CustomEvent(DEVICE_COMPATIBILITY_UPDATED_EVENT, { detail: next }));
}

export function resetDeviceCompatibilitySettings(): void {
  saveDeviceCompatibilitySettings({ ...DEFAULT_DEVICE_COMPATIBILITY_SETTINGS, disabledFeatures: [] });
}

/**
 * 是否按「触屏手机壳」处理键盘避让（原生视口压缩同步 + 手动抬升兜底）。
 *
 * 旧实现两处都写死 `(max-width: 500px) and (hover: none) and (pointer: coarse)`：
 * 平板 / 折叠屏展开态（短边 ≥520）永远匹配不到，键盘弹出时既不同步壳高、也不抬升，
 * 输入栏被键盘压住（用户反馈的「输入框沉底」）。
 * 这里改成任何触屏设备都参与；个别 ROM 把 pointer 误报成 fine，用 maxTouchPoints 兜底。
 */
export function isTouchShellViewport(): boolean {
  if (typeof window === "undefined") return false;
  const mq = window.matchMedia;
  if (typeof mq !== "function") return false;
  if (mq("(hover: none) and (pointer: coarse)").matches) return true;
  return mq("(hover: none)").matches && (navigator.maxTouchPoints || 0) > 0;
}

export function isCompatibilityFeatureEnabled(feature: CompatibilityFeature): boolean {
  return !loadDeviceCompatibilitySettings().disabledFeatures.includes(feature);
}

/** Applies optional reference-screen sizing without changing the real device/viewport metrics. */
export function applyDeviceCompatibilitySettings(
  settings: DeviceCompatibilitySettings = loadDeviceCompatibilitySettings(),
): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const root = document.documentElement;
  const viewportWidth = Math.max(1, window.visualViewport?.width || window.innerWidth || window.screen.width || 1);
  const viewportHeight = Math.max(1, window.visualViewport?.height || window.innerHeight || window.screen.height || 1);
  const screenWidth = Math.max(1, window.screen?.width || window.innerWidth || 1);
  const screenHeight = Math.max(1, window.screen?.height || window.innerHeight || 1);
  const userScale = clamp(settings.uiScale || 1, 0.75, 1.25);
  /* 键盘压缩布局视口期间（Android interactive-widget=resizes-content），壳高由
     desktop-shell 的 useAndroidNativeKeyboardViewport 按 innerHeight 同步；
     这里若再按视口重算，会把壳高改回「完整屏高」，输入栏又沉到键盘下面。
     只更新缩放/居中，不动高度。 */
  const keyboardResizing = root.dataset.nativeKbResize === "1";
  const applyHeight = (value: string) => {
    if (!keyboardResizing) root.style.setProperty("--phone-screen-height", value);
  };
  // 居中偏移（letterbox）只属于大屏触屏档，其它分支必须清掉，避免上一轮残留。
  const clearLetterbox = () => {
    root.style.removeProperty("--compat-letterbox-x");
    root.style.removeProperty("--compat-letterbox-y");
    delete root.dataset.compatLetterbox;
  };
  /* letterbox 偏移写在「视觉像素」里：.phone-shell-wrap 的 transform 是
     translate(...) scale(z)，translate 先于 scale 应用于矩阵左乘，位移量不随
     scale 缩放，所以这里直接用视口与「缩放后壳尺寸」的差值算居中量。 */
  const setLetterbox = (logicalWidth: number, logicalHeight: number, z: number) => {
    const offsetX = Math.max(0, (viewportWidth - logicalWidth * z) / 2);
    const offsetY = Math.max(0, (viewportHeight - logicalHeight * z) / 2);
    if (offsetX > 1 || offsetY > 1) {
      root.style.setProperty("--compat-letterbox-x", Math.round(offsetX) + "px");
      root.style.setProperty("--compat-letterbox-y", Math.round(offsetY) + "px");
      root.dataset.compatLetterbox = "1";
    } else {
      clearLetterbox();
    }
  };

  if (settings.layoutMode === "manual" && settings.screenWidth >= 100 && settings.screenHeight >= 200) {
    clearLetterbox();
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const referenceWidth = settings.screenUnit === "physical" ? settings.screenWidth / dpr : settings.screenWidth;
    const referenceHeight = settings.screenUnit === "physical" ? settings.screenHeight / dpr : settings.screenHeight;
    // Change the layout coordinate space inversely to the user scale, then fit the whole
    // reference screen into the actual display. This keeps the shell within bounds at 75–125%.
    const layoutWidth = referenceWidth / userScale;
    const layoutHeight = referenceHeight / userScale;
    const fitScale = Math.min(screenWidth / layoutWidth, screenHeight / layoutHeight);
    const scale = clamp(fitScale, 0.5, 1.25);
    root.style.setProperty("--phone-screen-width", Math.round(layoutWidth) + "px");
    applyHeight(Math.round(layoutHeight) + "px");
    root.style.setProperty("--compat-layout-scale", String(scale));
  } else if (((window.matchMedia("(hover: none) and (pointer: coarse)").matches
    || (window.matchMedia("(hover: none)").matches && navigator.maxTouchPoints > 0))
    && Math.min(screenWidth, screenHeight) >= 520
    && viewportWidth / LARGE_SCREEN_DESIGN_WIDTH > 1.05)) {
    /* 大屏触屏档（平板/折叠屏展开/大屏手机，短边 >=520）。
       旧实现只按宽度算缩放（z = 视口宽 / 390），平板横屏（1180×820）得到
       z≈3.03、逻辑高度只剩 270px —— 桌面 6 行网格 + 状态栏 + 92px 底栏塞不下，
       图标/组件/底栏全挤成一坨。这里改为「先定逻辑尺寸，再等比缩放」：
         · 逻辑宽 ≥ 390（设计稿宽度）；
         · 逻辑高 ≥ 700（桌面放得下）；
         · 逻辑宽 ≤ 520（不把手机比例拉成横向大屏）。
       两条约束冲突时（横屏平板）宁可把壳缩小居中（两侧留白），也不压扁桌面。 */
    /* 注意：壳高（--phone-screen-height）覆盖整个视口，安全区由壳内 CSS 的
       env(safe-area-inset-*) 单独处理（状态栏偏移、dock 抬升）。
       这里不再扣一遍安全区，否则壳会比视口矮一截、底部出现空带。
       但安全区要算进「桌面放得下」的判断里：壳内可用于桌面网格的高度是
       逻辑高 - 安全区，安全区吃太多时网格会被压扁、底栏贴到图标上。 */
    const insets = readSafeAreaInsets();
    const safeAreaTotal = insets.top + insets.bottom;
    const minLogicalHeight = LARGE_SCREEN_MIN_LOGICAL_HEIGHT + safeAreaTotal;

    let z = Math.min(viewportWidth / LARGE_SCREEN_DESIGN_WIDTH, viewportHeight / minLogicalHeight);
    z = Math.max(0.75, z);
    let logicalWidth = Math.round(viewportWidth / z);
    let logicalHeight = Math.round(viewportHeight / z);
    if (logicalWidth > LARGE_SCREEN_MAX_LOGICAL_WIDTH) {
      // 宽度被高度下限顶得太宽：锁宽度上限，高度至少保证放得下桌面，再等比缩放居中。
      logicalWidth = LARGE_SCREEN_MAX_LOGICAL_WIDTH;
      logicalHeight = Math.max(
        minLogicalHeight,
        Math.round((viewportHeight * logicalWidth) / viewportWidth),
      );
      z = Math.min(viewportWidth / logicalWidth, viewportHeight / logicalHeight);
    }
    root.style.setProperty("--phone-screen-width", logicalWidth + "px");
    applyHeight(logicalHeight + "px");
    root.style.setProperty("--compat-layout-scale", String(z));
    // 缩放后壳没铺满视口时（横屏平板）记录居中偏移，避免壳贴在左上角。
    setLetterbox(logicalWidth, logicalHeight, z);
  } else if (Math.abs(userScale - 1) > 0.001) {
    clearLetterbox();
    root.style.setProperty("--phone-screen-width", Math.round(viewportWidth / userScale) + "px");
    applyHeight(Math.round(viewportHeight / userScale) + "px");
    root.style.setProperty("--compat-layout-scale", String(userScale));
  } else {
    clearLetterbox();
    root.style.removeProperty("--phone-screen-width");
    if (!keyboardResizing) root.style.removeProperty("--phone-screen-height");
    root.style.removeProperty("--compat-layout-scale");
  }
}

/**
 * 读取系统安全区（env(safe-area-inset-*)）的真实像素值。
 * JS 里读不到 env()，用一个隐藏探针元素的 padding 把它「量」出来。
 * 平板/刘海屏全屏时顶部和底部会吃掉几十 px，桌面可用高度必须按扣掉安全区的
 * 实际值算，否则最后一行图标和底栏会挤在一起。
 */
export function readSafeAreaInsets(): { top: number; bottom: number; left: number; right: number } {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { top: 0, bottom: 0, left: 0, right: 0 };
  }
  let probe: HTMLElement | null = document.getElementById("float-safe-area-probe");
  if (!probe) {
    // 首屏极早期调用时 body 可能还没挂上：直接返回 0，等下次（resize/挂载后）再量。
    if (!document.body) return { top: 0, bottom: 0, left: 0, right: 0 };
    probe = document.createElement("div");
    probe.id = "float-safe-area-probe";
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = [
      "position:fixed",
      "left:-10000px",
      "top:0",
      "width:0",
      "height:0",
      "visibility:hidden",
      "pointer-events:none",
      "padding-top:env(safe-area-inset-top,0px)",
      "padding-bottom:env(safe-area-inset-bottom,0px)",
      "padding-left:env(safe-area-inset-left,0px)",
      "padding-right:env(safe-area-inset-right,0px)",
    ].join(";");
    document.body.appendChild(probe);
  }
  const style = window.getComputedStyle(probe);
  const px = (value: string) => {
    const parsed = Number.parseFloat(value || "0");
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  return {
    top: px(style.paddingTop),
    bottom: px(style.paddingBottom),
    left: px(style.paddingLeft),
    right: px(style.paddingRight),
  };
}

export function readDeviceRuntimeMetrics() {
  if (typeof window === "undefined") {
    return { screenWidth: 0, screenHeight: 0, viewportWidth: 0, viewportHeight: 0, visualWidth: 0, visualHeight: 0, dpr: 1, orientation: "unknown", userAgent: "" };
  }
  return {
    screenWidth: window.screen?.width || 0,
    screenHeight: window.screen?.height || 0,
    viewportWidth: window.innerWidth || 0,
    viewportHeight: window.innerHeight || 0,
    visualWidth: Math.round(window.visualViewport?.width || window.innerWidth || 0),
    visualHeight: Math.round(window.visualViewport?.height || window.innerHeight || 0),
    dpr: window.devicePixelRatio || 1,
    orientation: window.matchMedia?.("(orientation: portrait)").matches ? "portrait" : "landscape",
    userAgent: window.navigator?.userAgent || "",
  };
}
