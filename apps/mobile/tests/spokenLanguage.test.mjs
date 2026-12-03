import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localeLanguage, questionLanguage, scriptLanguage } from '../src/voice/spokenLanguage.ts';

test('Arabic words are answered in Arabic even when the app is in English', () => {
  assert.equal(scriptLanguage('شو في قدامي؟'), 'ar');
  assert.equal(questionLanguage('شو في قدامي؟', undefined, 'en'), 'ar');
  assert.equal(questionLanguage('what is in front of me', undefined, 'en'), 'en');
});

test('the language the recognizer detected wins over the app language, the script wins over both', () => {
  assert.equal(questionLanguage("qu'est-ce qu'il y a devant moi", 'fr', 'en'), 'fr');
  assert.equal(questionLanguage('ما هذا', 'en', 'fr'), 'ar');
});

test('recognizer locales map to the three app languages only', () => {
  assert.equal(localeLanguage('ar-LB'), 'ar');
  assert.equal(localeLanguage('fr_FR'), 'fr');
  assert.equal(localeLanguage('EN-us'), 'en');
  assert.equal(localeLanguage('de-DE'), undefined);
  assert.equal(localeLanguage(undefined), undefined);
});
