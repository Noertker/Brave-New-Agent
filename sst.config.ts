/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      name: "brave-new-agent",
      removal: input?.stage === "prod" ? "retain" : "remove",
      home: "aws",
      providers: {
        aws: {
          region: "us-east-1",
        },
      },
    };
  },
  async run() {
    const identity = await aws.getCallerIdentity({});
    const accountId = identity.accountId;
    const imageTag = process.env.BNA_IMAGE_TAG ?? "v12";
    const modelTier = process.env.BNA_MODEL_TIER ?? "testing";

    // Managed secrets (set via `pnpm exec sst secret set <Name> <Value> --stage prod`)
    const bnaApiKeys = new sst.Secret("BnaApiKeys");
    const bnaAdminKey = new sst.Secret("BnaAdminKey");
    const stripeSecretKey = new sst.Secret("StripeSecretKey", "");
    const bnaCustomTemplates = new sst.Secret("BnaCustomTemplates", "[]");

    // Durable On-Demand DynamoDB usage ledger ($0 idle; survives Fargate deploys & restarts)
    const usageLedger = new sst.aws.Dynamo("BnaUsageLedger", {
      fields: {
        pk: "string",
        sk: "string",
      },
      primaryIndex: { hashKey: "pk", rangeKey: "sk" },
      ttl: "expiresAt",
    });

    // Public-subnet VPC (NAT disabled by default = $0 NAT Gateway cost)
    const vpc = new sst.aws.Vpc("BnaVpc");
    const cluster = new sst.aws.Cluster("BnaCluster", { vpc });

    const service = new sst.aws.Service("BnaApi", {
      cluster,
      image: `${accountId}.dkr.ecr.us-east-1.amazonaws.com/brave-new-agent:${imageTag}`,
      cpu: "0.25 vCPU",
      memory: "0.5 GB",
      architecture: "x86_64",
      // Pinned to 1 task while AnonymousChatStateStore & ClientRateLimiter live in-process (until Redis lands)
      scaling: { min: 1, max: 1 },
      environment: {
        NODE_ENV: "production",
        INFERENCE_PROVIDER: "bedrock",
        BNA_MODEL_TIER: modelTier,
        AWS_REGION: "us-east-1",
        MAX_CONCURRENCY: "16",
        BNA_USAGE_DYNAMO_TABLE: usageLedger.name,
        STRIPE_METER_EVENT_NAME: "bna_audited_turn",
        STRIPE_METER_VALUE_MODE: "turns",
        BNA_API_KEYS: bnaApiKeys.value,
        BNA_ADMIN_KEY: bnaAdminKey.value,
        STRIPE_SECRET_KEY: stripeSecretKey.value,
        BNA_CUSTOM_TEMPLATES: bnaCustomTemplates.value,
      },
      permissions: [
        {
          actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
          resources: [
            `arn:aws:bedrock:*:${accountId}:inference-profile/us.anthropic.*`,
            `arn:aws:bedrock:*:${accountId}:inference-profile/us.amazon.*`,
            "arn:aws:bedrock:*::foundation-model/anthropic.*",
            "arn:aws:bedrock:*::foundation-model/amazon.nova-*",
            "arn:aws:bedrock:*::foundation-model/amazon.titan-embed-text-v2:0",
          ],
        },
        {
          // Required by AWS Bedrock IAM roles to verify Anthropic serverless model subscriptions
          actions: ["aws-marketplace:ViewSubscriptions", "aws-marketplace:Subscribe"],
          resources: ["*"],
        },
        {
          actions: ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:Scan"],
          resources: [usageLedger.arn],
        },
      ],
      loadBalancer: {
        rules: [{ listen: "80/http", forward: "8080/http" }],
        health: {
          "8080/http": {
            path: "/health",
            interval: "15 seconds",
          },
        },
      },
    });

    // CloudFront HTTPS edge in front of the Fargate ALB (gives automatic HTTPS without a custom domain)
    const router = new sst.aws.Router("BnaRouter", {
      routes: {
        "/*": service.url,
      },
      transform: {
        cdn: {
          transform: {
            distribution(args) {
              args.origins = $resolve(args.origins).apply((origins) =>
                origins.map((o) =>
                  o.customOriginConfig
                    ? {
                        ...o,
                        customOriginConfig: {
                          ...o.customOriginConfig,
                          originProtocolPolicy: "http-only",
                          originReadTimeout: 60,
                        },
                      }
                    : o,
                ),
              );
            },
          },
        },
      },
    });

    return {
      url: router.url,
      healthUrl: $interpolate`${router.url}/health`,
      dashboardUrl: $interpolate`${router.url}/dashboard`,
      albUrl: service.url,
    };
  },
});
