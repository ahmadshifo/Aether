import React from 'react';
import { depthCopy } from '../src/i18n/depthCopy';
import renderer, { act } from 'react-test-renderer';
import { AppState, Dimensions, ScrollView, Switch, Vibration, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Speech from 'expo-speech';
import { Account } from '../src/screens/Account';
import { AuthController } from '../src/auth/authController';
import { defaultEndpoints } from '../src/platform/config';
import { sessionHaptics } from '../src/platform/sessionHaptics';
import { Button, HoldButton, Sheet, UIContext } from '../src/components/ui';
import { light, dark } from '../src/theme/tokens';
import { monoCopy } from '../src/i18n/monoCopy';
import { historyStreamCopy } from '../src/i18n/historyStreamCopy';
import { namespace } from '../src/storage/history';
import { nativeCopy } from '../src/i18n/nativeCopy';
import { sessionGreeting } from '../src/voice/sessionGreeting';
import { localVoiceCopy } from '../src/voice/localVoice';
import type { RecognitionEvents } from '../src/session/controller';
import type { Language } from '../src/shared/types';

let mockServerRows: unknown[] = [];
const mockServerClear = jest.fn(async () => 1);
jest.mock('../src/storage/serverHistory', () => ({
  createHistoryApi: () => ({ page: async () => ({ entries: mockServerRows, nextCursor: null, demo: false }), clear: (signal: AbortSignal) => mockServerClear(signal) }),
}));
jest.mock('../src/services/teamApi', () => ({ createTeamApi: () => ({ ask: async (request: { question_id: string; language: Language }) => ({ ...request, answer: 'Synthetic server answer', uncertain: false, evidence_frame_ids: [] }) }) }));

const mockOrder: string[] = [], mockRelease = jest.fn();
let mockWake: RecognitionEvents | undefined, mockQuestion: RecognitionEvents | undefined;
jest.mock('../src/platform/capabilities', () => ({ capabilities: () => ({ go: false, recognition: true, webrtc: true }) }));
jest.mock('../src/platform/camera', () => ({
  GoCamera: class {}, GoCameraPreview: () => null, RtcPreview: () => null,
  nativeCamera: async () => { mockOrder.push('camera'); return { url: 'native-test-camera', release: mockRelease }; },
  nativePublisher: (_: unknown, __: unknown, state: (value: string) => void) => ({ start: async () => state('connected'), stop() {} }),
}));
jest.mock('../src/voice/recognition', () => ({
  prepareRecognition: async () => {},
  recognize: async (_: Language, events: RecognitionEvents, __: AbortSignal, options?: { onDevice?: boolean }) => {
    if (options?.onDevice) { mockWake = events; mockOrder.push('wake'); }
    else { mockQuestion = events; mockOrder.push('question'); }
    events.start(); return async () => { mockOrder.push(options?.onDevice ? 'wake stopped' : 'question stopped'); };
  },
}));

const user = { user_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'UI QA', email: 'qa@example.test', created_at: new Date().toISOString() };
const cleanup = new Set<() => Promise<void>>();
afterEach(async () => { for (const close of cleanup) await close(); cleanup.clear(); jest.restoreAllMocks(); });
async function press(tree: renderer.ReactTestRenderer, label: string) {
  const surface = tree.root.findAllByType(Sheet).at(-1) ?? tree.root;
  const button = surface.findAllByType(Button).find(item => item.props.label === label); expect(button).toBeDefined();
  await act(async () => button!.props.onPress());
}
async function tab(tree: renderer.ReactTestRenderer, label: string) {
  const button = tree.root.findAll(item => item.props.accessibilityRole === 'tab' && item.props.accessibilityLabel === label && item.props.onPress)[0];
  await act(async () => button.props.onPress());
}
async function setup(language: Language = 'en', darkMode = false, prefs?: object) {
  const auth = new AuthController({ me: async () => user, login: async () => user, signup: async () => user, logout: async () => {} }, 'session-ui-' + language); await auth.check();
  // Preferences saved by an earlier install, under the same key the app reads.
  if (prefs) await AsyncStorage.setItem(`${namespace(auth.getSnapshot().session!.owner)}:display`, JSON.stringify(prefs));
  let tree!: renderer.ReactTestRenderer;
  await act(async () => { tree = renderer.create(<SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 402, height: 874 }, insets: { top: 59, bottom: 34, left: 0, right: 0 } }}><UIContext.Provider value={{ language, colors: darkMode ? dark : light, fonts: false, motion: false, haptics: false }}><Account auth={auth} session={auth.getSnapshot().session!} endpoints={defaultEndpoints} saveEndpoints={() => {}} changeLanguage={() => {}} themeMode={darkMode ? 'dark' : 'light'} changeTheme={() => {}} /></UIContext.Provider></SafeAreaProvider>); });
  await press(tree, monoCopy[language].getStarted);
  const close = async () => { await act(async () => tree.unmount()); auth.dispose(); cleanup.delete(close); };
  cleanup.add(close);
  return { tree, auth, close };
}
beforeEach(async () => {
  jest.clearAllMocks(); await AsyncStorage.clear(); mockServerRows = []; mockOrder.length = 0; mockWake = undefined; mockQuestion = undefined;
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
  Dimensions.set({ window: { width: 402, height: 874, scale: 3, fontScale: 1 } });
  jest.spyOn(Vibration, 'vibrate').mockImplementation(() => { mockOrder.push('vibrate'); });
  (Speech.speak as jest.Mock).mockImplementation((_text, options) => { mockOrder.push('greet'); options.onStart?.(); options.onDone?.(); });
});

