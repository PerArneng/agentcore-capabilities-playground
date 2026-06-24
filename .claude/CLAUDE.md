This repository is made to test capabillities of AWS AgentCore

## AWS access

AWS is accessed via IAM Identity Center (SSO).

Environment variables live in `.env` (git-ignored); `.env.template` documents the
expected keys:

- `AWS_PROFILE`
- `AWS_REGION`
- `AWS_DEFAULT_REGION`
- `AWS_ACCOUNT_ID`

Load them with:

```bash
set -a && source .env && set +a
```

If the SSO session has expired, re-authenticate:

```bash
aws sso login --profile "$AWS_PROFILE"
```
