// Live speech-to-text from raw PCM on stdin (16 kHz, mono, signed 16-bit little-endian):
//   ffmpeg -f avfoundation -i ":0" -ar 16000 -ac 1 -f s16le - | node examples/live-stt.mjs
// On Node < 22: npm install ws
import WebSocket from 'ws';
import { Vekol } from 'vekol';

const vekol = new Vekol({ WebSocket });
const session = await vekol.stt.stream({ language: 'ckb' });

session.on('partial', (e) => process.stdout.write(`\r… ${e.text}`));
session.on('final', (e) => console.log(`\r${e.start.toFixed(1)}s  ${e.text}`));
session.on('credits', (e) => console.error(`[${e.charged} credits so far, ${e.balance} left]`));
session.on('error', (err) => console.error(`error: ${err.code ?? ''} ${err.message}`));

await session.ready;
process.stdin.on('data', (chunk) => session.sendAudio(chunk));
process.stdin.on('end', async () => console.error(await session.end()));
