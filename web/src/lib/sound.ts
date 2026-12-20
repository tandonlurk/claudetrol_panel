// Party mode horns, synthesized with WebAudio (no audio files needed). Browsers only allow sound after
// a tap, so nothing plays until armSound() ran on this page load.
import { useSyncExternalStore } from 'react';

export type HornKind = 'ready' | 'needs' | 'error';

export interface SoundState {
  /** The AudioContext was unlocked by a tap on this page load. */
  armed: boolean;
  muted: boolean;
}

const MUTED_KEY = 'ct.partyMuted';
export const HORN_GAP_MS = 5000;
const MAX_CUSTOM_S = 6;
/** A horn that could only start this long after it was asked for is dropped. */
const STALE_MS = 2000;

export interface SoundEnv {
  createContext(): AudioContext;
  now(): number;
  fetch(url: string): Promise<Response>;
}

interface Tone {
  type: OscillatorType;
  freq: number;
  /** Seconds after the sound starts, and how long it lasts. */
  at: number;
  len: number;
  gain: number;
  /** Glide from freq * bend up to freq (air horn) over the first 60 ms. */
  bend?: number;
  /** Glide down to freq * fall over the tone's length (trombone). */
  fall?: number;
}

const blast = (at: number, len: number): Tone[] =>
  [415, 420, 523, 659].map((freq) => ({ type: 'sawtooth', freq, at, len, gain: 0.11, bend: 0.93 }));

const honk = (at: number, len: number): Tone[] =>
  [311, 370].map((freq) => ({ type: 'square', freq, at, len, gain: 0.09 }));

const SYNTH: Record<HornKind | 'test', Tone[]> = {
  ready: [...blast(0, 0.16), ...blast(0.22, 0.16), ...blast(0.44, 0.7)],
  needs: [...honk(0, 0.18), ...honk(0.3, 0.4)],
  error: [
    { type: 'sawtooth', freq: 311, at: 0, len: 0.34, gain: 0.22 },
    { type: 'sawtooth', freq: 294, at: 0.4, len: 0.34, gain: 0.22 },
    { type: 'sawtooth', freq: 277, at: 0.8, len: 0.34, gain: 0.22 },
    { type: 'sawtooth', freq: 262, at: 1.2, len: 1.0, gain: 0.22, fall: 0.86 },
  ],
  test: blast(0, 0.25),
};

/** Called with the horn's rough length in seconds, so other sound can make room. */
const hornListeners = new Set<(seconds: number) => void>();

export function onHorn(listener: (seconds: number) => void): () => void {
  hornListeners.add(listener);
  return () => {
    hornListeners.delete(listener);
  };
}

