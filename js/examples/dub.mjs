// node examples/dub.mjs ./clip.mp4 ckb
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Vekol } from 'vekol';

const vekol = new Vekol();
const job = await vekol.dub.create(process.argv[2], {
  target: process.argv[3] ?? 'ckb',
  voice: 'actor',
  // You confirm that you hold the rights to this content and to the voices in it.
  rightsAccepted: true,
});
const done = await vekol.dub.wait(job.id, { onProgress: (j) => console.log(j.stage, `${j.progress}%`) });
const file = await vekol.dub.downloadStream(done);
await pipeline(Readable.fromWeb(file.stream), createWriteStream('dubbed.mp4'));
