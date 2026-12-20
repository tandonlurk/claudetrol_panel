// Party mode radio: a few loops made up here and synthesized with WebAudio, or the user's own tracks
// (memes files named radio*). It shares the horns' AudioContext, so Mute silences it too.
import { useSyncExternalStore } from 'react';
import { fileName } from './style';
import { armSound, audioOutput, onHorn, useSound } from './sound';

export const STATIONS = [
  { id: 'lofi', label: 'Lo-fi', bpm: 76, stepsPerBeat: 2 },
  { id: 'chip', label: 'Chiptune', bpm: 132, stepsPerBeat: 4 },
  { id: 'elevator', label: 'Elevator', bpm: 104, stepsPerBeat: 2 },
  { id: 'house', label: 'House', bpm: 124, stepsPerBeat: 4 },
  { id: 'hardstyle', label: 'German hardstyle', bpm: 150, stepsPerBeat: 4 },
] as const;
export type LoopId = (typeof STATIONS)[number]['id'];
export type StationId = LoopId | 'files';

export interface Note {
  wave: OscillatorType | 'noise';
  freq: number;
  /** Length in steps. */
  len: number;
  gain: number;
  /** Glide down to this frequency (kick drum). */
  to?: number;
  /** Distort it (hardstyle). */
  drive?: boolean;
  /** Swell up to the end instead of starting loud (reverse bass). */
  swell?: boolean;
}

const CHORDS: Record<LoopId, number[][]> = {
  house: [[220, 261.6, 329.6, 392], [220, 261.6, 329.6, 392], [174.6, 220, 261.6, 329.6], [196, 246.9, 293.7, 349.2]],
  hardstyle: [[185, 220, 277.2], [185, 220, 277.2], [146.8, 185, 220], [164.8, 207.7, 246.9]],
  lofi: [[174.6, 220, 261.6, 329.6], [164.8, 196, 246.9, 293.7], [146.8, 174.6, 220, 261.6], [130.8, 164.8, 196, 246.9]],
  chip: [[220, 261.6, 329.6], [174.6, 220, 261.6], [261.6, 329.6, 392], [196, 246.9, 293.7]],
  elevator: [[261.6, 329.6, 392, 493.9], [220, 277.2, 329.6, 392], [293.7, 349.2, 440, 523.3], [196, 246.9, 293.7, 349.2]],
};
// The hardstyle screech, by step of its bar; it comes in on the second half of the loop.
const RIFF: Record<number, number> = { 0: 740, 3: 740, 6: 880, 8: 740, 11: 659.3, 14: 554.4 };
const LOFI_TUNE = [523.3, 0, 0, 440, 0, 392, 0, 0, 0, 329.6, 0, 392, 0, 0, 0, 0];

/** The notes starting on `step` (0, 1, 2…) of a station's loop. */
export function stationNotes(station: LoopId, step: number): Note[] {
  const out: Note[] = [];
  const perChord = station === 'lofi' || station === 'elevator' ? 8 : 16;
  const chord = CHORDS[station][Math.floor(step / perChord) % 4]!;
  const s = step % perChord;
  const root = chord[0]!;
  if (station === 'lofi') {
    if (s === 0) for (const freq of chord) out.push({ wave: 'triangle', freq, len: 7, gain: 0.035 });
    if (s === 0 || s === 5) out.push({ wave: 'sine', freq: root / 2, len: 2.5, gain: 0.14 });
    if (s === 0 || s === 4) out.push({ wave: 'sine', freq: 110, to: 45, len: 0.6, gain: 0.2 });
    if (s % 2) out.push({ wave: 'noise', freq: 6000, len: 0.15, gain: 0.025 });
    const tune = LOFI_TUNE[step % LOFI_TUNE.length]!;
    if (tune) out.push({ wave: 'sine', freq: tune, len: 2, gain: 0.05 });
  } else if (station === 'chip') {
    const arp = [0, 1, 2, 1][s % 4]!;
    out.push({ wave: 'square', freq: chord[arp]! * (s >= 8 ? 4 : 2), len: 0.8, gain: 0.022 });
    if (s % 4 === 0) out.push({ wave: 'triangle', freq: root / 2, len: 2, gain: 0.12 });
    if (s % 4 === 2) out.push({ wave: 'noise', freq: 4000, len: 0.3, gain: 0.03 });
  } else if (station === 'house') {
    if (s % 4 === 0) out.push({ wave: 'sine', freq: 130, to: 48, len: 1.8, gain: 0.34 });
    if (s === 4 || s === 12) out.push({ wave: 'noise', freq: 1200, len: 0.8, gain: 0.08 });
    if (s % 4 === 2) out.push({ wave: 'noise', freq: 8000, len: 1.2, gain: 0.06 });
    if (s % 2) out.push({ wave: 'noise', freq: 9000, len: 0.2, gain: 0.018 });
    if (s % 4 === 2 || s === 15) out.push({ wave: 'square', freq: root / 2, len: 1.3, gain: 0.07 });
    if (s === 3 || s === 6 || s === 11) for (const freq of chord) out.push({ wave: 'sawtooth', freq, len: 1, gain: 0.016 });
  } else if (station === 'hardstyle') {
    if (s % 4 === 0) {
      out.push({ wave: 'sine', freq: 190, to: 46, len: 2, gain: 0.24, drive: true });
      out.push({ wave: 'triangle', freq: 320, to: 60, len: 0.4, gain: 0.14 });
    }
    if (s % 4 === 2) out.push({ wave: 'sawtooth', freq: root / 4, len: 1.9, gain: 0.11, drive: true, swell: true });
    if (s === 4 || s === 12) out.push({ wave: 'noise', freq: 1500, len: 0.7, gain: 0.07 });
    const screech = step % 64 >= 32 ? RIFF[s] : undefined;
    if (screech) for (const freq of [screech, screech * 1.012]) out.push({ wave: 'sawtooth', freq, len: 2, gain: 0.02 });
  } else {
    if (s === 0 || s === 3 || s === 6) for (const freq of chord.slice(1)) out.push({ wave: 'sine', freq, len: 1.2, gain: 0.035 });
    if (s === 0 || s === 4) out.push({ wave: 'triangle', freq: (s ? root * 1.5 : root) / 2, len: 2, gain: 0.11 });
    out.push({ wave: 'noise', freq: 8000, len: 0.12, gain: s % 2 ? 0.02 : 0.008 });
    if (s === 2) out.push({ wave: 'sine', freq: chord[3]! * 2, len: 2.5, gain: 0.025 });
  }
  return out;
}

