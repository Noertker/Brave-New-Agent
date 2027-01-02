import { DynamoDBClient, ScanCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import {
  HashedApiKeyEntrySchema,
  SessionTemplate,
  resolveInheritedTemplate,
  type HashedApiKeyEntry,
} from "@bna/shared";
import type { DynamoClientLike } from "../billing/dynamo-store.js";

export interface ControlPlaneSnapshot {
  customTemplates: Record<string, SessionTemplate>;
  hashedApiKeys: HashedApiKeyEntry[];
  loadedAt: number;
}

export interface ControlPlaneStore {
  readonly backendName: string;
  loadSnapshot(): Promise<ControlPlaneSnapshot>;
}

export interface DynamoControlPlaneOptions {
  tableName: string;
  region?: string;
  client?: DynamoClientLike;
}

/**
 * Serverless AWS DynamoDB Control Plane Store (BNA_CONTROL_PLANE_DYNAMO_TABLE):
 * - Loads customer-managed private templates (itemType="template") and SHA-256 hashed
 *   API keys (itemType="api_key") with zero plaintext keys stored in the database.
 * - Supports live hot-reload (30s TTL + POST /v1/admin/reload-config) so customers can
 *   update persona, rules, triggers, model tiers, and spend caps with zero AWS redeploy.
 * - Always applies monotonic tighten-only inheritance via resolveInheritedTemplate().
 */
export class DynamoControlPlaneStore implements ControlPlaneStore {
  readonly backendName = "dynamodb";
  private readonly tableName: string;
  private readonly client: DynamoClientLike;

  constructor(opts: DynamoControlPlaneOptions) {
    this.tableName = opts.tableName;
    this.client = opts.client ?? new DynamoDBClient({ region: opts.region || "us-east-1" });
  }

  async loadSnapshot(): Promise<ControlPlaneSnapshot> {
    const customTemplates: Record<string, SessionTemplate> = {};
    const hashedApiKeys: HashedApiKeyEntry[] = [];
    let exclusiveStartKey: Record<string, AttributeValue> | undefined;

    do {
      const resp = (await this.client.send(
        new ScanCommand({
          TableName: this.tableName,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      )) as {
        Items?: Array<Record<string, AttributeValue>>;
        LastEvaluatedKey?: Record<string, AttributeValue>;
      };

      for (const item of resp.Items ?? []) {
        const itemType = item.itemType?.S;
        if (itemType === "template" && item.templateJson?.S) {
          try {
            const raw = JSON.parse(item.templateJson.S) as Record<string, unknown>;
            const normalized =
              typeof raw === "object" &&
              raw !== null &&
              typeof raw.extendsTemplateId === "string" &&
              !raw.redTeamSystem
                ? { ...raw, redTeamSystem: "(inherits base auditor)" }
                : raw;
            const parsed = SessionTemplate.parse(normalized);
            const resolved = resolveInheritedTemplate(
              parsed.redTeamSystem === "(inherits base auditor)"
                ? { ...parsed, redTeamSystem: "" }
                : parsed,
            );
            customTemplates[resolved.id] = resolved;
          } catch (err) {
            console.error(
              `[control-plane] skipping invalid template (${err instanceof Error ? err.message : String(err)})`,
            );
          }
        } else if (itemType === "api_key" && item.entryJson?.S) {
          try {
            const parsed = HashedApiKeyEntrySchema.parse(JSON.parse(item.entryJson.S));
            hashedApiKeys.push(parsed);
          } catch (err) {
            console.error(
              `[control-plane] skipping invalid api_key (${err instanceof Error ? err.message : String(err)})`,
            );
          }
        }
      }

      exclusiveStartKey = resp.LastEvaluatedKey;
    } while (exclusiveStartKey);

    return {
      customTemplates,
      hashedApiKeys,
      loadedAt: Date.now(),
    };
  }
}
