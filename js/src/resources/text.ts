import { type APIClient, type Credits, type RequestOptions, pickOptions } from '../core.js';
import { VekolError } from '../errors.js';
import { type FileInput, type FileOptions, openSource, sourceToBlob } from '../files.js';

export interface TextResult extends Credits {
  /** The translated / corrected / recognized text. */
  result: string;
}

export interface TranslateParams extends RequestOptions {
  text: string;
  /** Target language: a code or a name (`ckb`, `en`, `ar`, `Arabic (Iraqi)` …). */
  target: string;
  /** Source language; default: detect. */
  source?: string;
}


function needText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || !text.trim()) throw new VekolError('"text" is required');
}

async function textCall(
  client: APIClient,
  path: string,
  json: Record<string, unknown>,
  opts: RequestOptions,
): Promise<TextResult> {
  const { data, credits } = await client._json<{ result?: unknown }>({
    method: 'POST',
    path,
    json,
    safeToRepeat: false,
    keyed: true,
      paid: true,
    options: pickOptions(opts),
  });
  return { result: typeof data?.result === 'string' ? data.result : '', ...credits };
}

/** Translate text. 1 credit per 150 characters (at least 2). */
export async function translate(client: APIClient, params: TranslateParams): Promise<TextResult> {
  needText(params?.text);
  if (typeof params.target !== 'string' || !params.target.trim()) {
    throw new VekolError('"target" is required');
  }
  return textCall(
    client,
    '/v1/translate',
    { text: params.text, target: params.target, source: params.source },
    params,
  );
}

/** Correct the spelling of Kurdish text. 1 credit per 200 characters (at least 2). */
export async function spell(client: APIClient, text: string, opts: RequestOptions = {}): Promise<TextResult> {
  needText(text);
  return textCall(client, '/v1/spell', { text }, opts);
}

/** Correct the grammar of Kurdish text. 1 credit per 200 characters (at least 2). */
export async function grammar(client: APIClient, text: string, opts: RequestOptions = {}): Promise<TextResult> {
  needText(text);
  return textCall(client, '/v1/grammar', { text }, opts);
}

/** Read the text in an image (png, jpg, webp, heic, tiff; up to 15 MB). 3 credits (6 above 2 megapixels). */
export async function ocr(
  client: APIClient,
  image: FileInput,
  opts: FileOptions & RequestOptions = {},
): Promise<TextResult> {
  const source = await openSource(image, opts, 'image');
  try {
    const blob = await sourceToBlob(source);
    const { data, credits } = await client._json<{ result?: unknown }>({
      method: 'POST',
      path: '/v1/ocr',
      body: () => {
        const form = new FormData();
        form.append('image', blob, source.name);
        return form;
      },
      safeToRepeat: false,
      keyed: true,
      replayable: source.replayable !== false,
      paid: true,
      options: pickOptions(opts),
    });
    return { result: typeof data?.result === 'string' ? data.result : '', ...credits };
  } finally {
    await source.close?.();
  }
}
