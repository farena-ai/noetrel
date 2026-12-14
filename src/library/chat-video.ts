import { en } from '../i18n.ts';
import { sniffMedia } from '../documents/viewer.ts';
import type { ChatRequest, ProviderConfig } from '../providers/types.ts';
import type { Conversation } from '../store.ts';
import type { SharedDoc } from './intake.ts';
import type { LibraryStore } from './store.ts';

const MAX_VIDEO = 20 * 1024 * 1024;

/** Recheck ownership and size at use time, including messages that waited in the queue. */
export function currentVideo(lib: Pick<LibraryStore, 'get' | 'file'> | undefined, docs: SharedDoc[],
  conv: Pick<Conversation, 'providerId' | 'model'>, config: ProviderConfig, model: string): NonNullable<ChatRequest['video']> {
  if (!config.local || config.kind !== 'openai-compatible' || conv.providerId !== config.id || (conv.model ?? config.defaultModel) !== model) {
    throw new Error(en('Select a local OpenAI-compatible video model in this chat first.'));
  }
  const clips = docs.filter((d) => d.nativeVideo);
  const doc = clips.length === 1 && lib?.get(clips[0].id);
  if (!doc || !doc.keep || doc.kind !== 'video' || doc.status !== 'ready' || doc.size > MAX_VIDEO) {
    throw new Error(en('Attach one MP4 or WebM up to 20 MB in your own chat.'));
  }
  const bytes = lib?.file(doc);
  const mime = bytes && sniffMedia(bytes);
  if (!bytes || bytes.length !== doc.size || (mime !== 'video/mp4' && mime !== 'video/webm')) {
    throw new Error(en('Choose a saved video in your own chat.'));
  }
  return { mime, data: bytes.toString('base64') };
}