test.each(['en', 'ar'] as const)('Hey Aether opens one session, pulses before camera, greets, then listens: %s', async language => {
  const { tree, close } = await setup(language, language === 'ar'), m = monoCopy[language];
  await tab(tree, m.settings);
  for (const label of [m.vibrate, m.wake]) {
    const toggle = tree.root.findAllByType(Switch).find(item => item.props.accessibilityLabel === label)!;
    await act(async () => toggle.props.onValueChange(true));
  }
  expect(mockWake).toBeDefined();
  await act(async () => { mockWake!.result('Hey Aether', false); mockWake!.result('Hey Aether', true); });
  expect(mockOrder).not.toContain('camera');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1000)); });
  expect(Speech.speak).toHaveBeenCalledTimes(1);
  expect(Speech.speak).toHaveBeenCalledWith(sessionGreeting[language], expect.objectContaining({ language: language === 'ar' ? 'ar-SA' : 'en-US' }));
  // Two start pulses before the camera, then one short buzz when it starts listening after the greeting.
  expect(Vibration.vibrate).toHaveBeenCalledTimes(3);
  expect(Vibration.vibrate).toHaveBeenLastCalledWith(70);
  const pulses = mockOrder.flatMap((item, index) => item === 'vibrate' ? [index] : []);
  expect(mockOrder.indexOf('wake stopped')).toBeLessThan(pulses[0]);
  expect(pulses[1]).toBeLessThan(mockOrder.indexOf('camera'));
  expect(mockOrder.indexOf('greet')).toBeLessThan(pulses[2]);
  expect(mockOrder.indexOf('greet')).toBeLessThan(mockOrder.indexOf('question'));
  expect(tree.root.findAllByType(Button).filter(item => item.props.label === m.stop)).toHaveLength(1);
  expect(tree.root.findAllByType(HoldButton)).toHaveLength(0);
  const camera = tree.root.findAllByType(View).find(item => item.props.testID === 'camera-viewport')!;
  expect(camera.props.style.height / 874).toBeCloseTo(.84);
  await press(tree, m.stop); expect(mockRelease).toHaveBeenCalledTimes(1);
  await close();
});

