import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./provider.js";

export type BedrockSender = (cmd: ConverseCommand) => Promise<ConverseCommandOutput>;

/**
 * AWS Bedrock inference via the model-agnostic Converse API.
 * Authenticates automatically via the AWS SDK default credential chain
 * (App Runner / ECS IAM role in AWS, or AWS_PROFILE / env creds locally).
 */
export class BedrockProvider implements InferenceProvider {
  readonly name = "bedrock";
  private readonly send: BedrockSender;

  constructor(
    region: string,
    private defaultModel: string,
    sender?: BedrockSender,
  ) {
    if (sender) {
      this.send = sender;
    } else {
      const client = new BedrockRuntimeClient({ region });
      this.send = (cmd) => client.send(cmd);
    }
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const modelId = req.model ?? this.defaultModel;
    const input: ConverseCommandInput = {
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

    const res = await this.send(new ConverseCommand(input));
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
}
