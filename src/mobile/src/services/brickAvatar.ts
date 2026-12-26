/**
 * The brick avatar of an agent: a small figure built from blocks, drawn from an opaque seed. Pure and deterministic, so
 * that the same seed gives the same figure on every device, and testable without a renderer. The figure is a list of
 * parts in grid units (a canvas of 16 x 22 units): the screen only maps them to rectangles.
 *
 * The seed is random at creation and carries nothing of the person; the figure represents nobody and borrows no
 * third-party character. Changing the set or the order of the draws changes every existing avatar: the golden seeds in
 * the tests make that a visible decision.
 */

export const AVATAR_CANVAS = { width: 16, height: 22 } as const;

export type BrickColorName =
  'mint' | 'cyan' | 'indigo' | 'violet' | 'magenta' | 'rose' | 'orange' | 'amber' | 'lime' | 'white' | 'slate' | 'graphite';

/** A block color: the face, a lighter top edge and a darker foot give the bevel of a real brick. */
export type BrickColor = { name: BrickColorName; base: string; light: string; shade: string };

export const BRICK_COLORS: readonly BrickColor[] = [
  { name: 'mint', base: '#5EEAD4', light: '#99F6E4', shade: '#2BB5A0' },
  { name: 'cyan', base: '#38BDF8', light: '#7DD3FC', shade: '#1D8DC4' },
  { name: 'indigo', base: '#818CF8', light: '#A5B4FC', shade: '#4F52C8' },
  { name: 'violet', base: '#A78BFA', light: '#C4B5FD', shade: '#7C5FD6' },
  { name: 'magenta', base: '#E879F9', light: '#F0ABFC', shade: '#B64CC4' },
  { name: 'rose', base: '#FB7185', light: '#FDA4AF', shade: '#D14862' },
  { name: 'orange', base: '#FB923C', light: '#FDBA74', shade: '#CC6A1E' },
  { name: 'amber', base: '#FBBF24', light: '#FDE68A', shade: '#C98F0E' },
  { name: 'lime', base: '#A3E635', light: '#D9F99D', shade: '#75AE17' },
  { name: 'white', base: '#E5E7EB', light: '#F9FAFB', shade: '#A3A8B3' },
  { name: 'slate', base: '#64748B', light: '#94A3B8', shade: '#475569' },
  { name: 'graphite', base: '#2B3140', light: '#4A5268', shade: '#161A24' }
];

export type HeadShape = 'square' | 'wide' | 'tall' | 'round';
export type EyeStyle = 'dots' | 'visor' | 'cyclops' | 'slits' | 'tall' | 'wink';
export type MouthStyle = 'none' | 'line' | 'open' | 'dot' | 'smile';
export type Accessory = 'none' | 'ears' | 'antenna' | 'cap' | 'horns' | 'crest' | 'halo';
export type Emblem = 'none' | 'bar' | 'dot' | 'plus' | 'stripe' | 'chevron';
export type ArmStyle = 'none' | 'short' | 'claw';
export type BaseStyle = 'legs' | 'wheel' | 'hover';

/** One block of the figure, in grid units; `order` is the sequence in which the figure assembles itself. */
export type BrickPart = {
  id: string;
  x: number; y: number; w: number; h: number;
  /** Corner radius, in grid units. */
  radius: number;
  fill: string;
  /** Lighter top edge and darker foot of a block; absent for flat details (face, emblem). */
  light?: string;
  shade?: string;
  /** A ring (halo): the outline is drawn with `fill` and the inside stays empty. */
  ring?: boolean;
  order: number;
};

export type BrickAvatar = {
  seed: string;
  head: { shape: HeadShape; color: BrickColorName; studs: 0 | 1 | 2 | 3 };
  eyes: EyeStyle;
  mouth: MouthStyle;
  accessory: Accessory;
  body: { color: BrickColorName; width: number; height: number; emblem: Emblem };
  arms: ArmStyle;
  base: BaseStyle;
  accent: BrickColorName;
  parts: BrickPart[];
};

const INK = '#0B0E16';
const PAPER = '#F8FAFF';

