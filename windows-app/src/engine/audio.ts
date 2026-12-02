// Microphone capture and PCM16 conversion, the Web Audio equivalent of
// BuddyDictationManager + BuddyAudioConversionSupport. Captures mono audio at
// 16kHz, converts float samples to little-endian PCM16, and reports a smoothed
// audio power level for the waveform.

const TARGET_SAMPLE_RATE = 16000;
const PROCESSOR_BUFFER_SIZE = 1024; // frames per callback, matches the macOS tap

export interface MicCaptureCallbacks {
  /// Called with each PCM16 chunk (little-endian) ready to stream to AssemblyAI.
  onPcmChunk: (pcm16: ArrayBuffer) => void;
  /// Called frequently with a smoothed 0..1 audio power level for the waveform.
  onAudioLevel: (level: number) => void;
}

export class MicrophoneCapture {
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  // A zero-gain sink keeps the ScriptProcessor firing without routing the
  // microphone back out to the speakers (which would cause an echo).
  private silentSink: GainNode | null = null;
  private callbacks: MicCaptureCallbacks;

  // Smoothing state for the audio power level (ported from the Swift RMS logic:
  // boosted then decayed so the waveform feels responsive but not jittery).
  private smoothedLevel = 0;

  constructor(callbacks: MicCaptureCallbacks) {
    this.callbacks = callbacks;
  }

  /// Opens the microphone and begins emitting PCM chunks + audio levels.
  async start(): Promise<void> {
    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    // Request a 16kHz context so we can stream PCM16 directly without resampling.
    this.audioContext = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
    // Some platforms ignore the requested rate; resample manually if so.
    const actualSampleRate = this.audioContext.sampleRate;

    this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);
    this.processorNode = this.audioContext.createScriptProcessor(PROCESSOR_BUFFER_SIZE, 1, 1);

    this.processorNode.onaudioprocess = (event) => {
      const inputSamples = event.inputBuffer.getChannelData(0);
      this.reportAudioLevel(inputSamples);

      const resampled =
        actualSampleRate === TARGET_SAMPLE_RATE
          ? inputSamples
          : downsampleFloat32(inputSamples, actualSampleRate, TARGET_SAMPLE_RATE);

      const pcm16 = floatTo16BitPCM(resampled);
      this.callbacks.onPcmChunk(pcm16);
    };

    // ScriptProcessor only fires while connected to a destination, so route it
    // through a muted gain node instead of straight to the speakers.
    this.silentSink = this.audioContext.createGain();
    this.silentSink.gain.value = 0;
    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.silentSink);
    this.silentSink.connect(this.audioContext.destination);
  }

  /// Stops capture and releases the microphone.
  async stop(): Promise<void> {
    if (this.processorNode) {
      this.processorNode.disconnect();
      this.processorNode.onaudioprocess = null;
      this.processorNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.silentSink) {
      this.silentSink.disconnect();
      this.silentSink = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    if (this.audioContext) {
      await this.audioContext.close();
      this.audioContext = null;
    }
    this.smoothedLevel = 0;
    this.callbacks.onAudioLevel(0);
  }

  // RMS power level with boost + decay smoothing, ported from the Swift
  // audio-power calculation (rms * 10.2 clamped, then max(current, prev*0.72)).
  private reportAudioLevel(samples: Float32Array): void {
    let sumOfSquares = 0;
    for (let i = 0; i < samples.length; i++) {
      sumOfSquares += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sumOfSquares / samples.length);
    const boosted = Math.min(Math.max(rms * 10.2, 0), 1);
    this.smoothedLevel = Math.max(boosted, this.smoothedLevel * 0.72);
    this.callbacks.onAudioLevel(this.smoothedLevel);
  }
}

/// Converts Float32 [-1,1] samples to little-endian signed 16-bit PCM.
function floatTo16BitPCM(input: Float32Array): ArrayBuffer {
  const output = new ArrayBuffer(input.length * 2);
  const view = new DataView(output);
  let offset = 0;
  for (let i = 0; i < input.length; i++, offset += 2) {
    const clamped = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return output;
}

/// Simple linear-interpolation downsampler for platforms that won't honor a
/// 16kHz AudioContext and hand us 44.1/48kHz buffers instead.
function downsampleFloat32(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (toRate >= fromRate) return input;
  const ratio = fromRate / toRate;
  const newLength = Math.round(input.length / ratio);
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const position = i * ratio;
    const indexBefore = Math.floor(position);
    const indexAfter = Math.min(indexBefore + 1, input.length - 1);
    const fraction = position - indexBefore;
    result[i] = input[indexBefore] * (1 - fraction) + input[indexAfter] * fraction;
  }
  return result;
}
