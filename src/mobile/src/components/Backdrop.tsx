import { useEffect, useRef } from 'react';
import { Animated, Easing, Platform, StyleSheet, View } from 'react-native';
import { web, type Theme } from './theme';

const useNativeDriver = Platform.OS !== 'web';

/**
 * A near-black canvas with two slow auras and, on the web, a faint grid of dots that fades towards the edges. Still
 * under reduced motion.
 */
export function Backdrop({ theme, still }: { theme: Theme; still: boolean }) {
  const drift = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (still) return;
    const half = { duration: 32000, easing: Easing.inOut(Easing.sin), useNativeDriver };
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(drift, { toValue: 1, ...half }),
      Animated.timing(drift, { toValue: 0, ...half })
    ]));
    loop.start();
    return () => loop.stop();
  }, [still]);
  const a = drift.interpolate({ inputRange: [0, 1], outputRange: [-40, 50] });
  const b = drift.interpolate({ inputRange: [0, 1], outputRange: [40, -30] });
  // Radial gradients rather than blurred circles: no filter layers, no seams under glass.
  const aura = (color: string) => Platform.OS === 'web'
    ? web({ backgroundImage: `radial-gradient(circle at center, ${color} 0%, transparent 66%)` })
    : { backgroundColor: color, opacity: 0.3 };
  const dot = theme.mode === 'dark' ? 'rgba(255,255,255,0.075)' : 'rgba(14,17,24,0.09)';
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.canvas, { backgroundColor: theme.bg }]}>
      <Animated.View style={[styles.blob, styles.top, aura(theme.glow),
        { transform: [{ translateX: a }, { translateY: b }] }]} />
      <Animated.View style={[styles.blob, styles.bottom, aura(theme.glow2),
        { transform: [{ translateX: b }, { translateY: a }] }]} />
      {Platform.OS === 'web' && (
        <View style={[StyleSheet.absoluteFill, web({
          backgroundImage: `radial-gradient(${dot} 1px, transparent 1.2px)`,
          backgroundSize: '26px 26px',
          maskImage: 'radial-gradient(ellipse at 50% 30%, black 0%, transparent 72%)',
          WebkitMaskImage: 'radial-gradient(ellipse at 50% 30%, black 0%, transparent 72%)'
        })]} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  canvas: { overflow: 'hidden' },
  blob: { position: 'absolute', width: 820, height: 820, borderRadius: 410 },
  top: { top: -520, left: '8%' },
  bottom: { bottom: -560, right: '-14%' }
});
