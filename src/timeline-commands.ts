// Handlers for the named editing commands. Only fixed, documented Premiere members.
// Writes keep the bridge rules: owned sequences, exact preconditions, locked transactions.
import { AnimationRow, BridgeArgs, BridgeError, CaptionRow } from './bridge-protocol';
import type { PremiereApi, ApiHost } from './api-runtime';
import type { PremiereControl } from './premiere-control';
import { findProjectItem } from './project-organization';
import { transcriptPage } from './transcript-inspection';
import { versionSupported } from './api-policy';

type Kind = 'video' | 'audio';
interface Clip { native: any; start: bigint; end: bigint; sourceIn: bigint; sourceOut: bigint; itemId: string; index: number }
interface Track { kind: Kind; index: number; native: any; clips: Clip[] }
interface Range { start: bigint; end: bigint }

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
const CAPTION_RESERVE_MS = 6000; // time kept to finish the current caption and verify
const fail = (code: string, message: string): never => { throw new BridgeError(code, message); };
const clipped = (value: unknown, max = 256): string => String(value ?? '').slice(0, max);

export class TimelineCommands {
  constructor(private readonly host: ApiHost, private readonly control: PremiereControl, private readonly api: PremiereApi) {}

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
  private async owned(args: BridgeArgs, expiresAt: number): Promise<{ project: any; sequence: any }> {
    this.gate(expiresAt);
    const project = await this.project(args), sequence = await this.sequence(project, args);
    if (!this.control.mayEdit(project.guid.toString(), sequence.guid.toString()))
      fail('SOURCE_SEQUENCE_PROTECTED', 'Timeline edits require a bridge working copy or explicit sequence authorization with a verified backup.');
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
          clips: this.items(track).length, transitions: kind === 'caption' ? 0 : this.items(track, 'TRANSITION').length });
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
      inTicks: await ticksOf(() => sequence.getInPoint()), outTicks: await ticksOf(() => sequence.getOutPoint()),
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
  private keyframeTicks(param: any): string[] {
    try { return (param.getKeyframeListAsTickTimes() ?? []).slice(0, 50).map((t: any) => t.ticks); }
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
  private crossing(tracks: Track[], at: bigint): Array<{ track: Track; clip: Clip }> {
    return tracks.flatMap((track) => track.clips.filter((clip) => clip.start < at && at < clip.end).map((clip) => ({ track, clip })));
  }
  /** Razor emulation: clone past the end, trim both halves, move the right half back. */
  private async splitAt(project: any, sequence: any, at: bigint, frame: bigint, expiresAt: number,
    only?: { kind: Kind; index: number }): Promise<number> {
    let cuts = 0;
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
    const { project, sequence } = await this.owned(args, expiresAt);
    if ((args.trackType === undefined) !== (args.trackIndex === undefined))
      fail('INVALID_REQUEST', 'Provide trackType and trackIndex together.');
    const frame = await this.frame(sequence), at = BigInt(args.timeTicks as string);
    const only = args.trackType === undefined ? undefined : { kind: args.trackType as Kind, index: args.trackIndex as number };
    const targets = this.crossing(await this.layout(sequence), at)
      .filter(({ track }) => !only || (track.kind === only.kind && track.index === only.index));
    if (!targets.length) fail('NOTHING_TO_SPLIT', 'No clip crosses this time.');
    await this.refuseTransitions(targets.map((t) => t.track));
    for (const { clip } of targets) await this.checkSplittable(clip, at, frame);
    const tracked = this.tracking(project);
    const cuts = await this.multiStep(() => this.splitAt(tracked.project, sequence, at, frame, expiresAt, only), tracked.started);
    return this.result(project, sequence, { splitClips: cuts, timeTicks: args.timeTicks });
  }

  async cutRanges(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.owned(args, expiresAt);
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

  async setClipState(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.enabled === undefined && args.name === undefined) fail('INVALID_REQUEST', 'Provide enabled and/or name.');
    const { project, sequence } = await this.owned(args, expiresAt);
    const clip = await this.locate(sequence, args);
    this.transaction(project, expiresAt, 'MCP: clip state', () => [
      ...(args.enabled === undefined ? [] : [clip.createSetDisabledAction(args.enabled === false)]),
      ...(args.name === undefined ? [] : [clip.createSetNameAction(args.name)]),
    ]);
    return this.result(project, sequence, { enabled: !(await clip.isDisabled()), name: clipped(await clip.getName()) });
  }

  // Effects and transitions

  async addEffect(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
    const param = await this.param(sequence, args);
    this.transaction(project, expiresAt, 'MCP: remove keyframes', () => [args.startTicks === undefined
      ? param.createSetTimeVaryingAction(false)
      : param.createRemoveKeyframeRangeAction(this.time(args.startTicks), this.time(args.endTicks), true)]);
    return this.result(project, sequence, { keyframeTicks: this.keyframeTicks(param) });
  }

  async addTransition(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.trackType !== 'video') fail('UNSUPPORTED_MEDIA', 'Premiere UXP can add video transitions only.');
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
    const { owner, marker } = await this.marker(sequence, args);
    this.transaction(project, expiresAt, 'MCP: remove marker', () => [owner.createRemoveMarkerAction(marker)]);
    return this.result(project, sequence, { total: (await this.markers(sequence)).list.length });
  }

  // Tracks and sequence

  async setTrack(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (args.muted === undefined && args.name === undefined) fail('INVALID_REQUEST', 'Provide muted and/or name.');
    if (args.name !== undefined && !this.supports('26.3')) fail('UNSUPPORTED_HOST', 'Track renaming requires Premiere 26.3 or newer.');
    const { project, sequence } = await this.owned(args, expiresAt);
    const track = await this.track(sequence, args.trackType as Kind, args.trackIndex as number);
    if (args.name !== undefined)
      this.transaction(project, expiresAt, 'MCP: rename track', () => [track.createSetNameAction(args.name)]);
    if (args.muted !== undefined) {
      this.gate(expiresAt);
      if (!await track.setMute(args.muted)) fail('OPERATION_OUTCOME_UNKNOWN', 'Premiere did not confirm the mute change.');
    }
    const current = await this.track(sequence, args.trackType as Kind, args.trackIndex as number);
    return this.result(project, sequence, { name: clipped(current.name, 128), muted: await current.isMuted() });
  }
  async setSequenceRange(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (BigInt(args.inTicks as string) >= BigInt(args.outTicks as string)) fail('INVALID_REQUEST', 'inTicks must be before outTicks.');
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
    const clip = await this.locate(sequence, args);
    return this.result(project, sequence, await this.applyText(project, clip, args, args.text as string | undefined, expiresAt));
  }

  async addCaptions(args: BridgeArgs, expiresAt: number): Promise<Record<string, unknown>> {
    if (!String(args.path).toLowerCase().endsWith('.mogrt')) fail('INVALID_API_ARGUMENT', 'Use a .mogrt file.');
    const { project, sequence } = await this.owned(args, expiresAt);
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
    const { project, sequence } = await this.owned(args, expiresAt);
    const clip = await this.locate(sequence, args);
    const observed = await this.observe(clip, args.clipIndex as number);
    const animations = args.animations as unknown as AnimationRow[];
    const base = args.timeBase === 'clip' ? 0n : args.timeBase === 'sequence' ? observed.start : observed.sourceIn;
    const targets: Array<{ row: AnimationRow; param: any; current: unknown; varying: boolean }> = [];
    for (const row of animations) {
      if (row.keyframes.some((k) => BigInt(k.offsetTicks) > observed.end - observed.start))
        fail('INVALID_REQUEST', 'A keyframe lies after the end of the clip.');
      const { param, current } = await this.intrinsic(clip, row.property);
      const varying = !!(await param.isTimeVarying());
      if (varying && args.replace !== true) fail('PARAM_IS_KEYFRAMED', `${row.property} already has keyframes. Pass replace=true to replace them.`);
      targets.push({ row, param, current, varying });
    }
    const at = (offset: string) => this.time(base + BigInt(offset));
    const mode = this.ppro.Constants.InterpolationMode[EASING[args.easing as string]];
    const tracked = this.tracking(project);
    return this.multiStep(async () => {
      const replaced = targets.filter((t) => t.varying);
      if (replaced.length) this.transaction(tracked.project, expiresAt, 'MCP: clear animation',
        () => replaced.map((t) => t.param.createSetTimeVaryingAction(false)));
      this.transaction(tracked.project, expiresAt, 'MCP: enable animation', () => targets.map((t) => t.param.createSetTimeVaryingAction(true)));
      this.transaction(tracked.project, expiresAt, 'MCP: animate clip', () => targets.flatMap((t) => t.row.keyframes.map((k) => {
        const keyframe = t.param.createKeyframe(this.nativeValue(k.value));
        keyframe.position = at(k.offsetTicks);
        return t.param.createAddKeyframeAction(keyframe);
      })));
      this.transaction(tracked.project, expiresAt, 'MCP: animation easing', () => targets.flatMap((t) => t.row.keyframes.map((k) =>
        t.param.createSetInterpolationAtKeyframeAction(at(k.offsetTicks), mode, true))));
      // Turning keyframes on may add one at the playhead, as the stopwatch does in the UI.
      const wanted = (t: { row: AnimationRow }) => new Set(t.row.keyframes.map((k) => String(at(k.offsetTicks).ticks)));
      const extra = targets.flatMap((t) => this.keyframeTicks(t.param).filter((ticks) => !wanted(t).has(ticks))
        .map((ticks) => () => t.param.createRemoveKeyframeAction(this.time(ticks), true)));
      if (extra.length) this.transaction(tracked.project, expiresAt, 'MCP: animation cleanup', () => extra.map((make) => make()));
      const properties = targets.map((t) => {
        const keyframeTicks = this.keyframeTicks(t.param), expected = wanted(t);
        if (keyframeTicks.length !== expected.size || keyframeTicks.some((ticks) => !expected.has(ticks)))
          fail('ANIMATION_VERIFICATION_FAILED', `The ${t.row.property} keyframes were not confirmed.`);
        return { property: t.row.property, before: t.current, keyframeTicks };
      });
      return this.result(project, sequence, { easing: args.easing, timeBase: args.timeBase ?? 'source', properties });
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
