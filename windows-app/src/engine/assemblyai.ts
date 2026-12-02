// Real-time streaming transcription via AssemblyAI v3, ported from
// AssemblyAIStreamingTranscriptionProvider.swift. A short-lived token is fetched
// from the Cloudflare Worker (/transcribe-token), then a websocket is opened and
// raw PCM16 16kHz mono audio is streamed as binary frames. Finalized transcripts
// arrive as formatted "Turn" events.

const SAMPLE_RATE = 16000;

// Base contextual keyterms, matching the macOS provider. Improves recognition of
// domain words the user is likely to say.
const BASE_KEYTERMS = [
  "makesomething",
  "Learning Buddy",
  "Codex",
  "Claude",
  "Anthropic",
  "OpenAI",
  "SwiftUI",
  "Xcode",
  "Vercel",
  "Next.js",
  "localhost",
];

// Grace/timeout constants ported from the Swift provider.
const EXPLICIT_FINAL_GRACE_PERIOD_MS = 1400;
const FINAL_FALLBACK_DELAY_MS = 2800;

export interface AssemblyAISessionCallbacks {
  onTranscriptUpdate: (partialText: string) => void;
  onFinalTranscriptReady: (finalText: string) => void;
  onError: (error: Error) => void;
}

export class AssemblyAITranscriptionSession {
  private socket: WebSocket | null = null;
  private callbacks: AssemblyAISessionCallbacks;

  // Finalized turns indexed by turn order, plus the in-progress turn text.
  private storedTurnsByOrder = new Map<number, string>();
  private activeTurnText = "";

  private finalRequested = false;
  private finalDelivered = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(callbacks: AssemblyAISessionCallbacks) {
    this.callbacks = callbacks;
  }

  /// Fetches a temp token from the worker and opens the AssemblyAI websocket.
  async start(workerBaseUrl: string, contextualKeyterms: string[] = []): Promise<void> {
    const token = await this.fetchTemporaryToken(workerBaseUrl);

    const keyterms = this.buildKeytermsJson(contextualKeyterms);
    const params = new URLSearchParams({
      sample_rate: String(SAMPLE_RATE),
      encoding: "pcm_s16le",
      format_turns: "true",
      speech_model: "u3-rt-pro",
      token,
      keyterms_prompt: keyterms,
    });
    const wsUrl = `wss://streaming.assemblyai.com/v3/ws?${params.toString()}`;

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      socket.binaryType = "arraybuffer";
      this.socket = socket;

      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("AssemblyAI websocket failed to open"));
      socket.onmessage = (event) => this.handleMessage(event);
      socket.onclose = () => {
        // If the socket closes before we delivered a final, fall back to whatever
        // we have so the pipeline doesn't hang.
        this.deliverFinalIfPending();
      };
    });
  }

  /// Sends a chunk of PCM16 mono 16kHz audio as a binary websocket frame.
  sendAudioChunk(pcm16: ArrayBuffer): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(pcm16);
    }
  }

  /// Asks AssemblyAI to finalize the current turn (key-up). Starts grace/fallback
  /// timers so we still deliver a transcript if the formatted turn never arrives.
  requestFinalTranscript(): void {
    this.finalRequested = true;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: "ForceEndpoint" }));
    }

    this.graceTimer = setTimeout(() => {
      this.deliverFinalIfPending();
    }, EXPLICIT_FINAL_GRACE_PERIOD_MS);

    this.fallbackTimer = setTimeout(() => {
      this.deliverFinalIfPending();
    }, FINAL_FALLBACK_DELAY_MS);
  }

  /// Closes the websocket and tears down timers.
  stop(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(JSON.stringify({ type: "Terminate" }));
      } catch {
        /* ignore */
      }
      this.socket.close();
    }
    this.socket = null;
  }

  private async fetchTemporaryToken(workerBaseUrl: string): Promise<string> {
    const url = `${workerBaseUrl.replace(/\/$/, "")}/transcribe-token`;
    const response = await fetch(url, { method: "POST" });
    if (!response.ok) {
      throw new Error(`Failed to fetch AssemblyAI token (${response.status})`);
    }
    const data = await response.json();
    const token = data?.token;
    if (typeof token !== "string") {
      throw new Error("AssemblyAI token response missing 'token'");
    }
    return token;
  }

  private buildKeytermsJson(contextualKeyterms: string[]): string {
    const merged = [...BASE_KEYTERMS, ...contextualKeyterms]
      .map((term) => term.trim())
      .filter((term) => term.length > 0);
    // Deduplicate case-insensitively while preserving first-seen casing.
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const term of merged) {
      const key = term.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(term);
      }
    }
    return JSON.stringify(deduped);
  }

  private handleMessage(event: MessageEvent): void {
    if (typeof event.data !== "string") return;

    let message: any;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    const type = String(message?.type ?? "").toLowerCase();

    if (type === "turn") {
      this.handleTurn(message);
    } else if (type === "error") {
      const errorText = message?.error ?? message?.message ?? "AssemblyAI error";
      this.callbacks.onError(new Error(String(errorText)));
    }
    // "begin" / "termination" require no action here.
  }

  private handleTurn(message: any): void {
    const transcript: string = typeof message?.transcript === "string" ? message.transcript : "";
    const turnOrder: number = typeof message?.turn_order === "number" ? message.turn_order : 0;
    const isFormatted: boolean = message?.turn_is_formatted === true;
    const isEndOfTurn: boolean = message?.end_of_turn === true;

    if (isFormatted) {
      // A finalized, formatted turn — store it and clear the active buffer.
      this.storedTurnsByOrder.set(turnOrder, transcript);
      this.activeTurnText = "";
    } else {
      // In-progress text for the current turn.
      this.activeTurnText = transcript;
    }

    this.callbacks.onTranscriptUpdate(this.composeFullTranscript());

    // Once a formatted turn arrives after the user released the key, finalize.
    if (this.finalRequested && (isFormatted || isEndOfTurn)) {
      this.deliverFinalIfPending();
    }
  }

  private composeFullTranscript(): string {
    const orderedTurns = [...this.storedTurnsByOrder.entries()]
      .sort((a, b) => a[0] - b[0])
      .map((entry) => entry[1]);
    const pieces = [...orderedTurns];
    if (this.activeTurnText.trim().length > 0) {
      pieces.push(this.activeTurnText);
    }
    return pieces.join(" ").replace(/\s+/g, " ").trim();
  }

  private deliverFinalIfPending(): void {
    if (this.finalDelivered) return;
    this.finalDelivered = true;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.callbacks.onFinalTranscriptReady(this.composeFullTranscript());
  }
}
