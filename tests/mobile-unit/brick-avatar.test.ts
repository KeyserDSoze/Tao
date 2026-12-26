import { describe, expect, it } from 'vitest';
import {
  AVATAR_CANVAS, BRICK_COLORS, assemblyPlan, blockTimeline, brickAvatar, contrastRatio, distinctSeed, newAgentSeed, snapKeyframes,
  type BrickAvatar
} from '../../src/mobile/src/services/brickAvatar';

/** A reproducible source of seeds for the statistical checks (never Math.random: the tests must not flake). */
function seeds(count: number): string[] {
  let state = 0x9e3779b9;
  const next = () => { state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + 0x7f4a7c15) >>> 0; return state; };
  return Array.from({ length: count }, () => next().toString(16).padStart(8, '0') + next().toString(16).padStart(8, '0'));
}

const signature = (a: BrickAvatar) =>
  [a.head.shape, a.head.color, a.head.studs, a.eyes, a.mouth, a.accessory, a.body.color, a.body.emblem, a.body.width,
    a.body.height, a.arms, a.base, a.accent].join('|');

describe('the brick avatar of an agent', () => {
  it('is a pure function of the seed: the same seed gives the same avatar, in any order of calls', () => {
    const a = brickAvatar('seed-one');
    brickAvatar('another');
    expect(brickAvatar('seed-one')).toEqual(a);
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
  });

  it('does not change between releases: fixed seeds keep their look (a change of the generator is a visible decision)', () => {
    expect(signature(brickAvatar('tao-demo-1'))).toMatchInlineSnapshot(`"wide|amber|0|dots|smile|halo|violet|dot|6|6|short|hover|graphite"`);
    expect(signature(brickAvatar('tao-demo-2'))).toMatchInlineSnapshot(`"square|slate|0|visor|none|halo|magenta|none|8|5|short|legs|amber"`);
    expect(signature(brickAvatar('0123456789abcdef'))).toMatchInlineSnapshot(`"square|indigo|1|tall|open|ears|magenta|stripe|10|6|short|wheel|cyan"`);
  });

  it('gives almost every seed its own look: the combinations are far more than the agents a person will have', () => {
    const all = seeds(4000).map(s => signature(brickAvatar(s)));
    expect(new Set(all).size).toBeGreaterThan(3990);
  });

  it('uses every piece of the set, so that none is dead code', () => {
    const made = seeds(4000).map(brickAvatar);
    const seen = <T,>(pick: (a: BrickAvatar) => T) => new Set(made.map(pick));
    expect(seen(a => a.head.shape).size).toBe(4);
    expect(seen(a => a.eyes).size).toBe(6);
    expect(seen(a => a.mouth).size).toBe(5);
    expect(seen(a => a.accessory).size).toBe(7);
    expect(seen(a => a.body.emblem).size).toBe(6);
    expect(seen(a => a.arms).size).toBe(3);
    expect(seen(a => a.base).size).toBe(3);
    expect(seen(a => a.head.studs).size).toBe(4);
    expect(seen(a => a.head.color).size).toBe(BRICK_COLORS.length);
  });

  it('keeps every part inside the canvas, with a positive size, a unique id and a valid color', () => {
    for (const seed of seeds(3000)) {
      const a = brickAvatar(seed);
      const ids = new Set<string>();
      for (const p of a.parts) {
        expect(Number.isFinite(p.x + p.y + p.w + p.h + p.radius)).toBe(true);
        expect(p.w).toBeGreaterThan(0);
        expect(p.h).toBeGreaterThan(0);
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.x + p.w).toBeLessThanOrEqual(AVATAR_CANVAS.width);
        expect(p.y + p.h).toBeLessThanOrEqual(AVATAR_CANVAS.height);
        expect(ids.has(p.id)).toBe(false);
        ids.add(p.id);
      }
      expect(a.parts.some(p => p.id === 'head')).toBe(true);
      expect(a.parts.some(p => p.id === 'body')).toBe(true);
    }
  });

  it('stacks the figure the right way: the head above the body, the body above the base, assembled from the ground up', () => {
    for (const seed of seeds(500)) {
      const a = brickAvatar(seed);
      const part = (id: string) => a.parts.find(p => p.id === id)!;
      expect(part('head').y + part('head').h).toBeLessThanOrEqual(part('body').y + 0.01);
      expect(part('body').y + part('body').h).toBeLessThanOrEqual(AVATAR_CANVAS.height);
      const order = a.parts.map(p => p.order);
      expect([...order].sort((x, y) => x - y)).toEqual(order);
      expect(part('body').order).toBeLessThan(part('head').order);
    }
  });

  it('never puts two ornaments on the same spot: an antenna, a halo or a crest replaces the studs', () => {
    for (const seed of seeds(2000)) {
      const a = brickAvatar(seed);
      if (['antenna', 'halo', 'crest'].includes(a.accessory)) expect(a.head.studs).toBe(0);
      expect(a.parts.filter(p => p.id.startsWith('stud')).length).toBe(a.head.studs);
    }
  });

  it('colors the head, the body and the accent differently, and keeps the face readable on the head', () => {
    for (const seed of seeds(2000)) {
      const a = brickAvatar(seed);
      expect(new Set([a.head.color, a.body.color, a.accent]).size).toBe(3);
      const head = BRICK_COLORS.find(c => c.name === a.head.color)!;
      const face = a.parts.find(p => p.id.startsWith('eye'))!;
      expect(contrastRatio(face.fill, head.base)).toBeGreaterThanOrEqual(3);
    }
  });

  it('draws the colors of a part from the palette, with a lighter top and a darker foot for the bevel', () => {
    for (const c of BRICK_COLORS) {
      expect(c.name).toMatch(/^[a-z]+$/);
      expect(contrastRatio(c.light, '#000000')).toBeGreaterThan(contrastRatio(c.base, '#000000'));
      expect(contrastRatio(c.shade, '#000000')).toBeLessThan(contrastRatio(c.base, '#000000'));
    }
    expect(new Set(BRICK_COLORS.map(c => c.name)).size).toBe(BRICK_COLORS.length);
  });
});

