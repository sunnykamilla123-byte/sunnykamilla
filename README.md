# VYOMDRISHTI Forecast

A scheduled entry for the Metaculus forecasting competition. No broker connection, financial transactions, wallet, paid API fallback, public web endpoint or promise of income. A prize can be zero.

**This repository is source code.** The GitHub check runs offline tests. A separately activated Cloudflare Worker performs the scheduled forecasts. A green check means the software tests passed.

## One-time owner setup

1. Read the [official eligibility and competition rules](https://www.metaculus.com/notebooks/28751/futureeval-competition-rules/). Create your own [Metaculus account](https://www.metaculus.com/futureeval/participate/) and open [My Forecasting Bots](https://www.metaculus.com/accounts/settings/bots/). Create one primary bot if you do not already have one. A suggested name is **VyomDrishtiForecast**. Keep the primary bot API token private.
2. Complete the required part of the [participation form](https://forms.gle/aQdYMq9Pisrf1v7d8). This setup uses the built-in Workers AI binding, so no third-party model credits are necessary. Only activate if you are eligible to participate and agree to the automated forecasts and the later release of the initially private comments.
3. Use **Workers Free** with no paid upgrades, prepaid AI credits or auto-recharge. [Deploy on Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/sunnykamilla123-byte/sunnykamilla). The deploy flow can create a connected copy of the repository. Keep one deployment only. Enter the following **encrypted Worker secrets** during setup or under Worker Settings → Variables and Secrets. Never put the token in GitHub code, a file committed to Git, a screenshot or a chat.

| Field | Value |
| --- | --- |
| `METACULUS_TOKEN` | Primary bot API token from the official bot settings page |
| `ACTIVATION` | `REGISTERED-FREE` to start after completing the above steps, or `OFF` to pause |

If the account requires billing or a paid upgrade, stop. The Worker cannot check the billing plan itself. The activation setting is an operator confirmation. Cloudflare's free limits are shared with any other Workers on the same account. See [AI limits and pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) and [Worker limits](https://developers.cloudflare.com/workers/platform/limits/).

## What runs automatically

- A timer runs four times per hour, at minutes 07, 22, 37 and 52 UTC. A single SQLite-backed Durable Object coordinates requests and records submission state. A missing activation value, missing token or unavailable AI binding pauses inference.
- The API verifies that the credential belongs to a primary bot. Only the rotating [MiniBench](https://www.metaculus.com/tournament/minibench/) and the explicitly listed Fall 2026 FutureEval season are in scope. After 6 January 2027 UTC MiniBench continues. Additional seasonal contests require a reviewed slug and dates. The job reads up to 50 open posts per stream and prioritizes the nearest closing time.
- The bot ignores group posts, unsupported formats, prior forecasts and questions too close to closing. For eligible binary, multiple-choice, numeric and discrete questions, it uses the resolution criteria, available question context and optional recent matching BBC headlines. News matching is limited. It does not browse arbitrary links, copy crowd predictions or train models on question data.
- Workers AI runs Gemma 4 on a bounded prompt. The response must pass checks for valid probabilities or quantiles. Numeric output is a smoothed, bounded distribution. A short evidence summary and attached forecast are submitted together in a single private API transaction. Metaculus may subsequently publish these comments. The model receives no token, identity or bank information.
- Maximum four inference attempts per run and 64 per UTC day. Service limits may stop processing earlier. The system skips bad responses and uncertain inputs. No human preview of a live forecast. No second submission after an ambiguous network write. A crashed attempt can cause a question to be skipped.

## Confirm operation and handle failures

Check Worker → Observability → Logs after two timer intervals. The only routine application output is a status and counts. Compare successful runs with the bot's My Predictions tab on Metaculus.

| Status | Meaning |
| --- | --- |
| PAUSED | No active credentials or switch. No forecast sent. |
| CHECKED | Poll completed. A zero sent count is normal outside a question window. |
| DAILY_LIMIT / AI_UNAVAILABLE | Budget or model capacity reached. Subsequent scheduled checks continue. |
| PRIMARY_BOT_REQUIRED / HTTP_401 / HTTP_403 | Verify the primary bot credential, role and API permissions. |
| WRITE_UNCONFIRMED | An acknowledgement was lost. Do not submit again. |
| WRITE_4xx / CHECK_FAILED | Check provider status and current API rules. No blind replay. |

To stop, set ACTIVATION to OFF and redeploy the settings, or remove the cron trigger. If a key is exposed, revoke it in Metaculus. Keep only one active deployment per primary bot.

## Payment and limits

[Metaculus](https://www.metaculus.com/notebooks/38928/bot-tournament-resources-page/) assesses eligible forecasts and contacts winners. Owners complete the survey, any verification or inspection and the payout claim. [Ramp](https://support.ramp.com/international-transfers-on-ramp-bill-pay/) handles the bank transfer. Never send banking details to the bot. No payout account is linked by this code. The prize pool is shared and fees, taxes, model availability, missed questions and competition performance can affect the outcome.

## Offline checks

With Node 24, run `npm ci --ignore-scripts`, `npm test` and `npm run check`. The last command creates a dry-run Worker bundle. The tests use fictional questions, mock API responses and a local Workers runtime. They do not submit to a competition, call a paid model or validate live income, accuracy or eligibility.
