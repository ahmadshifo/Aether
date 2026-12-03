// Spoken commands that the session handles itself instead of sending them to the assistant as questions:
// SOS ("I need help"), cancel, read it again and where am I. English, Arabic and French.
//
// A command must be (almost) the whole sentence, so "can you help me read this sign?" stays a question and
// never starts an SOS by accident. Each SOS still waits 5 seconds and can be cancelled by voice.
import type { Language } from '../shared/types.ts';

// ---------- command names ----------

// Every voice command the assistant understands. Handled in controller.ts command().
export type Command = 'sos' | 'cancel' | 'repeat' | 'call' | 'battery' | 'internet' | 'time' | 'date' | 'examples' | 'slower' | 'faster' | 'where' | 'narrateOn' | 'narrateOff';

// A plain phone call (not an emergency): "call Mom" / "اتصل بأحمد" / "appelle Marie". The last group is the name.
const CALL_EN = /^(please )?call (.{1,40})$/;
const CALL_AR = /^(اتصل|اتصلي|دق|دقي) (ب|بـ|على )?(.{1,40})$/;
const CALL_FR = /^(appelle|appelez) (.{1,40})$/;

// SOS sentences that name who to call; the last group is the name ("Mom", "أحمد", "Marie").
let SOS_CALL_EN: RegExp, SOS_CALL_AR: RegExp, SOS_CALL_FR: RegExp;