const switches = (tree: renderer.ReactTestRenderer) => (label: string) => tree.root.findAllByType(Switch).find(item => item.props.accessibilityLabel === label)!;
const savedPrefs = async () => JSON.parse((await AsyncStorage.getItem((await AsyncStorage.getAllKeys()).find(value => value.endsWith(':display'))!))!);

test('Hey Aether and vibration are on from the first launch', async () => {
  const { tree, close } = await setup(), m = monoCopy.en;
  expect(mockWake).toBeDefined();  // listening for "Hey Aether" on Home without opening Settings
  await tab(tree, m.settings);
  expect(switches(tree)(m.wake).props.value).toBe(true);
  expect(switches(tree)(m.vibrate).props.value).toBe(true);
  await close();
});

test('an older install with both switches saved off gets them on once, then keeps the user choice', async () => {
  const { tree, close } = await setup('en', false, { wake: false, haptics: false }), m = monoCopy.en;
  await tab(tree, m.settings);
  expect(switches(tree)(m.wake).props.value).toBe(true);
  await act(async () => switches(tree)(m.wake).props.onValueChange(false));
  expect(await savedPrefs()).toMatchObject({ wake: false, haptics: true, defaults: 2 });
  await close();
});

test('Clear history in Settings deletes the account history on the server too, not only this phone', async () => {
  mockServerRows = [{ id: 'e-1', questionId: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222', question: 'Read the sign', answer: 'It says exit.', language: 'en', createdAt: new Date().toISOString(), provenance: 'server', uncertain: false, evidenceFrameIds: [], input: 'voice' }];
  const { tree, close } = await setup(), m = monoCopy.en;
  await tab(tree, m.settings);
  const hold = tree.root.findByType(HoldButton);
  expect(hold.props.disabled).toBe(false);  // enabled even before History has loaded the server's list
  await act(async () => hold.props.onOptions());
  expect(tree.root.findByType(Sheet).props.title).toBe(historyStreamCopy.en.clearTitle);
  await press(tree, historyStreamCopy.en.clear);
  expect(mockServerClear).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(tree.toJSON())).toContain(historyStreamCopy.en.cleared);
  await close();
});

test('the quick questions are a stacked deck on a Samsung-width screen; tapping a card selects it', async () => {
  Dimensions.set({ window: { width: 384, height: 854, scale: 2.8125, fontScale: 1 } });
  const { tree, close } = await setup(), m = monoCopy.en;
  expect(tree.root.findAll(item => item.props.testID === 'question-deck')).not.toHaveLength(0);
  const cards = () => tree.root.findAll(item => typeof item.props.testID === 'string' && item.props.testID.startsWith('question-card-') && item.props.onPress);
  expect(cards()).toHaveLength(m.questions.length);
  await act(async () => cards()[2].props.onPress());
  expect(cards()[2].props.accessibilityState.selected).toBe(true);
  expect(cards()[0].props.accessibilityState.selected).toBe(false);
  await close();
});

test('manual Start greets with vibration disabled; stopping prevents any second greeting', async () => {
  const { tree, close } = await setup('en', false, { wake: false, haptics: false, defaults: 2 });
  await press(tree, monoCopy.en.start);
  expect(Vibration.vibrate).not.toHaveBeenCalled(); expect(Speech.speak).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(tree.toJSON())).toContain(localVoiceCopy.en);
  await press(tree, monoCopy.en.stop); expect(Speech.speak).toHaveBeenCalledTimes(1); expect(mockRelease).toHaveBeenCalledTimes(1);
  await close();
});

