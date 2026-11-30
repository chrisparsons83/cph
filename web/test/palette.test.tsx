import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The colour tokens in web/src/styles.css, read for both themes and checked against the contrast
// thresholds of #130: text at WCAG AA 4.5:1, fills and the focus ring at 3:1, and every colour
// either a palette colour or one of its hues with only the lightness changed.

const CSS = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

/** The two palettes in #130, by name. */
const PALETTE: Record<string, string> = {
  black: '#000000',
  navy: '#14213d',
  gold: '#fca311',
  lightGrey: '#e5e5e5',
  white: '#ffffff',
  plum: '#5f0f40',
  crimson: '#9a031e',
  orange: '#fb8b24',
  burntOrange: '#e36414',
  teal: '#0f4c5c',
};

/** Hue differences under this many degrees count as the same palette hue. */
const HUE_TOLERANCE = 1.5;

/** Below this chroma a colour is a neutral, which has no hue to match. */
const NEUTRAL_CHROMA = 0.01;

/** The three warm Ticket stages must differ in OKLCH lightness by at least this much. */
const STAGE_LIGHTNESS_GAP = 0.08;

const TEXT_TOKENS = ['foreground', 'muted-foreground', 'primary', 'highlight', 'destructive', 'warning', 'success'];
const SURFACES = ['background', 'card', 'muted'];
const FILL_TOKENS = [
  'stage-planning',
  'stage-ready',
  'stage-implementing',
  'stage-in-review',
  'stage-pr-open',
  'stage-merged',
  'ring',
];
const FILL_SURFACES = ['background', 'card'];
const WARM_STAGES = ['stage-implementing', 'stage-in-review', 'stage-pr-open'];
const COLOUR_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'muted',
  'muted-foreground',
  'primary',
  'primary-foreground',
  'highlight',
  'destructive',
  'border',
  'input',
  'ring',
  'warning',
  'success',
  'stage-planning',
  'stage-ready',
  'stage-implementing',
  'stage-in-review',
  'stage-pr-open',
  'stage-merged',
];

type Linear = [number, number, number];
interface Oklch {
  L: number;
  C: number;
  H: number;
}
interface Colour {
  linear: Linear;
  oklch: Oklch;
  alpha: number;
}

function blockOf(pattern: RegExp): Map<string, string> {
  const match = pattern.exec(CSS);
  assert.ok(match, `the stylesheet has a block matching ${String(pattern)}`);
  const tokens = new Map<string, string>();
  for (const declaration of (match[1] ?? '').matchAll(/--([a-z-]+):\s*([^;]+);/g)) {
    tokens.set(declaration[1] ?? '', (declaration[2] ?? '').trim());
  }
  return tokens;
}

const LIGHT_RAW = blockOf(/^:root \{([^}]*)\}/m);
const DARK_RAW = new Map([
  ...LIGHT_RAW,
  ...blockOf(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/),
]);

function resolve(raw: Map<string, string>, name: string, seen: string[] = []): string {
  assert.ok(!seen.includes(name), `--${name} does not refer back to itself`);
  const value = raw.get(name);
  assert.ok(value !== undefined, `--${name} is defined`);
  const reference = /^var\(--([a-z-]+)\)$/.exec(value);
  return reference?.[1] ? resolve(raw, reference[1], [...seen, name]) : value;
}

function hexToLinear(hex: string): Linear {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((channel) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as Linear;
}

function linearToOklch([r, g, b]: Linear): Oklch {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  let H = (Math.atan2(bb, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    C: Math.hypot(a, bb),
    H,
  };
}

function oklchToLinear({ L, C, H }: Oklch): Linear {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function parseColour(value: string): Colour {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
  if (hex) {
    const linear = hexToLinear(`#${hex[1]}`);
    const alpha = hex[2] === undefined ? 1 : Number.parseInt(hex[2], 16) / 255;
    return { linear, oklch: linearToOklch(linear), alpha };
  }
  const oklch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/.exec(value);
  if (oklch) {
    const color = { L: Number(oklch[1]), C: Number(oklch[2]), H: Number(oklch[3]) };
    const alpha = oklch[4] === undefined ? 1 : Number(oklch[4]) / (oklch[5] === '%' ? 100 : 1);
    return { linear: oklchToLinear(color), oklch: color, alpha };
  }
  assert.fail(`${value} is a colour this test can read`);
}

/** WCAG relative luminance, with out-of-gamut channels clamped. */
function luminance(colour: Colour): number {
  const [r, g, b] = colour.linear.map((v) => Math.min(1, Math.max(0, v))) as Linear;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Colour, b: Colour): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

const THEMES = [
  ['light', LIGHT_RAW],
  ['dark', DARK_RAW],
] as const;

function colourOf(raw: Map<string, string>, name: string): Colour {
  return parseColour(resolve(raw, name));
}

for (const [theme, raw] of THEMES) {
  test(`${theme}: text tokens reach 4.5:1 on the background, card and muted surfaces`, () => {
    for (const token of TEXT_TOKENS) {
      for (const surface of SURFACES) {
        const ratio = contrast(colourOf(raw, token), colourOf(raw, surface));
        assert.ok(ratio >= 4.5, `${token} on ${surface} is ${ratio.toFixed(2)}:1, needs 4.5:1`);
      }
    }
  });

  test(`${theme}: primary-foreground reaches 4.5:1 on primary`, () => {
    const ratio = contrast(colourOf(raw, 'primary-foreground'), colourOf(raw, 'primary'));
    assert.ok(ratio >= 4.5, `primary-foreground on primary is ${ratio.toFixed(2)}:1, needs 4.5:1`);
  });

  test(`${theme}: Ticket stage colours and the focus ring reach 3:1 on the background and card`, () => {
    for (const token of FILL_TOKENS) {
      for (const surface of FILL_SURFACES) {
        const ratio = contrast(colourOf(raw, token), colourOf(raw, surface));
        assert.ok(ratio >= 3, `${token} on ${surface} is ${ratio.toFixed(2)}:1, needs 3:1`);
      }
    }
  });

  test(`${theme}: the Implementing, In review and PR open Ticket stages differ in lightness`, () => {
    for (const [i, a] of WARM_STAGES.entries()) {
      for (const b of WARM_STAGES.slice(i + 1)) {
        const gap = Math.abs(colourOf(raw, a).oklch.L - colourOf(raw, b).oklch.L);
        assert.ok(gap >= STAGE_LIGHTNESS_GAP, `${a} and ${b} differ by ${gap.toFixed(3)} in lightness, needs ${STAGE_LIGHTNESS_GAP}`);
      }
    }
  });

  test(`${theme}: every colour token is a palette colour, or a palette hue with only its lightness changed`, () => {
    const paletteHues = Object.entries(PALETTE)
      .map(([name, hex]) => ({ name, ...linearToOklch(hexToLinear(hex)) }))
      .filter((hue) => hue.C >= NEUTRAL_CHROMA);
    for (const token of COLOUR_TOKENS) {
      const { oklch, alpha } = colourOf(raw, token);
      if (oklch.C < NEUTRAL_CHROMA) continue;
      const match = paletteHues.find((hue) => hueDistance(hue.H, oklch.H) <= HUE_TOLERANCE);
      assert.ok(match, `${token} (${resolve(raw, token)}, alpha ${alpha.toFixed(2)}) has no palette hue`);
    }
  });
}