interface Playing {
  station: StationId;
  stop(): void;
}

let playing: Playing | undefined;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** The user's files that stand in for a station's loop: "radio-house.mp3" plays instead of House. */
export function ownTracks(station: StationId, tracks: readonly string[]): readonly string[] {
  if (station === 'files') return tracks;
  return tracks.filter((url) => fileName(url).toLowerCase().startsWith(`radio-${station}`));
}

function start(ctx: AudioContext, out: AudioNode, station: StationId, tracks: readonly string[]): Playing {
  const radio = ctx.createGain();
  radio.connect(out);
  let stopped = false;
  let timer: number | undefined;
  let source: AudioBufferSourceNode | undefined;
  // A horn gets the floor: the music drops and fades back in.
  const unduck = onHorn((seconds) => {
    const t = ctx.currentTime;
    radio.gain.cancelScheduledValues(t);
    radio.gain.setTargetAtTime(0.12, t, 0.05);
    radio.gain.setTargetAtTime(1, t + seconds, 0.4);
  });

  const own = ownTracks(station, tracks);
  if (own.length) {
    let i = 0;
    let failed = 0;
    const next = async () => {
      if (stopped || failed >= own.length) return;
      try {
        const res = await fetch(own[i++ % own.length]!, { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
        if (stopped) return;
        failed = 0;
        source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(radio);
        source.onended = () => void next();
        source.start();
      } catch {
        failed++;
        void next();
      }
    };
    void next();
  } else if (station !== 'files') {
    const { bpm, stepsPerBeat } = STATIONS.find((s) => s.id === station)!;
    const stepS = 60 / bpm / stepsPerBeat;
    const noise = ctx.createBuffer(1, Math.ceil(ctx.sampleRate / 2), ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let n = 0; n < data.length; n++) data[n] = Math.random() * 2 - 1;
    const curve = new Float32Array(1024);
    for (let n = 0; n < curve.length; n++) curve[n] = Math.tanh((n / 512 - 1) * 7);
    let step = 0;
    let at = ctx.currentTime + 0.05;

    const play = (note: Note, when: number) => {
      const end = when + note.len * stepS;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(note.gain, note.swell ? end - 0.02 : when + 0.02);
      gain.gain.linearRampToValueAtTime(0, end);
      gain.connect(radio);
      if (note.wave === 'noise') {
        const src = ctx.createBufferSource();
        const filter = ctx.createBiquadFilter();
        filter.type = 'highpass';
        filter.frequency.value = note.freq;
        src.buffer = noise;
        src.connect(filter);
        filter.connect(gain);
        src.start(when);
        src.stop(end);
      } else {
        const osc = ctx.createOscillator();
        osc.type = note.wave;
        osc.frequency.setValueAtTime(note.freq, when);
        if (note.to) osc.frequency.exponentialRampToValueAtTime(note.to, end);
        if (note.drive) {
          const shaper = ctx.createWaveShaper();
          shaper.curve = curve;
          osc.connect(shaper);
          shaper.connect(gain);
        } else {
          osc.connect(gain);
        }
        osc.start(when);
        osc.stop(end + 0.02);
      }
    };

    const schedule = () => {
      if (ctx.state !== 'running') return;
      // After a suspend, pick up from now instead of playing everything that was missed at once.
      if (at < ctx.currentTime) at = ctx.currentTime + 0.05;
      while (at < ctx.currentTime + 0.5) {
        for (const note of stationNotes(station, step)) play(note, at);
        step++;
        at += stepS;
      }
    };
    schedule();
    timer = window.setInterval(schedule, 100);
  }

  return {
    station,
    stop() {
      stopped = true;
      unduck();
      window.clearInterval(timer);
      if (source) {
        source.onended = null;
        source.stop();
      }
      radio.disconnect();
    },
  };
}

export function stopRadio(): void {
  if (!playing) return;
  playing.stop();
  playing = undefined;
  emit();
}

/** Call from a tap handler: it may have to unlock audio. */
export function playRadio(station: StationId, tracks: readonly string[] = []): void {
  armSound({ quiet: true });
  const output = audioOutput();
  if (!output) return;
  playing?.stop();
  playing = start(output.ctx, output.out, station === 'files' && !tracks.length ? 'lofi' : station, tracks);
  emit();
}

export function asStation(v: string | undefined, hasTracks: boolean): StationId {
  if (v === 'files' && hasTracks) return 'files';
  return STATIONS.find((s) => s.id === v)?.id ?? (hasTracks ? 'files' : 'lofi');
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** The station that is on, if any. Also re-renders on mute changes. */
export function useRadio(): StationId | undefined {
  useSound();
  return useSyncExternalStore(subscribe, () => playing?.station);
}