test('nearby warnings default on and their persisted switch is independent of vibration', async () => {
  const { tree, close } = await setup(), m = monoCopy.en;
  await tab(tree, m.settings);
  const toggle = (label: string) => tree.root.findAllByType(Switch).find(item => item.props.accessibilityLabel === label)!;
  expect(toggle(depthCopy.en.warnings).props.value).toBe(true);
  expect(toggle(m.vibrate).props.value).toBe(true);
  await act(async () => toggle(depthCopy.en.warnings).props.onValueChange(false));
  await act(async () => toggle(m.vibrate).props.onValueChange(false));
  expect(toggle(depthCopy.en.warnings).props.value).toBe(false);
  const key = (await AsyncStorage.getAllKeys()).find(value => value.endsWith(':display'))!;
  expect(JSON.parse((await AsyncStorage.getItem(key))!)).toMatchObject({ nearbyWarnings: false, haptics: false });
  await close();
});

test('a question after the greeting is answered aloud, its text is not shown, and it stops from one control', async () => {
  const { tree, close } = await setup('en', false, { wake: false, haptics: false, defaults: 2 });
  await press(tree, monoCopy.en.start);
  expect(mockQuestion).toBeDefined();
  await act(async () => mockQuestion!.result('Read the sign', true, .95));
  expect(Speech.speak).toHaveBeenCalledTimes(2);
  await press(tree, monoCopy.en.answer);
  // The question and answer are never written on screen (spoken only); the answer can still be replayed.
  expect(JSON.stringify(tree.toJSON())).not.toContain('Synthetic server answer');
  expect(JSON.stringify(tree.toJSON())).not.toContain('Read the sign');
  expect(tree.root.findAllByType(Button).some(item => item.props.label === monoCopy.en.replay)).toBe(true);
  await press(tree, monoCopy.en.close); await press(tree, monoCopy.en.stop);
  expect(mockRelease).toHaveBeenCalledTimes(1); await close();
});

test.each([
  ['en', 375, 667, 1], ['ar', 402, 874, 1], ['en', 402, 874, 2], ['ar', 402, 874, 2], ['ar', 874, 402, 2],
] as const)('camera and controls adapt to %s at %sx%s, font scale %s', async (language, width, height, fontScale) => {
  Dimensions.set({ window: { width, height, scale: 3, fontScale } });
  // Layout only: without the start buzz the camera opens at once.
  const { tree, close } = await setup(language, language === 'ar', { wake: false, haptics: false, defaults: 2 }), m = monoCopy[language];
  await press(tree, m.start);
  const screen = tree.root.findAllByType(View).find(item => item.props.testID === 'assistant-screen')!;
  await act(async () => screen.props.onLayout({ nativeEvent: { layout: { width, height } } }));
  const camera = tree.root.findAllByType(View).find(item => item.props.testID === 'camera-viewport')!;
  const controls = tree.root.findAllByType(ScrollView).find(item => item.props.testID === 'session-controls')!;
  expect(camera.props.style.height + controls.props.style.height).toBe(height);
  expect(controls.props.style.height).toBeGreaterThanOrEqual(56 * fontScale + 34 + 16);
  expect(controls.findAllByType(Button).filter(item => item.props.label === m.stop)).toHaveLength(1);
  await press(tree, m.back); await press(tree, m.cancel); expect(mockRelease).not.toHaveBeenCalled();
  await press(tree, m.back); await press(tree, m.stop); expect(mockRelease).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(tree.toJSON())).toContain(m.quick); await close();
});

test('History, Settings and Home omit repeated storage notes and unavailable settings', async () => {
  const { tree, close } = await setup(), m = monoCopy.en;
  for (const screen of [m.home, m.history, m.settings]) {
    await tab(tree, screen); const json = JSON.stringify(tree.toJSON());
    for (const text of [nativeCopy.en.privacy, nativeCopy.en.retention, m.voiceIntegration, m.warningNote, m.accountNote]) expect(json).not.toContain(text);
  }
  await close();
});

test('unsupported haptics do not break the session and disabled preference never requests them', async () => {
  await sessionHaptics(false); expect(Vibration.vibrate).not.toHaveBeenCalled();
  jest.mocked(Vibration.vibrate).mockImplementationOnce(() => { throw Error('not supported'); });
  await expect(sessionHaptics(true)).resolves.toBeUndefined();
});
