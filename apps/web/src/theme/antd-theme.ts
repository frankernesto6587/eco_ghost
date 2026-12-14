import { theme, type ThemeConfig } from 'antd';
import { palette } from './palette';

export function getAntdTheme(isDark: boolean): ThemeConfig {
  const c = palette(isDark);
  return {
    algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      fontFamily: "'Manrope', system-ui, -apple-system, sans-serif",
      fontFamilyCode: 'ui-monospace, monospace',
      colorPrimary: c.accent,
      colorLink: c.accent,
      colorInfo: c.accent,
      colorSuccess: c.pos,
      colorWarning: c.fg2,
      colorError: c.fg,
      colorTextLightSolid: c.accentInk,
      colorBgBase: c.surface,
      colorBgContainer: c.surface,
      colorBgElevated: c.surface2,
      colorBgLayout: c.bg,
      colorBorder: c.line,
      colorBorderSecondary: c.lineSoft,
      colorTextBase: c.fg,
      colorText: c.fg,
      colorTextSecondary: c.fg2,
      colorTextPlaceholder: c.fg4,
      borderRadius: 8,
      controlHeight: 38,
    },
    components: {
      Layout: { siderBg: c.surface, headerBg: c.bg, bodyBg: c.bg },
      Button: { fontWeight: 600, defaultShadow: 'none', primaryShadow: 'none' },
      Badge: { colorError: c.accent, colorBgContainer: c.surface },
      Card: { borderRadiusLG: 14 },
      Checkbox: { colorPrimary: c.accent, colorPrimaryHover: c.accent },
      DatePicker: { cellActiveWithRangeBg: c.surface3 },
    },
  };
}
