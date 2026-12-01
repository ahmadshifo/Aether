// Which language the user actually spoke, so a question in Arabic gets an Arabic answer even when the app is
// set to English (and the same for French). No phone APIs here, so it can be tested.
import type { Language } from '../shared/types.ts';

/** Arabic letters in the words heard mean the question was Arabic, whatever the app language is. */

// Arabic letters -> ar.
export function scriptLanguage(text: string): Language | undefined {
  return /[؀-ۿݐ-ݿ]/u.test(text) ? 'ar' : undefined;
}

/** "ar-LB", "fr_FR", "en-US" -> ar / fr / en; anything else -> undefined. */

// en-US / ar-LB / fr-FR -> en / ar / fr.
export function localeLanguage(locale: string | undefined | null): Language | undefined {
  const base = locale?.toLowerCase().split(/[-_]/)[0];
  return base === 'en' || base === 'ar' || base === 'fr' ? base : undefined;
}

/** The language to ask and answer in: the words' script first, then what the recognizer detected, then the app's. */

// Which language to answer in: the one spoken, else the app's. Used by controller.ts.
export function questionLanguage(text: string, detected: Language | undefined, app: Language): Language {
  return scriptLanguage(text) ?? detected ?? app;
}

/** Android's recognizer can switch between these while listening (Android 14+, when its models allow it). */
export const SWITCH_LOCALES = ['en-US', 'ar-SA', 'fr-FR'];
