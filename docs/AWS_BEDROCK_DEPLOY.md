# Deploying Brave New Agent on AWS (App Runner + Amazon Bedrock)

Run `Brave-New-Agent` once as your own managed HTTPS API on **AWS App Runner** backed by **Amazon Bedrock** (Converse API). Both **Roadschool Atlas** (Vercel) and **VOC** (AWS Fargate / landing-page sandbox) consume it with scoped Bearer API keys—no static Anthropic API keys to rotate and zero model training on your customer data.

---

## 1. Verify Active Bedrock Model / Inference Profile IDs

Run in your AWS account to confirm the exact cross-region inference profile IDs available in your region:

```sh
aws bedrock list-inference-profiles --region us-east-1 \
  --query "inferenceProfileSummaries[?contains(inferenceProfileId, 'anthropic')].[inferenceProfileId,status]" \
  --output table
```

Default models when `INFERENCE_PROVIDER=bedrock`:
- `PRIMARY_MODEL`: `us.anthropic.claude-sonnet-4-6`
- `RED_TEAM_MODEL`: `us.anthropic.claude-haiku-4-5-20251001-v1:0`

Override either via environment variables if your region uses different profile IDs.

---

## 2. Test Locally Against Bedrock

Using an AWS CLI profile with Bedrock access:

```sh
AWS_PROFILE=your-dev-profile AWS_REGION=us-east-1 INFERENCE_PROVIDER=bedrock pnpm dev
```

Verify health:
```sh
curl http://localhost:8080/health
```

---

## 3. Build & Push Container to Amazon ECR

```sh
aws ecr create-repository --repository-name brave-new-agent --region us-east-1

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
aws ecr get-login-password --region us-east-1 | \
  docker login --username AWS --password-stdin "$ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com"

docker buildx build --platform linux/amd64 \
  -f apps/server/Dockerfile \
  -t "$ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com/brave-new-agent:latest" \
  --push .
```

---

## 4. Create Least-Privilege App Runner Instance IAM Role

Create an IAM role trusted by `tasks.apprunner.amazonaws.com` with **only** Bedrock invoke permissions on your selected inference profiles and foundation models (replace `<ACCOUNT_ID>`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "InvokeApprovedBedrockModels",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:us-east-1:<ACCOUNT_ID>:inference-profile/us.anthropic.*",
        "arn:aws:bedrock:*::foundation-model/anthropic.*"
      ]
    }
  ]
}
```

---

## 5. Deploy on AWS App Runner

Create an App Runner service pointing to your ECR image (`Port: 8080`, Health Check Path: `/health`, Instance Role: the IAM role from Step 4):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `INFERENCE_PROVIDER` | `bedrock` |
| `AWS_REGION` | `us-east-1` |
| `MAX_CONCURRENCY` | `16` |
| `BNA_API_KEYS` | *(Store in AWS Secrets Manager and inject as secret env var — see below)* |

Example `BNA_API_KEYS` JSON secret (generate strong 32+ char random keys with `openssl rand -hex 24`):

```json
[
  {
    "clientId": "roadschool-atlas",
    "key": "bna_rs_<random>",
    "allowedTemplates": ["roadschool-coach"],
    "rateLimitPerMinute": 60
  },
  {
    "clientId": "voc-staging",
    "key": "bna_voc_<random>",
    "allowedTemplates": ["voc-*"],
    "rateLimitPerMinute": 120
  }
]
```

App Runner automatically provisions HTTPS/TLS and gives you an endpoint like `https://<id>.us-east-1.awsapprunner.com` (which you can map to `api.bravenewagent.com`).

---

## 6. Connect Your Apps

- **Roadschool Atlas (Vercel):** Set `BNA_SERVER_URL=https://<your-app-runner-url>` and `BNA_API_KEY=bna_rs_<random>` in Vercel environment variables.
- **VOC (Stage 1 — Hosted API):** Set `BNA_SERVER_URL=https://<your-app-runner-url>` and `BNA_API_KEY=bna_voc_<random>`.
- **VOC (Stage 2 — Optional Private Fargate Sidecar):** Deploy the same ECR image inside Justin's Public Fargate task on `127.0.0.1:8080` with `INFERENCE_PROVIDER=bedrock` (using the task IAM role) and `BNA_ALLOW_UNAUTHENTICATED_SIDECAR=true`.

---

## 7. Dogfooding Stripe Usage-Based Billing & Cost Dashboard

1. **Create a Stripe Billing Meter** in Stripe Dashboard (`Billing → Meters`):
   - Event name: `bna_audited_turn`
   - Aggregation: `Sum` on `value`
2. **Create a Product & Metered Price** attached to that meter (e.g., \$0.01 per audited turn, or \$1.00 per 100 turns).
3. **Create Stripe Customers for your own projects** (`roadschool-atlas`, `voc-staging`), subscribe them to the metered price, and apply a **100% Forever Coupon** (e.g., `INTERNAL100`) so real invoices generate at \$0.00 while testing the full billing pipeline.
4. **Add `stripeCustomerId` to each client entry in `BNA_API_KEYS`** and set `STRIPE_SECRET_KEY`, `STRIPE_METER_EVENT_NAME=bna_audited_turn`, `STRIPE_METER_VALUE_MODE=turns`, and `BNA_ADMIN_KEY` in App Runner Secrets.
5. **Open `https://<your-app-runner-url>/dashboard`** and enter `BNA_ADMIN_KEY` to inspect real-time per-project AWS Bedrock COGS, billable revenue, gross margin, interactive pricing simulator, Stripe meter delivery counts, and CSV billing exports.
