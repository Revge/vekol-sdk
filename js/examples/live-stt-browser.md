# Live speech-to-text in a browser

The API key stays on your server. The browser gets a token that works once, for 60 seconds.

**Server** (any framework):

```js
import { Vekol } from 'vekol';
const vekol = new Vekol(); // VEKOL_API_KEY

app.post('/stt-token', requireLogin, async (req, res) => {
  const { token } = await vekol.stt.createStreamToken();
  res.json({ token });
});
```

**Browser**:

```js
import { Vekol } from 'vekol';

const vekol = new Vekol(); // no key in the browser
const { token } = await (await fetch('/stt-token', { method: 'POST' })).json();
const session = await vekol.stt.stream({ token, language: 'ckb' });
session.on('final', (e) => console.log(e.text));

// Microphone → 16 kHz mono 16-bit PCM
const media = await navigator.mediaDevices.getUserMedia({ audio: true });
const audio = new AudioContext({ sampleRate: 16000 });
await audio.audioWorklet.addModule('/pcm-worklet.js'); // posts Int16Array blocks
const node = new AudioWorkletNode(audio, 'pcm');
node.port.onmessage = (e) => session.sendAudio(e.data);
audio.createMediaStreamSource(media).connect(node);
```
