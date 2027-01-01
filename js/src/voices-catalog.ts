/** One built-in voice. Pass its `id` as `voice` to text-to-speech. */
export interface BuiltInVoice {
  id: string;
  /**
   * `ckb` (Kurdish, Sorani), `kmr` (Kurdish, Kurmanji), `bad` (Kurdish, Badini), `en` or `ar`.
   * The Badini voices are the Kurmanji ones: send `language: 'bad'` together with the voice.
   */
  language: 'ckb' | 'kmr' | 'bad' | 'en' | 'ar';
  gender: 'female' | 'male';
  /** What the voice was made for. */
  style: string;
}

type Row = [id: string, gender: 'f' | 'm', style: string];

/** The same seven voices speak Kurmanji (by default) and Badini (with `language: 'bad'`). */
const KURMANJI: Array<[id: string, gender: 'f' | 'm']> = [
  ['baran', 'm'],
  ['serhad', 'm'],
  ['renas', 'm'],
  ['welat', 'm'],
  ['ciwan', 'm'],
  ['berfin', 'f'],
  ['zelal', 'f'],
];

const table: Record<BuiltInVoice['language'], Row[]> = {
  ckb: [
    ['aryan', 'm', 'Default voice; the only one that takes [emotion] tags'],
    ['vejin', 'f', 'Default female voice'],
    ['shilan', 'f', 'Audiobook narrator'],
    ['nazdar', 'f', 'Calm guide'],
    ['rojin', 'f', 'Cinematic'],
    ['dilshad', 'm', 'Documentary'],
    ['hemin', 'm', 'Storyteller'],
    ['azad', 'm', 'News anchor'],
    ['rebin', 'm', 'News anchor'],
    ['rostam', 'm', 'Epic trailer'],
    ['karwan', 'm', 'Casual'],
    ['zana', 'm', 'Announcer'],
    ['sirwan', 'm', 'Support agent'],
  ],
  kmr: KURMANJI.map(([id, g]): Row => [id, g, 'Kurmanji voice (Latin letters)']),
  bad: KURMANJI.map(([id, g]): Row => [id, g, 'Badini voice (Arabic letters) — send language "bad" with it']),
  en: [
    ['emma', 'f', 'Default female voice'],
    ['alex', 'm', 'Default male voice'],
    ['grace', 'f', 'Audiobook narrator'],
    ['claire', 'f', 'News anchor'],
    ['margaret', 'f', 'Storyteller'],
    ['lily', 'f', 'Casual'],
    ['serena', 'f', 'Calm guide'],
    ['hannah', 'f', 'Teacher'],
    ['chloe', 'f', 'Support agent'],
    ['victoria', 'f', 'Cinematic'],
    ['ryan', 'm', 'Friendly host'],
    ['daniel', 'm', 'Podcast host'],
    ['arthur', 'm', 'Documentary'],
    ['victor', 'm', 'Documentary'],
    ['walter', 'm', 'Storyteller'],
    ['james', 'm', 'News anchor'],
    ['magnus', 'm', 'Epic trailer'],
    ['jake', 'm', 'Casual'],
    ['max', 'm', 'Announcer'],
    ['henry', 'm', 'Teacher'],
  ],
  ar: [
    ['layla', 'f', 'Default female voice'],
    ['omar', 'm', 'Default male voice'],
    ['noor', 'f', 'Audiobook narrator'],
    ['salma', 'f', 'News anchor'],
    ['fatima', 'f', 'Storyteller'],
    ['rana', 'f', 'Casual'],
    ['dana', 'f', 'Social media'],
    ['hala', 'f', 'Calm guide'],
    ['mariam', 'f', 'Teacher'],
    ['yasmin', 'f', 'Support agent'],
    ['karim', 'm', 'Podcast host'],
    ['tariq', 'm', 'Documentary'],
    ['faris', 'm', 'Documentary'],
    ['hakim', 'm', 'Storyteller'],
    ['khalid', 'm', 'News anchor'],
    ['rashid', 'm', 'Epic trailer'],
    ['sami', 'm', 'Casual'],
    ['majid', 'm', 'Announcer'],
    ['yusuf', 'm', 'Teacher'],
    ['adam', 'm', 'Support agent'],
  ],
};

/** The built-in voices (a snapshot of the API's voice library at this SDK version). */
export const VOICES: readonly BuiltInVoice[] = Object.freeze(
  (Object.keys(table) as BuiltInVoice['language'][]).flatMap((language) =>
    table[language].map(([id, g, style]) =>
      Object.freeze({ id, language, gender: g === 'f' ? ('female' as const) : ('male' as const), style }),
    ),
  ),
);
