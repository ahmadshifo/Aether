import { loadRecognition } from '../platform/capabilities';
import type { Language } from '../shared/types';
import type { RecognitionEvents } from '../session/controller';
import { duringPermission } from '../platform/permissions';
import { Platform } from 'react-native';
import { localeLanguage, scriptLanguage, SWITCH_LOCALES } from './spokenLanguage';
// Set when this phone's recognizer refused language switching once; it then listens in the app language only.
let switchUnsupported = false;

// Asks for microphone and speech permission.
export async function prepareRecognition(signal: AbortSignal) {
  const module = loadRecognition();
  const current = await module.getPermissionsAsync();
  if (signal.aborted) return;
  const permission = current.granted ? current : await duringPermission(() => module.requestPermissionsAsync(), signal);
  if (signal.aborted) return;
  if (!permission.granted || !module.isRecognitionAvailable()) throw Error('recognition_denied');
}

// Listens with the phone's own speech recognizer. Used by localVoice.ts and wakeWord.ts.
export async function recognize(language: Language, events: RecognitionEvents, signal: AbortSignal, options:{continuous?:boolean;onDevice?:boolean;phrases?:string[];wakeAlternative?:(text:string)=>boolean;autoLanguage?:boolean}={}): Promise<() => Promise<void>> {
  await prepareRecognition(signal);
  if (signal.aborted) return async () => {};
  const module = loadRecognition();

  const supported = await module.getSupportedLocales({}).catch(() => ({ locales: [] as string[], installedLocales: [] as string[] }));
  if (signal.aborted) return async () => {};

  const choices = [...(language === 'ar' ? ['ar-LB', 'ar-SA'] : language === 'fr' ? ['fr-FR', 'fr-CA'] : ['en-US']), ...supported.locales.filter(x => x.toLowerCase().startsWith(language))];
  // Android's list can hold only offline languages, so a language missing from it may still work online.
  const installed = options.onDevice ? supported.installedLocales.find(x => x.toLowerCase().split(/[-_]/)[0] === language) : undefined;
  const locale = installed ?? choices.find(x => supported.locales.includes(x)) ?? (options.onDevice && supported.locales.length ? undefined : choices[0]);
  if (!locale) { events.error('language-not-supported'); return async () => {}; }

  // Questions: let Android 14+ switch between English, Arabic and French by itself, and report which one it heard.
  const switching = options.autoLanguage === true && Platform.OS === 'android' && Number(Platform.Version) >= 34 && !switchUnsupported;
  let detected: Language | undefined;
  let ended = false, stopped = false, finishStop: (() => void) | undefined;
  let startTimer: ReturnType<typeof setTimeout>;
  const subscriptions = [
    module.addListener('start', () => { clearTimeout(startTimer); if (!stopped && !signal.aborted) events.start(); }),
    module.addListener('speechstart', () => { if (!stopped && !signal.aborted) events.speechStart?.(); }),
    module.addListener('languagedetection', event => { if (event.confidence >= 0.5) detected = localeLanguage(event.detectedLanguage) ?? detected; }),
    module.addListener('result', event => { if (!stopped && !signal.aborted) { const result = event.results.find(item => options.wakeAlternative?.(item.transcript)) ?? event.results[0]; if (result) events.result(result.transcript, event.isFinal, result.confidence, scriptLanguage(result.transcript) ?? detected); } }),
    module.addListener('error', event => {
      if (stopped || signal.aborted) return;
      // A recognizer without language switching: turn it off for good and listen again in the app language.
      if (switching && ['language-not-supported', 'client', 'bad-grammar'].includes(event.error)) { switchUnsupported = true; events.error('switch-unsupported'); return; }
      events.error(event.error);
    }),
    module.addListener('end', () => { ended = true; clearTimeout(startTimer); finishStop?.(); if (!stopped && !signal.aborted) events.end(); }),
  ];

  let stopPromise: Promise<void> | undefined;
  const stop = () => stopPromise ??= (async () => {
    stopped = true; clearTimeout(startTimer); signal.removeEventListener('abort', abort);
    if (!ended) await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 1200);
      finishStop = () => { clearTimeout(timer); resolve(); };
      try { module.abort(); } catch { finishStop(); }
    });
    subscriptions.forEach(subscription => subscription.remove());
  })();

  const abort = () => { void stop(); };
  signal.addEventListener('abort', abort, { once: true });
  // The recognizer never said it started: try again (a busy or slow recognizer is not a denied permission).
  startTimer = setTimeout(() => { if (!stopped) { events.error('start-timeout'); void stop(); } }, 10000);
  try { module.start({ lang: locale, interimResults: true, continuous: options.continuous===true, maxAlternatives: options.wakeAlternative ? 5 : 1, requiresOnDeviceRecognition: options.onDevice===true, ...(options.phrases ? { contextualStrings: options.phrases } : {}), recordingOptions: { persist: false },
    ...(switching ? { androidIntentOptions: { EXTRA_ENABLE_LANGUAGE_SWITCH: 'balanced', EXTRA_LANGUAGE_SWITCH_ALLOWED_LANGUAGES: SWITCH_LOCALES } } : {}) }); }

  catch { await stop(); throw Error('recognition_failed'); }
  if (signal.aborted) await stop();
  return stop;
}
