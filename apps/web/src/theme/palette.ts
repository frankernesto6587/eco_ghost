// El mismo color sRGB sirve para CSS, Ant Design y los gráficos de canvas.
export const emerald = '#48D597';

const dark = {
  isDark: true,
  bg: '#080808', surface: '#141414', surface2: '#1d1d1d', surface3: '#292929',
  line: '#383838', lineSoft: '#282828',
  fg: '#e0e0e0', fg2: '#c0c0c0', fg3: '#a1a1a1', fg4: '#909090',
  accent: emerald, accentInk: '#08140f',
  pos: emerald, neg: '#c3c3c3', fx: '#ababab',
  categorical: [emerald, '#c4c4c4', '#81a294', '#999999', '#89e5bc', '#dedede', '#778f84', '#888888'],
};

const light: typeof dark = {
  isDark: false,
  bg: '#ededed', surface: '#fafafa', surface2: '#f2f2f2', surface3: '#e2e2e2',
  line: '#c7c7c7', lineSoft: '#dedede',
  fg: '#151515', fg2: '#363636', fg3: '#555555', fg4: '#646464',
  accent: '#087247', accentInk: '#f8f8f8',
  pos: '#087247', neg: '#383838', fx: '#535353',
  categorical: ['#087247', '#333333', '#426859', '#626262', '#16764f', '#252525', '#465f54', '#686868'],
};

export const palette = (isDark: boolean) => isDark ? dark : light;

export function applyPalette(isDark: boolean) {
  const root = document.documentElement;
  root.dataset.theme = isDark ? 'dark' : 'light';
  const colors = palette(isDark);
  for (const [key, value] of Object.entries(colors)) {
    if (typeof value !== 'string') continue;
    const name = key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    root.style.setProperty('--eco-' + name, value);
  }
  colors.categorical.forEach((color, index) => root.style.setProperty('--eco-cat-' + (index + 1), color));
}
