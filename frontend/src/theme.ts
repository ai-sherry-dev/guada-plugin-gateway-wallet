import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue';

/**
 * 判断宿主当前是不是暗色主题。
 *
 * 玻璃质感需要半透明底色，必须知道明暗；宿主用 `html[data-theme=x]` 标主题，但皮肤包可以自定义
 * 主题名，光看属性名判断不了。所以优先读宿主 `--gd-color-*` token 的计算值算亮度，
 * 读不到再退回 `data-theme` 名称与系统偏好。（与 cpa-quota 同一套判定）
 */
function parseRgb(value: string): [number, number, number] | null {
  const s = String(value || '').trim();
  const hex = s.match(/^#([0-9a-f]{3,6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length === 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    return null;
  }
  const fn = s.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i);
  return fn ? [Number(fn[1]), Number(fn[2]), Number(fn[3])] : null;
}

export function detectHostDark(): boolean {
  try {
    const cs = getComputedStyle(document.documentElement);
    for (const name of ['--gd-color-surface', '--gd-color-bg', '--gd-color-text']) {
      const rgb = parseRgb(cs.getPropertyValue(name));
      if (!rgb) continue;
      const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
      return name.endsWith('text') ? lum > 0.5 : lum < 0.5;
    }
  } catch {
    /* 非浏览器环境 */
  }
  const attr = `${document.documentElement.getAttribute('data-theme') || ''} ${String((window as any).__GuaDaShared__?.runtime?.theme || '')}`;
  if (/dark|dusk|night|black|deep/i.test(attr)) return true;
  if (/light|day|white/i.test(attr)) return false;
  return !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}

export function useHostTheme(): { isDark: Ref<boolean> } {
  const isDark = ref(false);
  let observer: MutationObserver | null = null;
  const shared = (window as any).__GuaDaShared__;

  onMounted(() => {
    isDark.value = detectHostDark();
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        isDark.value = detectHostDark();
      });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    }
  });
  watch(
    () => shared?.runtime?.theme,
    () => {
      isDark.value = detectHostDark();
    },
  );
  onUnmounted(() => {
    observer?.disconnect();
    observer = null;
  });
  return { isDark };
}
