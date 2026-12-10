// =========================================================
// IRON BOWL SOUND ENGINE (Buttons, Pre-Game, In-Game & SFX)
// =========================================================
export class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.lobbyTimer = null;
    this.gameTimer = null;
    this.mode = "none"; // "none" | "lobby" | "game"
  }

  unlock() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  setMuted(mute) {
    this.muted = Boolean(mute);
    if (this.muted) {
      this._clearTimers();
    } else if (this.mode === "lobby") {
      this.startLobbyAmbience();
    } else if (this.mode === "game") {
      this.startGameAmbience();
    }
  }

  _clearTimers() {
    if (this.lobbyTimer) {
      clearInterval(this.lobbyTimer);
      this.lobbyTimer = null;
    }
    if (this.gameTimer) {
      clearInterval(this.gameTimer);
      this.gameTimer = null;
    }
  }

  _tone(freq, endFreq, duration, type = "sine", gainVal = 0.14, delay = 0) {
    if (this.muted) return;
    this.unlock();
    if (!this.ctx) return;

    const now = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== null && endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainVal, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  _noiseBurst(duration = 0.18, filterFreq = 900, gainVal = 0.16) {
    if (this.muted) return;
    this.unlock();
    if (!this.ctx) return;

    const sampleRate = this.ctx.sampleRate;
    const length = Math.max(1, Math.floor(sampleRate * duration));
    const buffer = this.ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / length);
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(filterFreq, this.ctx.currentTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(gainVal, this.ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, this.ctx.currentTime + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.ctx.destination);

    src.start();
  }

  // 1) صوت الأزرار
  playButton() {
    this._tone(520, 760, 0.08, "triangle", 0.14, 0);
  }

  // 2) صوت ما قبل اللعب (اللوبي)
  startLobbyAmbience() {
    this.mode = "lobby";
    this._clearTimers();
    if (this.muted) return;

    const notes = [220, 277.18, 329.63, 440];
    let idx = 0;

    const step = () => {
      if (this.muted || this.mode !== "lobby") return;
      const n = notes[idx % notes.length];
      this._tone(n, n * 1.01, 0.42, "sine", 0.055, 0);
      idx += 1;
    };

    step();
    this.lobbyTimer = setInterval(step, 520);
  }

  // 3) صوت داخل الجيم
  startGameAmbience() {
    this.mode = "game";
    this._clearTimers();
    if (this.muted) return;

    const pulseNotes = [110, 110, 146.83, 130.81];
    let stepIdx = 0;

    const beat = () => {
      if (this.muted || this.mode !== "game") return;
      const f = pulseNotes[stepIdx % pulseNotes.length];
      this._tone(f, f * 0.85, 0.22, "sawtooth", 0.04, 0);
      this._tone(f * 2, f * 2, 0.14, "triangle", 0.03, 0.16);
      stepIdx += 1;
    };

    beat();
    this.gameTimer = setInterval(beat, 340);
  }

  stopAmbience() {
    this.mode = "none";
    this._clearTimers();
  }

  // 4) الأصوات الأخرى داخل الحلبة
  playDash() {
    this._tone(190, 480, 0.16, "sawtooth", 0.16, 0);
    this._noiseBurst(0.14, 1400, 0.12);
  }

  playRebound() {
    this._tone(260, 680, 0.24, "sine", 0.18, 0);
    this._tone(520, 920, 0.2, "triangle", 0.1, 0.04);
  }

  playCollision() {
    this._tone(150, 62, 0.14, "square", 0.15, 0);
    this._noiseBurst(0.1, 750, 0.14);
  }

  playPickup() {
    this._tone(587.33, 880, 0.12, "triangle", 0.15, 0);
    this._tone(880, 1174.66, 0.16, "sine", 0.14, 0.08);
  }

  playFreeze() {
    this._tone(1200, 420, 0.35, "sine", 0.16, 0);
    this._tone(920, 320, 0.35, "triangle", 0.11, 0.06);
  }

  playShock() {
    this._noiseBurst(0.24, 2400, 0.2);
    this._tone(740, 190, 0.22, "sawtooth", 0.15, 0);
  }

  playHammer() {
    this._tone(210, 48, 0.28, "sawtooth", 0.24, 0);
    this._noiseBurst(0.26, 520, 0.24);
  }

  playOutOfRing() {
    this._tone(340, 110, 0.42, "sawtooth", 0.18, 0);
  }
}