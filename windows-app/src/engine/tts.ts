// Text-to-speech clients. Two backends share one interface so the engine can
// swap them via config:
//   • WindowsSpeechTTSClient — offline Windows SAPI voices (no Worker, no keys)
//   • ElevenLabsTTSClient    — ElevenLabs via the Cloudflare Worker /tts proxy

/// Common surface the engine uses regardless of backend.
export interface TTSClient {
  /// Begins speaking `text`. Resolves once playback has started.
  speakText(text: string, signal?: AbortSignal): Promise<void>;
  /// Whether audio is currently playing (polled by the transient-cursor logic).
  readonly isPlaying: boolean;
  /// Stops any in-progress playback immediately.
  stopPlayback(): void;
}

/// Offline TTS using the browser SpeechSynthesis API, which in Electron on
/// Windows is backed by the installed SAPI voices (e.g. David, Zira). No network,
/// no API key. speakText resolves when speech starts; completion is observed via
/// `isPlaying` (speechSynthesis.speaking), mirroring the ElevenLabs client.
export class WindowsSpeechTTSClient implements TTSClient {
  private preferredVoice: SpeechSynthesisVoice | null = null;
  /// Case-insensitive substring of the desired voice name (from config.ttsVoice).
  private configuredVoiceName: string;
  /// True from speak() until the utterance ends/errors. Covers the window where
  /// speechSynthesis.speaking is still false because audio hasn't started yet —
  /// without this, the engine's completion poll could see "not playing" before
  /// the speech ever begins and end the interaction prematurely.
  private utterancePending = false;

  constructor(configuredVoiceName: string = "") {
    this.configuredVoiceName = configuredVoiceName;
    this.pickVoice();
    // Voices can load asynchronously on first run.
    if (typeof speechSynthesis !== "undefined") {
      speechSynthesis.addEventListener("voiceschanged", () => this.pickVoice());
    }
  }

  async speakText(text: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    // Cancel anything still queued so we don't stack utterances.
    speechSynthesis.cancel();

    this.utterancePending = true;

    return new Promise<void>((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      if (this.preferredVoice) utterance.voice = this.preferredVoice;
      utterance.rate = 1.0;
      utterance.pitch = 1.0;

      let resolved = false;
      const resolveOnce = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };

      // Resolve as soon as playback begins; the caller polls isPlaying for the end.
      utterance.onstart = resolveOnce;
      utterance.onend = () => {
        this.utterancePending = false;
        resolveOnce();
      };
      utterance.onerror = () => {
        this.utterancePending = false;
        resolveOnce();
      };
      // Fallback in case onstart never fires (some short utterances).
      setTimeout(resolveOnce, 400);

      speechSynthesis.speak(utterance);
    });
  }

  get isPlaying(): boolean {
    return (
      this.utterancePending ||
      (typeof speechSynthesis !== "undefined" && speechSynthesis.speaking)
    );
  }

  stopPlayback(): void {
    this.utterancePending = false;
    if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
  }

  private pickVoice(): void {
    if (typeof speechSynthesis === "undefined") return;
    const voices = speechSynthesis.getVoices();
    // Selection order: the configured voice (substring match) → the system
    // default voice → an English voice → whatever is first. The configured
    // voice lets users pick e.g. a Dutch voice ("Frank") when installed.
    const configuredMatch = this.configuredVoiceName
      ? voices.find((voice) =>
          voice.name.toLowerCase().includes(this.configuredVoiceName.toLowerCase())
        )
      : undefined;
    this.preferredVoice =
      configuredMatch ??
      voices.find((voice) => voice.default) ??
      voices.find((voice) => /^en/i.test(voice.lang)) ??
      voices[0] ??
      null;
  }
}

// ElevenLabs text-to-speech playback, ported from ElevenLabsTTSClient.swift.
// Sends text to the Cloudflare Worker /tts proxy and plays back the returned
// MP3 audio through a single reused HTMLAudioElement.

export class ElevenLabsTTSClient implements TTSClient {
  private ttsUrl: string;
  private audioElement: HTMLAudioElement | null = null;
  private currentObjectUrl: string | null = null;

  constructor(workerBaseUrl: string) {
    this.ttsUrl = `${workerBaseUrl.replace(/\/$/, "")}/tts`;
  }

  /// Requests TTS for `text` and begins playback. Resolves once playback has
  /// started (the audio keeps playing after resolution, matching the macOS
  /// behavior where `speakText` returns right after `player.play()`).
  async speakText(text: string, signal?: AbortSignal): Promise<void> {
    const body = {
      text,
      model_id: "eleven_flash_v2_5",
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
      },
    };

    const response = await fetch(this.ttsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(`TTS API error (${response.status}): ${errorBody}`);
    }

    const audioBlob = await response.blob();
    if (signal?.aborted) return;

    this.releaseCurrentAudio();
    const objectUrl = URL.createObjectURL(audioBlob);
    this.currentObjectUrl = objectUrl;

    const audio = new Audio(objectUrl);
    this.audioElement = audio;
    // Release the object URL once playback finishes so blobs don't accumulate.
    audio.onended = () => {
      if (this.audioElement === audio) this.releaseCurrentAudio();
    };
    try {
      await audio.play();
    } catch (playError) {
      // A failed play() must not leave a stale element behind — isPlaying would
      // keep reporting state for audio that never started.
      if (this.audioElement === audio) this.releaseCurrentAudio();
      throw playError;
    }
  }

  /// Whether TTS audio is currently playing back. Mirrors the `isPlaying` flag
  /// the transient-cursor scheduler polls.
  get isPlaying(): boolean {
    const audio = this.audioElement;
    return !!audio && !audio.paused && !audio.ended;
  }

  /// Stops any in-progress playback immediately.
  stopPlayback(): void {
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.currentTime = 0;
    }
    this.releaseCurrentAudio();
  }

  private releaseCurrentAudio(): void {
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }
    this.audioElement = null;
  }
}
