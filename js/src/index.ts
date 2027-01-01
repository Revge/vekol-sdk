export { Vekol } from './client.js';
export { Vekol as default } from './client.js';
export { VERSION, DEFAULT_BASE_URL, maskKey } from './core.js';
export type { Credits, RequestOptions, VekolOptions, WebSocketConstructor, WebSocketLike } from './core.js';
export * from './errors.js';
export type { FileInput, FileOptions, UploadSource } from './files.js';
export type { MediaUploadOptions, UploadProgress, WaitOptions } from './jobs.js';
export { VOICES } from './voices-catalog.js';
export type { BuiltInVoice } from './voices-catalog.js';
export { SttStream } from './realtime.js';
export type {
  SttClosed,
  SttCredits,
  SttErrorMessage,
  SttFinal,
  SttPartial,
  SttReady,
  SttStreamEvents,
  SttStreamMessage,
} from './realtime.js';
export type { StreamToken, SttStreamParams, TranscribeOptions, Transcription } from './resources/stt.js';
export type { TextResult, TranslateParams } from './resources/text.js';
export type {
  CustomVoice,
  TtsParams,
  TtsResult,
  TtsStreamParams,
  TtsStreamResult,
  VoiceCreateParams,
} from './resources/tts.js';
export type {
  SubtitleBurn,
  SubtitleBurnOptions,
  SubtitleCreateOptions,
  SubtitleCue,
  SubtitleJob,
  SubtitleTrack,
  SubtitleTrackInfo,
  SubtitleTrackOptions,
} from './resources/subtitles.js';
export type { Download, DownloadStream, DubCreateOptions, DubJob, DubLine, DubLines } from './resources/dub.js';
export { verifyWebhook } from './webhooks.js';
export type {
  DubWebhookEvent,
  SubtitlesBurnWebhookEvent,
  SubtitlesTranslationWebhookEvent,
  SubtitlesWebhookEvent,
  VerifyWebhookOptions,
  WebhookEvent,
  WebhookEventType,
  WebhookTestEvent,
} from './webhooks.js';
