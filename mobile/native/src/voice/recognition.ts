import { loadRecognition } from '../platform/capabilities';
import type { Language } from '../shared/types';
import type { RecognitionEvents } from '../session/controller';
import { duringPermission } from '../platform/permissions';
export async function prepareRecognition(signal: AbortSignal) {
  const module = loadRecognition();
  const current = await module.getPermissionsAsync();
  if (signal.aborted) return;
  const permission = current.granted ? current : await duringPermission(() => module.requestPermissionsAsync(), signal);
  if (signal.aborted) return;
  if (!permission.granted || !module.isRecognitionAvailable()) throw Error('recognition_denied');
}
export async function recognize(language: Language, events: RecognitionEvents, signal: AbortSignal, options:{continuous?:boolean;onDevice?:boolean;phrases?:string[];wakeAlternative?:(text:string)=>boolean}={}): Promise<() => Promise<void>> {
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

  let ended = false, stopped = false, finishStop: (() => void) | undefined;
  let startTimer: ReturnType<typeof setTimeout>;
  const subscriptions = [
    module.addListener('start', () => { clearTimeout(startTimer); if (!stopped && !signal.aborted) events.start(); }),
    module.addListener('speechstart', () => { if (!stopped && !signal.aborted) events.speechStart?.(); }),
    module.addListener('result', event => { if (!stopped && !signal.aborted) { const result = event.results.find(item => options.wakeAlternative?.(item.transcript)) ?? event.results[0]; if (result) events.result(result.transcript, event.isFinal, result.confidence); } }),
    module.addListener('error', event => { if (!stopped && !signal.aborted) events.error(event.error); }),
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
  startTimer = setTimeout(() => { if (!stopped) { events.error(options.onDevice ? 'speech-timeout' : 'service-not-allowed'); void stop(); } }, 10000);
  try { module.start({ lang: locale, interimResults: true, continuous: options.continuous===true, maxAlternatives: options.wakeAlternative ? 5 : 1, requiresOnDeviceRecognition: options.onDevice===true, ...(options.phrases ? { contextualStrings: options.phrases } : {}), recordingOptions: { persist: false } }); }

  catch { await stop(); throw Error('recognition_failed'); }
  if (signal.aborted) await stop();
  return stop;
}
