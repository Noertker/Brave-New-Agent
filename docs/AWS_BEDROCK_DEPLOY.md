# Deploying Brave New Agent on AWS (SST v4 + ECS Fargate + CloudFront + Amazon Bedrock)

`Brave-New-Agent` is managed as Infrastructure-as-Code via **SST** ([sst.config.ts](../sst.config.ts)):
- **VPC (`sst.aws.Vpc`):** Public subnets only (**\$0/mo NAT Gateway cost**).
- **Compute (`sst.aws.Cluster` + `sst.aws.Service`):** AWS ECS Fargate (`0.25 vCPU` / `0.5 GB`) with least-privilege Bedrock IAM permissions.
- **HTTPS Edge (`sst.aws.Router`):** CloudFront HTTPS endpoint (`https://<id>.cloudfront.net`) in front of the Fargate ALB (free tier eligible, 60s Bedrock timeout).
- **Inference (`INFERENCE_PROVIDER=bedrock`):** Amazon Bedrock Converse API (`us.anthropic.claude-sonnet-4-6` + `us.anthropic.claude-haiku-4-5-20251001-v1:0`) authenticated via the Fargate Task IAM role—zero static Anthropic keys.

---

## 1. One-Time AWS Bedrock Anthropic Use-Case Form

In the AWS Console (`us-east-1` → **Amazon Bedrock → Model catalog**), click any **Anthropic Claude** model and submit the 30-second one-time use-case details form so IAM roles in your account can invoke Claude models.

To confirm active inference profiles:
```sh
aws bedrock list-inference-profiles --profile bna-prod --region us-east-1 \
  --query "inferenceProfileSummaries[?contains(inferenceProfileId, 'anthropic')].[inferenceProfileId,status]" \
  --output table
```

---

## 2. Build & Push `linux/amd64` Container Image to ECR

```sh
aws ecr get-login-password --profile bna-prod --region us-east-1 | \
  docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com

docker build --platform linux/amd64 \
  -f apps/server/Dockerfile \
  -t <ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com/brave-new-agent:v2 \
  -t <ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com/brave-new-agent:latest .

docker push <ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com/brave-new-agent:v2
docker push <ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com/brave-new-agent:latest
```

---

## 3. Set SST Secrets & Deploy

*(If you authenticated via `aws login --profile bna-prod`, export temporary session credentials before invoking SST: `eval "$(aws configure export-credentials --profile bna-prod --format env)"`.)*

```sh
pnpm exec sst secret set BnaApiKeys '<JSON_ARRAY>' --stage prod
pnpm exec sst secret set BnaAdminKey '<ADMIN_KEY>' --stage prod
# Optional — enable live Stripe Billing Meters:
pnpm exec sst secret set StripeSecretKey 'sk_live_...' --stage prod

BNA_IMAGE_TAG=v2 pnpm exec sst deploy --stage prod
```

---

## 4. Connect Your Apps & Dogfood Stripe Billing

1. **Client App (Vercel / Next.js / Server Proxy):** Set `BNA_BASE_URL=https://<cloudfront-url>` and `BNA_API_KEY=<scoped-client-key>`.
2. **VOC (Stage 1 — Hosted API):** Set `BNA_SERVER_URL=https://<cloudfront-url>` and `BNA_API_KEY=<voc-key>`.
3. **Cost Dashboard:** Open `https://<cloudfront-url>/dashboard` and enter `BNA_ADMIN_KEY` to inspect per-project Bedrock COGS, billable revenue, interactive pricing simulations, and CSV billing exports.
4. **Stripe Billing Meters + Internal Coupons:**
   - Create a Stripe Billing Meter named `bna_audited_turn` (`Sum` on `value`) and attach a metered Price.
   - Create Stripe Customers for `roadschool-atlas` and `voc-staging`, attach a **backend-only 100% Forever Coupon** (no public Promotion Code!) with `max_redemptions: 2`, and add each `stripeCustomerId` to `BNA_API_KEYS`.
