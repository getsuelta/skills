# Traffic: who gets which flow, A/B experiments, and account-level behaviour

Everything here is live configuration: it takes effect on the next WhatsApp
message, never goes through a draft, and is never captured in a version
snapshot. All routes are under `/api/me` (or the administered account, with
`--account`) and need a plan other than `onboarding` (403 `plan_required`).

Nothing in this file needs Suelta staff, with one exception called out
below: **instant button taps** (debounce bypass) is a per-account switch only
Suelta's team can flip.

Contents: [serving decision](#the-serving-decision) ·
[default flow](#default-flow-router-settings) ·
[audiences and ad leads](#audiences-and-paid-ad-leads) ·
[A/B experiments](#ab-experiments) ·
[emoji triggers](#triggers-by-emoji-reaction) ·
[owner coexistence](#owner-coexistence) ·
[account settings](#account-settings) ·
[contacts](#contacts) ·
[enrollment lookup and removal](#enrollment-lookup-and-removal)

Scopes used here (all included in the login key's `full_access`):
`flows:read`, `flows:publish`, `settings:read`, `settings:write`,
`contacts:read`, `contacts:write`, `events:read`, `metrics:read`,
`messages:send`.

## The serving decision

One inbound message, evaluated top to bottom. The first rule that applies
decides.

**A. Is the agent allowed to answer at all?**

1. **Blocked contact** (contact `list_type:"blocked"`, or the owner's ⛔
   reaction): the message is dropped on arrival. Not stored, no reply.
2. **Message merging**: the agent waits `debounce_seconds` after the
   contact's last message and answers the whole burst in one turn.
3. **A human system holds the conversation** (conversation forward): the
   agent does not run.
4. **Someone already answered**: if the newest message in the conversation
   is from the agent or from the owner (WhatsApp Business app), the turn is
   dropped. An outbound template does not count as an answer.
5. **Account suspended for payment** (`GET /access`): nothing runs.
6. **Conversation muted** (owner 👤, owner auto-mute, a flow's `mute` or
   `handoff_message` tool, or the built-in runaway-loop guard): no reply.

**B. Which flow answers?**

7. **Pin.** A live enrollment pins its flow and skips rules 8-12 entirely
   (no operating hours, audience, canary, experiment or default):
   - a live emoji-trigger enrollment wins over everything;
   - otherwise the most recently created live outbound enrollment.
   The pinned flow must still be `enabled` and published; if it is not, the
   message falls through to rule 8 as if there were no enrollment.
8. **Experiment exclusion.** With an active experiment, every variant except
   the one assigned to this contact is removed. Non-variant flows are
   untouched.
9. **Per-flow filter**, in this order; a flow must pass all:
   1. `enabled: true`
   2. inside `operating_hours` (account timezone; absent = always)
   3. audience matches (any member of the set; `enrolled` never matches here)
   4. `canary_config` admits the contact (skipped for the assigned variant,
      which cannot have one)
10. **Specific beats catch-all.** If any surviving flow has a specific
    audience (no `all` member), every `all` flow is removed. A `saved`,
    `not_saved` or `ad` flow always displaces an `all` flow for the contacts
    both would serve, including an experiment variant with audience `all`.
11. **Nobody left** → the contact gets no reply. It counts in
    `contacts_not_attended`. There is no fallback message.
12. **Pick one.** If `default_flow_id` is among the survivors, it answers.
    Otherwise the first survivor answers, in an order you do not control.

Consequences:

- Two enabled flows that both match a contact do not "share" traffic. One
  wins every time (rule 12). To split traffic use an experiment; to
  specialize use audiences.
- `description` and `min_confidence` are stored and validated but do **not**
  choose between flows. The intent router that used them is retired (see
  below). Do not build a design that depends on the assistant being picked by
  topic; put the topics in one flow, or separate flows by audience.
- A default flow outside its `operating_hours`, or excluded by audience or
  canary, is not forced: the next survivor answers, or nobody.
- The owner answering inside the debounce window silences that turn (rule 4).

## Default flow: `/router-settings`

| Method | Path | Scope | Body / response |
|---|---|---|---|
| GET | `/router-settings` | settings:read | → `{"router_enabled": false, "default_flow_id": "<id or empty>"}` |
| PATCH | `/router-settings` | settings:write | `{"default_flow_id": "<flow id>"}` → 204. Partial: only fields present are written |

- `router_enabled` is always `false`. Sending `true` → 422
  `el router de intención está deprecado; usa un asistente por defecto`.
- `{"router_enabled": false}` with no default stored and none in the body →
  422 `selecciona un asistente por defecto antes de desactivar el router`.
  Just send `default_flow_id` alone.
- `default_flow_id` is not checked against your flows: a wrong id is
  accepted and simply never matches. `""` clears it.
- `GET /flows` marks the default with `is_default: true`. Trust that field
  on the list response only, or read `default_flow_id` here.
- Set a default whenever more than one non-`enrolled` flow is enabled, so
  rule 12 is your decision and not an accident of ordering.

## Audiences and paid-ad leads

`PATCH /flows/{id}/audience` — scope `flows:publish`. Returns the flow.

```jsonc
{"audience": "not_saved"}                    // one audience
{"audiences": ["not_saved", "ad"]}           // combination: ANY member matches
```

| Value | Serves |
|---|---|
| `all` | everyone (default; `""` means the same) |
| `saved` | contacts whose phone is in the account's contact list |
| `not_saved` | contacts whose phone is not in it |
| `ad` | conversations opened by tapping a Click-to-WhatsApp ad in the last 30 days |
| `enrolled` | nobody through normal traffic; only pinned contacts (outbound send or emoji trigger) |

- `audiences` wins when non-empty. A body with only `audience` **clears** any
  stored combination.
- `enrolled` cannot be combined: 400
  `audiences: enrolled cannot be combined with other audiences`. Unknown
  value: 400 `audiences: invalid value "x"` (or `audience: invalid`).
- In the flow JSON, `audience` is the first member; `audiences` appears only
  when there are two or more. Read both.
- A contact without a visible phone number is never `saved`; it matches
  `not_saved`.
- 409 `flow is an experiment variant` while the flow is in the active
  experiment.

### Ad leads

When someone taps a Click-to-WhatsApp ad, WhatsApp attaches the ad to the
**first** message only. Suelta tags the conversation; the tag lasts 30 days
from the click and a new click renews it.

- Typical setup: the business's assistant serves `not_saved` (strangers), but
  a known customer who taps an ad is a paid lead too →
  `{"audiences": ["not_saved", "ad"]}`.
- `ad` alone is a specific audience (rule 10): an ad-only flow takes ad leads
  away from an `all` flow.
- If WhatsApp delivers that first message without the ad data, the
  conversation is not tagged.
- **The model sees the ad automatically, in every flow, with no
  configuration**: click date, headline, ad text (up to 1200 characters),
  ad link, format, and the prefilled message the ad sent, plus a fixed note
  telling it to assume the contact writes about the advertised product and
  not to state prices or availability that do not come from its tools or
  instructions. Do not ask the contact "¿qué producto te interesa?" in the
  instructions of a flow that serves ad leads; do give it a tool or
  instructions that cover what the ads promote.

Rehearse it in test-chat with `ad_referral` (all fields optional; the click
is dated now):

```jsonc
{
  "messages": [],
  "user_message": "¡Hola! Quiero más información",
  "contact_phone": "+573001112233",
  "ad_referral": {
    "headline": "Lentes progresivos con 20 % de descuento",
    "body": "Solo esta semana en Óptica Mirador. Agenda tu examen visual sin costo.",
    "source_url": "https://www.instagram.com/p/EXAMPLE/",
    "media_type": "image",
    "welcome_message": "¡Hola! Quiero más información"
  }
}
```

Limits: `body` ≤ 4000 characters; `source_type`, `source_id`, `source_url`,
`headline`, `media_type`, `welcome_message` ≤ 512 each; `source_url` must be
http(s). Violations → 400 naming the field. `ad_referral` only feeds the
model; test-chat never evaluates audiences.

## A/B experiments

Split the account's contacts between 2 or 3 flows and compare them on the
same traffic. One experiment per account. Suelta assigns and counts; it does
not pick a winner or compute significance.

### Routes

All three: scope `flows:publish`.

| Method | Path | Result |
|---|---|---|
| GET | `/experiment` | 200 the experiment · 404 `{"error":"no active experiment"}` |
| PUT | `/experiment` | 200 the experiment (created or updated) · 400 · 409 |
| DELETE | `/experiment` | 204 always (idempotent) |

```jsonc
// PUT body — only these two fields are yours
{
  "variants": [
    {"flow_id": "3f6c1a2e-…", "weight": 50},
    {"flow_id": "b81d9e44-…", "weight": 50}
  ],
  "strategy": "round_robin"     // optional: "hash" | "round_robin"
}
// response
{
  "id": "5a1c0d3e-…",           // server-assigned
  "variants": [ … ],
  "strategy": "round_robin",    // omitted when it was never set (= hash)
  "created_at": "2026-11-20T15:00:00Z",
  "updated_at": "2026-11-20T15:00:00Z"
}
```

Payloads: [../assets/experiment-ab.json](../assets/experiment-ab.json).

| Rule | Response |
|---|---|
| fewer than 2 variants | 400 `experiment: at least 2 variants required` |
| more than 3 | 400 `experiment: at most 3 variants allowed` |
| same `flow_id` twice | 400 `experiment: duplicate flow_id` |
| `weight` not an integer 1-100 | 400 `experiment: weight must be in [1,100]` |
| weights do not sum to 100 | 400 `experiment: weights must sum to 100` |
| unknown `strategy` | 400 `experiment: strategy must be hash or round_robin` |
| flow missing, or empty `flow_id` | 400 `experiment: flow not found` |
| flow not enabled | 400 `experiment: flow is disabled` |
| flow has a `canary_config` | 400 `experiment: flow has canary_config` |
| variants with different audiences | 400 `experiment: variants must share audience` |
| an experiment already runs on a different set of flows | 409 `experiment: active experiment has different variants` |

Eligibility, in plain terms: every variant is published and enabled, has no
canary (clear it first with an empty `PATCH /flows/{id}/canary`), and has
exactly the same audience set as the others (`""` equals `all`; order of a
combination does not matter).

### PUT semantics

- No experiment yet → creates one with a new `id`.
- Same set of `flow_id`s (any order) → keeps `id` and `created_at`, replaces
  weights and order. This is how you change the split.
- Different set → 409. Changing the flows means DELETE, then PUT.
- `strategy` omitted → `hash` on create; on update it keeps the current one.
  You may switch strategy on a running experiment.
- Two concurrent PUTs: the last one wins.

### Assignment

- A contact is assigned the first time they write while the experiment is
  active, and keeps that variant for as long as the experiment exists.
  Assignments are remembered for 90 days.
- **Weights apply to new contacts only.** Going from 50/50 to 90/10 moves
  nobody already assigned.
- `hash`: a stateless, deterministic split per contact. Converges to the
  weights over many contacts; a short run can be lopsided.
- `round_robin`: new contacts are dealt in a fixed weighted rotation (50/50 →
  A,B,A,B…; 34/33/33 → A,B,C,A,B,C…). Use it when volume is low.
- With `hash`, the order of `variants` matters for future contacts
  (`[A:30,B:70]` and `[B:70,A:30]` split differently). Keep the order stable
  when you only mean to change weights.
- **Delete and recreate = a fresh, unrelated split**, even over the same
  flows. Contacts may land on a different variant. Never "restart" an
  experiment you intend to keep reading.

### How it interacts with everything else

| With | Behaviour |
|---|---|
| Enrollment pin (outbound, emoji trigger) | Pinned contacts never enter the experiment and are not assigned |
| Canary | Mutually exclusive. A variant cannot have one; `PATCH /flows/{id}/canary` with a config on a variant → 409 `flow is an experiment variant` (clearing is allowed) |
| Audience | Fixed while the experiment runs: `PATCH /flows/{id}/audience` on a variant → 409. A non-variant flow with a specific audience still displaces variants whose audience is `all` |
| Operating hours | Checked per turn. Outside the assigned variant's hours the contact is **not** reassigned: another eligible flow answers, or nobody |
| Toggle | Allowed. A disabled variant simply does not serve its contacts; they are not reassigned |
| Deleting a variant flow | Not blocked. Its contacts are served by other flows or nobody until you DELETE the experiment |
| Default flow / other flows | The experiment only **removes the other variants**. It does not force the assigned variant to win rule 12 |
| Test-chat | Never assigns and never counts |
| Contact with no WhatsApp user identifier on the message | Left out for that turn: all variants are removed, non-variant flows compete |
| Internal failure while assigning | That turn runs as if there were no experiment; the contact is still answered |

The row about the default flow is the one that ruins experiments: if a
non-variant flow matches the same contacts and is the default (or simply
comes first), it takes the traffic and the variants starve or get uneven
exposure. **While an experiment runs, the variants should be the only
enabled flows for that audience** (`enrolled` flows are fine), and
`default_flow_id` should be empty or one of the variants.

### Reading results

Counters are kept per flow for every flow, experiment or not.

```bash
node "$SKILL/scripts/api.mjs" GET "/metrics/summary?from=2026-11-20&to=2026-11-27&flow_id=<variant id>"
```

```json
{"contacts_attended": 148, "contacts_not_attended": 0,
 "avg_response_time_seconds": 0, "tools": {"gcal_create_event": 31, "handoff_message": 12}}
```

- `from` and `to` are required (`YYYY-MM-DD`), range ≤ 90 days.
- With `flow_id`: `contacts_attended` and each `tools.<name>` are that
  flow's. `contacts_not_attended` and `avg_response_time_seconds` come back
  as **0** — they are not tracked per flow; do not read them as "perfect".
- `tools` lists every tool the account has ever counted; one this flow never
  used shows 0.
- An unknown `flow_id` returns zeros, not an error. Check the id.
- Daily series: `GET /metrics/contacts_attended?from&to&flow_id=` and
  `GET /metrics/tool_<name>?from&to&flow_id=` → `[{"date","value"}]`, days
  without data omitted.
- A contact counts once per day in `contacts_attended`.

The comparison that matters is a **rate per variant**: the conversion tool
(`gcal_create_event`, an order tool, `handoff_message`…) divided by
`contacts_attended`, over the same date range for all variants.

Audit trail, `GET /agent-events?from&to&event_type=…` (≤ 20 days per call,
scope `events:read`; `contact_phone` needs `contacts:read`):

| `event_type` | Emitted | Useful fields |
|---|---|---|
| `experiment_assigned` | once per contact, before the agent runs | `flow_id` + `flow_name` (the variant), `conversation_id`, `contact_phone` |
| `experiment_variant_ineligible` | each turn the assigned variant could not serve | `flow_id`, `reason`: `disabled` · `outside_hours` · `audience` · `not_found` |

Counting `experiment_assigned` rows per `flow_id` gives the real split. Many
`experiment_variant_ineligible` rows for one variant means its numbers are
not comparable (it was off, out of hours, or deleted part of the time).

### Statistical cautions

- Small numbers lie. With a few dozen contacts per variant, a difference of
  several points is noise. Say so to the user instead of declaring a winner.
- Compare rates, not totals, and only over days when all variants were live.
- Change one thing between variants. Two flows that differ in instructions,
  tools and model tell you nothing about why one won.
- Variants must have the same `operating_hours`, or the split is biased by
  time of day.
- Do not change weights and then compare totals across the change. Do not
  recreate the experiment mid-read.
- Run whole weeks: weekday and weekend contacts differ.
- Returning contacts keep their variant, so their history with the business
  is part of the result.

### Recipe: A/B test two versions of an assistant

There is no duplicate endpoint; variant B is a new flow built from A.

1. **Read A**: `GET /flows/{A}`. Note its `audience`/`audiences`,
   `operating_hours`, and confirm `enabled:true` and no `canary_config`. If
   it has a canary, clear it (confirm with the user; that takes A to 100%).
2. **Protect traffic before B exists live**: `PATCH /router-settings`
   `{"default_flow_id": "<A>"}`. With A as default, B cannot take contacts
   between its publish and the experiment.
3. **Create B**: `POST /flows` with A's versioned fields (`name` changed, e.g.
   "Citas Aurora — B", same `description`, `model`, `operating_hours`,
   `tools`, …) and the one change under test. Tools are copied by value;
   B gets its own tool ids.
4. **Test B** in test-chat. Show the transcript.
5. **Match the audience** if A's is not `all`: `PATCH /flows/{B}/audience`
   with exactly A's set.
6. **Publish B** (`POST /flows/{B}/publish`) — it must be enabled to be a
   variant. Confirm with the user. A still answers everyone (step 2).
7. **Start**: `PUT /experiment` with both ids, `50`/`50`,
   `"strategy":"round_robin"` unless volume is high. Confirm with the user:
   from now on half of the new contacts talk to B. Keep the returned `id`.
8. **Verify** after some traffic: `GET /agent-events?event_type=experiment_assigned`
   shows both `flow_id`s; `GET /metrics/summary?flow_id=` moves for both.
9. **Read** after enough whole days (previous sections). Report rates and
   sample sizes, and your confidence, to the user. The user declares the
   winner.

**Conclude and promote the winner** (W = winner, L = loser), in this order:

1. `PATCH /router-settings` `{"default_flow_id": "<W>"}`.
2. `DELETE /experiment`. The split stops on the next message; W is the
   default, so it answers everyone.
3. `PATCH /flows/{L}/toggle` `{"enabled": false}`. Keep L for the record, or
   delete it later.

Do not disable L first: while the experiment is active its assigned contacts
would get no reply. If B won and the user wants a single canonical flow,
copy B's versioned fields into A's draft and publish A instead, then disable
B. Contacts mid-conversation with L simply continue with W; nothing migrates.

## Triggers by emoji reaction

The owner reacts with a configured emoji to any message of a chat **in the
WhatsApp Business app**, and the mapped flow takes over that conversation:
the contact is enrolled for a window and the assistant writes first. Example:
🦷 on a chat → the "Reactivación de pacientes" flow of Clínica Dental Aurora
follows up on the quote.

Requires the line connected in coexistence (the owner keeps using the
WhatsApp Business app on the same number); reactions made by contacts never
fire anything.

### Routes

| Method | Path | Scope | Body |
|---|---|---|---|
| GET | `/triggers` | flows:read | — |
| POST | `/triggers` | flows:publish | `{"emoji","flow_id","context_messages"?,"listen_hours"?}` → 201 |
| PATCH | `/triggers/{emoji}` | flows:publish | any of `{"flow_id","context_messages","listen_hours"}` → 200 |
| DELETE | `/triggers/{emoji}` | flows:publish | — → 204 (idempotent) |

`{emoji}` in the path is URL-encoded (`🦷` → `%F0%9F%A6%B7`).

```jsonc
// POST
{"emoji": "🦷", "flow_id": "c92e0f55-…", "context_messages": 10, "listen_hours": 24}
// 201, and each item of GET → {"triggers":[ … ]}
{"emoji": "🦷", "flow_id": "c92e0f55-…", "flow_name": "Reactivación de pacientes",
 "flow_available": true, "context_messages": 10, "listen_hours": 24,
 "created_at": "2026-11-20T15:00:00Z", "updated_at": "2026-11-20T15:00:00Z"}
```

| Field | Range | Default | Meaning |
|---|---|---|---|
| `emoji` | exactly one emoji | — | Identity of the trigger. Immutable: to change it, DELETE and POST |
| `flow_id` | a flow that is `audience:"enrolled"`, enabled and published | — | One trigger per flow |
| `context_messages` | 5-50 | 10 | How many of the most recent messages of the chat the flow may read |
| `listen_hours` | 6-72 | 24 | How long the contact stays pinned to the flow |

On POST, `0` or omitted means the default. On PATCH a field that is present
must be in range.

| Response | Cause |
|---|---|
| 400 `trigger: emoji must be exactly one emoji character` | text, two emojis, empty |
| 409 `trigger: emoji is reserved for the handoff actions` | 👤, 🛎️ or ⛔ |
| 409 `trigger: emoji already mapped for this tenant` | emoji in use; PATCH it instead |
| 409 `trigger: flow already has a trigger` | one emoji per flow |
| 400 `flow_id: required` · 404 `flow not found` | |
| 409 `enrollment: target flow is not enrollable` | flow is not `enrolled` + enabled + published |
| 400 `trigger: context_messages out of range [5,50]` | |
| 400 `enrollment: listen_hours out of range [6,72]` | |
| 404 `trigger: not found` (PATCH) | |
| 409 `trigger: modified by another request, reload and retry` (PATCH) | someone changed or deleted it meanwhile: `GET /triggers`, then retry |

- Skin tones are ignored: 👍 and 👍🏽 are the same trigger. Good, because
  WhatsApp applies the owner's default tone. Avoid emojis the owner already
  uses casually in reactions; every use fires.
- `flow_available:false` in the list means the flow was disabled, unpublished
  or moved off `enrolled`: the trigger exists but fires nothing. Fix the flow
  or delete the trigger.
- Deleting a flow deletes its triggers.

### What happens when the owner reacts

1. The flow is re-checked (`enrolled`, enabled, published), the contact must
   not be blocked, and the account must not be suspended.
2. The contact is enrolled on the flow for `listen_hours`. Reacting again
   restarts the window and the context.
3. Any mute on that conversation is lifted (the usual case: the owner was
   attending by hand and now hands over).
4. After the account's `debounce_seconds`, the assistant sends the first
   message **without the contact having written**. It reads the last
   `context_messages` messages as history (older ones are not shown, and this
   window is not cut to 24 h) plus an internal note saying the owner
   activated the flow by hand and that it should start its task.
5. While the window is open the contact's replies go to that flow, ahead of
   any outbound enrollment, experiment or default.

Write the flow's instructions for this start: "El dueño te entrega una
conversación en curso. Lee el contexto y continúa con…". Give it an
`end_enrollment` tool so it can close when done.

### How it ends

| Way | Event |
|---|---|
| Window expires | none |
| Owner reacts 👤 (takes the chat back, 24 h mute) | `trigger_unenrolled` / `owner_mute` |
| Owner reacts ⛔ (blocks the contact) | `trigger_unenrolled` / `owner_block` |
| The flow calls `end_enrollment` or `mute` | `trigger_unenrolled` / `flow_mute_tool` |

`DELETE /enrollments/{phone}` does **not** end a trigger enrollment: an API
credential cannot undo what the owner started by hand. Deleting the trigger
stops future firings, not a window already open.

### Events to watch

`GET /agent-events?event_type=trigger_fired` (also `trigger_failed`,
`trigger_unenrolled`). Fields: `trigger_emoji`, `trigger_reason`,
`flow_id`, `conversation_id`; `trigger_fired` adds
`trigger_context_messages` and `trigger_listen_hours`.

- `trigger_fired` means the first message is on its way.
- `trigger_failed` reasons: `flow_not_eligible`, `contact_blocked`,
  `block_check_failed`, `account_suspended`, `context_query_failed`,
  `enroll_failed`, `enqueue_failed` (the last three are transient: react
  again).
- A reaction with an emoji that has no trigger leaves no event at all. If the
  owner says "reaccioné y no pasó nada" and there is no event, the emoji is
  not the configured one, or the line is not in coexistence.

### Sandbox

Test-chat cannot fire a trigger and its `end_enrollment` does nothing real.
Rehearse the flow by putting the prior chat in `messages` and sending a
`user_message` such as "El dueño activó este flujo sobre esta conversación;
inicia tu tarea." The real thing can only be tried on the live line: use the
owner's own second number as the contact.

## Owner coexistence

When the number is also used from the WhatsApp Business app, Suelta sees what
the owner sends and reacts to. None of this needs configuration except where
a setting is named.

| Owner action | Effect |
|---|---|
| Replies to a contact from the app | The pending agent turn for that message is dropped (rule 4). With `bo_mute_hours` > 0 the agent is also muted on that conversation for that many hours, and every further owner message pushes the deadline forward |
| Starts a conversation from the app (first message is the owner's, or only an outbound template came before) | Agent muted on that conversation for 24 h, always, whatever `bo_mute_hours` says |
| Reacts 👤 to any message | Agent muted for 24 h on that conversation; ends a live trigger enrollment |
| Reacts 🛎️ | Mute lifted now; a block on that contact is lifted too |
| Reacts ⛔ | Contact blocked permanently: no flow answers them again until 🛎️ or the contact is taken off `blocked`. Also mutes 24 h and ends a live trigger enrollment |
| Reacts with a configured trigger emoji | Fires the trigger |
| The app's own away/greeting auto-message goes out | Looks exactly like an owner reply, so it silences the agent — unless its text is listed in `auto_reply_texts` |

Reserved emojis (👤 🛎️ ⛔) are fixed; they cannot be reassigned or turned
off. The 24 h of 👤 is not configurable. There is no API to mute or unmute a
conversation from outside; a flow's `mute` and `handoff_message` tools do it
from inside.

**The classic silent assistant**: the business has an away or greeting
message configured in the WhatsApp Business app. It fires on every new chat,
Suelta takes it for the owner answering, and the assistant never speaks. Fix:
copy those messages into `auto_reply_texts`, or have the owner turn them off
in the app.

## Account settings

`GET /settings` (settings:read) returns everything below in one call:

```jsonc
{
  "openai_api_key": "sk-…masked" ,      // or null; ignore any other provider field
  "debounce_seconds": 15,
  "bo_mute_hours": 0,
  "auto_reply_texts": ["…"],            // null when none
  "router_enabled": false,
  "default_flow_id": "",
  "business_hours": {}                  // {} when none; holiday_country is NOT here
}
```

All PATCH routes below: scope `settings:write`, answer **204 with no body**,
400 `body invalido` on malformed JSON. GET: scope `settings:read`.

### `/debounce-settings`

`{"debounce_seconds": 15}` — integer 0-300. How long the agent waits after
the contact's last message before answering, so a burst of short messages
gets one reply. `0` = answer each message immediately. Out of range → 422
`debounce_seconds must be between 0 and 300 (0 disables debounce)`. An
account that never set it uses the platform default (15 unless Suelta
changed it): read it, do not assume.

- Low values answer faster but reply to half-written thoughts; high values
  feel slow. Voice-heavy or "writes in ten lines" audiences want more.
- Emoji triggers wait this long before the first message.
- **Instant button taps.** By default a tap on a reply button waits the same
  window as text. Suelta can make taps skip the wait on an account, so a
  long window for text does not slow button-driven flows. That switch is not
  on the API: **Suelta's team must enable "botones al instante" — ask
  support.** If it is going to be used, have it enabled first and raise
  `debounce_seconds` afterwards.

### `/bo-mute-settings`

`{"bo_mute_hours": 0}` — integer 0-168. Hours the agent stays silent on a
conversation after the owner writes in it from the app; `0` (default) = no
auto-mute beyond dropping the current turn. Out of range → 422
`bo_mute_hours must be between 0 and 168`.

Use it when the owner's team attends by hand part of the day and the
assistant must not jump back in mid-conversation ("si yo contesto, que el
asistente no se meta por 4 horas"). The owner un-mutes one chat early with 🛎️.

### `/auto-reply-settings`

`{"auto_reply_texts": ["Gracias por escribir a Óptica Mirador. En un momento te atendemos."]}`

The exact texts of the WhatsApp Business app's automatic messages (away,
greeting). A message from the app matching one of them is ignored: not
stored, mutes nothing, does not silence the agent.

- Up to 10 entries, 500 characters each (422 `too many auto_reply_texts
  entries` / `an auto_reply_texts entry is too long`). Entries are trimmed;
  blank ones dropped. `[]` clears. The list is replaced whole.
- Matching ignores emojis and collapses whitespace and line breaks; the rest
  must be identical, so copy the text from the app, do not retype it.
- An entry that is only emojis never matches anything.
- Only text messages are compared.

### `/business-hours-settings`

```jsonc
{
  "business_hours": {
    "mon": {"ranges": [{"from": "08:00", "to": "12:00"}, {"from": "14:00", "to": "18:00"}]},
    "tue": {"ranges": [{"from": "08:00", "to": "18:00"}]},
    "sat": {"ranges": [{"from": "09:00", "to": "13:00"}]}
  },
  "holiday_country": "CO"
}
```

- Day keys: `mon` `tue` `wed` `thu` `fri` `sat` `sun`. A day left out is
  closed.
- Each day: 1-10 ranges, `HH:MM` 24-hour, `from` strictly before `to`, no
  overlaps (so no range across midnight). The flat form
  `{"from":"08:00","to":"18:00"}` per day is also accepted. Invalid → 422.
- `holiday_country`: `""` (off) or `"CO"`, the only country supported. When
  set, that country's public holidays count as closed all day. Other code →
  422.
- **PATCH replaces both fields.** Leaving `holiday_country` out turns
  holidays off; leaving `business_hours` out (or `{}`) clears the schedule.
  Always GET, modify, send the whole object.
- Times are in the account's timezone (America/Bogota unless Suelta set
  another; not editable by API).

Who uses it:

| Tool | Use |
|---|---|
| `check_business_hours` | Returns `is_open`, `next_open_at`, `next_open_label`, `timezone` and the whole `schedule`, so the model answers "¿a qué hora abren?" from data instead of from the prompt |
| `handoff_message` | Sends `in_hours_message` or `out_of_hours_message` depending on whether now is inside the schedule |

With no schedule stored both tools consider the business **closed, always**:
a `handoff_message` flow will only ever send the out-of-hours text. Set the
hours before publishing a flow that uses either tool, and do not repeat the
schedule in the instructions — it drifts.

This is not `operating_hours`. `operating_hours` (per flow, versioned) decides
whether the flow answers at all; business hours (per account) only feed these
tools.

## Contacts

The contact list does two jobs: it defines `saved`/`not_saved`, and it holds
the block list.

A contact is "saved" when a row with its phone exists, whatever its source:

| `source` | Comes from |
|---|---|
| `meta_agenda` | the address book of the WhatsApp Business app (coexistence), kept in sync |
| `manual` | `POST /contacts`, or the owner's ⛔ on someone not yet listed |
| `csv` | `POST /contacts/import` |

`list_type`: `none` (default) · `blocked` (messages from this number are
dropped: not stored, never answered) · `allowed` (accepted and stored, no
effect today).

| Method | Path | Scope | Body → response |
|---|---|---|---|
| GET | `/contacts?filter=&q=&limit=&after=` | contacts:read | → `{"contacts":[{"phone","name","list_type","source","synced_at"?,"updated_at"?}],"next_cursor"}` |
| POST | `/contacts` | contacts:write | `{"phone","name","list_type"?}` → 201 the contact |
| PATCH | `/contacts/{phone}/list` | contacts:write | `{"list_type"}` → 200 `{"phone","list_type"}` |
| PATCH | `/contacts/list` | contacts:write | `{"list_type"}` → 204. **Every contact of the account** |
| DELETE | `/contacts/{phone}` | contacts:write | → 204 |
| POST | `/contacts/import` | contacts:write | multipart, field `file` → `{"imported","skipped_duplicates","skipped_invalid"}` |
| POST | `/contacts/sync` | contacts:write | no body → `{"synced_at","already_synced"}` |

- **List**: `filter` is empty, `blocked` or `allowed` (else 400). `limit`
  1-100, default 50. Page by passing `next_cursor` as `after` until it comes
  back empty. `q` (≤ 100 characters) searches name and phone,
  case-insensitive, returns at most 200 matches in one shot and no cursor.
- **Add**: `name` required; `phone` must normalize (below); `list_type`
  defaults to `none`. 409 if the number is already listed — then use the
  PATCH.
- **PATCH one**: 404 `Contacto no encontrado` if it is not listed (add it
  first). Setting `none` on a contact the owner blocked with ⛔ lifts that
  block too.
- **PATCH all**: there is no filter. `{"list_type":"blocked"}` silences the
  assistant for the whole list; `{"list_type":"none"}` also lifts every ⛔
  block. Confirm with the user in those words.
- **Delete**: the number becomes `not_saved` again. It does not lift a ⛔
  block (once the row is gone, only 🛎️ on the chat does).
- **Sync**: asks WhatsApp for the Business app's address book; contacts
  arrive in the background as `meta_agenda`. It runs once per account: later
  calls return the first `synced_at` with `already_synced:true` and do
  nothing. 422 if WhatsApp is not connected; 502 if WhatsApp refuses.

### CSV import — read before using

- Format: a Google Contacts export. Header row with `Name` (or
  `First Name` / `Middle Name` / `Last Name`) and at least one column named
  `Phone 1 - Value`, `Phone 2 - Value`, … One contact per phone found. Max
  10 MB.
- A number without `+` is assumed Colombian and gets `+57`. Any other
  country must carry its `+` and country code in the file.
- **Every imported number is stored as `blocked`**, and a number that already
  existed is switched to `blocked` and renamed. The import exists to tell the
  assistant "do not answer these people" (family, suppliers, staff). It is
  not a way to load customers for a `saved` audience: imported contacts are
  never answered until their `list_type` is set back to `none`.
- `imported` counts numbers that were new; `skipped_duplicates` the ones
  already listed (still blocked by this call) or repeated in the file;
  `skipped_invalid` the unparseable ones.
- It is a file upload: `api.mjs POST /contacts/import --file contactos.csv`
  (the script caps files at 5 MB; for a larger one send the user to the web
  app's contacts page).

To load customers so a `saved` flow serves them, use `POST /contacts` per
number (default `list_type:"none"`).

### Phone numbers

- Send E.164 with `+` and country code: `+573001234567`. Spaces, hyphens,
  dots and parentheses are stripped; a number without `+`, with a second
  `+`, or with fewer than 7 digits → 400 `Numero de telefono invalido`.
- In a URL path encode the plus: `/contacts/%2B573001234567/list`. In a query
  string write `phone=%2B57…`.
- WhatsApp's own id for a number can differ from what people dial (Mexico
  adds a `1` after the country code, Argentina a `9`). `saved`/`not_saved`
  and the block list compare against the number as WhatsApp reports it, so
  store that form (it is the `contact_phone` you see in `/agent-events` and
  conversations, with a `+` in front).
- Canary allowlists compare the same way, ignoring the `+`.

### Contacts without a visible number

WhatsApp can deliver a contact identified only by a user id and a username,
with no phone. What that means here:

- They are never `saved` (they match `not_saved` and `all`), cannot be put on
  a canary allowlist, and cannot be added, blocked or looked up through
  `/contacts` or `/enrollments`, which are keyed by phone.
- The owner's ⛔ and 🛎️ work on them.
- `contact_phone` is empty in their events.
- Test-chat accepts `contact_bsuid` instead of `contact_phone` (one of the
  two is required) and an optional `contact_username`, to rehearse a flow
  for such a contact.

## Enrollment lookup and removal

For integrations that enroll by phone with `POST /messages/template` and need
to find their way back. There is no "list all enrollments" route; you ask
about one number.

| Method | Path | Scope | Response |
|---|---|---|---|
| GET | `/enrollments?phone=%2B57…` | events:read **and** contacts:read | the enrollment that governs the contact now |
| DELETE | `/enrollments/{phone}` | messages:send | 204, idempotent |
| GET | `/conversations/lookup?phone=%2B57…` | events:read **and** contacts:read | `{"conversation_id","provisional"}` |

```jsonc
// GET /enrollments — enrolled
{"enrolled": true, "flow_id": "c92e0f55-…",
 "expires_at": "2026-11-30T15:00:00Z", "created_at": "2026-11-29T15:00:00Z",
 "source": "api",                  // "api" | "reaction" | "referral:…"
 "meta_data": {"pedido": "A-1042"} // only when the send carried it
}
// not enrolled, or expired
{"enrolled": false}
```

- It reports what the serving decision would pin (rule 7): a live trigger
  (`source:"reaction"`) first, else the most recent live enrollment.
- `phone` missing → 400 `phone is required`; not E.164, or longer than 15
  digits → 400 `invalid phone: expected E.164 with +`.
- **DELETE** takes the number out of its flow: the next message from the
  contact goes through the normal decision. It sends nothing and mutes
  nothing. It removes every enrollment of that number except a trigger one
  (`reaction`), which survives it.
- **Lookup** always answers 200, even for a number nobody has written to;
  `GET /conversations/{id}` is what tells you whether the conversation
  exists (404). `provisional:true` means the contact has not written yet:
  the id is where a template sent to that number is stored, and it **changes**
  to a final id the first time the contact writes. Re-run the lookup instead
  of caching a provisional id.

## Don'ts

- Don't enable two flows for the same audience and expect a split. Use an
  experiment.
- Don't rely on `description` or `min_confidence` to route by topic.
- Don't put a canary on a variant, change a variant's audience, or disable
  the losing variant before deleting the experiment.
- Don't delete and recreate an experiment to "reset the numbers"; the split
  changes and the counters do not reset (they are per flow, per day).
- Don't read `contacts_not_attended: 0` under `flow_id` as a result.
- Don't import a customer CSV to build a `saved` audience: it blocks them.
- Don't `PATCH /contacts/list` without the user understanding it touches
  every contact.
- Don't PATCH `/business-hours-settings` with only one of its two fields.
- Don't choose a trigger emoji the owner uses in everyday reactions.
- Don't promise the user instant button taps; that is Suelta's switch.