export function createSoundboard(env: SoundEnv, initialMuted = false) {
  let state: SoundState = { armed: false, muted: initialMuted };
  let ctx: AudioContext | undefined;
  let master: GainNode | undefined;
  let lastHorn = -Infinity;
  const buffers = new Map<string, Promise<AudioBuffer>>();
  const listeners = new Set<() => void>();

  const setState = (patch: Partial<SoundState>) => {
    const next = { ...state, ...patch };
    if (next.armed === state.armed && next.muted === state.muted) return;
    state = next;
    listeners.forEach((l) => l());
  };

  const synth = (c: AudioContext, out: AudioNode, tones: readonly Tone[]) => {
    const t0 = c.currentTime + 0.01;
    for (const tone of tones) {
      const start = t0 + tone.at;
      const end = start + tone.len;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = tone.type;
      osc.frequency.setValueAtTime(tone.freq * (tone.bend ?? 1), start);
      if (tone.bend) osc.frequency.exponentialRampToValueAtTime(tone.freq, start + 0.06);
      if (tone.fall) osc.frequency.exponentialRampToValueAtTime(tone.freq * tone.fall, end);
      // Short ramps at both ends: an instant start or stop clicks.
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(tone.gain, start + 0.015);
      gain.gain.setValueAtTime(tone.gain, Math.max(start + 0.015, end - 0.05));
      gain.gain.linearRampToValueAtTime(0, end);
      osc.connect(gain);
      gain.connect(out);
      osc.start(start);
      osc.stop(end + 0.02);
    }
  };

  const load = (c: AudioContext, url: string): Promise<AudioBuffer> => {
    let p = buffers.get(url);
    if (!p) {
      p = env.fetch(url).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return c.decodeAudioData(await res.arrayBuffer());
      });
      // Don't remember a failure: the next horn tries again.
      p.catch(() => buffers.delete(url));
      buffers.set(url, p);
    }
    return p;
  };

  const sound = async (c: AudioContext, out: AudioNode, kind: HornKind, urls: readonly string[]) => {
    const asked = env.now();
    // iOS suspends ("interrupted") the context when the app leaves the screen.
    if (c.state !== 'running') await c.resume();
    let buffer: AudioBuffer | undefined;
    if (urls.length) {
      try {
        buffer = await load(c, urls[Math.floor(Math.random() * urls.length)]!);
      } catch {
        // Missing or undecodable file: use the synth.
      }
    }
    if (env.now() - asked > STALE_MS) return;
    if (!buffer) return synth(c, out, SYNTH[kind]);
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.connect(out);
    src.start();
    src.stop(c.currentTime + MAX_CUSTOM_S);
  };

  return {
    get: (): SoundState => state,
    subscribe(l: () => void): () => void {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    /** From a tap handler. Arming asks to hear horns, so it also unmutes. */
    arm(quiet = false): void {
      try {
        if (!ctx) {
          ctx = env.createContext();
          master = ctx.createGain();
          master.connect(ctx.destination);
        }
        void ctx.resume().catch(() => {});
        master!.gain.value = 1;
        if (!quiet) synth(ctx, master!, SYNTH.test);
      } catch {
        return; // no WebAudio
      }
      setState({ armed: true, muted: false });
    },
    setMuted(muted: boolean): void {
      if (master) master.gain.value = muted ? 0 : 1; // also cuts a horn that is playing
      setState({ muted });
    },
    /** Where other sounds plug in, once armed. */
    output(): { ctx: AudioContext; out: AudioNode } | undefined {
      return ctx && master && state.armed ? { ctx, out: master } : undefined;
    },
    /** A tap anywhere may resume a context that the OS suspended. */
    wake(): void {
      if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
    },
    play(kind: HornKind, urls: readonly string[] = []): boolean {
      if (!ctx || !master || !state.armed || state.muted) return false;
      const now = env.now();
      if (now - lastHorn < HORN_GAP_MS) return false;
      lastHorn = now;
      hornListeners.forEach((l) => l(urls.length ? MAX_CUSTOM_S : 2.2));
      void sound(ctx, master, kind, urls).catch(() => {});
      return true;
    },
  };
}

function readMuted(): boolean {
  try {
    return window.localStorage.getItem(MUTED_KEY) === '1';
  } catch {
    return false;
  }
}

let board: ReturnType<typeof createSoundboard> | undefined;
function soundboard() {
  board ??= createSoundboard(
    {
      createContext: () => {
        const Ctor = window.AudioContext
          ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        return new Ctor();
      },
      now: () => Date.now(),
      fetch: (url) => fetch(url, { credentials: 'same-origin' }),
    },
    readMuted(),
  );
  return board;
}

const subscribe = (l: () => void) => soundboard().subscribe(l);
const snapshot = () => soundboard().get();

export function useSound(): SoundState {
  return useSyncExternalStore(subscribe, snapshot);
}

let waking = false;

/** Call from a tap handler. Unlocks audio and plays a short test blast. */
export function armSound({ quiet = false }: { quiet?: boolean } = {}): void {
  // Safari 16.4+: play even with the iPad's silent switch on.
  try {
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) session.type = 'playback';
  } catch {
    // not supported
  }
  // A quiet call on an already armed board leaves Mute as the user set it.
  if (quiet && soundboard().get().armed) return;
  soundboard().arm(quiet);
  writeMuted(soundboard().get().muted);
  if (!waking) {
    waking = true;
    window.addEventListener('pointerdown', () => soundboard().wake(), { passive: true });
  }
}

function writeMuted(muted: boolean): void {
  try {
    window.localStorage.setItem(MUTED_KEY, muted ? '1' : '0');
  } catch {
    // The choice still holds for this page load.
  }
}

export const audioOutput = () => soundboard().output();

export function setMuted(muted: boolean): void {
  soundboard().setMuted(muted);
  writeMuted(muted);
}

/** At most one horn every 5 s; silent unless armed and not muted. `customUrls`: the user's sounds. */
export function playHorn(kind: HornKind, customUrls: readonly string[] = []): void {
  soundboard().play(kind, customUrls);
}
