/* Founders Office — themes.
 *
 * Ported from "Founders Office App.dc.html". The palette is authored once, in cool
 * paper; every other theme is a hue/saturation rotation of it. Neutrals take on the
 * theme's paper hue at matched luminance (so text contrast survives the rotation),
 * the teal family becomes the theme's accent, and the other semantic hues only lean.
 *
 * Both surfaces read from here — the CSS custom properties the chrome is built on,
 * and the canvas floor, which asks for FOTheme.tint() as it paints. One theme, one
 * office, floor included.
 */
(function () {
  'use strict';

  function hex2hsl(x) {
    const r = parseInt(x.slice(1, 3), 16) / 255, g = parseInt(x.slice(3, 5), 16) / 255, b = parseInt(x.slice(5, 7), 16) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    let h = 0, s = 0;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > .5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
    }
    return [h, s, l];
  }
  function hsl2hex(h, s, l) {
    h = ((h % 360) + 360) % 360; s = Math.max(0, Math.min(1, s)); l = Math.max(0, Math.min(1, l));
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
    const seg = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6];
    return '#' + seg.map((v) => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  function relLum(hex) {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4)));
    return .2126 * c[0] + .7152 * c[1] + .0722 * c[2];
  }
  // Pick the lightness whose luminance matches the original, so contrast survives a hue change.
  function lumMatch(h, s, l0, target) {
    let lo = 0, hi = 1, out = hsl2hex(h, s, l0);
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2;
      out = hsl2hex(h, s, mid);
      if (relLum(out) > target) hi = mid; else lo = mid;
    }
    return out;
  }
  function retint(hex, T) {
    if (!T) return hex;
    const [h, s, l] = hex2hsl(hex);
    if (s <= .13) {
      const k = l > .85 ? 1 : l > .5 ? .78 : .5;
      // Hold perceived luminance, not HSL lightness — warm hues read lighter at the
      // same L and would quietly drop text contrast.
      return lumMatch(T.nH, T.nS * k, l + (l > .5 ? T.warm * .02 : 0), relLum(hex));
    }
    if (h >= 172 && h <= 208) return hsl2hex(T.aH, s * T.aSat, l);
    // Antria's brand ACCENT is OLIVE (hue ~55–100), not the authored teal. Treat that
    // band as the accent family too, so it fully rotates to the theme accent (warm-paper
    // → terracotta) instead of merely leaning. Leaf-green success (hue ~110–150) is OUTSIDE
    // this band and keeps its green via the gentle lean below.
    if (h >= 55 && h <= 100) return hsl2hex(T.aH, s * T.aSat, l);
    const d = ((T.aH - h + 540) % 360) - 180;
    return hsl2hex(h + d * (T.pull == null ? .25 : T.pull) + T.hShift, s * T.aSat, l);
  }

  // Cool paper is the authored base; the rest are rotations of it.
  const THEMES = {
    'cool-paper':   null,
    'warm-paper':   { nH: 40,  nS: .30, warm: .06, aH: 19,  hShift: 4,   aSat: .86, pull: .12 },
    'slate-ink':    { nH: 222, nS: .10, warm: 0,   aH: 228, hShift: 8,   aSat: .82, pull: .12 },
    'sage-studio':  { nH: 86,  nS: .16, warm: .02, aH: 152, hShift: -10, aSat: .85, pull: .12 },
    'clay-dusk':    { nH: 16,  nS: .20, warm: .05, aH: 352, hShift: -12, aSat: .9,  pull: .12 },
  };

  // Antria warm-paper + olive base. Default theme uses these verbatim; the four alt
  // themes still derive as hue/luminance rotations of this base.
  const BASE_VARS = {
    '--c01': '#FCFBFA', '--c02': '#6E7A4E', '--c03': '#4F5838', '--c04': '#E7EADF', '--c05': '#E2DDD4',
    '--c06': '#141311', '--c07': '#F1EEE8', '--c08': '#E7E2DA', '--c09': '#6B655D', '--c10': '#2A2724',
    '--c11': '#F5F2EC', '--c12': '#35322D', '--c13': '#EAE5DD', '--c14': '#D8D2C8', '--c15': '#A39C92',
    '--c16': '#EAE5DD', '--c17': '#8C867C', '--c18': '#9A7B37', '--c19': '#4A453E', '--c20': '#CBC3B4',
    '--c21': '#EDE9E1', '--c22': '#4F7A52', '--c23': '#FFFFFF', '--c24': '#DAD3C6', '--c25': '#3A362F',
    '--c26': '#746E65', '--c27': '#D2CBBF', '--c28': '#EEEAE2', '--c29': '#DDEAEC', '--c30': '#BFD9DD',
    '--c31': '#E6EDE4', '--c32': '#D8E1D6', '--c33': '#4F7A52', '--c34': '#8A857B', '--c35': '#35322D',
    '--c36': '#C4C8BC', '--c37': '#746E65', '--c38': '#F5F1E7', '--c39': '#EAE3D2', '--c40': '#E4DCCB',
    '--c41': '#F1EBDC', '--c42': '#5E6440', '--c43': '#A7C3C8', '--c44': '#E4EEEF', '--c45': '#A8563A',
    '--c46': '#167C8C', '--c47': '#E3ECE3', '--c48': '#E9E4DC', '--c49': '#C79A8C', '--c50': '#F7F4EE',
    '--c51': '#EBD9D0', '--c52': '#7A4F42', '--c53': '#167C8C', '--c54': '#E5EAE0', '--c55': '#A8B194',
    '--c56': '#F2E7E1',
  };

  let current = 'cool-paper';
  let T = null;
  let memo = new Map();
  const listeners = [];

  // Canvas asks for colours here. Memoised — the floor repaints many times a second.
  function tint(hex) {
    if (!T) return hex;
    let v = memo.get(hex);
    if (v === undefined) { v = retint(hex, T); memo.set(hex, v); }
    return v;
  }

  function apply(name) {
    if (!(name in THEMES)) name = 'cool-paper';
    current = name; T = THEMES[name]; memo = new Map();

    const el = document.getElementById('fo-theme-vars');
    if (!T) {
      // Cool paper is what styles.css already ships in :root. Injecting it again would
      // out-specify the dark-mode block, so the base theme adds nothing and clears the
      // attribute — which is also what re-enables "follow the OS" dark mode.
      if (el) el.remove();
      document.documentElement.removeAttribute('data-theme');
    } else {
      let css = '';
      for (const k in BASE_VARS) css += k + ':' + retint(BASE_VARS[k], T) + ';';
      const style = el || document.createElement('style');
      if (!el) { style.id = 'fo-theme-vars'; document.head.appendChild(style); }
      style.textContent = ':root{' + css + '}';
      document.documentElement.setAttribute('data-theme', name);
    }

    listeners.forEach((fn) => { try { fn(name); } catch (e) { /* a listener must never break the theme */ } });
  }

  window.FOTheme = {
    THEMES, apply, tint, retint,
    name: () => current,
    onChange: (fn) => { listeners.push(fn); },
  };
})();
