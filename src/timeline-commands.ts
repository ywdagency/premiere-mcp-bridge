// Handlers for the named editing commands. Only fixed, documented Premiere members.
// Writes keep the bridge rules: exact preconditions, locked transactions.
import { AnimationRow, BridgeArgs, BridgeError, CaptionRow, WordRange } from './bridge-protocol';
import type { PremiereApi, ApiHost } from './api-runtime';
import { findProjectItem, listProjectItems } from './project-organization';
import { captionRows, SpokenWord, TimedText, transcriptPage, transcriptWords } from './transcript-inspection';
import { versionSupported } from './api-policy';

type Kind = 'video' | 'audio';
interface Clip { native: any; start: bigint; end: bigint; sourceIn: bigint; sourceOut: bigint; itemId: string; index: number }
interface Track { kind: Kind; index: number; native: any; clips: Clip[] }
interface Range { start: bigint; end: bigint }
interface TimelineWord extends TimedText { clipIndex: number }
interface Key { ticks: string; value: unknown; mode?: unknown }
interface KeyedParam { param: any; name: string; varying: boolean; keys: Key[] }
interface CopiedParam { index: number; name: string; value?: unknown; keys?: Array<{ at: bigint; value: unknown; mode?: unknown }> }

const MAX_TRACKS = 64;
const MAX_CLIPS = 200; // splitting and cutting: many native calls inside one request deadline
const MAX_READ_CLIPS = 1000;
// Intrinsic video properties: stable match names and order; display names are localized.
const INTRINSIC: Record<AnimationRow['property'], { component: string; index: number; name: string }> = {
  position: { component: 'AE.ADBE Motion', index: 0, name: 'Position' },
  scale: { component: 'AE.ADBE Motion', index: 1, name: 'Scale' },
  rotation: { component: 'AE.ADBE Motion', index: 4, name: 'Rotation' },
  anchor: { component: 'AE.ADBE Motion', index: 5, name: 'Anchor Point' },
  opacity: { component: 'AE.ADBE Opacity', index: 0, name: 'Opacity' },
};
const EASING: Record<string, string> = { linear: 'LINEAR', ease: 'BEZIER', hold: 'HOLD' };
const TICKS_PER_MICROSECOND = 254016n;
const SPEECH_PAUSE = 600000n * TICKS_PER_MICROSECOND; // starts a new caption
const MAX_KEYFRAMES = 200;
// Every clip has these; they cannot be added as effects.
const INTRINSIC_COMPONENT = /^(AE\.ADBE (Motion|Opacity)$|Internal )/;
const CAPTION_RESERVE_MS = 6000; // time kept to finish the current caption and verify
const fail = (code: string, message: string): never => { throw new BridgeError(code, message); };
const clipped = (value: unknown, max = 256): string => String(value ?? '').slice(0, max);

// Premiere returns this placeholder for a sequence without In/Out points.
const pointTicks = (ticks: string | null): string | null => ticks === '-101606400000000000' ? null : ticks;

export class TimelineCommands {
  constructor(private readonly host: ApiHost, private readonly api: PremiereApi) {}

  private get ppro(): any { return this.host.module; }
  private time(ticks: unknown): any { return this.ppro.TickTime.createWithTicks(String(ticks)); }
  private supports(version: string): boolean { return versionSupported(this.host.version, version); }
  private gate(expiresAt: number): void {
    if (!this.host.writesEnabled()) fail('WRITES_DISABLED', 'Launch Premiere MCP Bridge first.');
    if (Date.now() >= expiresAt) fail('REQUEST_EXPIRED', 'The operation expired before entering Premiere.');
  }

  private async project(args: BridgeArgs): Promise<any> {
    const project = await this.host.getActiveProject();
    if (!project || project.guid.toString() !== args.projectId)
      fail('ACTIVE_CONTEXT_CHANGED', 'The requested project is no longer active.');
    return project;
  }
  private async sequence(project: any, args: BridgeArgs): Promise<any> {
    const sequence = args.sequenceId === undefined
      ? await project.getActiveSequence()
      : (await project.getSequences()).find((s: any) => s.guid.toString() === args.sequenceId);
    if (!sequence) fail('SEQUENCE_NOT_FOUND', 'The requested sequence is not in this project.');
    return sequence;
  }
  private async target(args: BridgeArgs, expiresAt: number): Promise<{ project: any; sequence: any }> {
    this.gate(expiresAt);
    const project = await this.project(args), sequence = await this.sequence(project, args);
    return { project, sequence };
  }

  private transaction(project: any, expiresAt: number, label: string, actions: () => any[]): void {
    let accepted = false;
    project.lockedAccess(() => {
      this.gate(expiresAt);
      accepted = project.executeTransaction((compound: any) => {
        for (const action of actions()) compound.addAction(action);
      }, label);
    });
    if (!accepted) fail('TRANSACTION_FAILED', 'Premiere did not confirm the transaction. Inspect the sequence before another edit.');
  }
  private selectionTransaction(project: any, expiresAt: number, label: string, items: any[], action: (selection: any) => any): void {
    let accepted = false;
    project.lockedAccess(() => {
      this.gate(expiresAt);
      this.ppro.TrackItemSelection.createEmptySelection((selection: any) => {
        for (const item of items) selection.addItem(item, false);
        accepted = project.executeTransaction((compound: any) => compound.addAction(action(selection)), label);
      });
    });
    if (!accepted) fail('TRANSACTION_FAILED', 'Premiere did not confirm the transaction. Inspect the sequence before another edit.');
  }

  private async track(sequence: any, kind: Kind, index: number): Promise<any> {
    const count = await sequence[kind === 'video' ? 'getVideoTrackCount' : 'getAudioTrackCount']();
    if (index >= count) fail('TRACK_NOT_FOUND', 'The requested zero-based track does not exist.');
    return sequence[kind === 'video' ? 'getVideoTrack' : 'getAudioTrack'](index);
  }
  private items(track: any, type: 'CLIP' | 'TRANSITION' = 'CLIP'): any[] {
    return track.getTrackItems(this.ppro.Constants.TrackItemType[type], false) ?? [];
  }
  private async observe(native: any, index: number): Promise<Clip> {
    const [start, end, sourceIn, sourceOut, item] = await Promise.all([
      native.getStartTime(), native.getEndTime(), native.getInPoint(), native.getOutPoint(), native.getProjectItem(),
    ]);
    return { native, index, start: BigInt(start.ticks), end: BigInt(end.ticks),
      sourceIn: BigInt(sourceIn.ticks), sourceOut: BigInt(sourceOut.ticks), itemId: item?.getId() ?? '' };
  }
  private async layout(sequence: any, maximum = MAX_CLIPS): Promise<Track[]> {
    const tracks: Track[] = [];
    let total = 0;
    for (const kind of ['video', 'audio'] as const) {
      const count = await sequence[kind === 'video' ? 'getVideoTrackCount' : 'getAudioTrackCount']();
      for (let index = 0; index < count; index++) {
        if (tracks.length >= MAX_TRACKS) fail('EDIT_LIMIT', `This operation supports at most ${MAX_TRACKS} tracks.`);
        const native = await this.track(sequence, kind, index);
        const clips: Clip[] = [];
        for (const [position, clip] of this.items(native).entries()) {
          if (++total > maximum) fail('EDIT_LIMIT', `This operation supports sequences of at most ${maximum} clips.`);
          clips.push(await this.observe(clip, position));
        }
        tracks.push({ kind, index, native, clips });
      }
    }
    return tracks;
  }
  /** Resolve one observed clip and refuse if it no longer matches. */
  private async locate(sequence: any, locator: BridgeArgs): Promise<any> {
    const track = await this.track(sequence, locator.trackType as Kind, locator.trackIndex as number);
    const native = this.items(track)[locator.clipIndex as number];
    if (!native) fail('CLIP_CHANGED', 'The clip no longer exists at the observed locator.');
    const clip = await this.observe(native, locator.clipIndex as number);
    if (String(clip.start) !== locator.expectedStartTicks || String(clip.end) !== locator.expectedEndTicks ||
        clip.itemId !== locator.expectedProjectItemId)
      fail('CLIP_CHANGED', 'The observed clip no longer matches. Read its current state before editing.');
    return native;
  }
  private result(project: any, sequence: any, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { projectId: project.guid.toString(), sequenceId: sequence.guid.toString(), ...extra, saved: false };
  }

  // Reads

