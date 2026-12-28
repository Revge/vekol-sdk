// node examples/tts.mjs   (needs VEKOL_API_KEY)
import { writeFile } from 'node:fs/promises';
import { Vekol } from 'vekol';

const vekol = new Vekol();

const speech = await vekol.tts.create({ text: '[happy]سڵاو، بەخێربێیت[/happy] [pause 1s] چۆنیت؟', voice: 'aryan' });
await writeFile('hello.wav', new Uint8Array(speech.audio));
console.log(`hello.wav — ${speech.creditsCharged} credits, ${speech.creditsBalance} left`);

// Streaming: sound starts arriving after about a second, whatever the length of the text.
const { stream } = await vekol.tts.stream({ text: 'Hello from Vekol.', voice: 'grace', format: 'mp3' });
const parts = [];
for await (const chunk of stream) parts.push(chunk);
await writeFile('hello.mp3', Buffer.concat(parts));