const HEADS: Record<HeadShape, { w: number; h: number; radius: number }> = {
  square: { w: 8, h: 6, radius: 0.8 },
  wide: { w: 10, h: 5, radius: 0.8 },
  tall: { w: 6, h: 7, radius: 0.8 },
  round: { w: 8, h: 6, radius: 3 }
};
const HEAD_SHAPES = Object.keys(HEADS) as HeadShape[];
const EYES: EyeStyle[] = ['dots', 'visor', 'cyclops', 'slits', 'tall', 'wink'];
const MOUTHS: MouthStyle[] = ['none', 'line', 'open', 'dot', 'smile'];
const EMBLEMS: Emblem[] = ['none', 'bar', 'dot', 'plus', 'stripe', 'chevron'];
const ARMS: ArmStyle[] = ['none', 'short', 'claw'];
const BASES: BaseStyle[] = ['legs', 'wheel', 'hover'];
const BODY_WIDTHS = [6, 8, 10];
const BODY_HEIGHTS = [4, 5, 6];
// Most figures keep their studs: they are what makes a block a block. Ornaments that sit on the head take them away.
const ACCESSORIES: Accessory[] = ['none', 'none', 'none', 'ears', 'ears', 'antenna', 'cap', 'horns', 'crest', 'halo'];
const TAKES_STUDS_AWAY: ReadonlySet<Accessory> = new Set(['antenna', 'cap', 'horns', 'crest', 'halo']);

