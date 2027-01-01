import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type ConverseStreamCommandInput,
  type ConverseStreamCommandOutput,
  type SystemContentBlock,
} from "@aws-sdk/client-bedrock-runtime";
import type {
  CompletionRequest,
  CompletionResult,
  InferenceProvider,
  StreamProgress,
} from "./provider.js";

export type BedrockSender = (cmd: ConverseCommand) => Promise<ConverseCommandOutput>;
export type BedrockStreamSender = (
  cmd: ConverseStreamCommand,
) => Promise<ConverseStreamCommandOutput>;

/** Minimum character length (~4 chars/tok) for Bedrock Converse prompt caching thresholds. */
export function minCacheCharsForModel(modelId: string): number {
  if (/haiku/i.test(modelId)) return 4096 * 4; // Haiku 4.5 requires >= 4,096 tokens
  if (/sonnet|opus/i.test(modelId)) return 1024 * 4; // Sonnet 4.6 / Opus require >= 1,024 tokens
  return Number.POSITIVE_INFINITY;
}

export function buildSystemBlocks(system: string | undefined, modelId: string): SystemContentBlock[] | undefined {
  if (!system) return undefined;
  const blocks: SystemContentBlock[] = [{ text: system }];
  if (system.length >= minCacheCharsForModel(modelId)) {
    blocks.push({ cachePoint: { type: "default" } });
  }
  return blocks;
}

/**
 * AWS Bedrock inference via the model-agnostic Converse / ConverseStream API.
 * Auto-enables Bedrock prompt caching (cachePoint) whenever static system prompts
 * meet model minimum prefix thresholds, and meters cache read/write tokens.
 */
export class BedrockProvider implements InferenceProvider {
  readonly name = "bedrock";
  private readonly send: BedrockSender;
  private readonly sendStream?: BedrockStreamSender;

  constructor(
    region: string,
    private defaultModel: string,
    sender?: BedrockSender,
    streamSender?: BedrockStreamSender,
  ) {
    if (sender) {
      this.send = sender;
      this.sendStream = streamSender;
    } else {
      const client = new BedrockRuntimeClient({ region });
      this.send = (cmd) => client.send(cmd);
      this.sendStream = (cmd) => client.send(cmd);
    }
  }

  private buildInput(req: CompletionRequest): ConverseCommandInput {
    const modelId = req.model ?? this.defaultModel;
    return {
      modelId,
      system: buildSystemBlocks(req.system, modelId),
      messages: req.messages.map((m) => ({
        role: m.role,
        content: [{ text: m.content }],
      })),
      inferenceConfig: {
        maxTokens: req.maxTokens ?? 1024,
      },
    };
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const modelId = req.model ?? this.defaultModel;
    const res = await this.send(new ConverseCommand(this.buildInput(req)));
    const blocks = res.output?.message?.content ?? [];
    const text = blocks
      .map((b) => ("text" in b && typeof b.text === "string" ? b.text : ""))
      .join("");
    const cacheRead = res.usage?.cacheReadInputTokens ?? 0;
    const cacheWrite = res.usage?.cacheWriteInputTokens ?? 0;
    return {
      text,
      model: modelId,
      usage: {
        inputTokens: res.usage?.inputTokens ?? 0,
        outputTokens: res.usage?.outputTokens ?? 0,
        ...(cacheRead > 0 ? { cacheReadInputTokens: cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
      },
    };
  }

  async completeStream(
    req: CompletionRequest,
    onProgress?: (progress: StreamProgress) => void,
  ): Promise<CompletionResult> {
    if (!this.sendStream) {
      return this.complete(req);
    }
    const modelId = req.model ?? this.defaultModel;
    const input: ConverseStreamCommandInput = this.buildInput(req);
    const res = await this.sendStream(new ConverseStreamCommand(input));

    let text = "";
    let chunkCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheWriteInputTokens = 0;

    if (res.stream) {
      for await (const event of res.stream) {
        if (event.contentBlockDelta?.delta && "text" in event.contentBlockDelta.delta) {
          const piece = event.contentBlockDelta.delta.text ?? "";
          if (piece) {
            text += piece;
            chunkCount++;
            onProgress?.({ chunkCount, charCount: text.length });
          }
        }
        if (event.metadata?.usage) {
          inputTokens = event.metadata.usage.inputTokens ?? inputTokens;
          outputTokens = event.metadata.usage.outputTokens ?? outputTokens;
          cacheReadInputTokens = event.metadata.usage.cacheReadInputTokens ?? cacheReadInputTokens;
          cacheWriteInputTokens = event.metadata.usage.cacheWriteInputTokens ?? cacheWriteInputTokens;
        }
      }
    }

    return {
      text,
      model: modelId,
      usage: {
        inputTokens,
        outputTokens,
        ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
        ...(cacheWriteInputTokens > 0 ? { cacheWriteInputTokens } : {}),
      },
    };
  }
}