describe('the seed of a new agent', () => {
  it('is 16 lowercase hex digits and carries nothing of the person: it comes only from the random source', () => {
    const fixed = () => 0.5;
    expect(newAgentSeed(fixed)).toMatch(/^[0-9a-f]{16}$/);
    let n = 0;
    const counting = () => ((n++ * 0.1234567) % 1);
    expect(newAgentSeed(counting)).toMatch(/^[0-9a-f]{16}$/);
    expect(newAgentSeed(counting)).not.toBe(newAgentSeed(() => 0.5));
  });

  it('is retried until the avatar does not look like one already in the roster', () => {
    const existing = seeds(5);
    const word = (hex: string) => parseInt(hex, 16) / 2 ** 32;
    // The first attempt draws exactly the seed of an agent already there; the next ones draw something else.
    const stream = [word(existing[2].slice(0, 8)), word(existing[2].slice(8)), 0.31, 0.62];
    let calls = 0;
    const source = () => stream[calls++ % stream.length];
    const seed = distinctSeed(existing, source);
    expect(seed).not.toBe(existing[2]);
    expect(existing.map(s => signature(brickAvatar(s)))).not.toContain(signature(brickAvatar(seed)));
    expect(calls).toBeGreaterThan(2);
  });

  it('never gives a new agent the head color of one already in the roster, while there are colors left', () => {
    let state = 12345;
    const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    for (let round = 0; round < 60; round++) {
      const roster = Array.from({ length: 4 }, () => newAgentSeed(random));
      const taken = new Set(roster.map(s => brickAvatar(s).head.color));
      expect(taken.has(brickAvatar(distinctSeed(roster, random)).head.color)).toBe(false);
    }
  });

  it('gives up after a bounded number of tries instead of looping when the source is stuck', () => {
    const seed = distinctSeed(['0000000000000000'], () => 0);
    expect(seed).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('how a figure assembles itself', () => {
  it('drops the blocks from the ground up: a wave per step, each block after the ones below it, all within the total time', () => {
    for (const seed of seeds(300)) {
      const a = brickAvatar(seed);
      const plan = assemblyPlan(a.parts);
      expect(plan.steps.length).toBe(a.parts.length);
      expect(plan.totalMs).toBeGreaterThan(400);
      expect(plan.totalMs).toBeLessThanOrEqual(1600);
      a.parts.forEach((part, i) => {
        const step = plan.steps[i];
        expect(step.start).toBeGreaterThanOrEqual(0);
        expect(step.end).toBeLessThanOrEqual(1 + 1e-9);
        expect(step.end).toBeGreaterThan(step.start);
        expect(step.drop).toBeGreaterThan(0);
        if (i > 0 && part.order > a.parts[i - 1].order) expect(step.start).toBeGreaterThan(plan.steps[i - 1].start);
        if (i > 0 && part.order === a.parts[i - 1].order) expect(step.start).toBeGreaterThanOrEqual(plan.steps[i - 1].start);
      });
    }
  });

  it('plans nothing for an empty figure', () => {
    expect(assemblyPlan([])).toEqual({ steps: [], totalMs: 0 });
  });

  it('snaps into place with a small overshoot, sampled in straight segments so that the native driver can play it', () => {
    const { input, drop, opacity } = snapKeyframes(8);
    expect(input[0]).toBe(0);
    expect(input[input.length - 1]).toBe(1);
    expect([...input].sort((x, y) => x - y)).toEqual(input);
    expect(drop[0]).toBe(-8);
    expect(drop[drop.length - 1]).toBe(0);
    expect(Math.max(...drop)).toBeGreaterThan(0);
    expect(Math.max(...drop)).toBeLessThan(1.5);
    expect(opacity[0]).toBe(0);
    expect(opacity[opacity.length - 1]).toBe(1);
    expect(drop.length).toBe(input.length);
    expect(opacity.length).toBe(input.length);
  });

  it('gives every block a strictly increasing timeline from 0 to 1: it waits before its fall and rests after it', () => {
    for (const seed of seeds(200)) {
      const plan = assemblyPlan(brickAvatar(seed).parts);
      for (const step of plan.steps) {
        const line = blockTimeline(step);
        expect(line.input[0]).toBe(0);
        expect(line.input[line.input.length - 1]).toBe(1);
        for (let i = 1; i < line.input.length; i++) expect(line.input[i]).toBeGreaterThan(line.input[i - 1]);
        expect(line.fall.length).toBe(line.input.length);
        expect(line.opacity.length).toBe(line.input.length);
        expect(line.fall[0]).toBe(-step.drop);
        expect(line.fall[line.fall.length - 1]).toBe(0);
        expect(line.opacity[0]).toBe(0);
        expect(line.opacity[line.opacity.length - 1]).toBe(1);
      }
    }
  });
});
