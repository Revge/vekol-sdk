// node examples/text.mjs
import { Vekol, InsufficientCreditsError, RateLimitError } from 'vekol';

const vekol = new Vekol();
try {
  console.log((await vekol.translate({ text: 'Hello, welcome', target: 'ckb' })).result);
  console.log((await vekol.spell('ئەمە دەقێكی نموونەیە')).result);
  console.log((await vekol.grammar('ئەمە دەقێكی نموونەیە')).result);
  console.log((await vekol.ocr('./page.png')).result);
} catch (err) {
  if (err instanceof InsufficientCreditsError) console.error('Out of credits — top up at vekol.krd');
  else if (err instanceof RateLimitError) console.error(`Slow down; retry in ${err.retryAfter ?? '?'} s`);
  else throw err;
}
