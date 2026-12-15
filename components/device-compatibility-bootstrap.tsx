"use client";

import { useEffect } from "react";
import {
  applyDeviceCompatibilitySettings,
  DEVICE_COMPATIBILITY_UPDATED_EVENT,
  loadDeviceCompatibilitySettings,
} from "@/lib/device-compatibility";

/** Installs local layout overrides globally, not only while the settings page is open. */
export function DeviceCompatibilityBootstrap() {
  useEffect(() => {
    const apply = () => applyDeviceCompatibilitySettings(loadDeviceCompatibilitySettings());
    apply();
    window.addEventListener(DEVICE_COMPATIBILITY_UPDATED_EVENT, apply);
    window.addEventListener("resize", apply);
    window.addEventListener("orientationchange", apply);
    /* 进入/退出全屏（浏览器 Fullscreen API、PWA display-mode 变化）时视口尺寸会变，
       但部分 Android WebView 只发 fullscreenchange、不发 resize：
       不补这两个监听，全屏后壳仍按「非全屏的宽高」算缩放，
       桌面图标/组件/底栏就会挤在一起。 */
    document.addEventListener("fullscreenchange", apply);
    document.addEventListener("webkitfullscreenchange", apply);
    window.visualViewport?.addEventListener("resize", apply);
    return () => {
      window.removeEventListener(DEVICE_COMPATIBILITY_UPDATED_EVENT, apply);
      window.removeEventListener("resize", apply);
      window.removeEventListener("orientationchange", apply);
      document.removeEventListener("fullscreenchange", apply);
      document.removeEventListener("webkitfullscreenchange", apply);
      window.visualViewport?.removeEventListener("resize", apply);
    };
  }, []);
  return null;
}
