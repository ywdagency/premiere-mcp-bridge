import { BridgeError } from './bridge-protocol';

interface TranscriptItem { start?: number; duration?: number; text?: string }
interface TranscriptSegment extends TranscriptItem { words?: TranscriptItem[] }

export function transcriptPage(value: unknown, words: boolean, offset: number, limit: number): Record<string, unknown> {
  if (typeof value !== 'string' || !value.trim()) return { available: false };
  if (value.length > 5000000) throw new BridgeError('TRANSCRIPT_TOO_LARGE', 'The source transcript exceeds the bridge read limit.');
  let source: { segments?: TranscriptSegment[]; language?: unknown };
  try { source = JSON.parse(value); }
  catch { throw new BridgeError('TRANSCRIPT_UNREADABLE', 'Premiere returned an unreadable transcript.'); }
  if (!Array.isArray(source?.segments)) return { available: false };
  const segments = source.segments.filter(segment => segment && typeof segment === 'object');
  const items = words
    ? segments.flatMap(segment => Array.isArray(segment.words) ? segment.words : [])
    : segments.map(segment => ({ ...segment, text: segment.text ?? (Array.isArray(segment.words)
      ? segment.words.map(word => word?.text ?? '').join(' ') : '') }));
  const rows = items.filter(item => item && typeof item.text === 'string' && item.text.trim() &&
    typeof item.start === 'number' && typeof item.duration === 'number' &&
    Number.isFinite(item.start + item.duration) && item.start >= 0 && item.duration >= 0);
  return {
    available: rows.length > 0,
    ...(typeof source.language === 'string' && { language: source.language.slice(0, 32) }),
    timeBasis: 'project-item source seconds',
    rows: rows.slice(offset, offset + limit).map(item => ({
      start: item.start, end: item.start! + item.duration!, text: item.text!.slice(0, 2000),
    })),
    page: { offset, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null },
  };
}
