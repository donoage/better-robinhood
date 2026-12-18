/**
 * Zero-dependency Web Audio API synthesized trading telemetry cues.
 * No external audio files; gracefully no-ops when muted or AudioContext blocked.
 */

const STORAGE_KEY = 'rh_cockpit_sound_enabled';

class SoundEngine {
  private ctx: AudioContext | null = null;
  private enabled: boolean;

  constructor() {
    let saved = true;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw !== null) saved = raw === 'true';
    } catch {
      saved = true;
    }
    this.enabled = saved;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(next: boolean): void {
    this.enabled = next;
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // ignore storage errors
    }
    if (next) {
      this.playGlassyTick();
    }
  }

  private ensureContext(): AudioContext | null {
    if (!this.enabled || typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      try {
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private playTone(
    freq: number,
    durationSec: number,
    type: OscillatorType,
    volume: number,
    delaySec = 0,
    endFreq?: number,
  ): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + durationSec);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
  }

  /** Crisp glassy tick when arming execution or snapping price */
  public playGlassyTick(): void {
    this.playTone(1320, 0.075, 'sine', 0.06, 0, 1760);
    this.playTone(2640, 0.055, 'triangle', 0.025, 0.01);
  }

  /** Distinct armed activation chime */
  public playArmed(): void {
    this.playTone(784, 0.09, 'sine', 0.06, 0);
    this.playTone(1174.66, 0.13, 'triangle', 0.055, 0.055);
  }

  /** Subtle disarm tone */
  public playDisarm(): void {
    this.playTone(659.25, 0.08, 'sine', 0.045, 0, 440);
  }

  /** Order submitted soft upward sweep */
  public playSubmit(): void {
    this.playTone(587.33, 0.08, 'sine', 0.045, 0, 880);
  }

  /** Satisfying warm triad chord on order fill */
  public playFill(): void {
    this.playTone(523.25, 0.22, 'sine', 0.065, 0);
    this.playTone(659.25, 0.24, 'sine', 0.055, 0.045);
    this.playTone(783.99, 0.3, 'triangle', 0.055, 0.09);
    this.playTone(1046.5, 0.32, 'sine', 0.04, 0.13);
  }

  /** Sharp double-beep on reject or guard block */
  public playReject(): void {
    this.playTone(340, 0.11, 'sawtooth', 0.045, 0, 290);
    this.playTone(260, 0.14, 'sawtooth', 0.05, 0.13, 210);
  }

  /** Crisp crisp cancel blip */
  public playCancel(): void {
    this.playTone(493.88, 0.07, 'triangle', 0.045, 0, 392);
  }
}

export const soundEngine = new SoundEngine();