function hashSeed(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(start: number): () => number {
  let a = start;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

/** WCAG contrast ratio of two `#rrggbb` colors, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The ink that reads best on a color: dark on light blocks and light on dark ones. */
function inkOn(background: string): string {
  return contrastRatio(INK, background) >= contrastRatio(PAPER, background) ? INK : PAPER;
}

const color = (name: BrickColorName) => BRICK_COLORS.find(c => c.name === name)!;

export function brickAvatar(seed: string): BrickAvatar {
  const rng = mulberry32(hashSeed(seed));
  for (let i = 0; i < 3; i++) rng();
  const int = (n: number) => Math.floor(rng() * n);
  const pick = <T,>(list: readonly T[]): T => list[int(list.length)];

  const shape = pick(HEAD_SHAPES);
  const headIndex = int(BRICK_COLORS.length);
  const bodyIndex = (headIndex + 1 + int(BRICK_COLORS.length - 1)) % BRICK_COLORS.length;
  let accentIndex = int(BRICK_COLORS.length);
  while (accentIndex === headIndex || accentIndex === bodyIndex) accentIndex = (accentIndex + 1) % BRICK_COLORS.length;
  const requestedStuds = (1 + int(3)) as 1 | 2 | 3;
  const eyes = pick(EYES);
  const mouth = pick(MOUTHS);
  const accessory = pick(ACCESSORIES);
  const emblem = pick(EMBLEMS);
  const arms = pick(ARMS);
  const base = pick(BASES);
  const bodyWidth = pick(BODY_WIDTHS);
  const bodyHeight = pick(BODY_HEIGHTS);
  const studs = (TAKES_STUDS_AWAY.has(accessory) ? 0 : requestedStuds) as 0 | 1 | 2 | 3;

  const head = BRICK_COLORS[headIndex];
  const body = BRICK_COLORS[bodyIndex];
  const accent = BRICK_COLORS[accentIndex];
  const parts: BrickPart[] = [];
  const brick = (id: string, c: BrickColor, x: number, y: number, w: number, h: number, radius: number, order: number) =>
    parts.push({ id, x, y, w, h, radius, fill: c.base, light: c.light, shade: c.shade, order });
  const flat = (id: string, fill: string, x: number, y: number, w: number, h: number, radius: number, order: number) =>
    parts.push({ id, x, y, w, h, radius, fill, order });

  // The figure stands on the ground of the canvas; the hover base leaves a gap under the body.
  const bodyBottom = base === 'hover' ? 20 : 19;
  const bodyTop = bodyBottom - bodyHeight;
  const bodyX = 8 - bodyWidth / 2;

  if (base === 'legs') {
    brick('leg-l', body, 4.5, 19, 3, 3, 0.4, 0);
    brick('leg-r', body, 8.5, 19, 3, 3, 0.4, 0);
  } else if (base === 'wheel') {
    brick('wheel', accent, 5, 19, 6, 3, 1.5, 0);
  } else {
    brick('hover', accent, 5, 21, 6, 1, 0.5, 0);
  }

  brick('body', body, bodyX, bodyTop, bodyWidth, bodyHeight, 0.6, 1);

  const cy = bodyTop + bodyHeight / 2;
  const emblemInk = inkOn(body.base);
  if (emblem === 'bar') flat('emblem-bar', emblemInk, 8 - bodyWidth * 0.25, cy - 0.4, bodyWidth * 0.5, 0.8, 0.4, 1);
  else if (emblem === 'dot') flat('emblem-dot', emblemInk, 8 - 0.8, cy - 0.8, 1.6, 1.6, 0.8, 1);
  else if (emblem === 'plus') {
    flat('emblem-plus-h', emblemInk, 8 - 1.3, cy - 0.4, 2.6, 0.8, 0.2, 1);
    flat('emblem-plus-v', emblemInk, 8 - 0.4, cy - 1.3, 0.8, 2.6, 0.2, 1);
  } else if (emblem === 'stripe') flat('emblem-stripe', accent.base, bodyX, bodyTop + bodyHeight * 0.6, bodyWidth, 0.9, 0, 1);
  else if (emblem === 'chevron') {
    flat('emblem-chevron-1', emblemInk, 8 - 1.6, cy - 1.3, 3.2, 0.7, 0.3, 1);
    flat('emblem-chevron-2', emblemInk, 8 - 1.1, cy - 0.45, 2.2, 0.7, 0.3, 1);
    flat('emblem-chevron-3', emblemInk, 8 - 0.6, cy + 0.4, 1.2, 0.7, 0.3, 1);
  }

  if (arms !== 'none') {
    const armHeight = arms === 'claw' ? bodyHeight - 2 : bodyHeight - 1;
    brick('arm-l', arms === 'claw' ? body : accent, bodyX - 2, bodyTop + 0.5, 2, armHeight, 0.4, 2);
    brick('arm-r', arms === 'claw' ? body : accent, bodyX + bodyWidth, bodyTop + 0.5, 2, armHeight, 0.4, 2);
    if (arms === 'claw') {
      brick('hand-l', accent, bodyX - 2, bodyTop + 0.5 + armHeight, 2, 1, 0.3, 2);
      brick('hand-r', accent, bodyX + bodyWidth, bodyTop + 0.5 + armHeight, 2, 1, 0.3, 2);
    }
  }

  const size = HEADS[shape];
  const headX = 8 - size.w / 2;
  const headY = bodyTop - size.h;
  brick('head', head, headX, headY, size.w, size.h, size.radius, 3);

  for (let i = 0; i < studs; i++) {
    const centre = studs === 1 ? 8 : studs === 2 ? 8 + (i === 0 ? -1 : 1) * size.w * 0.25 : 8 + (i - 1) * size.w * 0.3;
    brick(`stud-${i + 1}`, head, centre - 0.8, headY - 1, 1.6, 1, 0.3, 4);
  }

  if (accessory === 'ears') {
    brick('ear-l', accent, headX - 1, headY + size.h * 0.35, 1, 2.2, 0.3, 5);
    brick('ear-r', accent, headX + size.w, headY + size.h * 0.35, 1, 2.2, 0.3, 5);
  } else if (accessory === 'antenna') {
    brick('antenna-stick', accent, 7.7, headY - 3, 0.6, 3, 0.3, 5);
    brick('antenna-ball', accent, 7, headY - 4.8, 2, 2, 1, 5);
  } else if (accessory === 'cap') {
    brick('cap', accent, 8 - (size.w + 1) / 2, headY - 1, size.w + 1, 1.5, 0.5, 5);
  } else if (accessory === 'horns') {
    brick('horn-l', accent, headX, headY - 2, 1.5, 2.2, 0.4, 5);
    brick('horn-r', accent, headX + size.w - 1.5, headY - 2, 1.5, 2.2, 0.4, 5);
  } else if (accessory === 'crest') {
    brick('crest-1', accent, 7, headY - 1.5, 2, 1.5, 0.3, 5);
    brick('crest-2', accent, 7.4, headY - 3, 1.2, 1.5, 0.3, 5);
  } else if (accessory === 'halo') {
    parts.push({ id: 'halo', x: 8 - size.w * 0.45, y: headY - 2.6, w: size.w * 0.9, h: 1.4, radius: 0.7, fill: accent.base, ring: true, order: 5 });
  }

  const face = inkOn(head.base);
  const eyeY = headY + size.h * 0.32;
  const left = 8 - size.w * 0.2;
  const right = 8 + size.w * 0.2;
  if (eyes === 'dots') {
    flat('eye-l', face, left - 0.6, eyeY, 1.2, 1.2, 0.6, 6);
    flat('eye-r', face, right - 0.6, eyeY, 1.2, 1.2, 0.6, 6);
  } else if (eyes === 'visor') flat('eye-visor', face, 8 - size.w * 0.35, eyeY, size.w * 0.7, 1.3, 0.6, 6);
  else if (eyes === 'cyclops') flat('eye-cyclops', face, 8 - 1.1, eyeY - 0.3, 2.2, 2.2, 1.1, 6);
  else if (eyes === 'slits') {
    flat('eye-l', face, left - 1, eyeY + 0.2, 2, 0.7, 0.3, 6);
    flat('eye-r', face, right - 1, eyeY + 0.2, 2, 0.7, 0.3, 6);
  } else if (eyes === 'tall') {
    flat('eye-l', face, left - 0.5, eyeY - 0.3, 1, 2.2, 0.4, 6);
    flat('eye-r', face, right - 0.5, eyeY - 0.3, 1, 2.2, 0.4, 6);
  } else {
    flat('eye-l', face, left - 0.6, eyeY, 1.2, 1.2, 0.6, 6);
    flat('eye-r', face, right - 0.9, eyeY + 0.35, 1.8, 0.5, 0.25, 6);
  }

  const mouthY = headY + size.h * 0.7;
  if (mouth === 'line') flat('mouth-line', face, 8 - size.w * 0.175, mouthY, size.w * 0.35, 0.5, 0.25, 7);
  else if (mouth === 'open') flat('mouth-open', face, 8 - 1, mouthY - 0.2, 2, 1.1, 0.5, 7);
  else if (mouth === 'dot') flat('mouth-dot', face, 8 - 0.5, mouthY - 0.1, 1, 1, 0.5, 7);
  else if (mouth === 'smile') {
    flat('mouth-mid', face, 8 - 1, mouthY, 2, 0.5, 0.25, 7);
    flat('mouth-l', face, 8 - 1.6, mouthY - 0.45, 0.6, 0.6, 0.3, 7);
    flat('mouth-r', face, 8 + 1, mouthY - 0.45, 0.6, 0.6, 0.3, 7);
  }

  // Stable by order of assembly, and by the order in which the parts were added inside the same step.
  const ordered = parts.map((p, i) => ({ p, i })).sort((a, b) => a.p.order - b.p.order || a.i - b.i).map(e => e.p);
  return {
    seed, head: { shape, color: head.name, studs }, eyes, mouth, accessory,
    body: { color: body.name, width: bodyWidth, height: bodyHeight, emblem }, arms, base, accent: accent.name, parts: ordered
  };
}

const word = (random: () => number) =>
  (Math.floor(random() * 2 ** 32) % 2 ** 32).toString(16).padStart(8, '0');

/** A new opaque seed: 16 lowercase hex digits drawn only from the random source, nothing from the person. */
export function newAgentSeed(random: () => number = Math.random): string {
  return word(random) + word(random);
}

/** Two agents look alike when they share the head color, or the same eyes under the same ornament. */
function looksAlike(a: BrickAvatar, b: BrickAvatar): boolean {
  return a.head.color === b.head.color || (a.eyes === b.eyes && a.accessory === b.accessory);
}

/**
 * A seed whose figure does not look like any in the roster: the draw is repeated a bounded number of times, so a stuck
 * source or a full roster ends with the last draw instead of an endless loop.
 */
export function distinctSeed(existing: readonly string[], random: () => number = Math.random, attempts = 24): string {
  const others = existing.map(brickAvatar);
  let seed = newAgentSeed(random);
  for (let i = 1; i < attempts && others.some(o => looksAlike(brickAvatar(seed), o)); i++) seed = newAgentSeed(random);
  return seed;
}

export type AssemblyStep = {
  /** Start and end of the fall of one block, as a share (0 to 1) of the whole assembly. */
  start: number;
  end: number;
  /** How far above its place the block starts, in grid units: the higher the block, the longer the fall. */
  drop: number;
};

const WAVE_MS = 120;
const STAGGER_MS = 30;
const FALL_MS = 280;

/**
 * When each block of a figure drops into place: one wave per step of the assembly (base, body, arms, head, studs,
 * ornament, face), the blocks of a wave a little apart. One step per part, in the order of `parts`.
 */
export function assemblyPlan(parts: readonly BrickPart[]): { steps: AssemblyStep[]; totalMs: number } {
  if (parts.length === 0) return { steps: [], totalMs: 0 };
  const orders = [...new Set(parts.map(p => p.order))].sort((a, b) => a - b);
  const seen = new Map<number, number>();
  const raw = parts.map(p => {
    const wave = orders.indexOf(p.order);
    const k = seen.get(p.order) ?? 0;
    seen.set(p.order, k + 1);
    return { startMs: wave * WAVE_MS + k * STAGGER_MS, drop: 5 + wave * 0.9 };
  });
  const totalMs = Math.max(...raw.map(r => r.startMs)) + FALL_MS;
  return { steps: raw.map(r => ({ start: r.startMs / totalMs, end: (r.startMs + FALL_MS) / totalMs, drop: r.drop })), totalMs };
}

const BACK = 1.70158;
/** Ease-out with a small overshoot, like a block that clicks onto its studs. */
const backOut = (t: number) => 1 + (BACK + 1) * (t - 1) ** 3 + BACK * (t - 1) ** 2;

/**
 * The fall of one block as a few straight segments (input 0 to 1, offset in grid units, opacity): the easing is sampled
 * here, so no easing function is needed inside the animation and the native driver can play it.
 */
export function snapKeyframes(drop: number): { input: number[]; drop: number[]; opacity: number[] } {
  const input = [0, 0.3, 0.55, 0.75, 0.9, 1];
  return {
    input,
    drop: input.map(t => (t === 0 ? -drop : t === 1 ? 0 : -drop + drop * backOut(t))),
    opacity: input.map(t => Math.min(1, t / 0.3))
  };
}

/**
 * The whole timeline of one block against the single animation of the figure (0 to 1): it waits where it starts until
 * its turn, falls and snaps into place, then rests. Inputs are strictly increasing, as an interpolation needs.
 */
export function blockTimeline(step: AssemblyStep): { input: number[]; fall: number[]; opacity: number[] } {
  const keys = snapKeyframes(step.drop);
  const span = step.end - step.start;
  const input = keys.input.map(t => (t === 1 ? step.end : step.start + span * t));
  const fall = [...keys.drop];
  const opacity = [...keys.opacity];
  if (input[0] > 0) { input.unshift(0); fall.unshift(keys.drop[0]); opacity.unshift(0); }
  if (input[input.length - 1] < 1) { input.push(1); fall.push(0); opacity.push(1); }
  return { input, fall, opacity };
}

/** Whether two seeds give figures a person would take for each other (see `looksAlike`). */
export function avatarsLookAlike(a: string, b: string): boolean {
  return looksAlike(brickAvatar(a), brickAvatar(b));
}

/** A reproducible source of numbers in [0, 1) from a text: the same text always gives the same sequence. */
export function seededRandom(text: string): () => number {
  const rng = mulberry32(hashSeed(text));
  for (let i = 0; i < 3; i++) rng();
  return rng;
}

/**
 * An opaque seed (16 hex digits) derived from a text that is itself opaque, such as the key of a card. It is the way an
 * agent keeps its face across sessions until the roster is stored with a random seed on the server (#300): it reveals
 * nothing of the text and the figure is the only thing ever shown.
 */
export function seedFromText(text: string): string {
  return hashSeed(text).toString(16).padStart(8, '0') + hashSeed(text + '\u0001').toString(16).padStart(8, '0');
}
