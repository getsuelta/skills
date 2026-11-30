# Error catalog: symptom → cause → fix

Errors are JSON `{"error": "<message>"}` unless noted. Validation messages
name the failing field: `{"error":"<field>: <reason>"}` (some messages are in
Spanish — Suelta serves LATAM businesses).

## Auth (any route)

| Symptom | Cause | Fix |
|---|---|---|
| `api.mjs` exit 2, `{"error":"not_logged_in"}` | No credential stored on this machine | Run `node "$SKILL/scripts/login.mjs"`; the user clicks Autorizar in the browser (or types the code shown) |
| 401, plain-text body `unauthorized` | Stored key unknown, revoked, or expired — deliberately indistinguishable (no oracle) | Don't retry with the same key. Don't inspect or print it. Run `node "$SKILL/scripts/login.mjs" --force`, the user clicks Autorizar again, then retry |
| 403 `{"error":"forbidden","missing_scope":"flows:publish"}` | Key valid but lacks that scope — only possible with a manually restricted key set through the `SUELTA_API_KEY` override | Unset the override so the login credential is used, or have the owner mint a key with that scope in **Settings → Llaves de API** |
| 403 `{"error":"forbidden"}` with NO `missing_scope` | Route requires the owner's web app session: `/api-keys/*`, `POST /whatsapp/connect`, `DELETE /whatsapp/disconnect`, `POST /tools/http-test` | Not automatable by design. Send the user to the web app |
| 403 `{"error":"not_account_admin"}` (only with `--account`) | The logged-in user does not administer that account: wrong id, or the owner removed the access. Deliberately the same answer for an account that does not exist | Don't retry. Run `GET /api/accounts` to see what the user administers now and tell them; the owner re-adds them at **Configuración → Administradores** |
| 403 `{"error":"owner_only"}` (only with `--account`) | The route is reserved to the account's owner even for an administrator: managing administrators, `/api-keys`, `/cli/auth/*`, WhatsApp connect/disconnect, plan selection, `tos/accept` | Not automatable by design. The owner does it in the web app |
| 403 `{"error":"forbidden","missing_scope":"accounts:act"}` (only with `--account`) | A manually restricted key (`SUELTA_API_KEY` override) without the scope that lets a key work on administered accounts | Unset the override so the login credential (`full_access`) is used |
| `api.mjs` exit 1, `{"error":"not_account_admin","accounts":[…]}` printed by the script | `--account <email>` did not match any account the user administers; `accounts` lists the valid ones | Pick one from the list (ask the user if unsure) and pass its `user_id` |
| 403 `{"error":"plan_required"}` | Plan gate (see flow-lifecycle.md): the tenant is still on the `onboarding` plan | Not automatable. The user finishes onboarding in the web app: connect WhatsApp (`/app`), then store their OpenAI key at `/app/onboarding`, which switches the plan to self-service. Then retry |
| 403 `{"error":"account_blocked"}` | Suelta blocked the account | Stop; send the user to support |
| 402 `{"error":"payment_required","reason":"trial_exhausted"\|"paid_period_expired","message":"...","contact_whatsapp":"...","contact_url":"https://wa.me/...","allowance":500,"sent":500,"paid_until":null}` | Account suspended for payment: free trial used up, or paid coverage ended. Refused: toggle to enabled, first publish of a never-published flow, messages/template. Open: everything else, including create, draft, tools, test-chat, republish, revert, canary, audience | Don't retry. Tell the user `message` once with `contact_url`. Building and testing can continue; publishing waits until Suelta reactivates the account (applies within a minute) |

## Flow CRUD & drafts

| Symptom | Cause | Fix |
|---|---|---|
| 404 `{"error":"flow not found"}` | Bad id, or the flow belongs to another tenant (indistinguishable on purpose) | `GET /flows` and re-match |
| 404 on `GET /flows/{id}/draft` | No pending draft — a normal state, not an error | Treat as "no edits pending" |
| 400 `{"error":"name: required"}` (and similar `field: reason`) | Validation. Common ones: `instructions: required`, `model: unknown or unsupported`, `min_confidence: must be 0-100`, `operating_hours.from: invalid time`, `tool.name: invalid`, `tool.transform.expression: <compile error>` | Fix the named field. Model must start with `gpt-`, `o1-`, `o3-`, or `o4-` (OpenAI only) |
| 422 on flow create | BYOK tenant has no OpenAI key stored | Send the user to the web app (**Configuración → Claves de API de LLM**, `/app/settings`) to store their OpenAI key themselves. Never take a provider key through the conversation |
| 400 mentioning tools limit / parameters limit | Max 20 parameters per tool | Trim parameters |

## Publish / versions / go-live

| Symptom | Cause | Fix |
|---|---|---|
| 400 on publish (no draft, already published) | Nothing to promote | Make an edit (creates a draft) first |
| 409 `flow already published` | Lost a self-publish race | Re-read the flow; it is live. Not a failure |
| 404 `flow version not found` on revert | `publishedAt` doesn't match a history row, or wasn't URL-encoded | `GET /versions`, copy `history[].published_at` exactly, URL-encode it |
| 400 `flow must be published before it can be enabled` | `toggle {"enabled":true}` on a never-published flow | Use `POST /publish` (self-publish) instead |
| 400 on canary | `percent_quota` outside 1–100, bad `mode`, or malformed phones | `percent` needs `percent_quota`; `allowlist` needs E.164 `allowlist_phones` with `+` |
| 400 `audience: invalid` | Value not in `all`/`saved`/`not_saved`/`enrolled` | Use one of the four |

## Test-chat

