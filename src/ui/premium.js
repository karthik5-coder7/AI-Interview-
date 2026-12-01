import React, { useRef, useState } from 'react';
import { Animated, Easing, Platform, Pressable, StyleSheet } from 'react-native';

/*
 * =========================================================
 * PREMIUM DESIGN TOKENS
 *
 * Shared values for the glass surfaces, soft depth, gradients
 * and motion used across the screens. The web-only pieces are
 * gated so Android and iOS keep their plain, solid look.
 * =========================================================
 */

export const isWeb = Platform.OS === 'web';

export const palette = {
  ink: '#0b1220',
  inkSoft: '#1e293b',
  muted: '#5b6b82',
  brand: '#4f46e5',
  brandDeep: '#3730a3',
  accent: '#7c3aed',
  cyan: '#0ea5e9',
  success: '#059669',
};

export const gradients = {
  hero: 'linear-gradient(120deg, #4338ca 0%, #7c3aed 48%, #0ea5e9 100%)',
  brand: 'linear-gradient(135deg, #4f46e5 0%, #7c3aed 58%, #2563eb 100%)',
  ink: 'linear-gradient(135deg, #0b1220 0%, #1e293b 55%, #0b1220 100%)',
  mint: 'linear-gradient(135deg, #059669 0%, #22d3ee 100%)',
  sky: 'linear-gradient(135deg, #eef2ff 0%, #f5f3ff 55%, #ecfeff 100%)',
};

export const shadows = {
  card: '0 1px 2px rgba(15, 23, 42, 0.05), 0 18px 40px -26px rgba(15, 23, 42, 0.42)',
  lift: '0 2px 8px rgba(15, 23, 42, 0.09), 0 30px 60px -26px rgba(79, 70, 229, 0.5)',
  glow: '0 14px 34px -14px rgba(79, 70, 229, 0.7)',
  softGlow: '0 16px 42px -26px rgba(79, 70, 229, 0.55)',
};

/* Returns the style only on web, so native keeps a plain fallback. */
export const webOnly = style => (isWeb ? style : {});

/* Frosted panel: translucent white, blurred backdrop, soft shadow. */
export const glass = (backgroundColor = 'rgba(255, 255, 255, 0.74)') => ({
  backgroundColor,

  ...webOnly({
    backdropFilter: 'blur(20px) saturate(170%)',
    WebkitBackdropFilter: 'blur(20px) saturate(170%)',
    boxShadow: shadows.card,
  }),
});

/* Filled gradient surface (buttons, selected chips, progress bars). */
export const gradientSurface = value =>
  webOnly({
    backgroundImage: value,
  });

/* Gradient ink for headings. */
export const gradientText = value =>
  webOnly({
    backgroundImage: value,
    backgroundClip: 'text',
    WebkitBackgroundClip: 'text',
    WebkitTextFillColor: 'transparent',
    color: 'transparent',
  });

/*
 * =========================================================
 * PREMIUM PRESSABLE
 *
 * A Pressable that lifts towards the viewer on hover and dips on
 * press. The lift travels further than the scale so it reads as
 * depth (3D) rather than a plain zoom.
 * =========================================================
 */

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export function PremiumPressable({ style, children, disabled, ...rest }) {
  const [hovered, setHovered] = useState(false);
  const lift = useRef(new Animated.Value(0)).current;

  const animateTo = value => {
    Animated.timing(lift, {
      toValue: value,
      duration: 190,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    }).start();
  };

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onHoverIn={() => {
        setHovered(true);
        animateTo(1);
      }}
      onHoverOut={() => {
        setHovered(false);
        animateTo(0);
      }}
      onPressIn={() => animateTo(0.55)}
      onPressOut={() => animateTo(hovered ? 1 : 0)}
      style={[
        style,
        hovered && !disabled && isWeb && styles.hovered,
        {
          transform: [
            {
              translateY: lift.interpolate({
                inputRange: [0, 1],
                outputRange: [0, -5],
              }),
            },
            {
              scale: lift.interpolate({
                inputRange: [0, 1],
                outputRange: [1, 1.018],
              }),
            },
          ],
        },
      ]}
    >
      {children}
    </AnimatedPressable>
  );
}

const styles = StyleSheet.create({
  hovered: {
    ...webOnly({
      boxShadow: shadows.lift,
    }),
  },
});