// Whole-sentence patterns, checked in this order. Text is lower-cased and stripped of punctuation first.
const PATTERNS: [Command, RegExp][] = [
  ['sos', /^(please )?(sos|s o s|help|help me|i need help|i need help now|emergency|call for help|call help)( please| now)?$/],
  ['sos', /^(ساعدني|ساعدوني|النجدة|نجدة|بدي مساعدة|بدي مساعده|أحتاج مساعدة|احتاج مساعدة|احتاج مساعده)( الآن| هلق)?$/],
  ['sos', /^(au secours|à l'aide|a l'aide|aidez moi|aidez-moi|aide moi|aide-moi|j'ai besoin d'aide|urgence)( s'il vous plaît)?$/],
  // "I need help, call Mom" / "ساعدني اتصل بأحمد" / "au secours appelle Marie": an SOS that calls that contact.
  ['sos', SOS_CALL_EN = /^(please )?(i need help|help me|help|sos|emergency)( now)? (and )?call (.{1,40})$/],
  ['sos', SOS_CALL_AR = /^(ساعدني|ساعدوني|النجدة|بدي مساعدة|أحتاج مساعدة|احتاج مساعدة) (و)?(اتصل|اتصلي|دق|دقي) (ب|بـ)?(.{1,40})$/],
  ['sos', SOS_CALL_FR = /^(au secours|aidez moi|aidez-moi|aide moi|aide-moi|à l'aide|j'ai besoin d'aide) (et )?(appelle|appelez) (.{1,40})$/],
  ['cancel', /^(cancel|cancel it|stop|no|don't|never mind|nevermind|false alarm|i'm okay|i'm ok|im ok)$/],
  ['cancel', /^(إلغاء|الغاء|ألغي|الغي|لا|وقف|توقف|أنا بخير|انا بخير|ما في شي)$/],
  ['cancel', /^(annule|annuler|non|stop|arrête|ça va|fausse alerte)$/],
  ['repeat', /^(please )?(read it again|read that again|repeat|repeat (the |your |that |my )?(last |previous )?answer|repeat it|repeat that|say it again|say that again|again|what did you say|one more time)( please)?$/],
  ['repeat', /^(أعد|اعد|أعيد|اعيد|عيد|عيدها|كرر|كرّر|كررها|شو قلت|مرة ثانية)$/],
  ['repeat', /^(répète|répétez|repete|redis|redis-le|encore une fois|qu'est-ce que tu as dit)$/],
  // "What can I ask?": a few example questions, said out loud.
  ['examples', /^(what can i (ask|say|do)( you)?|what can you do|what do you do|what should i ask|what questions can i ask|give me (some )?examples|how do i use (this|you|aether))( please)?$/],
  ['examples', /^(شو بقدر (اسأل|اسال|قول)|شو فيك تعمل|شو بتعمل|ماذا يمكنني أن أسأل|ماذا أستطيع أن أسأل|شو الأسئلة|اعطيني أمثلة|أعطني أمثلة)$/],
  ['examples', /^(qu'est-ce que je peux (demander|dire)|que puis-je demander|qu'est-ce que tu sais faire|que sais-tu faire|donne-moi des exemples|donne moi des exemples)( s'il te plaît)?$/],
  // "Where am I?": the street and area from the phone's GPS (src/platform/whereAmI.ts), said out loud.
  ['where', /^(where am i|where are we|what'?s my (location|address)|what is my (location|address)|tell me where i am|tell me my location|which street am i on|what street am i on|which street is this|what street is this)( now| right now)?( please)?$/],
  ['where', /^(وين أنا|وين انا|أين أنا|اين انا|وين صرت|وين صرنا|وين نحنا|أين نحن|شو موقعي|ما هو موقعي|ما موقعي|وين موقعي|بأي شارع أنا|بأي شارع انا|في أي شارع أنا|شو هالشارع|شو اسم هالشارع)( هلق| هلأ| الآن)?$/],
  ['where', /^(où suis-je|ou suis-je|où je suis|ou je suis|je suis où|je suis ou|où est-ce que je suis|où sommes-nous|on est où|quelle est ma position|quelle est mon adresse|dans quelle rue (suis-je|je suis)|c'est quelle rue)( maintenant)?( s'il te plaît| s'il vous plaît)?$/],
  // Live narration: short unprompted notes about what is new ahead, until "stop narration" (controller.ts).
  ['narrateOn', /^(please )?(start |turn on |begin |switch on )?(the )?(narration|narrating|live narration|guide mode)( on)?( please)?$|^(please )?(turn|switch|put) (the )?(narration|live narration|guide mode) on( please)?$|^(please )?(narrate|guide me|keep telling me what'?s (around|ahead|in front)( of me)?|tell me what'?s around( me)?( as i walk)?)( please)?$/],
  ['narrateOn', /^(ابدأ|ابدا|شغل|شغّل)? ?(الوصف المباشر|الوصف|السرد|التوجيه)$|^(احكيلي|خبرني|قلي) (شو في حولي|شو في قدامي وأنا ماشي|كل شي حولي)$|^(دلني|دلّني|وجهني|وجّهني)$/],
  ['narrateOn', /^(commence|démarre|demarre|lance|active) (la )?(narration|description en direct)$|^(guide-moi|guide moi|décris en continu|decris en continu|dis-moi ce qu'il y a autour( de moi)?)( s'il te plaît)?$/],
  ['narrateOff', /^(please )?(stop|end|turn off|pause|quit) (the )?(narration|narrating|guide mode|guiding)( please)?$|^(the )?(narration|guide mode) off$|^(turn|switch) (the )?(narration|guide mode) off$|^stop narrate$/],
  ['narrateOff', /^(وقف|أوقف|اوقف|طفي|اطفي|سكر) (الوصف المباشر|الوصف|السرد|التوجيه)$/],
  ['narrateOff', /^(arrête|arrete|stoppe|coupe|désactive|desactive) (la )?(narration|description en direct)$/],
  // Reading speed.
  ['slower', /^(please )?((speak|talk|read) )?(more )?(slower|slowly)( please)?$|^slow down( please)?$|^too fast$/],
  ['slower', /^((احكي|تكلم|اقرأ|إقرأ) )?(أبطأ|ابطأ|على مهل|ع مهل|بشويش|شوي شوي|أبطأ شوي)( من فضلك)?$/],
  ['slower', /^((parle|lis) )?(plus lentement|moins vite)( s'il te plaît| s'il vous plaît)?$/],
  ['faster', /^(please )?((speak|talk|read) )?(faster|quicker|more quickly)( please)?$|^speed up( please)?$|^too slow$/],
  ['faster', /^((احكي|تكلم|اقرأ|إقرأ) )?(أسرع|اسرع|أسرع شوي|اسرع شوي)( من فضلك)?$/],
  ['faster', /^((parle|lis) )?(plus vite|plus rapidement)( s'il te plaît| s'il vous plaît)?$/],
  // Basics the phone answers by itself, even offline (src/voice/basics.ts).
  ['time', /^(what'?s |what is )?(the )?time( is it)?( now)?( please)?$|^what time is it( now)?( please)?$|^tell me the time( please)?$/],
  ['time', /^((قديش|اديش|أديش|كم|شو) (ال)?ساعة|(ال)?ساعة (قديش|اديش|أديش|كم))( هلق| الآن)?$/],
  ['time', /^(quelle heure (est-il|est il|il est)|il est quelle heure)( s'il te plaît| s'il vous plaît)?$/],
  ['date', /^(what'?s |what is )?(the |today'?s )?date( today)?( please)?$|^what day is (it|today)( today)?$|^what'?s today$|^what is today$/],
  ['date', /^((شو|ما|ما هو) (ال)?تاريخ( اليوم)?|(شو|اي|أي) يوم (اليوم|نحن)|اليوم شو)$/],
  ['date', /^(quel jour (sommes-nous|sommes nous|on est|est-on|est on|est-ce|est ce)|on est quel jour|quelle est la date( aujourd'hui)?|c'est quoi la date)$/],
  ['battery', /^(.{0,30} )?((my|phone'?s?) battery|battery (level|left|percent|percentage|life|status)|how much battery)( .{0,25})?$|^battery$/],
  ['battery', /^((قديش|اديش|أديش|كم|شو|ما) )?(بطاريتي|البطارية|الشحن|شحن (التلفون|الهاتف|الموبايل))( .{0,20})?$/],
  ['battery', /^(.{0,30} )?(ma batterie|la batterie|niveau de (la )?batterie|batterie)( .{0,25})?$/],
  ['internet', /^(.{0,25} )?(internet|wifi|online|offline|connection|connected)( .{0,25})?$/],
  ['internet', /^(.{0,20} )?(انترنت|إنترنت|الانترنت|الإنترنت|النت|واي ?فاي|متصل|الاتصال|الشبكة)( .{0,20})?$/],
  ['internet', /^(.{0,25} )?(internet|wifi|connecté|connectée|connexion|en ligne|hors ligne)( .{0,25})?$/],
];
// The loose basics patterns (battery, internet) only count for short sentences that aren't about something in
// view, so "is there a battery on the table?" stays a camera question.
const SHORT_ONLY: Command[] = ['battery', 'internet'];
const ABOUT_THE_VIEW = /\b(see|table|floor|where|find|look|picture|this|that)\b|وين|أين|هيدا|هذا|où|voir|ceci/;

// Speech recognition often writes a command word slightly wrong ("camera of", "cameras off", "cancle").
// Short words are fixed from this list; longer ones that are 1-2 letters away from a command word become it.
// Names are left alone unless they are almost exactly a command word.
const NEAR_MISSES: Record<string, string> = {
  of: 'off', 'of.': 'off', aff: 'off', cameras: 'camera', "camera's": 'camera', camra: 'camera', kamera: 'camera',
  col: 'call', kol: 'call', cole: 'call', coll: 'call', cal: 'call', repet: 'repeat', agin: 'again',
  batery: 'battery', battry: 'battery', 'wi-fi': 'wifi', wify: 'wifi',
  // "narration" is a rare word: speech-to-text heard "the variation on" for "the narration on" (2026-12-01).
  variation: 'narration', narations: 'narration', narrations: 'narration', duration: 'narration',
};
const COMMAND_WORDS = ['camera', 'cancel', 'repeat', 'again', 'help', 'emergency', 'call'];

// ---------- fixing misheard words ----------

// How many letters differ between two words. Used by fixWord.
function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

// Corrects a slightly misheard command word (camra -> camera).
function fixWord(word: string) {
  if (NEAR_MISSES[word]) return NEAR_MISSES[word];
  if (word.length < 4 || !/^[a-z']+$/.test(word)) return word;
  for (const target of COMMAND_WORDS) {
    if (distance(word, target) <= (target.length >= 6 ? 2 : 1)) return target;
  }
  return word;
}

/** Lower-cased, punctuation removed, spaces collapsed, near-miss command words fixed: "Camera of." -> "camera off". */

// Lower-case text without punctuation.
function plainText(text: string) {
  return text.toLocaleLowerCase().replace(/[.,!?؟،;:"“”«»]/g, ' ').replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim();
}

// Clean text for matching. Used here and by controller.ts.
export function normalize(text: string) {
  return plainText(text).split(' ').map(fixWord).join(' ');
}

// ---------- who to call ----------

// The name after call ... in any language.
function contactName(text: string, patterns: RegExp[]): string | null {
  const plain = plainText(text);
  for (const pattern of patterns) {
    const match = pattern.exec(plain);
    if (match) return match[match.length - 1].trim() || null;
  }
  // Repair command words ("kol Mom"), but take the name from the original words.
  // Otherwise "Cole" becomes "call" and "Camila" becomes "camera".
  for (const pattern of patterns) {
    const match = pattern.exec(normalize(text));
    if (match) return plain.split(' ').slice(-match[match.length - 1].trim().split(' ').length).join(' ') || null;
  }
  return null;
}

/** The person (or number) in a plain "call Mom", or null when the sentence isn't a call. */

// Call Mom -> Mom. Used by controller.ts.
export function callContactName(text: string): string | null {
  return contactName(text, [CALL_EN, CALL_AR, CALL_FR]);
}

/** The person to call in an SOS like "I need help, call Mom" ("Mom"), or null for a plain "I need help". */

// Help, call Mom -> Mom for an SOS. Used by controller.ts.
export function sosContactName(text: string): string | null {
  return contactName(text, [SOS_CALL_EN, SOS_CALL_AR, SOS_CALL_FR]);
}

/** The command a spoken sentence is, or null when it is an ordinary question. */

// ---------- detecting commands ----------

// Which command a sentence is, or null for a normal question. Used by controller.ts listen().
export function detectCommand(text: string): Command | null {
  const sentence = normalize(text);
  if (!sentence || sentence.split(' ').length > 10) return null;
  const words = sentence.split(' ').length;
  for (const [command, pattern] of PATTERNS) {
    if (SHORT_ONLY.includes(command) && (words > 7 || ABOUT_THE_VIEW.test(sentence))) continue;
    if (pattern.test(sentence)) return command;
  }
  // Checked after SOS, so "call for help" stays an emergency and only "call <someone>" is a plain call.
  if (callContactName(sentence)) return 'call';
  return null;
}

// Recognize former spoken Stop phrases so playback can ignore them. Explicit
// commands such as "stop the camera" are handled separately.
const STOP = /^(?:ok(?:ay)? |aether |hey aether )?(?:stop(?: it| talking| please| now)?|be quiet|quiet|enough|shut up|silence|that's enough|thank you stop|وقف|اوقف|أوقف|توقف|اسكت|خلص|بس|كفى|بيكفي|arr[êe]te(?: toi)?|stop|tais toi|silence|ça suffit|ca suffit)(?: please| s'il te pla[iî]t| من فضلك)?$/;

// True for stop said while an answer plays.
export function isStopPhrase(heard: string): boolean {
  const sentence = normalize(heard);
  return !!sentence && sentence.split(' ').length <= 4 && STOP.test(sentence);
}

/**
 * True when what was heard while the phone was talking is most likely the phone hearing its own voice: at least
 * 3 in 4 of the heard words are in the text being read. A word counts when it starts like a word being read
 * ("close" for "closed"), since the recognizer often mishears the speaker slightly. A real question shares a few
 * words with the answer at most ("what is on my left" against "There is a chair on your left").
 */

// True when the microphone just heard the app's own voice (not the user).
export function isOwnVoice(heard: string, speaking: string): boolean {
  const sentence = normalize(heard);
  const words = sentence.split(' ').filter(word => word.length > 1);
  if (!words.length) return true;  // a single letter or noise: nothing the user said
  const reading = normalize(speaking).split(' ').filter(word => word.length > 1);
  if (` ${reading.join(' ')} `.includes(` ${words.join(' ')} `)) return true;

  // First letters of a word, to compare loosely.
  const stem = (word: string) => word.slice(0, Math.max(3, Math.min(word.length, 4)));
  const found = words.filter(word => reading.some(read => read === word || (word.length > 3 && read.length > 3 && stem(read) === stem(word))));
  return found.length / words.length >= 0.75;
}

/** During playback, noise or an unrelated declarative ASR fragment must not
 * cancel the answer. Normal listening still accepts any valid question text. */

// True when speech during an answer is a new question, not noise.
export function isInterruptingQuestion(text: string): boolean {
  return /^(?:(?:hey )?aether |please )?(?:what|where|when|who|why|how|which|is|are|can|could|do|does|read|describe|tell|look|qu['’]?est|quel|quelle|quels|quelles|où|ou|comment|combien|pourquoi|est ce|lis|lisez|décris|decris|dis moi|شو|وين|كيف|كم|قديش|هل|ما|ماذا|أين|اين|اقرأ|اقرا|وصف)(?:\s|['’-]|$)/iu.test(normalize(text));
}

/** Seconds the user has to say "cancel" before an SOS is sent. */

// Seconds the user has to cancel an SOS.
export const SOS_DELAY_SECONDS = 5;

/** What the phone says for each command, in the session's language. */
export const commandCopy: Record<Language, Record<string, string>> = {
  en: {
    sosCountdown: `Sending a help alert in ${SOS_DELAY_SECONDS} seconds. Say cancel to stop.`,
    sosCancelled: 'Cancelled. No alert was sent.',
    sosSentCalling: 'Help alert sent. Calling your emergency contact now, with the flashlight on.',
    sosCallingName: 'Help alert sent. Calling {name} now, with the flashlight on.',
    sosNameNotFound: "I couldn't find {name} in your contacts.",
    callingName: 'Calling {name}.',
    sosSentNoNumber: "Help alert sent to your dashboard. No emergency number is saved, so I can't call.",
    sosFailedCalling: "I couldn't send the alert. Calling your emergency number now.",
    sosFailedNoNumber: "I couldn't send the alert and no emergency number is saved. Please call for help.",
    cameraOffQuestion: 'The camera is off.',
    nothingToRepeat: "There's no answer to repeat yet.",
    narrationOn: "Narration on. I'll tell you what's new ahead. Say stop narration to end it.",
    narrationOff: 'Narration off.',
    narrationAlreadyOn: 'Narration is already on.',
    narrationNoCamera: 'Narration needs the camera. Turn the camera on first.',
    narrationLimit: "Narration stopped: today's AI limit is reached.",
    narrationTimeout: 'Narration stopped after 10 minutes. Say start narration to continue.',
    narrationUnavailable: "Narration isn't available on this server.",
    note: 'Message from your caregiver: {text}',
    examples: 'You can ask: What is in front of me? What does this say? What colour is this? Is the way clear? Where are my keys? What did I ask earlier? You can also say: where am I, start narration, read it again, speak slower, what time is it, what is my battery, am I connected, or I need help.',
    slower: "Okay, I'll speak slower.", faster: "Okay, I'll speak faster.",
    slowest: "This is already the slowest I can speak.", fastest: "This is already the fastest I can speak.",
    pausedLabel: 'Camera paused.',
    sosLabel: 'Help alert: say "cancel" to stop it.',
    sosSentLabel: 'Help alert sent.',
    chooseContact: 'Choose emergency contact',
    contactSaved: 'Emergency contact saved.',
    contactNone: 'No emergency contact yet. An SOS still alerts the dashboard, but nobody is called.',
    contactNoNumber: 'That contact has no phone number.',
  },
  ar: {
    sosCountdown: `سأرسل تنبيه طلب مساعدة بعد ${SOS_DELAY_SECONDS} ثوانٍ. قل إلغاء للإيقاف.`,
    sosCancelled: 'تم الإلغاء. لم يُرسل أي تنبيه.',
    sosSentCalling: 'أُرسل تنبيه المساعدة. أتصل الآن بجهة اتصال الطوارئ، والضوء مضاء.',
    sosCallingName: 'أُرسل تنبيه المساعدة. أتصل الآن بـ{name}، والضوء مضاء.',
    sosNameNotFound: 'لم أجد {name} في جهات اتصالك.',
    callingName: 'أتصل بـ{name}.',
    sosSentNoNumber: 'أُرسل تنبيه المساعدة إلى لوحة المتابعة. لا يوجد رقم طوارئ محفوظ، لذلك لا يمكنني الاتصال.',
    sosFailedCalling: 'لم أستطع إرسال التنبيه. أتصل الآن برقم الطوارئ.',
    sosFailedNoNumber: 'لم أستطع إرسال التنبيه ولا يوجد رقم طوارئ محفوظ. اطلب المساعدة من فضلك.',
    cameraOffQuestion: 'الكاميرا مطفأة.',
    nothingToRepeat: 'لا توجد إجابة لإعادتها بعد.',
    narrationOn: 'بدأ الوصف المباشر. سأخبرك بما هو جديد أمامك. قل وقف الوصف لإنهائه.',
    narrationOff: 'توقف الوصف المباشر.',
    narrationAlreadyOn: 'الوصف المباشر يعمل بالفعل.',
    narrationNoCamera: 'الوصف المباشر يحتاج الكاميرا. شغّل الكاميرا أولاً.',
    narrationLimit: 'توقف الوصف المباشر: وصلنا إلى حد الذكاء الاصطناعي لهذا اليوم.',
    narrationTimeout: 'توقف الوصف المباشر بعد 10 دقائق. قل ابدأ الوصف للمتابعة.',
    narrationUnavailable: 'الوصف المباشر غير متاح على هذا الخادم.',
    note: 'رسالة من مرافقك: {text}',
    examples: 'يمكنك أن تسأل: شو في قدامي؟ شو مكتوب هون؟ شو لون هيدا؟ هل الطريق فاضي؟ وين مفاتيحي؟ شو سألت قبل؟ ويمكنك أن تقول: وين أنا، عيد، احكي أبطأ، قديش الساعة، قديش البطارية، في انترنت، أو ساعدني.',
    slower: 'حسنًا، سأتكلم أبطأ.', faster: 'حسنًا، سأتكلم أسرع.',
    slowest: 'هذه أبطأ سرعة لدي.', fastest: 'هذه أسرع سرعة لدي.',
    pausedLabel: 'الكاميرا متوقفة.',
    sosLabel: 'تنبيه مساعدة: قل «إلغاء» لإيقافه.',
    sosSentLabel: 'أُرسل تنبيه المساعدة.',
    chooseContact: 'اختر جهة اتصال للطوارئ',
    contactSaved: 'حُفظت جهة اتصال الطوارئ.',
    contactNone: 'لا توجد جهة اتصال للطوارئ بعد. طلب المساعدة يصل إلى لوحة المتابعة، لكن لن يتم الاتصال بأحد.',
    contactNoNumber: 'لا يوجد رقم هاتف لجهة الاتصال هذه.',
  },
  fr: {
    sosCountdown: `J'envoie une alerte d'aide dans ${SOS_DELAY_SECONDS} secondes. Dites annuler pour arrêter.`,
    sosCancelled: "Annulé. Aucune alerte n'a été envoyée.",
    sosSentCalling: "Alerte d'aide envoyée. J'appelle votre contact d'urgence, avec la lampe allumée.",
    sosCallingName: "Alerte d'aide envoyée. J'appelle {name}, avec la lampe allumée.",
    sosNameNotFound: "Je n'ai pas trouvé {name} dans vos contacts.",
    callingName: "J'appelle {name}.",
    sosSentNoNumber: "Alerte d'aide envoyée au tableau de bord. Aucun numéro d'urgence n'est enregistré, je ne peux pas appeler.",
    sosFailedCalling: "Je n'ai pas pu envoyer l'alerte. J'appelle votre numéro d'urgence.",
    sosFailedNoNumber: "Je n'ai pas pu envoyer l'alerte et aucun numéro d'urgence n'est enregistré. Appelez à l'aide, s'il vous plaît.",
    cameraOffQuestion: "La caméra est éteinte.",
    nothingToRepeat: "Il n'y a pas encore de réponse à répéter.",
    narrationOn: "Narration activée. Je vous dirai ce qui est nouveau devant vous. Dites arrête la narration pour la terminer.",
    narrationOff: 'Narration arrêtée.',
    narrationAlreadyOn: 'La narration est déjà activée.',
    narrationNoCamera: "La narration a besoin de la caméra. Allumez d'abord la caméra.",
    narrationLimit: "Narration arrêtée : la limite d'IA du jour est atteinte.",
    narrationTimeout: 'Narration arrêtée après 10 minutes. Dites commence la narration pour continuer.',
    narrationUnavailable: "La narration n'est pas disponible sur ce serveur.",
    note: 'Message de votre aidant : {text}',
    examples: "Vous pouvez demander : qu'est-ce qu'il y a devant moi ? Qu'est-ce qui est écrit ? De quelle couleur est ceci ? Le chemin est-il libre ? Où sont mes clés ? Qu'est-ce que j'ai demandé tout à l'heure ? Vous pouvez aussi dire : où suis-je, répète, parle plus lentement, quelle heure est-il, ma batterie, suis-je connecté, ou au secours.",
    slower: "D'accord, je vais parler plus lentement.", faster: "D'accord, je vais parler plus vite.",
    slowest: 'Je parle déjà le plus lentement possible.', fastest: 'Je parle déjà le plus vite possible.',
    pausedLabel: 'Caméra en pause.',
    sosLabel: "Alerte d'aide : dites « annuler » pour l'arrêter.",
    sosSentLabel: "Alerte d'aide envoyée.",
    chooseContact: "Choisir le contact d'urgence",
    contactSaved: "Contact d'urgence enregistré.",
    contactNone: "Aucun contact d'urgence. Une alerte SOS arrive au tableau de bord, mais personne n'est appelé.",
    contactNoNumber: "Ce contact n'a pas de numéro de téléphone.",
  },
};