  async listTracks(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args), sequence = await this.sequence(project, args);
    const tracks: Record<string, unknown>[] = [];
    for (const kind of ['video', 'audio', 'caption'] as const) {
      const prefix = kind === 'video' ? 'Video' : kind === 'audio' ? 'Audio' : 'Caption';
      const count = await sequence[`get${prefix}TrackCount`]?.() ?? 0;
      for (let index = 0; index < count && tracks.length < 128; index++) {
        const track = await sequence[`get${prefix}Track`](index);
        tracks.push({ type: kind, index, name: clipped(track.name, 128), muted: await track.isMuted?.() ?? null,
          clips: this.items(track).length, transitions: kind === 'caption' ? 0 : this.items(track, 'TRANSITION').length,
          ...(this.supports('27.1') ? { locked: track.locked ?? null, targeted: track.isTargeted?.() ?? null } : {}) });
      }
    }
    return this.result(project, sequence, { readOnly: true, tracks });
  }

  async getSequenceSettings(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args), sequence = await this.sequence(project, args);
    const optional = async <T>(read: () => T | Promise<T>): Promise<T | null> => {
      try { return await read() ?? null; } catch { return null; }
    };
    const ticksOf = async (read: () => any): Promise<string | null> => (await optional<any>(read))?.ticks ?? null;
    const settings: any = await sequence.getSettings();
    const rect: any = await optional(() => settings.getVideoFrameRect());
    const workArea = this.supports('26.5') && this.ppro.WorkAreaUtils
      ? { inTicks: await ticksOf(() => this.ppro.WorkAreaUtils.getWorkAreaInPoint(sequence)),
          outTicks: await ticksOf(() => this.ppro.WorkAreaUtils.getWorkAreaOutPoint(sequence)) }
      : null;
    return this.result(project, sequence, { readOnly: true,
      width: rect?.width ?? null, height: rect?.height ?? null,
      frameRate: (await optional<any>(() => settings.getVideoFrameRate()))?.value ?? null,
      pixelAspectRatio: await optional(() => settings.getVideoPixelAspectRatio()),
      audioSampleRate: (await optional<any>(() => settings.getAudioSampleRate()))?.value ?? null,
      ticksPerFrame: await optional(() => sequence.getTimebase()),
      inTicks: pointTicks(await ticksOf(() => sequence.getInPoint())), outTicks: pointTicks(await ticksOf(() => sequence.getOutPoint())),
      playheadTicks: await ticksOf(() => sequence.getPlayerPosition()), endTicks: await ticksOf(() => sequence.getEndTime()),
      zeroPointTicks: await ticksOf(() => sequence.getZeroPoint()), workArea });
  }

  private async markers(sequence: any): Promise<{ owner: any; list: any[] }> {
    const owner = await this.ppro.Markers.getMarkers(sequence);
    return { owner, list: await owner.getMarkers() ?? [] };
  }
  private async markerRow(marker: any, index: number): Promise<Record<string, unknown>> {
    return { markerIndex: index, name: clipped(await marker.getName()), type: clipped(await marker.getType(), 64),
      startTicks: (await marker.getStart()).ticks, durationTicks: (await marker.getDuration()).ticks,
      comments: clipped(await marker.getComments(), 512), colorIndex: await marker.getColorIndex() };
  }
  async listMarkers(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args), sequence = await this.sequence(project, args);
    const { list } = await this.markers(sequence);
    const from = (args.offset as number) ?? 0, size = (args.limit as number) ?? 25;
    const markers = [];
    for (let i = from; i < Math.min(list.length, from + size); i++) markers.push(await this.markerRow(list[i], i));
    return this.result(project, sequence, { readOnly: true, markers, total: list.length,
      nextOffset: from + markers.length < list.length ? from + markers.length : null });
  }

  private async clipAt(sequence: any, args: BridgeArgs): Promise<any> {
    const track = await this.track(sequence, args.trackType as Kind, args.trackIndex as number);
    const clip = this.items(track)[args.clipIndex as number];
    if (!clip) fail('CLIP_CHANGED', 'No clip exists at this locator.');
    return clip;
  }
  /** Keyframes wrap their value once or twice ({value:{value}}). */
  private unwrap(value: any): any {
    let v = value;
    for (let depth = 0; depth < 2 && v && typeof v === 'object' && 'value' in v; depth++) v = v.value;
    return v;
  }
  private plain(value: any): unknown {
    const v = this.unwrap(value);
    if (v && typeof v.getText === 'function') return clipped(v.getText(), 512);
    if (typeof v === 'string') return clipped(v, 512);
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'boolean' || v === null || v === undefined) return v ?? null;
    if (Array.isArray(v)) return v.slice(0, 4);
    if (typeof v.x === 'number') return [v.x, v.y];
    if (typeof v.red === 'number') return { red: v.red, green: v.green, blue: v.blue, alpha: v.alpha };
    return null;
  }
  private keyframeTicks(param: any, maximum = 50): string[] {
    try { return (param.getKeyframeListAsTickTimes() ?? []).slice(0, maximum).map((t: any) => t.ticks); }
    catch { return []; }
  }
  async listClipEffects(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args), sequence = await this.sequence(project, args);
    const chain = await (await this.clipAt(sequence, args)).getComponentChain();
    const count = await chain.getComponentCount();
    const describe = async (index: number) => {
      const component = await chain.getComponentAtIndex(index);
      return { component, row: { componentIndex: index, matchName: clipped(await component.getMatchName()),
        name: clipped(await component.getDisplayName()), params: await component.getParamCount() } };
    };
    if (args.componentIndex === undefined) {
      const effects = [];
      for (let i = 0; i < Math.min(count, 64); i++) effects.push((await describe(i)).row);
      return this.result(project, sequence, { readOnly: true, effects, total: count });
    }
    if ((args.componentIndex as number) >= count) fail('EFFECT_NOT_FOUND', 'No effect exists at this component index.');
    const { component, row } = await describe(args.componentIndex as number);
    const from = (args.offset as number) ?? 0, size = (args.limit as number) ?? 30;
    const params = [];
    for (let i = from; i < Math.min(row.params, from + size); i++) {
      const param = await component.getParam(i);
      let value: unknown = null, keyframed = false;
      try { value = this.plain(await param.getStartValue()); } catch { /* Some parameters have no readable value. */ }
      try { keyframed = !!(await param.isTimeVarying()); } catch { /* Not keyframeable. */ }
      params.push({ paramIndex: i, name: clipped(param.displayName, 128), value,
        ...(keyframed ? { keyframeTicks: this.keyframeTicks(param) } : {}) });
    }
    return this.result(project, sequence, { readOnly: true, effect: row, parameters: params,
      nextOffset: from + params.length < row.params ? from + params.length : null });
  }

  async listAvailableEffects(args: BridgeArgs): Promise<Record<string, unknown>> {
    let names: Array<{ effect: string; label?: string }>;
    if (args.kind === 'video') {
      const matches: string[] = await this.ppro.VideoFilterFactory.getMatchNames();
      const labels: string[] = await this.ppro.VideoFilterFactory.getDisplayNames();
      names = matches.map((effect, i) => ({ effect, ...(labels.length === matches.length ? { label: labels[i] } : {}) }));
    } else if (args.kind === 'audio') {
      names = (await this.ppro.AudioFilterFactory.getDisplayNames() as string[]).map((effect) => ({ effect }));
    } else {
      names = (await this.ppro.TransitionFactory.getVideoTransitionMatchNames() as string[]).map((effect) => ({ effect }));
    }
    const query = String(args.query ?? '').toLowerCase();
    const found = names.filter((n) => `${n.effect} ${n.label ?? ''}`.toLowerCase().includes(query));
    const from = (args.offset as number) ?? 0, size = (args.limit as number) ?? 100;
    const page = found.slice(from, from + size);
    return { readOnly: true, kind: args.kind, effects: page, total: found.length,
      nextOffset: from + page.length < found.length ? from + page.length : null };
  }

  async getSelection(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args);
    const sequence = await project.getActiveSequence();
    const clips: Record<string, unknown>[] = [];
    if (sequence) {
      const selected = new Set<string>();
      // Clip and track report the same media-type GUID; the MediaType enum does not on every host.
      const videoType = await sequence.getVideoTrackCount() > 0 ? String(await (await sequence.getVideoTrack(0)).getMediaType()) : '';
      for (const item of await (await sequence.getSelection())?.getTrackItems?.() ?? []) {
        const video = String(await item.getMediaType()) === videoType;
        selected.add(`${video ? 'video' : 'audio'}:${await item.getTrackIndex()}:${(await item.getStartTime()).ticks}`);
      }
      if (selected.size) {
        for (const track of await this.layout(sequence, MAX_READ_CLIPS))
          for (const clip of track.clips)
            if (selected.has(`${track.kind}:${track.index}:${clip.start}`) && clips.length < 50)
              clips.push({ trackType: track.kind, trackIndex: track.index, clipIndex: clip.index,
                projectItemId: clip.itemId, startTicks: String(clip.start), endTicks: String(clip.end) });
      }
    }
    let items: Record<string, unknown>[] = [];
    try {
      const selection = await this.ppro.ProjectUtils.getSelection(project);
      items = (await selection.getItems()).slice(0, 50).map((item: any) => ({ id: item.getId(), name: clipped(item.name) }));
    } catch { /* No focused Project panel selection. */ }
    return { readOnly: true, projectId: project.guid.toString(), sequenceId: sequence?.guid.toString() ?? null, clips, projectItems: items };
  }

  private async sourceItem(project: any, args: BridgeArgs): Promise<{ item: any; source: any }> {
    const item = await findProjectItem(this.host, project, args.itemId as string);
    let source: any;
    try { source = this.ppro.ClipProjectItem.cast(item); } catch { source = null; }
    if (!source) fail('ITEM_NOT_MEDIA', 'This Project-panel item is not a media or sequence item.');
    return { item, source };
  }
  async getItemInfo(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args);
    const { item, source } = await this.sourceItem(project, args);
    const optional = async (read: () => any): Promise<any> => { try { return await read() ?? null; } catch { return null; } };
    return { readOnly: true, projectId: project.guid.toString(), itemId: args.itemId, name: clipped(item.name),
      offline: await optional(() => source.isOffline()), isSequence: await optional(() => source.isSequence()),
      multicam: await optional(() => source.isMulticamClip()), merged: await optional(() => source.isMergedClip()),
      hasProxy: await optional(() => source.hasProxy()), contentType: await optional(() => source.getContentType()),
      colorLabel: await optional(() => source.getColorLabelIndex()),
      inTicks: await optional(async () => (await source.getInPoint(this.ppro.Constants.MediaType.VIDEO))?.ticks),
      outTicks: await optional(async () => (await source.getOutPoint(this.ppro.Constants.MediaType.VIDEO))?.ticks),
      durationTicks: this.supports('26.5') ? await optional(async () => (await (await source.getMedia()).getDuration()).ticks) : null,
      hasTranscript: this.supports('26.3') ? await optional(() => this.ppro.Transcript.hasTranscript(source)) : null,
      ...(args.includePath === true ? { mediaPath: await optional(() => source.getMediaFilePath()) } : {}) };
  }
  async getClipTranscript(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args);
    const { item, source } = await this.sourceItem(project, args);
    const base = { readOnly: true, itemId: args.itemId, source: clipped(item.name) };
    if (this.supports('26.3') && !(await this.ppro.Transcript.hasTranscript(source))) return { ...base, available: false };
    const text = await this.ppro.Transcript.exportToJSON(source);
    return { ...base, ...transcriptPage(text, args.granularity === 'words', (args.offset as number) ?? 0, (args.limit as number) ?? 20) };
  }

  // Speech on the timeline

  private async speech(sequence: any, args: BridgeArgs): Promise<{ words: TimelineWord[]; missing: Array<Record<string, unknown>> }> {
    const track = await this.track(sequence, args.trackType as Kind, args.trackIndex as number);
    const frame = await this.frame(sequence), natives = this.items(track);
    if (natives.length > MAX_READ_CLIPS) fail('EDIT_LIMIT', `This operation supports at most ${MAX_READ_CLIPS} clips on one track.`);
    const sources = new Map<string, SpokenWord[] | null>();
    const words: TimelineWord[] = [], missing: Array<Record<string, unknown>> = [];
    const snap = (at: bigint) => (at + frame / 2n) / frame * frame;
    for (const [index, native] of natives.entries()) {
      const clip = await this.observe(native, index);
      if (await native.getSpeed() !== 1 || await native.isSpeedReversed()) { missing.push({ clipIndex: index, reason: 'speed_changed' }); continue; }
      if (!sources.has(clip.itemId)) {
        let source: any = null;
        try { source = this.ppro.ClipProjectItem.cast(await native.getProjectItem()); } catch { /* Not media. */ }
        sources.set(clip.itemId, source && await this.ppro.Transcript.hasTranscript(source)
          ? transcriptWords(await this.ppro.Transcript.exportToJSON(source)) : null);
      }
      const spoken = sources.get(clip.itemId);
      if (!spoken?.length) { missing.push({ clipIndex: index, reason: 'no_transcript' }); continue; }
      const at = (value: number) => BigInt(Math.round(value * 1e6)) * TICKS_PER_MICROSECOND;
      for (const word of spoken) {
        const from = at(word.start), to = at(word.end), middle = (from + to) / 2n;
        if (middle < clip.sourceIn || middle >= clip.sourceIn + clip.end - clip.start) continue;
        const place = (time: bigint) => {
          const moved = clip.start + time - clip.sourceIn;
          return snap(moved < clip.start ? clip.start : moved > clip.end ? clip.end : moved);
        };
        const previous = words[words.length - 1];
        let start = place(from), end = place(to);
        if (previous && start < previous.end) start = previous.end;
        if (end <= start) end = start + frame;
        words.push({ start, end, text: word.text, clipIndex: index });
      }
    }
    return { words, missing };
  }
  private captions(words: TimelineWord[], args: BridgeArgs): TimedText[] {
    return captionRows(words, (args.maxWords as number) ?? 6, (args.maxChars as number) ?? 42, SPEECH_PAUSE);
  }
  async getSequenceTranscript(args: BridgeArgs): Promise<Record<string, unknown>> {
    const project = await this.project(args), sequence = await this.sequence(project, args);
    const { words, missing } = await this.speech(sequence, args);
    const captions = args.granularity === 'captions';
    const from = (args.offset as number) ?? 0, size = (args.limit as number) ?? 50;
    const all: TimedText[] = captions ? this.captions(words, args) : words;
    const rows = all.slice(from, from + size).map((row, i) => ({
      [captions ? 'captionIndex' : 'wordIndex']: from + i, startTicks: String(row.start), endTicks: String(row.end), text: row.text,
      ...(captions ? {} : { clipIndex: (row as TimelineWord).clipIndex }) }));
    return this.result(project, sequence, { readOnly: true, available: words.length > 0, rows, total: all.length,
      nextOffset: from + rows.length < all.length ? from + rows.length : null,
      clipsWithoutWords: missing.slice(0, 50) });
  }
  async cutWords(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { sequence } = await this.target(args, expiresAt);
    const { words } = await this.speech(sequence, args);
    const ranges = (args.words as unknown as WordRange[]).map(({ fromWord, toWord, expectedText }) => {
      const plain = (text: string) => text.replace(/\s+/g, ' ').trim();
      if (toWord >= words.length || plain(words.slice(fromWord, toWord + 1).map((w) => w.text).join(' ')) !== plain(expectedText))
        fail('TRANSCRIPT_CHANGED', 'The words at these indices differ from expectedText. Read get_sequence_transcript again.');
      const last = words[toWord], next = words[toWord + 1];
      return { startTicks: String(words[fromWord].start),
        endTicks: String(next && next.clipIndex === last.clipIndex ? next.start : last.end) };
    });
    return { ...await this.cutRanges({ ...args, ranges }, expiresAt), ranges };
  }

  // Source media

  async listOfflineMedia(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const project = await this.project(args);
    const all = await listProjectItems(this.host, project);
    const size = (args.limit as number) ?? 25, items: Record<string, unknown>[] = [];
    let at = (args.offset as number) ?? 0;
    for (; at < all.length && items.length < size && Date.now() < expiresAt - 5000; at++) {
      let source: any = null, offline = false;
      try { source = this.ppro.ClipProjectItem.cast(all[at].native); offline = !!(await source?.isOffline()); } catch { continue; }
      if (!offline) continue;
      let path = '';
      try { path = String(await source.getMediaFilePath() ?? ''); } catch { /* Unknown original name. */ }
      items.push({ itemId: all[at].id, name: clipped(all[at].name), fileName: clipped(path.split(/[\\/]/).pop() || all[at].name) });
    }
    return { readOnly: true, projectId: project.guid.toString(), items, checkedItems: at, totalItems: all.length,
      nextOffset: at < all.length ? at : null };
  }
  private async writableSource(args: BridgeArgs, expiresAt: number): Promise<{ project: any; source: any }> {
    this.gate(expiresAt);
    const project = await this.project(args), { source } = await this.sourceItem(project, args);
    return { project, source };
  }
  async transcribeClip(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, source } = await this.writableSource(args, expiresAt);
    if (args.replace !== true && await this.ppro.Transcript.hasTranscript(source))
      fail('TRANSCRIPT_EXISTS', 'This item already has a transcript. Read it, or pass replace=true.');
    if (!await this.ppro.Transcript.isLanguagePackAvailable(args.language))
      fail('LANGUAGE_PACK_MISSING', 'This speech-to-text language is not installed. Ask the human to install it in Premiere.');
    const handle = await this.api.mediaHandle(project, source);
    return this.job(args, expiresAt, 'Transcript.transcribeClipProjectItem',
      { clipProjectItem: { $ref: handle.$ref }, options: { language: args.language } });
  }
  async createSubclip(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (BigInt(args.startTicks as string) >= BigInt(args.endTicks as string)) fail('INVALID_REQUEST', 'startTicks must be before endTicks.');
    if (args.takeVideo === false && args.takeAudio === false) fail('INVALID_REQUEST', 'Keep video, audio or both.');
    const { project, source } = await this.writableSource(args, expiresAt);
    const before = new Set((await listProjectItems(this.host, project)).map((entry) => entry.id));
    this.transaction(project, expiresAt, 'MCP: create subclip', () => [source.createSubClipAction(args.name, this.time(args.startTicks),
      this.time(args.endTicks), args.hardBoundaries === true, { takeVideo: args.takeVideo !== false, takeAudio: args.takeAudio !== false })]);
    const created = (await listProjectItems(this.host, project)).filter((entry) => !before.has(entry.id));
    if (created.length !== 1) fail('OPERATION_OUTCOME_UNKNOWN', 'The new subclip was not confirmed. Inspect the Project panel.');
    return { projectId: args.projectId, sourceItemId: args.itemId, itemId: created[0].id, name: clipped(created[0].name), saved: false };
  }
  async createLayerItem(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if ((args.kind === 'color_matte') !== (args.color !== undefined)) fail('INVALID_REQUEST', 'color is required for a color matte and only for it.');
    const { project, sequence } = await this.target(args, expiresAt);
    const settings = await sequence.getSettings(), rect = await settings.getVideoFrameRect(), rate = await settings.getVideoFrameRate();
    const size = { width: rect.width, height: rect.height }, actions = this.ppro.ProjectActions;
    const before = new Set((await listProjectItems(this.host, project)).map((entry) => entry.id));
    const channel = (at: number) => parseInt(String(args.color).slice(at, at + 2), 16) / 255;
    const tracked = this.tracking(project);
    return this.multiStep(async () => {
      this.transaction(tracked.project, expiresAt, 'MCP: create layer', () => [
        args.kind === 'adjustment_layer' ? actions.createAdjustmentLayerProjectItemAction(project, rate, size)
          : args.kind === 'transparent_video' ? actions.createTransparentVideoProjectItemAction(project, rate, size)
            : actions.createColorMatteProjectItemAction(project, new this.ppro.Color(channel(1), channel(3), channel(5), 1), rate,
              { ...size, ...(args.name === undefined ? {} : { name: args.name }) })]);
      const created = (await listProjectItems(this.host, project)).filter((entry) => !before.has(entry.id));
      if (created.length !== 1) fail('OPERATION_OUTCOME_UNKNOWN', 'The new item was not confirmed. Inspect the Project panel.');
      const [item] = created;
      if (args.name !== undefined && item.name !== args.name)
        this.transaction(tracked.project, expiresAt, 'MCP: name layer', () => [item.native.createSetNameAction(args.name)]);
      return this.result(project, sequence, { itemId: item.id, name: clipped(args.name ?? item.name), kind: args.kind, ...size });
    }, tracked.started);
  }
  async attachProxy(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { source } = await this.writableSource(args, expiresAt);
    if (!await source.canProxy()) fail('PROXY_NOT_SUPPORTED', 'Premiere cannot attach a proxy to this item.');
    if (args.replace !== true && await source.hasProxy()) fail('PROXY_EXISTS', 'This item already has a proxy. Pass replace=true to replace it.');
    const file = await this.host.path(args.path as string, 'read');
    this.gate(expiresAt);
    if (!await source.attachProxy(file, false)) fail('HOST_WRITE_FAILED', 'Premiere refused this proxy. Its duration and audio channels must match the source.');
    if (!await source.hasProxy()) fail('OPERATION_OUTCOME_UNKNOWN', 'The proxy was not confirmed. Inspect the item.');
    return { projectId: args.projectId, itemId: args.itemId, hasProxy: true, undoable: false, saved: false };
  }
  async relinkMedia(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { source } = await this.writableSource(args, expiresAt);
    if (args.replaceOnline !== true && !await source.isOffline())
      fail('MEDIA_ONLINE', 'This media is not missing. Pass replaceOnline=true to swap it on purpose.');
    if (!await source.canChangeMediaPath()) fail('RELINK_NOT_SUPPORTED', 'Premiere cannot change the file of this item.');
    const file = await this.host.path(args.path as string, 'read');
    this.gate(expiresAt);
    if (!await source.changeMediaFilePath(file, false)) fail('HOST_WRITE_FAILED', 'Premiere refused this file. It must match the original media.');
    const same = (path: unknown) => String(path).replace(/\\/g, '/').normalize('NFC');
    if (await source.isOffline() || same(await source.getMediaFilePath()) !== same(file))
      fail('OPERATION_OUTCOME_UNKNOWN', 'The new media file was not confirmed. Inspect the item.');
    return { projectId: args.projectId, itemId: args.itemId, offline: false, undoable: false, saved: false };
  }

  // UI state

  async setPlayhead(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    this.gate(expiresAt);
    const project = await this.project(args), sequence = await this.sequence(project, args);
    this.gate(expiresAt);
    if (!await sequence.setPlayerPosition(this.time(args.timeTicks))) fail('HOST_WRITE_FAILED', 'Premiere did not move the playhead.');
    return this.result(project, sequence, { playheadTicks: (await sequence.getPlayerPosition()).ticks });
  }
  async setSelection(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    this.gate(expiresAt);
    const project = await this.project(args), sequence = await this.sequence(project, args);
    const natives: any[] = [];
    for (const locator of args.clips as BridgeArgs[]) natives.push(await this.locate(sequence, locator));
    this.gate(expiresAt);
    if (!natives.length) await sequence.clearSelection();
    else project.lockedAccess(() => {
      this.ppro.TrackItemSelection.createEmptySelection((selection: any) => {
        for (const item of natives) selection.addItem(item, false);
        sequence.setSelection(selection);
      });
    });
    return this.result(project, sequence, { selected: natives.length });
  }

  // Timeline structure

  private async signature(sequence: any, maximum = MAX_CLIPS): Promise<string[]> {
    return (await this.layout(sequence, maximum)).flatMap((t) => t.clips.map((c) =>
      [t.kind, t.index, c.start, c.end, c.sourceIn, c.sourceOut, c.itemId].join(':'))).sort();
  }

  async addClip(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const video = args.videoTrackIndex as number, audio = args.audioTrackIndex as number;
    if (video < 0 && audio < 0) fail('TRACK_NOT_FOUND', 'Choose at least one destination track.');
    if (video >= 0) await this.track(sequence, 'video', video);
    if (audio >= 0) await this.track(sequence, 'audio', audio);
    const { item } = await this.sourceItem(project, args);
    if ((await sequence.getProjectItem())?.getId() === args.itemId)
      fail('INVALID_PLACEMENT', 'A sequence cannot be placed inside itself.');
    const before = new Set(await this.signature(sequence, MAX_READ_CLIPS));
    const editor = await this.ppro.SequenceEditor.getEditor(sequence);
    const time = this.time(args.timeTicks);
    this.transaction(project, expiresAt, `MCP: ${args.mode} clip`, () => [args.mode === 'insert'
      ? editor.createInsertProjectItemAction(item, time, video, audio, args.limitShift === true)
      : editor.createOverwriteItemAction(item, time, video, audio)]);
    const added = (await this.signature(sequence, MAX_READ_CLIPS)).filter((row) => !before.has(row));
    if (!added.length) fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere accepted the edit but the timeline did not change. Inspect it before retrying.');
    return this.result(project, sequence, { mode: args.mode, changedClips: added.slice(0, 20).map((row) => {
      const [trackType, trackIndex, startTicks, endTicks, sourceInTicks, sourceOutTicks, projectItemId] = row.split(':');
      return { trackType, trackIndex: Number(trackIndex), startTicks, endTicks, sourceInTicks, sourceOutTicks, projectItemId };
    }) });
  }

  async removeClips(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const natives: any[] = [];
    for (const locator of args.clips as BridgeArgs[]) natives.push(await this.locate(sequence, locator));
    const before = (await this.signature(sequence, MAX_READ_CLIPS)).length;
    const editor = await this.ppro.SequenceEditor.getEditor(sequence);
    this.selectionTransaction(project, expiresAt, 'MCP: remove clips', natives, (selection) =>
      editor.createRemoveItemsAction(selection, args.ripple === true, this.ppro.Constants.MediaType.ANY, false));
    const removed = before - (await this.signature(sequence, MAX_READ_CLIPS)).length;
    if (removed < natives.length)
      fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not remove every listed clip. Inspect the sequence.');
    return this.result(project, sequence, { removed, ripple: args.ripple });
  }

  private async refuseTransitions(tracks: Track[]): Promise<void> {
    for (const track of tracks)
      if (this.items(track.native, 'TRANSITION').length)
        fail('UNSUPPORTED_LAYOUT', 'This operation cannot cut tracks that contain transitions. Remove them first.');
  }
  private async checkSplittable(clip: Clip, at: bigint, frame: bigint): Promise<void> {
    if (await clip.native.getSpeed() !== 1 || await clip.native.isSpeedReversed() ||
        clip.end - clip.start !== clip.sourceOut - clip.sourceIn)
      fail('UNSUPPORTED_CLIP_SPEED', 'Only 1x forward clips can be split.');
    if (at % frame !== 0n) fail('TIME_NOT_ON_FRAME', 'The cut time must be on a sequence frame.');
  }
  /** Native razor, Premiere 27.1. Undefined on older hosts, which use the emulation in splitAt. */
  private async razor(sequence: any): Promise<any> {
    if (!this.supports('27.1')) return undefined;
    const editor = await this.ppro.SequenceEditor.getEditor(sequence);
    return typeof editor.createRazorTrackAction === 'function' ? editor : undefined;
  }
  private async razorAt(project: any, sequence: any, editor: any, targets: Array<{ track: Track; clip: Clip }>, at: bigint, expiresAt: number): Promise<number> {
    const media = (kind: Kind) => this.ppro.Constants.MediaType[kind === 'video' ? 'VIDEO' : 'AUDIO'];
    this.transaction(project, expiresAt, 'MCP: split', () => targets.map(({ track }) =>
      editor.createRazorTrackAction(media(track.kind), track.index, this.time(at), false, media('video'))));
    const after = await this.layout(sequence);
    for (const { track, clip } of targets) {
      const halves = after.find((t) => t.kind === track.kind && t.index === track.index)!.clips.filter((c) => c.itemId === clip.itemId);
      if (!halves.some((c) => c.start === clip.start && c.end === at) || !halves.some((c) => c.start === at && c.end === clip.end))
        fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not split every clip at this time. Inspect the sequence.');
    }
    return targets.length;
  }
  private async refuseTransitionsAt(tracks: Track[], at: bigint): Promise<void> {
    for (const track of tracks)
      for (const item of this.items(track.native, 'TRANSITION')) {
        const [start, end] = [await item.getStartTime(), await item.getEndTime()];
        if (BigInt(start.ticks) < at && at < BigInt(end.ticks))
          fail('UNSUPPORTED_LAYOUT', 'A transition covers this time. Choose another time or remove the transition first.');
      }
  }
  private crossing(tracks: Track[], at: bigint): Array<{ track: Track; clip: Clip }> {
    return tracks.flatMap((track) => track.clips.filter((clip) => clip.start < at && at < clip.end).map((clip) => ({ track, clip })));
  }
  /** Razor emulation: clone past the end, trim both halves, move the right half back. */
  private async splitAt(project: any, sequence: any, at: bigint, frame: bigint, expiresAt: number,
    only?: { kind: Kind; index: number }): Promise<number> {
    let cuts = 0;
    const native = await this.razor(sequence);
    if (native) {
      const targets = this.crossing(await this.layout(sequence), at)
        .filter(({ track }) => !only || (track.kind === only.kind && track.index === only.index));
      return targets.length ? this.razorAt(project, sequence, native, targets, at, expiresAt) : 0;
    }
    for (let guard = 0; guard < MAX_CLIPS; guard++) {
      const tracks = await this.layout(sequence);
      const end = tracks.reduce((max, t) => t.clips.reduce((m, c) => (c.end > m ? c.end : m), max), 0n);
      const next = this.crossing(tracks, at)
        .find(({ track }) => !only || (track.kind === only.kind && track.index === only.index));
      if (!next) return cuts;
      await this.refuseTransitions([next.track]);
      await this.checkSplittable(next.clip, at, frame);
      // Past the sequence end even for a linked copy that starts earlier than this clip.
      const shift = (end / frame + 2n) * frame;
      const editor = await this.ppro.SequenceEditor.getEditor(sequence);
      this.transaction(project, expiresAt, 'MCP: split (copy)', () => [
        editor.createCloneTrackItemAction(next.clip.native, this.time(shift), 0, 0, true, false)]);
      // Premiere may copy the linked counterpart too; handle every new copy.
      const after = await this.layout(sequence);
      const trims: Array<() => any> = [], copies: Array<{ kind: Kind; index: number; start: bigint; itemId: string }> = [];
      const discard: any[] = [];
      for (const track of after) {
        for (const copy of track.clips.filter((c) => c.start >= end)) {
          const original = track.clips.find((c) => c.start === copy.start - shift && c.itemId === copy.itemId &&
            c.sourceIn === copy.sourceIn);
          if (!original || !(original.start < at && at < original.end) ||
              (only && (only.kind !== track.kind || only.index !== track.index))) { discard.push(copy.native); continue; }
          await this.checkSplittable(original, at, frame);
          trims.push(() => original.native.createSetEndAction(this.time(at)));
          trims.push(() => copy.native.createSetStartAction(this.time(at + shift)));
          copies.push({ kind: track.kind, index: track.index, start: at + shift, itemId: copy.itemId });
        }
      }
      if (!copies.some((c) => c.kind === next.track.kind && c.index === next.track.index && c.start === at + shift))
        fail('OPERATION_OUTCOME_UNKNOWN', 'The temporary copy was not found. Inspect the sequence and undo.');
      this.transaction(project, expiresAt, 'MCP: split (trim)', () => trims.map((make) => make()));
      if (discard.length) this.selectionTransaction(project, expiresAt, 'MCP: split (cleanup)', discard, (selection) =>
        editor.createRemoveItemsAction(selection, false, this.ppro.Constants.MediaType.ANY, false));
      const trimmed = await this.layout(sequence);
      const moves = copies.map((copy) => {
        const found = trimmed.find((t) => t.kind === copy.kind && t.index === copy.index)!.clips
          .find((c) => c.start === copy.start && c.itemId === copy.itemId);
        if (!found) fail('OPERATION_OUTCOME_UNKNOWN', 'A split half could not be identified. Inspect the sequence and undo.');
        return found!.native;
      });
      this.transaction(project, expiresAt, 'MCP: split (place)', () => moves.map((m) => m.createMoveAction(this.time(-shift))));
      cuts += copies.length;
    }
    return fail('EDIT_LIMIT', 'Too many clips to split in one operation.');
  }

  private async frame(sequence: any): Promise<bigint> {
    const frame = BigInt(await sequence.getTimebase());
    if (frame <= 0n) fail('INVALID_HOST_DATA', 'Premiere returned an invalid sequence timebase.');
    return frame;
  }
  /** After the first write any failure leaves a partial edit, so report it as such. */
  private async multiStep<T>(run: () => Promise<T>, started: () => boolean): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (!started()) throw error;
      const detail = error instanceof BridgeError ? error.message : 'Premiere raised an error.';
      throw new BridgeError('OPERATION_OUTCOME_UNKNOWN', `The edit is partially applied. Inspect the sequence and use Premiere undo. ${detail}`);
    }
  }
  private tracking(project: any): { project: any; started: () => boolean } {
    let started = false;
    return { started: () => started, project: { ...project, guid: project.guid,
      lockedAccess: (cb: () => void) => project.lockedAccess(cb),
      executeTransaction: (cb: any, label: string) => { started = true; return project.executeTransaction(cb, label); } } };
  }

  async splitClips(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    if ((args.trackType === undefined) !== (args.trackIndex === undefined))
      fail('INVALID_REQUEST', 'Provide trackType and trackIndex together.');
    const frame = await this.frame(sequence), at = BigInt(args.timeTicks as string);
    const only = args.trackType === undefined ? undefined : { kind: args.trackType as Kind, index: args.trackIndex as number };
    const targets = this.crossing(await this.layout(sequence), at)
      .filter(({ track }) => !only || (track.kind === only.kind && track.index === only.index));
    if (!targets.length) fail('NOTHING_TO_SPLIT', 'No clip crosses this time.');
    if (await this.razor(sequence)) {
      if (at % frame !== 0n) fail('TIME_NOT_ON_FRAME', 'The cut time must be on a sequence frame.');
      await this.refuseTransitionsAt(targets.map((t) => t.track), at);
    } else {
      await this.refuseTransitions(targets.map((t) => t.track));
      for (const { clip } of targets) await this.checkSplittable(clip, at, frame);
    }
    const tracked = this.tracking(project);
    const cuts = await this.multiStep(() => this.splitAt(tracked.project, sequence, at, frame, expiresAt, only), tracked.started);
    return this.result(project, sequence, { splitClips: cuts, timeTicks: args.timeTicks });
  }

  async cutRanges(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const frame = await this.frame(sequence);
    const ranges: Range[] = (args.ranges as Array<{ startTicks: string; endTicks: string }>)
      .map((r) => ({ start: BigInt(r.startTicks), end: BigInt(r.endTicks) }))
      .sort((a, b) => (a.start < b.start ? -1 : 1));
    if (ranges.some((r, i) => r.start >= r.end || r.start % frame !== 0n || r.end % frame !== 0n ||
        (i > 0 && ranges[i - 1].end > r.start)))
      fail('INVALID_CUT_RANGES', 'Use disjoint, nonempty ranges aligned to the sequence frame grid.');
    const tracks = await this.layout(sequence);
    await this.refuseTransitions(tracks);
    const close = args.closeGaps === true;
    if (close && await sequence.getCaptionTrackCount() > 0)
      fail('UNSUPPORTED_LAYOUT', 'Gaps cannot be closed because caption tracks cannot be moved.');
    const boundaries = ranges.flatMap((r) => [r.start, r.end]);
    for (const at of boundaries)
      for (const { clip } of this.crossing(tracks, at)) await this.checkSplittable(clip, at, frame);
    if (!tracks.some((t) => t.clips.some((c) => ranges.some((r) => c.start < r.end && r.start < c.end))) && !close)
      fail('NOTHING_TO_CUT', 'No clip overlaps these ranges.');
    const tracked = this.tracking(project);
    return this.multiStep(async () => {
      for (const at of boundaries) await this.splitAt(tracked.project, sequence, at, frame, expiresAt);
      const inside = (c: Clip) => ranges.some((r) => c.start >= r.start && c.end <= r.end);
      const discard = (await this.layout(sequence)).flatMap((t) => t.clips.filter(inside).map((c) => c.native));
      const editor = await this.ppro.SequenceEditor.getEditor(sequence);
      if (discard.length) this.selectionTransaction(tracked.project, expiresAt, 'MCP: cut ranges (remove)', discard, (selection) =>
        editor.createRemoveItemsAction(selection, false, this.ppro.Constants.MediaType.ANY, false));
      const remaining = await this.layout(sequence);
      if (remaining.some((t) => t.clips.some((c) => ranges.some((r) => c.start < r.end && r.start < c.end))))
        fail('CUT_VERIFICATION_FAILED', 'Material remains inside a removed range.');
      if (close) {
        const shiftFor = (c: Clip) => ranges.reduce((sum, r) => (r.end <= c.start ? sum + r.end - r.start : sum), 0n);
        const moves = remaining.flatMap((t) => t.clips).filter((c) => shiftFor(c) > 0n)
          .sort((a, b) => (a.start < b.start ? -1 : 1));
        const expected = remaining.flatMap((t) => t.clips.map((c) =>
          [t.kind, t.index, c.start - shiftFor(c), c.end - shiftFor(c), c.sourceIn, c.sourceOut, c.itemId].join(':'))).sort();
        if (moves.length) this.transaction(tracked.project, expiresAt, 'MCP: cut ranges (close gaps)',
          () => moves.map((c) => c.native.createMoveAction(this.time(-shiftFor(c)))));
        if (JSON.stringify(await this.signature(sequence)) !== JSON.stringify(expected))
          fail('CUT_VERIFICATION_FAILED', 'The resulting timeline differs from the requested cut.');
      }
      return this.result(project, sequence, { removedRanges: ranges.length, removedClipParts: discard.length,
        closedGaps: close, removedTicks: String(ranges.reduce((sum, r) => sum + r.end - r.start, 0n)) });
    }, tracked.started);
  }

  async setClipSpeed(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.speed === undefined && args.reverse === undefined) fail('INVALID_REQUEST', 'Provide speed and/or reverse.');
    if (args.keepDuration === true && args.ripple === true) fail('INVALID_REQUEST', 'ripple has no effect when the length stays the same.');
    const { project, sequence } = await this.target(args, expiresAt);
    const locators = args.clips as BridgeArgs[], frame = await this.frame(sequence);
    const scaled = (value: number) => BigInt(Math.round(value * 1e4));
    const parts: Array<{ kind: Kind; index: number; clip: Clip; speed: number }> = [];
    for (const locator of locators) {
      const clip = await this.observe(await this.locate(sequence, locator), locator.clipIndex as number);
      parts.push({ kind: locator.trackType as Kind, index: locator.trackIndex as number, clip, speed: Math.abs(Number(await clip.native.getSpeed())) });
    }
    const [first] = parts;
    if (new Set(parts.map((p) => `${p.kind}:${p.index}`)).size !== parts.length ||
        parts.some((p) => p.clip.start !== first.clip.start || p.clip.end !== first.clip.end || scaled(p.speed) !== scaled(first.speed)))
      fail('INVALID_REQUEST', 'List one clip, or its linked parts with the same start, end and speed on different tracks.');
    if (!(first.speed > 0)) fail('UNSUPPORTED_CLIP_SPEED', 'This clip has no constant speed to change from.');
    const speed = args.speed === undefined ? first.speed : Number(args.speed);
    if (!(speed >= 0.01 && speed <= 100)) fail('INVALID_REQUEST', 'speed must be from 0.01 to 100.');
    const length = first.clip.end - first.clip.start;
    let wanted = length;
    if (args.keepDuration !== true && scaled(speed) !== scaled(first.speed)) {
      // Same source range: old length x old speed / new speed, rounded to a frame.
      const unit = scaled(speed) * frame;
      wanted = (length * scaled(first.speed) + unit / 2n) / unit * frame;
      if (wanted < frame) wanted = frame;
    }
    const end = first.clip.start + wanted;
    if (wanted > length && args.ripple !== true)
      for (const { kind, index } of parts)
        for (const native of this.items(await this.track(sequence, kind, index))) {
          const start = BigInt((await native.getStartTime()).ticks);
          if (start >= first.clip.end && start < end)
            fail('NO_ROOM', 'The slower clip would run into the next clip. Pass ripple=true, or make room first.');
        }
    const options = new this.ppro.ClipSpeedOptions();
    options.setSpeed(speed);
    options.setDuration(this.time(wanted));
    options.setRippleEdit(args.ripple === true);
    if (args.reverse !== undefined) options.setReverseSpeed(args.reverse);
    if (args.maintainPitch !== undefined) options.setMaintainAudioPitch(args.maintainPitch);
    this.selectionTransaction(project, expiresAt, 'MCP: clip speed', parts.map((p) => p.clip.native),
      (selection) => this.ppro.ClipSpeed.createSetClipSpeedAction(selection, options));
    const clips = [];
    for (const { kind, index, clip } of parts) {
      let found: Clip | undefined;
      for (const [position, native] of this.items(await this.track(sequence, kind, index)).entries()) {
        const row = await this.observe(native, position);
        if (row.start === clip.start && row.itemId === clip.itemId) found = row;
      }
      const now = found && Math.abs(Number(await found.native.getSpeed())), reversed = found && !!(await found.native.isSpeedReversed());
      if (!found || !(Math.abs(now! - speed) <= speed * 0.005) || (args.reverse !== undefined && reversed !== args.reverse))
        return fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere accepted the edit but the new speed was not confirmed. Inspect the clip.');
      clips.push({ trackType: kind, trackIndex: index, clipIndex: found.index, projectItemId: found.itemId, startTicks: String(found.start),
        endTicks: String(found.end), speed: now, reversed });
    }
    return this.result(project, sequence, { clips, previousSpeed: first.speed, requestedEndTicks: String(end),
      lengthAsRequested: clips.every((c) => c.endTicks === String(end)) });
  }

  async setClipState(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.enabled === undefined && args.name === undefined) fail('INVALID_REQUEST', 'Provide enabled and/or name.');
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args);
    this.transaction(project, expiresAt, 'MCP: clip state', () => [
      ...(args.enabled === undefined ? [] : [clip.createSetDisabledAction(args.enabled === false)]),
      ...(args.name === undefined ? [] : [clip.createSetNameAction(args.name)]),
    ]);
    return this.result(project, sequence, { enabled: !(await clip.isDisabled()), name: clipped(await clip.getName()) });
  }

  // Effects and transitions

  async addEffect(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args);
    const video = args.trackType === 'video';
    const available: string[] = video
      ? await this.ppro.VideoFilterFactory.getMatchNames()
      : await this.ppro.AudioFilterFactory.getDisplayNames();
    if (!available.includes(args.effect as string)) fail('EFFECT_NOT_FOUND', 'Choose a name from list_available_effects.');
    const component = video
      ? await this.ppro.VideoFilterFactory.createComponent(args.effect)
      : await this.ppro.AudioFilterFactory.createComponentByDisplayName(args.effect, clip);
    const chain = await clip.getComponentChain();
    const before = await chain.getComponentCount();
    this.transaction(project, expiresAt, 'MCP: add effect', () => [chain.createAppendComponentAction(component)]);
    const after = await (await clip.getComponentChain()).getComponentCount();
    if (after !== before + 1) fail('OPERATION_OUTCOME_UNKNOWN', 'The effect was not confirmed on the clip. Inspect it.');
    return this.result(project, sequence, { effect: args.effect, componentIndex: after - 1 });
  }
  private async component(clip: any, args: BridgeArgs): Promise<{ chain: any; component: any }> {
    const chain = await clip.getComponentChain();
    const index = args.componentIndex as number;
    if (index >= await chain.getComponentCount()) fail('EFFECT_NOT_FOUND', 'No effect exists at this component index.');
    const component = await chain.getComponentAtIndex(index);
    if (await component.getMatchName() !== args.expectedMatchName)
      fail('EFFECT_CHANGED', 'The effect at this index is different. Read list_clip_effects again.');
    return { chain, component };
  }
  async removeEffect(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const { chain, component } = await this.component(await this.locate(sequence, args), args);
    const before = await chain.getComponentCount();
    this.transaction(project, expiresAt, 'MCP: remove effect', () => [chain.createRemoveComponentAction(component)]);
    return this.result(project, sequence, { removed: args.expectedMatchName, before });
  }
  private async param(sequence: any, args: BridgeArgs): Promise<any> {
    const { component } = await this.component(await this.locate(sequence, args), args);
    if ((args.paramIndex as number) >= await component.getParamCount()) fail('PARAM_NOT_FOUND', 'No parameter exists at this index.');
    return component.getParam(args.paramIndex);
  }
  private nativeValue(value: unknown): unknown {
    if (typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return value;
    const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    if (Array.isArray(value) && value.length === 2 && value.every(finite)) return new this.ppro.PointF(value[0], value[1]);
    const c = value as Record<string, unknown> | null;
    if (c && ['red', 'green', 'blue', 'alpha'].every((k) => finite(c[k]))) return new this.ppro.Color(c.red, c.green, c.blue, c.alpha);
    return fail('INVALID_REQUEST', 'value must be a number, boolean, string, [x,y] or {red,green,blue,alpha}.');
  }
  async setEffectParam(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.interpolation !== undefined && args.timeTicks === undefined) fail('INVALID_REQUEST', 'interpolation requires timeTicks.');
    const { project, sequence } = await this.target(args, expiresAt);
    const param = await this.param(sequence, args);
    const value = this.nativeValue(args.value);
    const varying = !!(await param.isTimeVarying());
    if (args.timeTicks === undefined) {
      if (varying) fail('PARAM_IS_KEYFRAMED', 'This parameter has keyframes. Pass timeTicks, or remove_keyframes first.');
      this.transaction(project, expiresAt, 'MCP: set parameter', () => [param.createSetValueAction(param.createKeyframe(value), true)]);
      let current: unknown = null;
      try { current = this.plain(await param.getStartValue()); } catch { /* Write accepted; value is not readable. */ }
      return this.result(project, sequence, { value: current });
    }
    if (!(await param.areKeyframesSupported())) fail('PARAM_NOT_KEYFRAMEABLE', 'This parameter does not support keyframes.');
    const time = this.time(args.timeTicks);
    const tracked = this.tracking(project);
    await this.multiStep(async () => {
      if (!varying) this.transaction(tracked.project, expiresAt, 'MCP: enable keyframes', () => [param.createSetTimeVaryingAction(true)]);
      this.transaction(tracked.project, expiresAt, 'MCP: add keyframe', () => {
        const keyframe = param.createKeyframe(value);
        keyframe.position = time;
        return [param.createAddKeyframeAction(keyframe)];
      });
      if (args.interpolation !== undefined) {
        const mode = this.ppro.Constants.InterpolationMode[args.interpolation as string];
        this.transaction(tracked.project, expiresAt, 'MCP: keyframe interpolation',
          () => [param.createSetInterpolationAtKeyframeAction(time, mode, true)]);
      }
    }, tracked.started);
    return this.result(project, sequence, { keyframeTicks: this.keyframeTicks(param) });
  }
  async removeKeyframes(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if ((args.startTicks === undefined) !== (args.endTicks === undefined)) fail('INVALID_REQUEST', 'Provide both startTicks and endTicks, or neither.');
    const { project, sequence } = await this.target(args, expiresAt);
    const param = await this.param(sequence, args);
    this.transaction(project, expiresAt, 'MCP: remove keyframes', () => [args.startTicks === undefined
      ? param.createSetTimeVaryingAction(false)
      : param.createRemoveKeyframeRangeAction(this.time(args.startTicks), this.time(args.endTicks), true)]);
    return this.result(project, sequence, { keyframeTicks: this.keyframeTicks(param) });
  }

  /** Replace a parameter's keyframes with exactly these, then confirm them. */
  private writeKeyframes(project: any, expiresAt: number, label: string, targets: KeyedParam[]): void {
    const replaced = targets.filter((t) => t.varying);
    if (replaced.length) this.transaction(project, expiresAt, `MCP: clear ${label}`,
      () => replaced.map((t) => t.param.createSetTimeVaryingAction(false)));
    this.transaction(project, expiresAt, `MCP: enable ${label}`, () => targets.map((t) => t.param.createSetTimeVaryingAction(true)));
    this.transaction(project, expiresAt, `MCP: ${label}`, () => targets.flatMap((t) => t.keys.map((k) => {
      const keyframe = t.param.createKeyframe(this.nativeValue(k.value));
      keyframe.position = this.time(k.ticks);
      return t.param.createAddKeyframeAction(keyframe);
    })));
    const eased = targets.flatMap((t) => t.keys.filter((k) => k.mode !== undefined).map((k) =>
      () => t.param.createSetInterpolationAtKeyframeAction(this.time(k.ticks), k.mode, true)));
    if (eased.length) this.transaction(project, expiresAt, `MCP: ${label} easing`, () => eased.map((make) => make()));
    // Turning keyframes on may add one at the playhead, as the stopwatch does in the UI.
    const wanted = (t: KeyedParam) => new Set(t.keys.map((k) => k.ticks));
    const extra = targets.flatMap((t) => this.keyframeTicks(t.param, MAX_KEYFRAMES + 1).filter((ticks) => !wanted(t).has(ticks))
      .map((ticks) => () => t.param.createRemoveKeyframeAction(this.time(ticks), true)));
    if (extra.length) this.transaction(project, expiresAt, `MCP: ${label} cleanup`, () => extra.map((make) => make()));
    for (const t of targets) {
      const current = this.keyframeTicks(t.param, MAX_KEYFRAMES + 1), expected = wanted(t);
      if (current.length !== expected.size || current.some((ticks) => !expected.has(ticks)))
        fail('ANIMATION_VERIFICATION_FAILED', `The ${t.name} keyframes were not confirmed.`);
    }
  }
  private keyBase(clip: Clip, timeBase: unknown): bigint {
    return timeBase === 'clip' ? 0n : timeBase === 'sequence' ? clip.start : clip.sourceIn;
  }

  /** Plain value that can be written back, or undefined for text, custom and unreadable data. */
  private copyable(value: any): unknown {
    const v = this.unwrap(value);
    if (typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) return v;
    if (Array.isArray(v) && v.length === 2) return v;
    if (typeof v?.x === 'number' && typeof v.y === 'number') return [v.x, v.y];
    if (typeof v?.red === 'number') return { red: v.red, green: v.green, blue: v.blue, alpha: v.alpha };
    return undefined;
  }
  private async readParams(component: any, skipped: Set<string>): Promise<CopiedParam[]> {
    const params: CopiedParam[] = [];
    const count = Math.min(await component.getParamCount(), 200);
    for (let index = 0; index < count; index++) {
      const param = await component.getParam(index), name = clipped(param.displayName, 128);
      const skip = () => { if (name.trim()) skipped.add(name); };
      try {
        if (!await param.isTimeVarying()) {
          const value = this.copyable(await param.getStartValue());
          if (value === undefined) skip(); else params.push({ index, name, value });
          continue;
        }
        const times: any[] = param.getKeyframeListAsTickTimes() ?? [], keys: NonNullable<CopiedParam['keys']> = [];
        if (!times.length || times.length > MAX_KEYFRAMES) { skip(); continue; }
        for (const time of times) {
          const keyframe = param.getKeyframePtr(time);
          const value = this.copyable(keyframe?.value ?? await param.getValueAtTime(time));
          if (value === undefined) break;
          keys.push({ at: BigInt(time.ticks), value, mode: await keyframe?.getTemporalInterpolationMode?.() });
        }
        if (keys.length === times.length) params.push({ index, name, keys }); else skip();
      } catch { skip(); }
    }
    return params;
  }
  async saveEffectPreset(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (!String(args.outputPath).toLowerCase().endsWith('.prfpset')) fail('INVALID_API_ARGUMENT', 'Use a .prfpset output path.');
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args), chain = await clip.getComponentChain();
    const count = Math.min(await chain.getComponentCount(), 64), components: any[] = [], effects: string[] = [];
    for (let i = 0; i < count; i++) {
      const component = await chain.getComponentAtIndex(i), matchName = String(await component.getMatchName());
      if (INTRINSIC_COMPONENT.test(matchName) ? args.what === 'effects' : args.what === 'motion') continue;
      components.push(component);
      effects.push(clipped(matchName));
    }
    if (!components.length) fail('EFFECT_NOT_FOUND', 'This clip has no effects of this kind to save.');
    const file = await this.host.path(args.outputPath as string, 'write');
    const mode = { scale: 'SCALE', start: 'ANCHOR_TO_IN_POINT', end: 'ANCHOR_TO_OUT_POINT' }[(args.timing as string) ?? 'start']!;
    this.gate(expiresAt);
    if (!await this.ppro.EffectPresets.createFile(clip, components, { name: args.name, description: args.presetDescription ?? '',
      timingMode: this.ppro.Constants.EffectPresetTimingMode[mode], outputPath: file }))
      fail('HOST_WRITE_FAILED', 'Premiere did not write the preset file.');
    return this.result(project, sequence, { outputPath: args.outputPath, effects });
  }

  async copyEffects(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const source = await this.locate(sequence, args), video = args.trackType === 'video';
    const observed = await this.observe(source, args.clipIndex as number);
    const targets: Array<{ native: any; shift: bigint; chain: any; before: number }> = [];
    for (const locator of args.targets as BridgeArgs[]) {
      if (locator.trackType !== args.trackType) fail('UNSUPPORTED_MEDIA', 'Copy effects between clips of the same track type.');
      if (locator.trackIndex === args.trackIndex && locator.clipIndex === args.clipIndex) fail('INVALID_REQUEST', 'A clip cannot be its own target.');
      const native = await this.locate(sequence, locator), chain = await native.getComponentChain();
      const clip = await this.observe(native, locator.clipIndex as number);
      targets.push({ native, chain, before: await chain.getComponentCount(),
        shift: this.keyBase(clip, args.timeBase) - this.keyBase(observed, args.timeBase) });
    }
    const available = new Set<string>(video
      ? await this.ppro.VideoFilterFactory.getMatchNames() : await this.ppro.AudioFilterFactory.getDisplayNames());
    const chain = await source.getComponentChain(), count = Math.min(await chain.getComponentCount(), 64);
    const added: Array<{ name: string; matchName: string; params: CopiedParam[] }> = [];
    const built: Array<{ matchName: string; params: CopiedParam[] }> = [];
    const skippedParams = new Set<string>(), skippedEffects: string[] = [];
    for (let i = 0; i < count; i++) {
      const component = await chain.getComponentAtIndex(i), matchName = String(await component.getMatchName());
      const name = video ? matchName : String(await component.getDisplayName());
      const intrinsic = INTRINSIC_COMPONENT.test(matchName);
      if (intrinsic ? args.what === 'effects' : args.what === 'motion') continue;
      if (intrinsic) built.push({ matchName, params: await this.readParams(component, skippedParams) });
      else if (available.has(name)) added.push({ name, matchName, params: await this.readParams(component, skippedParams) });
      else skippedEffects.push(clipped(name));
    }
    if (!added.length && !built.length) fail('NOTHING_TO_COPY', 'The source clip has no effects of this kind that can be copied.');
    const find = async (native: any, matchName: string, from = 0): Promise<any> => {
      const own = await native.getComponentChain(), total = await own.getComponentCount();
      for (let i = from; i < total; i++) {
        const component = await own.getComponentAtIndex(i);
        if (await component.getMatchName() === matchName) return component;
      }
      return null;
    };
    for (const target of targets)
      for (const { matchName, params } of built) {
        const component = await find(target.native, matchName);
        if (!component) { skippedEffects.push(clipped(matchName)); continue; }
        for (const { index, name } of params) {
          let varying = false;
          try { varying = !!(await (await component.getParam(index)).isTimeVarying()); } catch { /* Not keyframeable. */ }
          if (varying && args.replace !== true) fail('PARAM_IS_KEYFRAMED', `${name} on a target already has keyframes. Pass replace=true to replace them.`);
        }
      }
    const tracked = this.tracking(project), unconfirmed = new Set<string>();
    return this.multiStep(async () => {
      if (added.length) {
        const components: Array<{ chain: any; component: any }> = [];
        for (const target of targets) for (const { name } of added) components.push({ chain: target.chain, component: video
          ? await this.ppro.VideoFilterFactory.createComponent(name)
          : await this.ppro.AudioFilterFactory.createComponentByDisplayName(name, target.native) });
        this.transaction(tracked.project, expiresAt, 'MCP: copy effects', () => components.map((c) => c.chain.createAppendComponentAction(c.component)));
      }
      for (const target of targets) {
        const own = await target.native.getComponentChain();
        if (await own.getComponentCount() !== target.before + added.length)
          fail('OPERATION_OUTCOME_UNKNOWN', 'The copied effects were not confirmed on a target clip.');
        const pairs: Array<{ component: any; params: CopiedParam[] }> = [];
        for (const { matchName, params } of built) {
          const component = await find(target.native, matchName);
          if (component) pairs.push({ component, params });
        }
        for (const [i, { matchName, params }] of added.entries()) {
          const component = await own.getComponentAtIndex(target.before + i);
          if (await component.getMatchName() !== matchName) fail('OPERATION_OUTCOME_UNKNOWN', 'A copied effect is not where it was added. Inspect the target clip.');
          pairs.push({ component, params });
        }
        const values: Array<{ param: any; name: string; value: unknown; keyframe: any; varying: boolean }> = [], keyed: KeyedParam[] = [];
        for (const { component, params } of pairs)
          for (const { index, name, value, keys } of params) {
            const param = await component.getParam(index);
            let varying = false;
            try { varying = !!(await param.isTimeVarying()); } catch { /* Not keyframeable. */ }
            if (keys) {
              keyed.push({ param, name, varying, keys: keys.map((k) => ({ ticks: String(k.at + target.shift), value: k.value, mode: k.mode })) });
              continue;
            }
            if (!varying && this.sameValue(this.copyable(await param.getStartValue()), value)) continue;
            try { values.push({ param, name, value, varying, keyframe: param.createKeyframe(this.nativeValue(value)) }); }
            catch { skippedParams.add(name); }
          }
        const still = values.filter((v) => v.varying);
        if (still.length) this.transaction(tracked.project, expiresAt, 'MCP: clear target keyframes',
          () => still.map((v) => v.param.createSetTimeVaryingAction(false)));
        if (values.length) this.transaction(tracked.project, expiresAt, 'MCP: copy effect values',
          () => values.map((v) => v.param.createSetValueAction(v.keyframe, true)));
        for (const v of values)
          if (!this.sameValue(this.copyable(await v.param.getStartValue()), v.value)) unconfirmed.add(v.name);
        if (keyed.length) this.writeKeyframes(tracked.project, expiresAt, 'copied keyframes', keyed);
      }
      return this.result(project, sequence, { targets: targets.length, copiedEffects: added.map((e) => clipped(e.name)),
        copiedProperties: built.map((e) => clipped(e.matchName)), skippedEffects: [...new Set(skippedEffects)].slice(0, 30),
        skippedParameters: [...skippedParams].slice(0, 30), unconfirmedParameters: [...unconfirmed].slice(0, 30),
        timeBase: args.timeBase ?? 'source' });
    }, tracked.started);
  }
  private sameValue(a: unknown, b: unknown): boolean {
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(b));
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => this.sameValue(v, b[i]));
    if (a && b && typeof a === 'object' && typeof b === 'object')
      return ['red', 'green', 'blue', 'alpha'].every((k) => this.sameValue((a as any)[k], (b as any)[k]));
    return a === b;
  }

  /** Volume level of an audio clip; Premiere stores it as a 0-1 gain. */
  private async volume(clip: any): Promise<{ param: any; level: number }> {
    const chain = await clip.getComponentChain(), count = Math.min(await chain.getComponentCount(), 64);
    for (let c = 0; c < count; c++) {
      const component = await chain.getComponentAtIndex(c), matchName = String(await component.getMatchName());
      if (!/volume/i.test(matchName) || /channel/i.test(matchName)) continue;
      const params: any[] = [], total = Math.min(await component.getParamCount(), 20);
      for (let p = 0; p < total; p++) {
        const param = await component.getParam(p);
        const level = this.copyable(await param.getStartValue());
        if (typeof level === 'number' && await param.areKeyframesSupported()) params.push({ param, level });
      }
      const found = params.find((p) => p.param.displayName === 'Level') ?? params[0];
      if (found) return found;
    }
    return fail('PARAM_NOT_FOUND', 'No volume level was found on this clip.');
  }
  async fadeAudio(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const fadeIn = BigInt((args.fadeInTicks as string) ?? '0'), fadeOut = BigInt((args.fadeOutTicks as string) ?? '0');
    if (fadeIn === 0n && fadeOut === 0n) fail('INVALID_REQUEST', 'Provide fadeInTicks and/or fadeOutTicks.');
    const { project, sequence } = await this.target(args, expiresAt);
    const mode = this.ppro.Constants.InterpolationMode.LINEAR, targets: KeyedParam[] = [];
    for (const locator of args.clips as BridgeArgs[]) {
      if (locator.trackType !== 'audio') fail('UNSUPPORTED_MEDIA', 'Only audio clips can fade in volume.');
      const native = await this.locate(sequence, locator), clip = await this.observe(native, locator.clipIndex as number);
      const length = clip.end - clip.start, base = this.keyBase(clip, args.timeBase);
      if (fadeIn + fadeOut > length) fail('INVALID_REQUEST', 'The fades are longer than a listed clip.');
      const { param, level } = await this.volume(native);
      if (await param.isTimeVarying()) fail('PARAM_IS_KEYFRAMED', 'A listed clip already has volume keyframes. Remove them first.');
      if (!(level > 0 && level <= 1)) fail('UNSUPPORTED_LEVEL', 'The volume of a listed clip is silent or has an unexpected scale.');
      const keys = new Map<bigint, number>();
      if (fadeIn > 0n) { keys.set(0n, 0); keys.set(fadeIn, level); }
      if (fadeOut > 0n) { keys.set(length - fadeOut, level); keys.set(length, 0); }
      targets.push({ param, name: 'volume', varying: false,
        keys: [...keys].map(([offset, value]) => ({ ticks: String(base + offset), value, mode })) });
    }
    const tracked = this.tracking(project);
    return this.multiStep(async () => {
      this.writeKeyframes(tracked.project, expiresAt, 'audio fade', targets);
      return this.result(project, sequence, { faded: targets.length, fadeInTicks: String(fadeIn), fadeOutTicks: String(fadeOut),
        timeBase: args.timeBase ?? 'source' });
    }, tracked.started);
  }

  async addTransition(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.trackType !== 'video') fail('UNSUPPORTED_MEDIA', 'Premiere UXP can add video transitions only.');
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args);
    const available: string[] = await this.ppro.TransitionFactory.getVideoTransitionMatchNames();
    if (!available.includes(args.matchName as string)) fail('EFFECT_NOT_FOUND', 'Choose a transition from list_available_effects.');
    const transition = await this.ppro.TransitionFactory.createVideoTransition(args.matchName);
    const options = new this.ppro.AddTransitionOptions();
    options.setApplyToStart(args.edge === 'start');
    if (args.durationTicks !== undefined) options.setDuration(this.time(args.durationTicks));
    if (args.singleSided !== undefined) options.setForceSingleSided(args.singleSided);
    const track = await this.track(sequence, 'video', args.trackIndex as number);
    const before = this.items(track, 'TRANSITION').length;
    this.transaction(project, expiresAt, 'MCP: add transition', () => [clip.createAddVideoTransitionAction(transition, options)]);
    const after = this.items(await this.track(sequence, 'video', args.trackIndex as number), 'TRANSITION').length;
    if (after <= before) fail('OPERATION_OUTCOME_UNKNOWN', 'The transition was not confirmed. Inspect the clip edge.');
    return this.result(project, sequence, { matchName: args.matchName, edge: args.edge });
  }
  async removeTransition(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.trackType !== 'video') fail('UNSUPPORTED_MEDIA', 'Premiere UXP can remove video transitions only.');
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args);
    const position = this.ppro.Constants.TransitionPosition[args.edge === 'start' ? 'START' : 'END'];
    const track = await this.track(sequence, 'video', args.trackIndex as number);
    const before = this.items(track, 'TRANSITION').length;
    this.transaction(project, expiresAt, 'MCP: remove transition', () => [clip.createRemoveVideoTransitionAction(position)]);
    const after = this.items(await this.track(sequence, 'video', args.trackIndex as number), 'TRANSITION').length;
    if (after >= before) fail('OPERATION_OUTCOME_UNKNOWN', 'No transition removal was confirmed. Inspect the clip edge.');
    return this.result(project, sequence, { removedEdge: args.edge });
  }

  // Markers

  private async marker(sequence: any, args: BridgeArgs): Promise<{ owner: any; marker: any }> {
    const { owner, list } = await this.markers(sequence);
    const marker = list[args.markerIndex as number];
    if (!marker || clipped(await marker.getName(), 4096) !== (args.expectedName ?? '') ||
        (await marker.getStart()).ticks !== args.expectedStartTicks)
      fail('MARKER_CHANGED', 'The marker no longer matches. Read list_markers again.');
    return { owner, marker };
  }
  async addMarker(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const { owner, list } = await this.markers(sequence);
    const before = list.length;
    this.transaction(project, expiresAt, 'MCP: add marker', () => [owner.createAddMarkerAction(args.name,
      (args.markerType as string) || 'Comment', this.time(args.startTicks), this.time(args.durationTicks ?? '0'), args.comments ?? '')]);
    const after = (await this.markers(sequence)).list;
    if (after.length !== before + 1) fail('OPERATION_OUTCOME_UNKNOWN', 'The new marker was not confirmed. Inspect the sequence.');
    let index = -1;
    for (let i = 0; i < after.length; i++)
      if (await after[i].getName() === args.name && (await after[i].getStart()).ticks === args.startTicks) index = i;
    if (args.colorIndex !== undefined) {
      if (index < 0) fail('OPERATION_OUTCOME_UNKNOWN', 'The marker was added but could not be identified to set its color.');
      this.transaction(project, expiresAt, 'MCP: marker color', () => [after[index].createSetColorByIndexAction(args.colorIndex)]);
    }
    return this.result(project, sequence, { markerIndex: index < 0 ? null : index, total: after.length });
  }
  async updateMarker(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (['name', 'comments', 'startTicks', 'durationTicks', 'colorIndex'].every((k) => args[k] === undefined))
      fail('INVALID_REQUEST', 'Provide at least one marker change.');
    const { project, sequence } = await this.target(args, expiresAt);
    const { owner, marker } = await this.marker(sequence, args);
    this.transaction(project, expiresAt, 'MCP: update marker', () => [
      ...(args.name === undefined ? [] : [marker.createSetNameAction(args.name)]),
      ...(args.comments === undefined ? [] : [marker.createSetCommentsAction(args.comments)]),
      ...(args.durationTicks === undefined ? [] : [marker.createSetDurationAction(this.time(args.durationTicks))]),
      ...(args.colorIndex === undefined ? [] : [marker.createSetColorByIndexAction(args.colorIndex)]),
      ...(args.startTicks === undefined ? [] : [owner.createMoveMarkerAction(marker, this.time(args.startTicks))]),
    ]);
    return this.result(project, sequence, { updated: true });
  }
  async removeMarker(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.target(args, expiresAt);
    const { owner, marker } = await this.marker(sequence, args);
    this.transaction(project, expiresAt, 'MCP: remove marker', () => [owner.createRemoveMarkerAction(marker)]);
    return this.result(project, sequence, { total: (await this.markers(sequence)).list.length });
  }

  // Tracks and sequence

  async setTrack(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (['muted', 'name', 'locked', 'targeted'].every((key) => args[key] === undefined))
      fail('INVALID_REQUEST', 'Provide muted, name, locked and/or targeted.');
    const newer = this.supports('27.1');
    if ((args.locked !== undefined || args.targeted !== undefined) && !newer)
      fail('UNSUPPORTED_HOST', 'Track locking and targeting require Premiere 27.1 or newer.');
    if (args.name !== undefined && !this.supports('26.3')) fail('UNSUPPORTED_HOST', 'Track renaming requires Premiere 26.3 or newer.');
    const { project, sequence } = await this.target(args, expiresAt);
    const track = await this.track(sequence, args.trackType as Kind, args.trackIndex as number);
    if (args.name !== undefined)
      this.transaction(project, expiresAt, 'MCP: rename track', () => [track.createSetNameAction(args.name)]);
    if (args.locked !== undefined || args.targeted !== undefined)
      this.transaction(project, expiresAt, 'MCP: track state', () => [
        ...(args.locked === undefined ? [] : [track.createSetLockedAction(args.locked)]),
        ...(args.targeted === undefined ? [] : [track.createSetTargetedAction(args.targeted)]),
      ]);
    if (args.muted !== undefined) {
      this.gate(expiresAt);
      if (!await track.setMute(args.muted)) fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not confirm the mute change.');
    }
    const current = await this.track(sequence, args.trackType as Kind, args.trackIndex as number);
    if ((args.locked !== undefined && current.locked !== args.locked) || (args.targeted !== undefined && current.isTargeted() !== args.targeted))
      fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not confirm the track lock or targeting.');
    return this.result(project, sequence, { name: clipped(current.name, 128), muted: await current.isMuted(),
      ...(newer ? { locked: current.locked, targeted: current.isTargeted() } : {}) });
  }
  async setSequenceRange(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (BigInt(args.inTicks as string) >= BigInt(args.outTicks as string)) fail('INVALID_REQUEST', 'inTicks must be before outTicks.');
    const { project, sequence } = await this.target(args, expiresAt);
    if (args.target === 'work_area') {
      if (!this.supports('26.5')) fail('UNSUPPORTED_HOST', 'The work area requires Premiere 26.5 or newer.');
      this.gate(expiresAt);
      if (!await this.ppro.WorkAreaUtils.setWorkAreaInOutPoints(sequence, this.time(args.inTicks), this.time(args.outTicks)))
        fail('HOST_WRITE_FAILED', 'Premiere did not set the work area.');
    } else this.transaction(project, expiresAt, 'MCP: sequence in/out', () => [
      sequence.createSetInPointAction(this.time(args.inTicks)), sequence.createSetOutPointAction(this.time(args.outTicks)),
    ]);
    return this.result(project, sequence, { target: args.target, inTicks: args.inTicks, outTicks: args.outTicks });
  }
  async setSequenceSettings(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if ((args.width === undefined) !== (args.height === undefined)) fail('INVALID_REQUEST', 'Provide width and height together.');
    if (args.width === undefined && args.frameRate === undefined) fail('INVALID_REQUEST', 'Provide a frame size and/or frameRate.');
    const fps = args.frameRate === undefined ? undefined : Number(args.frameRate);
    if (fps !== undefined && !(fps > 0 && fps <= 1000)) fail('INVALID_REQUEST', 'frameRate must be above 0 and at most 1000.');
    const { project, sequence } = await this.target(args, expiresAt);
    const settings = await sequence.getSettings();
    if (args.width !== undefined) {
      const rect = await settings.getVideoFrameRect();
      rect.width = args.width; rect.height = args.height;
      await settings.setVideoFrameRect(rect);
    }
    if (fps !== undefined) await settings.setVideoFrameRate(this.ppro.FrameRate.createWithValue(fps));
    this.transaction(project, expiresAt, 'MCP: sequence settings', () => [sequence.createSetSettingsAction(settings)]);
    const current = await sequence.getSettings(), rect = await current.getVideoFrameRect();
    if (args.width !== undefined && (rect.width !== args.width || rect.height !== args.height))
      fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not apply the requested frame size.');
    return this.result(project, sequence, { width: rect.width, height: rect.height,
      frameRate: (await current.getVideoFrameRate())?.value ?? null });
  }
  async insertMogrt(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (!String(args.path).toLowerCase().endsWith('.mogrt')) fail('INVALID_API_ARGUMENT', 'Use a .mogrt file.');
    const { project, sequence } = await this.target(args, expiresAt);
    const video = args.videoTrackIndex as number, audio = args.audioTrackIndex as number;
    if (video < 0) fail('TRACK_NOT_FOUND', 'A graphic template needs a video track.');
    await this.track(sequence, 'video', video);
    if (audio >= 0) await this.track(sequence, 'audio', audio);
    const file = await this.host.path(args.path as string, 'read');
    const editor = await this.ppro.SequenceEditor.getEditor(sequence);
    this.gate(expiresAt);
    const inserted = await editor.insertMogrtFromPath(file, this.time(args.timeTicks), video, audio);
    if (!inserted?.length) fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not return the inserted graphic. Inspect the sequence.');
    return this.result(project, sequence, { insertedItems: inserted.length });
  }

  // Graphic text and animation

  /** Editable text fields of a graphic template; comments have no setText. */
  private async textFields(clip: any): Promise<Array<{ param: any; name: string; text: any }>> {
    const chain = await clip.getComponentChain(), fields = [];
    const count = Math.min(await chain.getComponentCount(), 64);
    for (let c = 0; c < count; c++) {
      const component = await chain.getComponentAtIndex(c);
      const params = Math.min(await component.getParamCount(), 200);
      for (let p = 0; p < params; p++) {
        const param = await component.getParam(p);
        let text: any = null;
        try { text = this.unwrap(await param.getStartValue()); } catch { continue; }
        if (typeof text?.getText === 'function' && typeof text.setText === 'function')
          fields.push({ param, name: clipped(param.displayName, 128), text });
      }
    }
    return fields;
  }
  private async applyText(project: any, clip: any, args: BridgeArgs, content: string | undefined, expiresAt: number): Promise<{ field: string; text: string }> {
    const fields = await this.textFields(clip);
    const field = args.textParam === undefined ? fields[0] : fields.find((f) => f.name === args.textParam);
    if (!field) fail('TEXT_NOT_FOUND', fields.length
      ? `No such text field. Available: ${fields.map((f) => f.name).join(', ').slice(0, 300)}`
      : 'This clip has no editable template text.');
    const { param, text, name } = field!;
    if (await param.isTimeVarying()) fail('PARAM_IS_KEYFRAMED', 'This template text has keyframes and is not changed.');
    if (args.fontName !== undefined && !text.isFontNameEditable()) fail('FONT_LOCKED', 'The template does not allow changing the font.');
    if (args.fontSize !== undefined && !text.isFontSizeEditable()) fail('FONT_LOCKED', 'The template does not allow changing the font size.');
    const applied = [
      content === undefined || text.setText(content),
      args.fontName === undefined || text.setFontName(args.fontName),
      args.fontSize === undefined || text.setFontSize(args.fontSize),
    ];
    if (applied.includes(false)) fail('HOST_WRITE_FAILED', 'Premiere rejected the text or font.');
    this.transaction(project, expiresAt, 'MCP: graphic text', () => [param.createSetValueAction(param.createKeyframe(text), true)]);
    const current = this.unwrap(await param.getStartValue());
    const lines = (v: unknown) => String(v).replace(/\r\n?/g, '\n');
    if (content !== undefined && lines(current.getText()) !== lines(content))
      fail('OPERATION_OUTCOME_UNKNOWN', 'The new text was not confirmed on the clip. Inspect it.');
    return { field: name, text: clipped(current.getText(), 512) };
  }
  async setGraphicText(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (['text', 'fontName', 'fontSize'].every((k) => args[k] === undefined)) fail('INVALID_REQUEST', 'Provide text, fontName or fontSize.');
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args);
    return this.result(project, sequence, await this.applyText(project, clip, args, args.text as string | undefined, expiresAt));
  }

  async addCaptions(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (!String(args.path).toLowerCase().endsWith('.mogrt')) fail('INVALID_API_ARGUMENT', 'Use a .mogrt file.');
    const { project, sequence } = await this.target(args, expiresAt);
    const rows = args.captions as unknown as CaptionRow[];
    const video = args.videoTrackIndex as number, audio = (args.audioTrackIndex as number | undefined) ?? -1;
    const frame = await this.frame(sequence);
    if (rows.some((r) => BigInt(r.startTicks) % frame !== 0n || BigInt(r.endTicks) % frame !== 0n))
      fail('TIME_NOT_ON_FRAME', 'Caption times must be on sequence frames.');
    await this.track(sequence, 'video', video);
    if (audio >= 0) await this.track(sequence, 'audio', audio);
    const before = await this.layout(sequence, MAX_READ_CLIPS);
    const first = BigInt(rows[0].startTicks);
    // A template arrives at its default length, so later clips on this track could be overwritten.
    if (before.some((t) => ((t.kind === 'video' && t.index === video) || (t.kind === 'audio' && t.index === audio)) &&
        t.clips.some((c) => c.end > first)))
      fail('TRACK_NOT_EMPTY', 'The caption track must be empty from the first caption to its end.');
    const original = await this.signature(sequence, MAX_READ_CLIPS);
    const intact = async () => {
      const now = new Set(await this.signature(sequence, MAX_READ_CLIPS));
      if (original.some((row) => !now.has(row))) fail('CAPTION_VERIFICATION_FAILED', 'Inserting the template changed other clips.');
    };
    const file = await this.host.path(args.path as string, 'read');
    const editor = await this.ppro.SequenceEditor.getEditor(sequence);
    let started = false, added = 0, field = '';
    return this.multiStep(async () => {
      for (const row of rows) {
        // Always attempt the first row; stop cleanly between rows when the request is about to expire.
        if (added && Date.now() > expiresAt - CAPTION_RESERVE_MS) break;
        this.gate(expiresAt);
        started = true;
        const inserted = await editor.insertMogrtFromPath(file, this.time(row.startTicks), video, audio);
        if (!inserted?.length) fail('HOST_WRITE_FAILED', 'Premiere did not insert the template.');
        const track = await this.track(sequence, 'video', video);
        let clip: any = null;
        for (const item of this.items(track)) if ((await item.getStartTime()).ticks === row.startTicks) clip = item;
        if (!clip) fail('CAPTION_VERIFICATION_FAILED', 'The inserted template was not found at the caption time.');
        if (!added) await intact();
        if ((await clip.getEndTime()).ticks !== row.endTicks)
          this.transaction(project, expiresAt, 'MCP: caption length', () => [clip.createSetEndAction(this.time(row.endTicks))]);
        if ((await clip.getEndTime()).ticks !== row.endTicks)
          fail('CAPTION_VERIFICATION_FAILED', 'The template could not be set to the caption length.');
        field = (await this.applyText(project, clip, args, row.text, expiresAt)).field;
        added++;
      }
      await intact();
      return this.result(project, sequence, { added, total: rows.length, nextRow: added < rows.length ? added : null,
        videoTrackIndex: video, textParam: field });
    }, () => started);
  }

  async addTranscriptCaptions(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { sequence } = await this.target(args, expiresAt);
    const { words, missing } = await this.speech(sequence, args);
    const rows = this.captions(words, args), first = (args.firstCaption as number) ?? 0;
    if (first >= rows.length) fail('NOTHING_TO_CAPTION', rows.length ? 'firstCaption is after the last caption.' : 'No transcribed speech was found on this track.');
    const captions = rows.slice(first, first + 20).map((r) => ({ startTicks: String(r.start), endTicks: String(r.end), text: r.text }));
    const result = await this.addCaptions({ ...args, captions }, expiresAt);
    const next = first + (result.added as number);
    delete result.nextRow;
    return { ...result, total: rows.length, nextCaption: next < rows.length ? next : null, clipsWithoutWords: missing.slice(0, 50) };
  }

  private async intrinsic(clip: any, property: AnimationRow['property']): Promise<any> {
    const spec = INTRINSIC[property], chain = await clip.getComponentChain();
    const count = Math.min(await chain.getComponentCount(), 64);
    for (let c = 0; c < count; c++) {
      const component = await chain.getComponentAtIndex(c);
      if (await component.getMatchName() !== spec.component) continue;
      const params = await component.getParamCount();
      let found: any = null;
      for (let p = 0; p < params && !found; p++) {
        const param = await component.getParam(p);
        if (param.displayName === spec.name) found = param;
      }
      if (!found && spec.index < params) found = await component.getParam(spec.index);
      if (!found) break;
      const current = this.plain(await found.getStartValue());
      if ((property === 'position' || property === 'anchor') !== Array.isArray(current) ||
          (!Array.isArray(current) && typeof current !== 'number') || !(await found.areKeyframesSupported())) break;
      return { param: found, current };
    }
    return fail('PARAM_NOT_FOUND', `This clip has no animatable ${property}.`);
  }
  async animateClip(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.trackType !== 'video') fail('UNSUPPORTED_MEDIA', 'Only video clips have motion and opacity.');
    const { project, sequence } = await this.target(args, expiresAt);
    const clip = await this.locate(sequence, args);
    const observed = await this.observe(clip, args.clipIndex as number);
    const animations = args.animations as unknown as AnimationRow[];
    const base = this.keyBase(observed, args.timeBase);
    const mode = this.ppro.Constants.InterpolationMode[EASING[args.easing as string]];
    const targets: Array<KeyedParam & { current: unknown }> = [];
    for (const row of animations) {
      if (row.keyframes.some((k) => BigInt(k.offsetTicks) > observed.end - observed.start))
        fail('INVALID_REQUEST', 'A keyframe lies after the end of the clip.');
      const { param, current } = await this.intrinsic(clip, row.property);
      const varying = !!(await param.isTimeVarying());
      if (varying && args.replace !== true) fail('PARAM_IS_KEYFRAMED', `${row.property} already has keyframes. Pass replace=true to replace them.`);
      targets.push({ param, name: row.property, varying, current,
        keys: row.keyframes.map((k) => ({ ticks: String(base + BigInt(k.offsetTicks)), value: k.value, mode })) });
    }
    const tracked = this.tracking(project);
    return this.multiStep(async () => {
      this.writeKeyframes(tracked.project, expiresAt, 'animation', targets);
      return this.result(project, sequence, { easing: args.easing, timeBase: args.timeBase ?? 'source',
        properties: targets.map((t) => ({ property: t.name, before: t.current, keyframeTicks: this.keyframeTicks(t.param) })) });
    }, tracked.started);
  }

  // Exports run as native jobs through the adapter, which checks every path.

  private async handle(memberId: string, parameters: Record<string, unknown>): Promise<{ $ref: string }> {
    return (await this.api.construct({ memberId, parameters }) as any).value;
  }
  private async context(args: BridgeArgs): Promise<{ $ref: string }> {
    return (await this.api.context({ projectId: args.projectId, sequenceId: args.sequenceId }) as any).sequence;
  }
  private job(args: BridgeArgs, expiresAt: number, memberId: string, parameters: Record<string, unknown>, target?: string) {
    return this.api.startJob({ projectId: args.projectId, operationId: args.operationId, memberId,
      ...(target ? { target } : {}), parameters }, expiresAt);
  }
  async exportFrame(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const output = String(args.outputPath);
    if (!/\.(png|jpe?g|tiff?)$/i.test(output)) fail('INVALID_API_ARGUMENT', 'Use a .png, .jpg or .tif output path.');
    const sequence = await this.context(args);
    const time = (await this.api.read({ memberId: 'TickTime.createWithTicks', parameters: { ticks: args.timeTicks } }) as any).value;
    return this.job(args, expiresAt, 'Exporter.exportSequenceFrame', {
      sequence: { $ref: sequence.$ref }, time: { $ref: time.$ref }, filename: output,
      filepath: output.includes('/') ? output.slice(0, output.lastIndexOf('/')) : '.',
      width: args.width, height: args.height });
  }
  async exportSequence(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (!String(args.presetPath).toLowerCase().endsWith('.epr')) fail('INVALID_API_ARGUMENT', 'Use an .epr preset.');
    const sequence = await this.context(args);
    const manager = (await this.api.read({ memberId: 'EncoderManager.getManager' }) as any).value;
    return this.job(args, expiresAt, 'EncoderManager#exportSequence', {
      sequence: { $ref: sequence.$ref },
      exportType: { $enum: `Constants.ExportType.${args.destination === 'premiere' ? 'IMMEDIATELY' : 'QUEUE_TO_AME'}` },
      outputFile: args.outputPath, presetFile: args.presetPath, exportFull: true }, manager.$ref);
  }
  async exportTimeline(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const extension = args.format === 'fcpxml' ? '.xml' : args.format === 'otio' ? '.otio' : '.aaf';
    if (!String(args.outputPath).toLowerCase().endsWith(extension)) fail('INVALID_API_ARGUMENT', `Use a ${extension} output path.`);
    const sequence = { $ref: (await this.context(args)).$ref };
    if (args.format === 'aaf') {
      const options = await this.handle('new AAFExportOptions', {});
      return this.job(args, expiresAt, 'ProjectConverter.exportAAF',
        { sequence, filePath: args.outputPath, aafExportOptions: { $ref: options.$ref } });
    }
    return this.job(args, expiresAt,
      args.format === 'otio' ? 'ProjectConverter.exportAsOpenTimelineIO' : 'ProjectConverter.exportAsFinalCutProXML',
      { sequence, outputFilePath: args.outputPath, suppressUI: true });
  }
}
