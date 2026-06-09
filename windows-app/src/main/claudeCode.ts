// Claude Code chat provider — runs the vision Q&A through the Claude Agent SDK
// (@anthropic-ai/claude-agent-sdk) instead of the Anthropic Messages API. This
// uses the user's existing Claude Code login/subscription (the SDK spawns the
// bundled Claude Code CLI, which reads the same stored credentials), so no
// ANTHROPIC_API_KEY and no Worker /chat route are needed for chat.
//
// Runs in the main (Node) process because the SDK spawns a subprocess. We feed
// it the same labeled screenshots + system prompt + transcript the API path uses
// so behavior matches, and stream the assistant text back.

import { CompanionScreenCapture } from "../shared/types";
import { ConversationTurn } from "../engine/claude";
import { companionVoiceResponseSystemPrompt } from "../engine/prompts";

// The Agent SDK is shipped as an ESM module. Loading it from this CommonJS file
// requires a real dynamic import() that TypeScript won't downlevel to require(),
// so we go through a Function to preserve native import() semantics. Typed as
// `any` so the build doesn't hard-depend on the package's types being present.
async function loadAgentSdk(): Promise<any> {
  const nativeDynamicImport = new Function("specifier", "return import(specifier)");
  return nativeDynamicImport("@anthropic-ai/claude-agent-sdk");
}

let activeQuery: { interrupt: () => Promise<void> } | null = null;

export interface ClaudeCodeChatParams {
  screenCaptures: CompanionScreenCapture[];
  conversationHistory: ConversationTurn[];
  userPrompt: string;
  model: string;
  onTextChunk: (accumulatedText: string) => void;
}

/// Runs a single-turn vision query through Claude Code and returns the full
/// assistant text. Pure reasoning — all tools disabled, one turn.
export async function runClaudeCodeChat(params: ClaudeCodeChatParams): Promise<string> {
  const { screenCaptures, conversationHistory, userPrompt, model, onTextChunk } = params;

  const sdk = await loadAgentSdk();
  const query = sdk.query as (args: { prompt: unknown; options: unknown }) => AsyncGenerator<any> & {
    interrupt: () => Promise<void>;
  };

  // The SDK can't replay assistant turns the way the Messages API does, so we
  // fold prior turns into a short text preamble to preserve conversational
  // memory. The current transcript follows.
  const promptText = buildPromptWithHistory(conversationHistory, userPrompt);

  // Build the user message content: each screenshot as an image block followed
  // by its label (with pixel dimensions), then the prompt text — same ordering
  // as the API path so the [POINT] coordinate space lines up.
  const content: unknown[] = [];
  for (const capture of screenCaptures) {
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: capture.imageBase64.startsWith("iVBORw0KGgo")
          ? "image/png"
          : "image/jpeg",
        data: capture.imageBase64,
      },
    });
    content.push({
      type: "text",
      text: `${capture.label} (image dimensions: ${capture.screenshotWidthInPixels}x${capture.screenshotHeightInPixels} pixels)`,
    });
  }
  content.push({ type: "text", text: promptText });

  async function* singleUserMessage(): AsyncGenerator<unknown> {
    yield {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    };
  }

  const responseStream = query({
    prompt: singleUserMessage(),
    options: {
      model,
      // Full replacement of the default Claude Code system prompt with ours.
      systemPrompt: companionVoiceResponseSystemPrompt,
      maxTurns: 1,
      disallowedTools: ["*"],
      // Headless: never surface an interactive permission prompt (it would hang).
      // Tools are disallowed anyway, so nothing actually runs.
      permissionMode: "bypassPermissions",
      includePartialMessages: true,
      // Make the SDK's subprocess spawn correctly from Electron's main process
      // (process.execPath is the electron binary; this lets it run as Node).
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  });

  activeQuery = responseStream;

  let accumulatedText = "";
  try {
    for await (const message of responseStream) {
      if (
        message?.type === "stream_event" &&
        message.event?.type === "content_block_delta" &&
        message.event.delta?.type === "text_delta" &&
        typeof message.event.delta.text === "string"
      ) {
        accumulatedText += message.event.delta.text;
        onTextChunk(accumulatedText);
      } else if (message?.type === "result") {
        // Fall back to the final result text if no deltas were streamed.
        if (accumulatedText.length === 0 && typeof message.result === "string") {
          accumulatedText = message.result;
          onTextChunk(accumulatedText);
        }
      }
    }
  } finally {
    activeQuery = null;
  }

  return accumulatedText;
}

/// Interrupts any in-progress Claude Code query (used when the user starts a new
/// push-to-talk before the previous response finished).
export async function cancelClaudeCodeChat(): Promise<void> {
  if (activeQuery) {
    try {
      await activeQuery.interrupt();
    } catch {
      /* already finished */
    }
    activeQuery = null;
  }
}

function buildPromptWithHistory(
  conversationHistory: ConversationTurn[],
  userPrompt: string
): string {
  if (conversationHistory.length === 0) return userPrompt;
  const historyText = conversationHistory
    .map((turn) => `me: ${turn.userTranscript}\nyou: ${turn.assistantResponse}`)
    .join("\n\n");
  return `here's our conversation so far:\n${historyText}\n\nnow i'm saying: ${userPrompt}`;
}
