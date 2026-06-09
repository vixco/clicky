import { CompanionScreenCapture } from "../shared/types";

// Streaming Claude vision client, ported from ClaudeAPI.swift. Talks to the
// Cloudflare Worker /chat proxy (never to api.anthropic.com directly) and parses
// the Server-Sent Events stream for incremental text_delta chunks.

export interface ConversationTurn {
  userTranscript: string;
  assistantResponse: string;
}

/// Detects PNG vs JPEG from the leading bytes, matching ClaudeAPI.detectImageMediaType.
function detectImageMediaType(imageBase64: string): string {
  // PNG base64 always begins with "iVBORw0KGgo" (the 8-byte PNG signature).
  if (imageBase64.startsWith("iVBORw0KGgo")) {
    return "image/png";
  }
  return "image/jpeg";
}

export class ClaudeClient {
  private chatUrl: string;
  public model: string;

  constructor(workerBaseUrl: string, model: string) {
    this.chatUrl = `${workerBaseUrl.replace(/\/$/, "")}/chat`;
    this.model = model;
  }

  /// Sends labeled screenshots + the transcript to Claude and streams the reply.
  /// `onTextChunk` receives the full accumulated text each time more arrives, so
  /// the caller can render progressively. Returns the complete response text.
  ///
  /// Mirrors ClaudeAPI.analyzeImageStreaming: max_tokens 1024, stream true,
  /// content blocks built as [image, label-text] per screenshot then the prompt.
  async analyzeImageStreaming(params: {
    screenCaptures: CompanionScreenCapture[];
    systemPrompt: string;
    conversationHistory: ConversationTurn[];
    userPrompt: string;
    onTextChunk: (accumulatedText: string) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    const { screenCaptures, systemPrompt, conversationHistory, userPrompt, onTextChunk, signal } =
      params;

    const messages: Array<{ role: string; content: unknown }> = [];

    // Prior turns become alternating user/assistant text-only messages, exactly
    // like the Swift `conversationHistory` mapping (userPlaceholder = transcript).
    for (const turn of conversationHistory) {
      messages.push({ role: "user", content: turn.userTranscript });
      messages.push({ role: "assistant", content: turn.assistantResponse });
    }

    // Current turn: each screenshot is an image block followed by a text block
    // carrying its label (which includes the pixel-dimension info), then the
    // transcript as a final text block.
    const contentBlocks: unknown[] = [];
    for (const capture of screenCaptures) {
      const labelWithDimensions = `${capture.label} (image dimensions: ${capture.screenshotWidthInPixels}x${capture.screenshotHeightInPixels} pixels)`;
      contentBlocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: detectImageMediaType(capture.imageBase64),
          data: capture.imageBase64,
        },
      });
      contentBlocks.push({ type: "text", text: labelWithDimensions });
    }
    contentBlocks.push({ type: "text", text: userPrompt });
    messages.push({ role: "user", content: contentBlocks });

    const body = {
      model: this.model,
      max_tokens: 1024,
      stream: true,
      system: systemPrompt,
      messages,
    };

    const response = await fetch(this.chatUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok || !response.body) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(`Claude API error (${response.status}): ${errorBody}`);
    }

    // Parse the SSE stream. Each event is "data: {json}\n\n". We only care about
    // content_block_delta events whose delta is a text_delta.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let accumulatedText = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Process complete lines; keep the trailing partial line in the buffer.
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIndex).trimEnd();
        buffer = buffer.slice(newlineIndex + 1);

        if (!line.startsWith("data: ")) continue;
        const jsonString = line.slice(6);
        if (jsonString === "[DONE]") continue;

        let event: any;
        try {
          event = JSON.parse(jsonString);
        } catch {
          continue;
        }

        if (
          event?.type === "content_block_delta" &&
          event?.delta?.type === "text_delta" &&
          typeof event.delta.text === "string"
        ) {
          accumulatedText += event.delta.text;
          onTextChunk(accumulatedText);
        }
      }
    }

    return accumulatedText;
  }
}
