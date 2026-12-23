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

export interface SpokenWord { start: number; end: number; text: string }

/** All spoken words in source seconds; separate punctuation joins the word before it. */
export function transcriptWords(value: unknown): SpokenWord[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  if (value.length > 5000000) throw new BridgeError('TRANSCRIPT_TOO_LARGE', 'The source transcript exceeds the bridge read limit.');
  let source: { segments?: TranscriptSegment[] };
  try { source = JSON.parse(value); }
  catch { throw new BridgeError('TRANSCRIPT_UNREADABLE', 'Premiere returned an unreadable transcript.'); }
  const words: SpokenWord[] = [];
  for (const segment of Array.isArray(source?.segments) ? source.segments : [])
    for (const word of Array.isArray(segment?.words) ? segment.words : []) {
      const text = typeof word?.text === 'string' ? word.text.trim() : '';
      if (!text) continue;
      const last = words[words.length - 1];
      if (last && /^[^\p{L}\p{N}]+$/u.test(text) && !/^[&+$€£%#@]/.test(text)) { last.text += text; continue; }
      if (typeof word.start !== 'number' || typeof word.duration !== 'number' ||
          !Number.isFinite(word.start + word.duration) || word.start < 0 || word.duration < 0) continue;
      words.push({ start: word.start, end: word.start + word.duration, text: text.slice(0, 200) });
    }
  return words;
}

export interface TimedText { start: bigint; end: bigint; text: string }

/** Group timed words into caption rows at sentence ends, pauses and length limits. */
export function captionRows(words: TimedText[], maxWords: number, maxChars: number, pause: bigint): TimedText[] {
  const rows: TimedText[] = [];
  let count = 0;
  for (const word of words) {
    const row = rows[rows.length - 1];
    if (row && count < maxWords && row.text.length + 1 + word.text.length <= maxChars &&
        word.start - row.end < pause && !/[.!?…]["'»”)]*$/.test(row.text)) {
      row.text += ` ${word.text}`;
      row.end = word.end;
      count++;
    } else {
      rows.push({ ...word });
      count = 1;
    }
  }
  // Hold a row over a short pause so captions do not flicker.
  for (let i = 0; i + 1 < rows.length; i++)
    if (rows[i + 1].start - rows[i].end < pause) rows[i].end = rows[i + 1].start;
  return rows;
}
