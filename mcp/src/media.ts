import { type FileHandle } from 'node:fs/promises';

/**
 * How long a media file plays, read from its header — cheap (a few small reads) and only
 * used to ESTIMATE a price before a call. The API measures the real length itself.
 * `exact: false` means the header could not be read and the length is a cautious guess
 * from the file size (it assumes a very low bitrate, so it errs towards "longer").
 */
export async function probeSeconds(handle: FileHandle, size: number): Promise<{ seconds: number; exact: boolean }> {
  try {
    const head = await readAt(handle, 0, Math.min(size, 64 * 1024));
    const seconds = wavSeconds(head, size) ?? (await mp4Seconds(handle, size, head)) ?? mp3Seconds(head, size);
    if (seconds !== undefined && Number.isFinite(seconds) && seconds > 0) return { seconds, exact: true };
  } catch {
    // unreadable header → the guess below
  }
  return { seconds: size / 2000, exact: false }; // as if it were 16 kbit/s
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

function wavSeconds(head: Buffer, size: number): number | undefined {
  if (head.length < 44 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return undefined;
  let at = 12;
  let bytesPerSecond = 0;
  while (at + 8 <= head.length) {
    const id = head.toString('latin1', at, at + 4);
    const length = head.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 24 <= head.length) {
      const channels = head.readUInt16LE(at + 10);
      const rate = head.readUInt32LE(at + 12);
      const bits = head.readUInt16LE(at + 22);
      bytesPerSecond = rate * channels * Math.floor(bits / 8) || head.readUInt32LE(at + 16);
    } else if (id === 'data') {
      if (!bytesPerSecond) return undefined;
      const rest = size - (at + 8);
      const dataBytes = length === 0 || length === 0xffffffff || length > rest ? rest : length;
      return dataBytes / bytesPerSecond;
    }
    at += 8 + length + (length % 2);
  }
  return undefined;
}

/** MP4 / MOV / M4A: the movie header (`moov` → `mvhd`) holds timescale and duration. */
async function mp4Seconds(handle: FileHandle, size: number, head: Buffer): Promise<number | undefined> {
  if (head.length < 12 || !['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(head.toString('latin1', 4, 8))) return undefined;
  let at = 0;
  for (let boxes = 0; boxes < 2000 && at + 8 <= size; boxes++) {
    const header = await readAt(handle, at, 16);
    if (header.length < 8) return undefined;
    let length = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    let headerSize = 8;
    if (length === 1 && header.length >= 16) {
      length = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    } else if (length === 0) length = size - at;
    if (length < headerSize) return undefined;
    if (type === 'moov') {
      const moov = await readAt(handle, at + headerSize, Math.min(length - headerSize, 1024 * 1024));
      let p = 0;
      while (p + 8 <= moov.length) {
        const childLength = moov.readUInt32BE(p);
        if (moov.toString('latin1', p + 4, p + 8) === 'mvhd') {
          const body = moov.subarray(p + 8);
          if (body.length < 20) return undefined;
          if (body[0] === 1) {
            if (body.length < 32) return undefined;
            const timescale = body.readUInt32BE(20);
            return timescale ? Number(body.readBigUInt64BE(24)) / timescale : undefined;
          }
          const timescale = body.readUInt32BE(12);
          return timescale ? body.readUInt32BE(16) / timescale : undefined;
        }
        if (childLength < 8) return undefined;
        p += childLength;
      }
      return undefined;
    }
    at += length;
  }
  return undefined;
}

const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** MP3: the bitrate of the first frame. Rough for variable-bitrate files; never below 32 kbit/s. */
function mp3Seconds(head: Buffer, size: number): number | undefined {
  let at = 0;
  if (head.length > 10 && head.toString('latin1', 0, 3) === 'ID3') {
    at = 10 + (((head[6] ?? 0) & 0x7f) << 21) + (((head[7] ?? 0) & 0x7f) << 14) + (((head[8] ?? 0) & 0x7f) << 7) + ((head[9] ?? 0) & 0x7f);
  } else if (!(head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0)) {
    return undefined;
  }
  for (; at + 4 <= head.length; at++) {
    const b1 = head[at + 1] ?? 0;
    const b2 = head[at + 2] ?? 0;
    if (head[at] !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const version = (b1 >> 3) & 3; // 3 = MPEG-1
    const layer = (b1 >> 1) & 3; // 1 = layer III
    const index = b2 >> 4;
    if (version === 1 || layer !== 1 || index === 0 || index === 15) continue;
    const kbps = Math.max(32, (version === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[index] ?? 0);
    return ((size - at) * 8) / (kbps * 1000);
  }
  return undefined;
}
