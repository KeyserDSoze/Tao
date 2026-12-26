import { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, Platform, Pressable, StyleSheet, View } from 'react-native';
import { AVATAR_CANVAS, assemblyPlan, blockTimeline, brickAvatar, type AssemblyStep, type BrickPart } from '../services/brickAvatar';
import { web } from './theme';

export type BrickState = 'idle' | 'thinking' | 'speaking';

const useNativeDriver = Platform.OS !== 'web';
const bobMs: Record<BrickState, number> = { idle: 3400, thinking: 1500, speaking: 700 };
const bobUnits: Record<BrickState, number> = { idle: 0.22, thinking: 0.35, speaking: 0.18 };

function withAlpha(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/**
 * The figure of an agent, built from blocks drawn with views: no image, no dependency. The same seed is always the same
 * figure. `assemble` plays the assembly once (the blocks drop into place), which is the way an agent is introduced; under
 * reduced motion (`still`) the figure just stands there. The figure is an image for assistive technology: it says who the
 * agent is, not what the blocks look like.
 */
export function BrickAvatar({ seed, size, state = 'idle', assemble = false, still, label, onPress, glow = true, testID }: {
  seed: string;
  /** Width in pixels; the height follows the canvas. */
  size: number;
  state?: BrickState;
  assemble?: boolean;
  still: boolean;
  label: string;
  onPress?: () => void;
  /** A soft light behind the figure, in the color of its accent (web only). */
  glow?: boolean;
  testID?: string;
}) {
  const figure = useMemo(() => brickAvatar(seed), [seed]);
  const plan = useMemo(() => assemblyPlan(figure.parts), [figure]);
  const unit = size / AVATAR_CANVAS.width;
  const height = unit * AVATAR_CANVAS.height;
  const build = useRef(new Animated.Value(assemble && !still ? 0 : 1)).current;
  const bob = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (still || !assemble) { build.setValue(1); return; }
    build.setValue(0);
    const run = Animated.timing(build, { toValue: 1, duration: plan.totalMs, easing: Easing.linear, useNativeDriver });
    run.start();
    return () => run.stop();
  }, [seed, assemble, still]);

  useEffect(() => {
    if (still) { bob.setValue(0); return; }
    const half = { duration: bobMs[state] / 2, easing: Easing.inOut(Easing.sin), useNativeDriver };
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(bob, { toValue: 1, ...half }), Animated.timing(bob, { toValue: 0, ...half })
    ]));
    loop.start();
    return () => loop.stop();
  }, [state, still]);

  const accent = (BRICK_ACCENT[figure.accent] ?? '#8FE3CF');
  const rise = bob.interpolate({ inputRange: [0, 1], outputRange: [0, -unit * bobUnits[state]] });
  const squash = bob.interpolate({ inputRange: [0, 1], outputRange: [1, state === 'speaking' ? 1.035 : 1.01] });

  const body = (
    <View testID={testID} role="img" aria-label={label} accessibilityLabel={label}
      style={{ width: size, height: height + unit }}>
      {glow && Platform.OS === 'web' && (
        <View pointerEvents="none" style={[styles.glow, {
          width: size * 1.7, height: size * 1.7, left: -size * 0.35, top: -size * 0.2,
          ...web({ backgroundImage: `radial-gradient(circle at center, ${withAlpha(accent, 0.28)} 0%, transparent 66%)` })
        }]} />
      )}
      <Animated.View style={{ width: size, height, transform: [{ translateY: rise }, { scaleY: squash }] }}>
        {figure.parts.map((part, i) => (
          <Block key={part.id} part={part} unit={unit} build={build}
            step={plan.steps[i]} animated={assemble && !still} />
        ))}
      </Animated.View>
    </View>
  );
  return onPress ? (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}>{body}</Pressable>
  ) : body;
}

const BRICK_ACCENT: Record<string, string> = {
  mint: '#5EEAD4', cyan: '#38BDF8', indigo: '#818CF8', violet: '#A78BFA', magenta: '#E879F9', rose: '#FB7185',
  orange: '#FB923C', amber: '#FBBF24', lime: '#A3E635', white: '#E5E7EB', slate: '#64748B', graphite: '#4A5268'
};

function Block({ part, unit, build, step, animated }: {
  part: BrickPart; unit: number; build: Animated.Value; step: AssemblyStep; animated: boolean;
}) {
  const line = useMemo(() => blockTimeline(step), [step]);
  const fall = animated
    ? build.interpolate({ inputRange: line.input, outputRange: line.fall.map(v => v * unit), extrapolate: 'clamp' })
    : 0;
  const fade = animated ? build.interpolate({ inputRange: line.input, outputRange: line.opacity, extrapolate: 'clamp' }) : 1;
  const edge = (value: number) => Math.max(1, Math.round(value * 100) / 100);
  const bevel = part.light !== undefined && !part.ring;
  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.block, {
        left: part.x * unit, top: part.y * unit, width: part.w * unit, height: part.h * unit,
        borderRadius: part.radius * unit, opacity: fade, transform: [{ translateY: fall }]
      },
      part.ring
        ? { borderWidth: edge(unit * 0.4), borderColor: part.fill, backgroundColor: 'transparent' }
        : { backgroundColor: part.fill },
      bevel ? {
        borderTopWidth: edge(unit * 0.2), borderTopColor: part.light,
        borderBottomWidth: edge(unit * 0.28), borderBottomColor: part.shade
      } : null]}
    />
  );
}

const styles = StyleSheet.create({
  block: { position: 'absolute' },
  glow: { position: 'absolute', borderRadius: 999 }
});
