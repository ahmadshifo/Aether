// The quick-question cards on Home: a fanned stack, the same on iPhone and Android.
// The chosen card lifts, straightens and turns dark; the others stay fanned behind it.
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Platform, Pressable, View, useWindowDimensions } from 'react-native';
import * as Haptics from 'expo-haptics';
import { deckLayout } from '../screens/questionDeckLayout';
import Icon from './Icon';
import { T, useUI } from './ui';

const ICONS = ['eye', 'search', 'history', 'arrow-right', 'sparkles'] as const;
const TILT = 4;  // degrees between neighbouring cards

export function QuestionDeck({ questions, selected, onSelect, hint }: { questions: readonly string[]; selected: number; onSelect(index: number): void; hint: string }) {
  const { colors, language, motion, haptics } = useUI(), dimensions = useWindowDimensions();
  // The Home page has 20 px padding on each side; the measured width replaces this guess after the first layout.
  const [width, setWidth] = useState(dimensions.width - 40);
  const { cardWidth, step, cardHeight } = deckLayout(width, questions.length, dimensions.fontScale);
  const rtl = language === 'ar', middle = (questions.length - 1) / 2;
  const lifts = useRef(questions.map((_, index) => new Animated.Value(index === selected ? 1 : 0))).current;
  useEffect(() => {
    lifts.forEach((lift, index) => {
      const toValue = index === selected ? 1 : 0;
      if (!motion) lift.setValue(toValue);
      else Animated.spring(lift, { toValue, useNativeDriver: true, speed: 18, bounciness: 6 }).start();
    });
  }, [lifts, motion, selected]);
  const choose = (index: number) => {
    if (haptics) void Haptics.selectionAsync().catch(() => {});
    onSelect(index);
  };
  return <View testID="question-deck" onLayout={event => setWidth(event.nativeEvent.layout.width)}
    style={{ height: cardHeight + 40, marginTop: 4 }}>
    {questions.map((question, index) => {
      const chosen = index === selected, lift = lifts[index];
      const tilt = (index - middle) * TILT * (rtl ? -1 : 1);
      // Nearer cards sit on top. Android orders overlapping views by elevation, iOS by zIndex: set both.
      const order = questions.length - Math.abs(selected - index);
      const ink = chosen ? colors.onTactile : colors.ink;
      const edge = !chosen && (index > selected) !== rtl ? 'flex-end' as const : 'flex-start' as const;
      return <Animated.View key={question} style={{
        position: 'absolute', top: 20, [rtl ? 'right' : 'left']: index * step, width: cardWidth, height: cardHeight,
        zIndex: chosen ? 20 : order, elevation: chosen ? 10 : order,
        transform: [
          { translateY: lift.interpolate({ inputRange: [0, 1], outputRange: [Math.abs(index - middle) * 5, -16] }) },
          { rotate: lift.interpolate({ inputRange: [0, 1], outputRange: [`${tilt}deg`, '0deg'] }) },
          { scale: lift.interpolate({ inputRange: [0, 1], outputRange: [1, 1.04] }) },
        ],
      }}>
        <Pressable testID={`question-card-${index}`} accessibilityRole="button" accessibilityLabel={`${index + 1}. ${question}`}
          accessibilityHint={hint} accessibilityState={{ selected: chosen }} onPress={() => choose(index)}
          style={({ pressed }) => ({
            flex: 1, padding: 14, borderRadius: 18, borderWidth: 1, gap: 10,
            borderColor: chosen ? colors.edge : colors.lineCard, backgroundColor: chosen ? colors.tactile : colors.card,
            opacity: pressed ? 0.9 : 1,
            ...(Platform.OS === 'ios' ? { shadowColor: '#000', shadowOpacity: chosen ? 0.18 : 0.07, shadowRadius: chosen ? 14 : 6, shadowOffset: { width: 0, height: chosen ? 8 : 3 } } : {}),
          })}>
          {/* The number and icon sit on the edge that stays visible in the stack: cards after the chosen one show
              their far edge, cards before it their near edge (mirrored in Arabic). Only the chosen card shows its
              question; the others would show cut-off words. Screen readers still hear every question. */}
          <T variant="label" style={{ color: chosen ? colors.onTactile : colors.muted, letterSpacing: 1, alignSelf: edge }}>{String(index + 1).padStart(2, '0')}</T>
          <View style={{ width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: chosen ? colors.ink2 : colors.inset, alignSelf: edge }}>
            <Icon name={ICONS[index % ICONS.length]} size={20} color={chosen ? colors.onTactile : colors.ink} />
          </View>
          {chosen && <T numberOfLines={4} style={{ marginTop: 'auto', color: ink, fontSize: 14, lineHeight: rtl ? 24 : 19, fontWeight: '600' }}>{question}</T>}
        </Pressable>
      </Animated.View>;
    })}
  </View>;
}
