import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type ConverseStreamCommandInput,
  type ConverseStreamCommandOutput,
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

/**
 * AWS Bedrock inference via the model-agnostic Converse / ConverseStream API.
 * Authenticates automatically via the AWS SDK default credential chain
 * (ECS IAM task role in AWS, or AWS_PROFILE / env creds locally).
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
      system: req.system ? [{ text: req.system }] : undefined,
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
    return {
      text,
      model: modelId,
      usage: {
        inputTokens: res.usage?.inputTokens ?? 0,
        outputTokens: res.usage?.outputTokens ?? 0,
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
        }
      }
    }

    return {
      text,
      model: modelId,
      usage: { inputTokens, outputTokens },
    };
  }
}
