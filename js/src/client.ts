import { APIClient, type RequestOptions, type VekolOptions } from './core.js';
import { type FileInput, type FileOptions } from './files.js';
import { Dub } from './resources/dub.js';
import { Stt } from './resources/stt.js';
import { Subtitles } from './resources/subtitles.js';
import { type TextResult, type TranslateParams, grammar, ocr, spell, translate } from './resources/text.js';
import { Tts, Voices } from './resources/tts.js';

/**
 * The Vekol API client.
 *
 * ```ts
 * const vekol = new Vekol(); // reads VEKOL_API_KEY
 * const { audio } = await vekol.tts.create({ text: 'سڵاو', voice: 'aryan' });
 * ```
 */
export class Vekol extends APIClient {
  /** Text-to-speech. */
  readonly tts: Tts;
  /** Built-in voices and your own designed voices. */
  readonly voices: Voices;
  /** Speech-to-text: files, quick previews and live sessions. */
  readonly stt: Stt;
  /** Timed subtitles for video and audio (a job API). */
  readonly subtitles: Subtitles;
  /** Dubbing into another language (a job API). */
  readonly dub: Dub;

  constructor(options: VekolOptions = {}) {
    super(options);
    this.tts = new Tts(this);
    this.voices = new Voices(this);
    this.stt = new Stt(this);
    this.subtitles = new Subtitles(this);
    this.dub = new Dub(this);
  }

  /** Translate text. 1 credit per 150 characters (at least 2). */
  translate(params: TranslateParams): Promise<TextResult> {
    return translate(this, params);
  }

  /** Correct the spelling of Kurdish text. 1 credit per 200 characters (at least 2). */
  spell(text: string, options?: RequestOptions): Promise<TextResult> {
    return spell(this, text, options);
  }

  /** Correct the grammar of Kurdish text. 1 credit per 200 characters (at least 2). */
  grammar(text: string, options?: RequestOptions): Promise<TextResult> {
    return grammar(this, text, options);
  }

  /** Read the text in an image. 3 credits (6 above 2 megapixels). */
  ocr(image: FileInput, options?: FileOptions & RequestOptions): Promise<TextResult> {
    return ocr(this, image, options);
  }
}