| Symptom | Cause | Fix |
|---|---|---|
| 400 `contact_phone: required` / `contact_phone: invalid` | Missing or non-E.164 phone | Any valid `+<country><number>` test number |
| 400 empty `user_message` | `user_message` is required | Provide the turn's message |
| 502 `{"error":"llm_provider_error","provider":"openai","provider_code":429,"detail":"..."}` | The tenant's own OpenAI key was rejected upstream — `detail` carries OpenAI's message (invalid key, insufficient quota, spending cap, outage) | Not a Suelta bug and not retryable until fixed at the provider: the user resolves it in their OpenAI console (https://platform.openai.com/settings/organization/billing) or swaps the key themselves in the web app (**Configuración → Claves de API de LLM**) |
| 500 `error al procesar mensaje`-style | Agent runtime failure other than an LLM provider error (tool exploding, infra) | Try once more; if it persists, report route + body (minus the key) to the user; inspect `GET /agent-events` if the flow is live |

## Messages (POST /messages/template)

| Symptom | Cause | Fix |
|---|---|---|
| 400 `{"error":"validación fallida","fields":[{"field":"...","reason":"..."}]}` | Local validation; each entry names field + reason (max 30 params, no empty/multiline params, template name `^[a-z0-9_]{1,512}$`, approved template, param count matches) | Fix every listed field |
| 400 `número de destino inválido` | `to` present but not normalizable to E.164 | Send `+<country><number>` |
| 200 with `"enrolled":false` and `enroll_error` | Send succeeded, enrollment failed (e.g. target flow not `enrolled`/enabled/published) | Message WAS sent (and billed). Fix the flow, don't blindly resend |

## Integrations

| Symptom | Cause | Fix |
|---|---|---|
| `connected:false` after user says they finished OAuth | Consent not completed, or wrong Google account | Have them redo the connection at https://app.getsuelta.com/app/integrations (check the Google account) |
| `verify` returns `connected:true` but `events_this_week: []` | Token fine; calendar simply has no events (or a transient Google API error was swallowed) | Not an error |
| gcal tools missing from `GET /tool-types` | gcal not connected | Run the calendar preflight |

## Conversation history and exports

| Symptom | Cause | Fix |
|---|---|---|
| 400 `{"error":"...","code":"invalid_range"}` | `from`/`to` not `YYYY-MM-DD`, `from` after `to`, or `to` after today in UTC | Fix the dates; days are UTC |
| 400 `code:"range_too_large"` | More than 92 days | Split into several exports, one after another |
| 422 `code:"range_requires_export"` with `max_realtime_days` and `hot_since` | History only serves ≤ 7 days starting at `hot_since` or later | Use `POST /conversation-exports` for that range |
| 400 `code:"invalid_cursor"` | Cursor malformed, or reused with a different `from` | Restart the paging without `cursor` |
| 409 `code:"export_in_progress"` with `export_id` | The account already has an export running | Poll that `export_id`; don't create another |
| 429 `code:"export_daily_limit"` | 10 exports already created today (America/Bogota), failed ones included | Tell the user; retry tomorrow |
| 503 `code:"export_unavailable"` | Exports are not enabled on this deployment | Use history for recent days, or stop |
| Export `status:"failed"` with `error` `timeout` / `internal_error` | The job stopped or failed twice | Create a new export |
| Export `done` but no `download_url` | The ZIP expired (kept 7 days) | Create a new export |
| `curl` 403 on `download_url` | The link is older than 1 h | GET the export again for a fresh one |

These bodies carry the code in `code` and a Spanish message in `error`.

## General

| Symptom | Cause | Fix |
|---|---|---|
| 500 `{"error":"internal"}` or Spanish `error al ...` | Server-side failure | Retry once; if it persists, report to the user with the exact route + body (minus the key) |
| Timeouts | Model latency (test-chat can take 10–30 s) | Use a generous client timeout (60 s) for test-chat |

## Capabilities that are saved but seem not to run

| Symptom | Cause | Fix |
|---|---|---|
| A flow with `turn_hooks` answers, but test-chat shows no `turn_hooks` key and `blocks.routed:false` | `turn_hooks.enabled` is `false`, or the draft under test does not carry the block | Set `enabled: true` on the draft and re-test |
| A `pre_turn` step or a `post_turn` destination always fails with a transport error | Its URL points at a private or local address; hooks only reach public addresses | Use the system's public https address |
| `follow_up` saved and published, nobody is written to | `follow_up.enabled` is `false`, it has no steps, the contact answered, the conversation is muted, or the account is suspended | Read `follow_up_decided` / `follow_up_failed` in `/agent-events` |
| 400 `tool.param_location: invalid location "body"` | `body` is not a location | Reference the parameter as `{{name}}` in `body_template` |
| 400 on save mentioning `media_understanding` and the model | The block needs a `gpt-5…` or `gpt-6…` model | Change `model` |
| 400 `send_*_config.s3_key inválido` | The stored file belongs to another account | Upload it again on the account you are working on (`--account`) |
| 409 on `PATCH /flows/{id}/audience` or `PUT /experiment` | The flow is a variant of the running experiment, or another experiment is active | Stop the experiment first (`DELETE /experiment`) after confirming with the user |
| 429 `code:"cooldown_active"` on `/messages/template` | Same template to the same number within 1 hour | Wait; do not retry in a loop |
| 503 `{"error":"disabled"}` on `PUT /forwards/{to}` | Forwarding is temporarily off on Suelta's side | Tell the user; ask Suelta support |
| 403 `usage_not_available` on `GET /usage` | Only accounts that run on their own model key have a usage report | Nothing to do |

More, per capability: the "Gotchas" section of each reference.
