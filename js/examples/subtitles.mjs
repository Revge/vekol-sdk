// node examples/subtitles.mjs ./talk.mp4
import { writeFile } from 'node:fs/promises';
import { Vekol } from 'vekol';

const vekol = new Vekol();
const job = await vekol.subtitles.create(process.argv[2], {
  translate: ['en', 'ar'],
  speakers: true,
  onProgress: ({ loaded, total }) => console.log(`uploaded ${Math.round((loaded / total) * 100)}%`),
});
console.log(`started ${job.id} — ${job.creditsCharged} credits`);

const done = await vekol.subtitles.wait(job.id, { onProgress: (j) => console.log(j.stage, `${j.progress}%`) });
for (const track of done.tracks.filter((t) => t.status === 'ready')) {
  await writeFile(`talk.${track.language}.srt`, await vekol.subtitles.track(job.id, track.language, { format: 'srt' }));
}
