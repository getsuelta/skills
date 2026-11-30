# Prompt architecture: core + routed service scripts

How to build a flow whose prompt is NOT one long text: a short, stable core
(`instructions`), one script per service (`instruction_blocks`), a router that
loads only the script the turn needs (`turn_hooks.pre_turn` → `route`), tools
scoped per script, and a deterministic layer for button taps (`on_tap`).

Complete, valid example:
[assets/flow-routed-blocks.json](../assets/flow-routed-blocks.json).

All of this is JSON on the flow — there is no visual editor for it. Paths are
relative to `/api/me` (or the administered account, with `--account`).

## Read this first: everything here works on any account

Every field below is accepted and validated on `POST /flows` and
`PUT /flows/{id}/draft` with a normal key (`flows:write`), and runs on any
account once the flow says so. Nothing needs to be requested from Suelta.

| Piece | Runs when |
|---|---|
| `instruction_blocks` | always; without a `route` step every block loads on every turn |
| `turn_hooks` (`pre_turn` incl. `route`, `post_turn`) | `turn_hooks.enabled` is `true` |
| `agent_resilience` (`tool_errors_to_model`, `max_iterations_fallback`, `max_iterations`) | the block is present |
| `context_ids` on tool parameters, `{contexto.…}` in tools | a matching `pre_turn` step exists and `turn_hooks.enabled` is `true` |
| `on_tap` | always |
| `requires_agent_text` on a tool | always |
| `{{meta_…}}`, `{{estado_…}}` in `instructions` | always |
| `POST /flows/context-preview`, `POST /flows/on-tap/eval` | always |

Two things to keep in mind before switching hooks on:

- **Hook addresses must be public.** `pre_turn` steps and `post_turn`
  destinations only reach public internet addresses; a URL that points at a
  private or local address fails as a transport error. The business's system
  must be reachable from the internet (https recommended).
- **Hooks cost and act for real.** A `route` step and a `post_turn`
  extraction are extra model calls on every turn (the account's own key on
  self-service). `post_turn` destinations write to the business's system in
  production; in test-chat they follow `turn_hooks.sandbox` — keep
  `"dry_run"` until the user asks for real writes.

**Check that routing is running**: one test-chat turn on a flow with
`turn_hooks.enabled: true` and at least one `await` step returns a
`turn_hooks` object, and `blocks.routed` is `true` when the router chose
with confidence. No `turn_hooks` key means `enabled` is `false` or the draft
you are testing does not carry the block.

## When to split (and when not to)

Keep one prompt when the business has one service, or the whole prompt is
short. Split when:

- there are 3+ services with their own steps, prices and closing rules;
- rules of one service leak into another ("asks for the vaccination card when
  the contact wants a haircut");
- a tool is being called in the wrong service;
- the prompt is long enough that every turn pays for text it does not use.

Order of adoption that never breaks a live flow:

1. Move each service script into a block. No router yet → all blocks load;
   behaviour equals the old prompt. Test, publish.
2. Add the `route` step with `"shadow": true` (it decides and reports, but
   everything still loads). Watch decisions in test-chat and in
   `blocks_routed` events.
3. Set `shadow` to `false`.

## The pieces

```
inbound message
  ├─ button tap + flow has on_tap ──► rules decide, no model call ──► reply
  │                                   (kind "llm" hands the turn to the model)
  └─ otherwise
       pre_turn steps (parallel): http_request → contact context
                                  llm          → structured value
                                  route        → which blocks load
       model turn: instructions (core)
                   + loaded blocks ("always" + routed + their "requires")
                   + contact context
                   tools = tools no block declares + tools of loaded blocks
       reply sent
       post_turn (after the reply): extractor → reconciler → sinks
```

Everything is fail-open: a step that fails, times out or is unsure never
blocks the reply — the turn falls back to "load everything".

## `instruction_blocks`

Top-level array on the flow. Versioned (draft → publish → revert).

```jsonc
"instruction_blocks": [
  {
    "id": "hotel",                       // ^[a-z0-9_-]{2,40}$, unique; "ninguno" is reserved
    "title": "Hotel (hospedaje con noche)",   // printed as the script heading
    "description": "El contacto quiere dejar al perro una o más noches…",
                                         // WHEN it applies — this is what the router reads
    "body": "1. Antes de hablar de precios consulta tarifas_hotel.\n2. …",
    "tools": ["tarifas_hotel", "cierre_reserva_hotel"],   // optional
    "requires": ["guarderia"],           // optional: other block ids that load with this one
    "always": false                      // optional: true = loads every turn, never routed
  }
]
```

| Rule | Value |
|---|---|
| Blocks per flow | max 12 |
| `body` | required; max 40 000 characters each, 120 000 in total |
| `title`, `description` | required on every block (also on `always` blocks) |
| `tools` | each must be a tool of this flow; no duplicates; not an engine tool (`contexto_del_contacto`, `no_responder`, `no_grounding_needed`) |
| `requires` | existing block ids; not itself; not an `always` block; no duplicates. Applied transitively |

**How a turn picks blocks.** With a confident, non-shadow route decision:
`always` blocks + chosen blocks + everything they `require`, in flow order.
In every other case (no route step, hooks not enabled on the flow, step failed or timed
out, `shadow`, low confidence) ALL blocks load.

**What the model reads.** The core stays as the system prompt. The loaded
blocks follow it as one section headed `# GUIONES DE SERVICIO`, each block as
`## <title>` + body, with a line telling the model the core wins on conflict.
Write the core so it makes sense with any subset of blocks.

**Tools per block.** Applied only on a routed turn, and only if at least one
block declares `tools`:

- a tool that NO block declares is always callable (shared tools: business
  data, handoff);
- a tool declared by blocks is callable only when one of those blocks is
  loaded. Declare a tool in several blocks to share it between them.

Gotchas:

- A tool with `force_grounding: true` is still offered on the first model call
  of every turn, loaded block or not. Do not force a block-scoped tool unless
  you want that.
- Blocks reference tools by `name`. Deleting a tool through
  `DELETE /flows/{id}/draft/tools/{toolID}` removes it from every block for
  you; **renaming** one does not — the next save answers 400
  `instruction_blocks[i].tools: "x" is not a tool of this flow`. Update both
  in the same draft.
- `{{meta_…}}` / `{{estado_…}}` references are read from `instructions` only.
  Put them in the core, not in a block body.

## `turn_hooks`

```jsonc
"turn_hooks": {
  "enabled": true,          // false is valid: prepare now, switch on in a later publish
  "pre_turn":  { "steps": [ /* max 8 */ ] },
  "post_turn": { /* optional, see below */ }
}
```

Versioned like tools. Never runs on a turn handled by `on_tap` (not even when
the rule hands the tap to the model). Runs in test-chat with the same account
switch as production.

### `pre_turn` steps — common fields

| Field | Rule |
|---|---|
| `name` | `^[a-z][a-z0-9_]{0,31}$`, unique. Output lands in the contact context under this key |
| `type` | `http_request` \| `llm` \| `route` |
| `mode` | `await` (blocks the turn, feeds the context) \| `fire_and_forget` (launched after the reply is sent; output discarded). `llm` and `route` must be `await` |
| `timeout_ms` | 0 = default (1500; 2500 for `route`); max 3000 |
| `run_if` | optional expression → bool over `contacto`, `contexto`. False → step `skipped` |
| `depends_on` | names of EARLIER `await` steps. The step waits for them and is skipped unless all ended `ok` |
| `transform` | expression over `response`, `contacto`, `contexto`. Required for `http_request`, optional for `llm`, forbidden for `route` |

`await` steps run in parallel. The whole `pre_turn` phase has a 4-second
budget; a step still running then is recorded as `timeout` and dropped. All
that time is added to the reply latency — keep `await` steps few and fast.

### `route` — pick the blocks for this turn

```jsonc
{
  "name": "guion", "type": "route", "mode": "await",
  "route": {
    "model": "",              // "" = platform default (gpt-6-luna)
    "window": 6,              // last N messages the router sees. 0 = 6; max 20
    "confident_at": 0.5,      // 0..1; 0 = 0.5. Below it → load every block
    "candidate_at": 0.2,      // 0..1; 0 = 0.2. Non-chosen blocks at or above it also load
    "shadow": false,          // true = decide and report, still load every block
    "use_ad_context": true,   // also show the router the ad the contact tapped
    "instructions": "…"       // optional business guidance, max 2000 characters
  }
}
```

- Needs at least **2 routable blocks** (blocks without `always`), else 400
  `route requiere al menos dos bloques enrutables`.
- One extra model call per turn (a single-choice classification). On a
  self-service account it spends the account's own model key, and it needs an
  OpenAI key on the account: without one the step ends `skipped`
  (`decisions_unsupported`) and every block loads.
- **What the router sees:** each routable block as `title. description`, plus
  a built-in extra choice `ninguno` ("no service script applies": greetings,
  courtesy, a loose fact with no context, payments, asking for a person); the
  last `window` messages (each trimmed to 400 characters; internal notes
  excluded); the outputs of the other `await` steps; with `use_ad_context`,
  the headline and text of the ad the contact came from; and the contact's
  current message.
- Built-in rule: the service the conversation was already about stays active
  when the last message is just a fact, a "sí" or a "gracias"; a clear switch
  to another service wins.
- **Outcome**, stored in the context under the step name:

```json
{"bloques": ["hotel"], "eleccion": "hotel", "confianza": 0.83,
 "probabilidades": {"hotel": 0.83, "guarderia": 0.11, "peluqueria": 0.02, "ninguno": 0.04},
 "shadow": false, "motivo": "", "input_tokens": 1430}
```

| Decision | Blocks loaded |
|---|---|
| confidence < `confident_at`, or the router declined | all (`bloques: null`, `motivo: "baja_confianza"`) |
| choice is a block | that block + every block with probability ≥ `candidate_at` (+ `always`, + `requires`) |
| choice is `ninguno` | only blocks with probability ≥ `candidate_at` — usually none: core + `always` blocks, and no block-scoped tool |
| `shadow: true` | all |
| step failed / timed out / skipped | all |

`use_ad_context` exists for one failure: a lead from an ad whose first message
is generic ("Hola", the ad button text). Without it the router only sees that
message, picks `ninguno`, and the model answers with no script and no
service tools. Say in `route.instructions` which service each kind of ad maps
to.

### `http_request` — fetch context from the business's system

```jsonc
{
  "name": "ficha", "type": "http_request", "mode": "await", "timeout_ms": 1500,
  "http": {
    "method": "GET",
    "url": "https://crm.example.com/api/tutores?telefono={contact_phone}",
    "fallback_url": "https://crm.example.com/api/tutores?contacto={contact_id}",
    "headers": {"Accept": "application/json"}
  },
  "transform": "{tutor: response.tutor, perros: map(response.perros ?? [], {{id: #.id, nombre: #.nombre, raza: #.raza}})}"
}
```

- `method`: `await` → `GET` only. `fire_and_forget` → `GET` or `POST` (no
  request body).
- URL placeholders, `{name}` or `{{name}}`, always percent-encoded:
  `contact_phone` (E.164 with `+`), `contact_id`, and `contexto.<step>.<path>`
  where `<step>` is listed in `depends_on`. Only in the path, query or
  fragment — never in scheme, host or port. Must be an absolute http(s) URL.
- `fallback_url` is tried when `url` has a placeholder with no value (a
  contact with no known phone). If that one cannot be filled either, nothing
  is sent (`error` / `missing_var`).
- One attempt, no retries. Non-2xx → `error` / `http_<status>`. Response over
  256 KiB → `error` / `too_large`. A non-JSON body reaches `transform` as a
  string.
- `transform` is required; use `"response"` to keep the body as is. Trim it:
  whatever it returns is shown to the model on every turn.
- `headers` are literal values stored with the flow; `{{secret.…}}` is
  rejected. A credential header is the business's own secret: never ask for it
  in the conversation. Write a placeholder in the payload file and have the
  user fill the value in on their machine before the `PUT`.
- Cross-host redirects drop all headers.

### `llm` — a small structured classification before the turn

```jsonc
{
  "name": "animo", "type": "llm", "mode": "await", "timeout_ms": 3000,
  "llm": {
    "model": "gpt-5.6-luna",                      // required
    "prompt": "Clasifica el tono del último mensaje del contacto.",   // required, max 8000 bytes
    "input": "{mensaje: mensaje, tutor: contexto.ficha?.tutor?.nombre}",   // optional expression
    "schema": {"type": "object",
               "properties": {"tono": {"type": "string", "enum": ["tranquilo", "molesto", "urgente"]}},
               "required": ["tono"], "additionalProperties": false}
  },
  "transform": "response.tono"                    // optional
}
```

Without `input` the model receives `{conversacion, mensaje, contexto}`.
`input` may use `conversacion`, `mensaje`, `contacto`, `contexto`. Output that
is not JSON or breaks the schema → status `invalid`. Spends the account's own
model key on a self-service account. Prefer `route` when all you need is "which
service".

**Schemas** (`llm.schema`, `extractor.schema`) accept only: `type` (required
on every node; a string or a list, `null` allowed), `properties`, `required`,
`items`, `enum`, `additionalProperties: false`, `description`, `title`. Any
other keyword is a 400 — nothing is silently ignored. Root must be
`"type": "object"`. Max 16 KB, 8 levels deep, 200 properties in total.

### The contact context

Every `await` step writes its value under its `name`; `_estado` holds each
step's status:

```json
{"ficha": {"tutor": {"id": "t_81", "nombre": "Laura"}, "perros": [{"id": "p_12", "nombre": "Max", "raza": "beagle"}]},
 "guion": {"bloques": ["hotel"], "eleccion": "hotel", "confianza": 0.83, "…": "…"},
 "_estado": {"ficha": "ok", "guion": "ok"}}
```

Statuses: `ok` | `timeout` | `error` | `skipped` | `invalid`. A step that did
not end `ok` leaves only its status, never a stale value.

**How the model gets it.** There is no `{{contexto.…}}` substitution in
`instructions`. The whole context is handed to the model at the start of the
turn as the result of a built-in tool, `contexto_del_contacto` (reserved name;
do not create a tool called that). Refer to it in the prompt by name: "Si el
contexto del contacto trae un perro registrado, salúdalo por su nombre". When
a step failed, the context carries `_aviso` naming the sources that could not
be read and telling the model not to assert facts from them.

**In `http_request` tools** (only that type):

| Where | Form | Missing value |
|---|---|---|
| tool URL | `{contexto.ficha.tutor.id}` — single braces | the call fails closed; nothing is sent |
| tool `body_template` | `"{{contexto.ficha.tutor.nombre}}"` — double braces. A whole-string leaf becomes the typed value | `null` / empty, and a `tool_metadata_missing` event |

The first segment must be an `await` step of the flow, or the save answers
400. The wrong brace style for the place is also a 400.

**`context_ids` — the model can only pass ids that exist.** On a top-level
`string` or `number` parameter:

```jsonc
{"name": "perro_id", "type": "string", "required": true,
 "description": "Id del perro, tomado del contexto del contacto.",
 "context_ids": "ficha.perros.id"}     // dotted path; arrays are flattened
```

If the model sends a value that is not at that path, the tool does not run;
the model is told the id does not belong to this contact, and a
`tool_id_rejected` event is recorded. This is what stops an invented or
copied-wrong id from reaching the business's system.

A `groundable` tool cannot reference `contexto.*`, `contact_phone`,
`contact_id` or `contact_username` (400): its output is replayed to every
conversation.

### `post_turn` — write what the contact said back to the business's system

Runs after the reply was sent, so it adds no latency. It never writes to the
contact. Three stages: an **extractor** (a model call) turns the conversation
into facts; a **reconciler** (pure rules, no model) compares them with the
contact context and decides actions; **sinks** send those actions over HTTP.

```jsonc
"post_turn": {
  "run_if": "contexto._estado.ficha == 'ok'",   // optional → bool over contacto, contexto
  "max_messages": 60,                            // 0 = 60; max 200
  "sandbox": "dry_run",                          // test-chat only: off | dry_run (default) | write
  "extractor": {
    "model": "gpt-5.6-luna",
    "rules": "El tutor es la persona que escribe. Un perro solo se registra si el contacto dijo su nombre.",
    "schema": {"type": "object", "properties": {
      "tutor":  {"type": "object", "properties": {
                   "ref": {"type": ["string", "null"]}, "nombre": {"type": ["string", "null"]}}},
      "perros": {"type": "array", "items": {"type": "object", "required": ["nombre"], "properties": {
                   "ref": {"type": ["string", "null"]}, "nombre": {"type": "string"},
                   "raza": {"type": ["string", "null"]}, "peso_kg": {"type": ["number", "null"]},
                   "alergias": {"type": ["string", "null"]}}}},
      "dudas":  {"type": "array", "items": {"type": "string"}}}}
  },
  "entities": [
    {"name": "tutor", "extraction_path": "tutor", "context_path": "ficha.tutor",
     "cardinality": "one", "id_field": "id", "fields": {"nombre": "crear"}},
    {"name": "perro", "extraction_path": "perros", "context_path": "ficha.perros",
     "cardinality": "many", "id_field": "id", "match_by": ["nombre"], "parent": "tutor",
     "fields": {"nombre": "crear", "raza": "completar", "peso_kg": "completar", "alergias": "avisar"}}
  ],
  "sinks": [
    {"name": "crear_tutor", "entity": "tutor", "actions": ["crear"], "mode": "await",
     "http": {"method": "POST", "url": "https://crm.example.com/api/tutores"},
     "body_template": {"nombre": "{{accion.fields.nombre}}", "telefono": "{{contacto.phone}}",
                       "referencia": "{{accion.referencia}}"},
     "id_from": "response.id"},
    {"name": "guardar_perro", "entity": "perro", "actions": ["crear", "completar"], "mode": "await",
     "http": {"method": "POST", "url": "https://crm.example.com/api/tutores/{ids.tutor}/perros"},
     "transform": "{perro_id: accion.target_id, datos: accion.fields, referencia: accion.referencia}"}
  ]
}
```

**Extractor.** `model` required; `rules` max 8000 bytes, appended to three
built-in rules: record only what the contact said; `ref` may only be an id
present in the contact context; when unsure who an entity is, do not set `ref`
and do not create it — describe it in `dudas`. It reads the last
`max_messages` messages, the context (fetched again), the files the contact
just sent, and today's date. Spends the account's own model key on a
self-service account, once per turn.

**Entities** (1 to 8). What the reconciler manages.

| Field | Rule |
|---|---|
| `name` | `^[a-z][a-z0-9_]{0,31}$`, unique |
| `extraction_path` | a top-level property of `extractor.schema`: an object (`one`) or an array of objects (`many`) |
| `cardinality` | `one` \| `many` |
| `context_path` | where the existing record(s) sit in the context; must start with an `await` step. Omit → the entity never exists yet |
| `id_field` | required with `context_path` |
| `match_by` | `many` only; must be keys of `fields`. Used to match an extracted item to an existing one when it has no `ref` (case, accents and spacing ignored) |
| `parent` | another entity; no cycles. Parents are written first |
| `fields` | at least one; each must be declared in the schema. Value = policy |

If the schema item has a `ref` property it must be a string.

| Policy | Meaning |
|---|---|
| `crear` | identifies a new entity; it may be created with this field |
| `completar` | filled only when the existing value is empty |
| `avisar` | never written; only reported |
| `nunca` | ignored |

**No path overwrites a non-empty value.** A different value becomes a conflict
reported under an `avisar` action. Action kinds: `crear`, `completar`,
`avisar`, `rechazar` (a `ref` not in the context, or nothing to create with),
`duda`.

**Sinks** (max 12). One HTTP write per `crear` / `completar` action of its
entity.

| Field | Rule |
|---|---|
| `name` | `^[a-z][a-z0-9_]{0,31}$`, unique |
| `entity` | a declared entity |
| `actions` | non-empty subset of `crear`, `completar` |
| `mode` | `await` \| `fire_and_forget` |
| `http.method` | `POST` \| `PUT` \| `PATCH`. `fallback_url` not allowed here |
| `http.url` placeholders | `contact_phone`, `contact_id`, `accion.<field>`, `ids.<entity>`, `contexto.<step>…` |
| body | exactly one of `body_template` (a JSON object; `"{{path}}"` as a whole string becomes the typed value; max 64 KB) or `transform` (expression → object) |
| `run_if` | optional expression → bool |
| `id_from` | optional expression over `response` → string or number: the id of what was just created |
| `timeout_ms` | 0 = 2000; max 3000 (per attempt) |
| `max_attempts` | 0 = 2; max 2. Retries on network errors, 429 and 5xx only |

Variables in sink expressions and `body_template` paths: `extraccion`,
`contexto`, `acciones`, `accion` (`entity`, `kind`, `target_id`, `fields`,
`existente`, `conflicts`, `referencia`), `contacto` (`phone`, `id`, `name`,
`username`), `ids`, `destinos` (`<sink>.status`, `<sink>.id`),
`conversation_id`.

- `ids.<x>` may only name the sink's own entity, its parent, or the entity of
  an earlier sink; `destinos.<x>` only an earlier sink; both with a literal
  name.
- A sink that creates an entity which is the `parent` of another must be
  `await` and must declare `id_from` — the child needs that id.
- Every request carries an `Idempotency-Key` header equal to
  `accion.referencia` (stable for the same conversation, entity and values).
  The receiving system should deduplicate on it: `post_turn` runs every turn
  and reads the whole conversation again.
- Timing: the extractor has 6 seconds, the whole phase about 12. On a long
  turn it may be cut short or skipped; the next turn picks the facts up.

**Skip reasons** (`post_turn_skipped` events, `turn_hooks.post_turn.skipped`
in test-chat): `no_contact_input`, `sandbox_off`, `superseded` (a newer
message arrived), `run_if_false`, `run_if_error`, `extractor_failed`,
`extraction_invalid`, `budget_insufficient`, `truncated`, `flow_not_found`.

### Expressions in hooks

`run_if`, `transform`, `llm.input`, `id_from` are single expressions, max
2000 bytes. Syntax by example:

```
contexto.ficha?.tutor != nil                      // ?. when a key may be absent
contexto._estado.ficha == 'ok'
len(contexto.ficha.perros) > 0
response.items[0].id
response.total ?? 0
filter(response.items, #.estado != 'cancelada')   // # is the current element
map(response.perros, #.nombre)
{tutor: response.tutor, total: len(response.perros)}             // object literal
map(response.perros, {{id: #.id, nombre: #.nombre}})             // object per element: DOUBLE braces
any(acciones, #.kind == 'crear')
```

| Where | Variables | Must return |
|---|---|---|
| step `run_if`, `post_turn.run_if` | `contacto`, `contexto` | bool |
| step `transform` | `response`, `contacto`, `contexto` | anything but null |
| `llm.input` | `conversacion`, `mensaje`, `contacto`, `contexto` | anything |
| sink `run_if` / `transform` | the sink variables above | bool / object |
| sink `id_from` | `response` | string or number |

Gotchas:

- Reading a field of something absent is an error, not `null`
  (`contexto.ficha.tutor` when `ficha` failed). Use `?.`. A step whose
  `run_if` errors does not run.
- Inside `map(…)` a single `{…}` is the function body, so
  `map(list, {id: #.id})` is a 400. Use `{{…}}`.
- Any other variable name is a 400 at save time.
- Not available: clock and date functions, sorting and grouping, base64,
  `repeat`. Available: `filter`, `map`, `all`, `any`, `none`, `one`, `find`,
  `count`, `sum`, `reduce`, `len`, `first`, `last`, `take`, `keys`, `values`,
  `join`, `split`, `replace`, `upper`, `lower`, `trim`, `string`, `int`,
  `float`, `round`, `min`, `max`, `uniq`, `concat`, `flatten`, `toJSON`,
  `fromJSON`, `matches`, `contains`, `startsWith`, `endsWith`, `in`, `??`.
- Size caps per evaluation: 64 KiB per string built, 256 KiB of result.

## `agent_resilience`

```jsonc
"agent_resilience": {
  "tool_errors_to_model": true,      // default false
  "max_iterations_fallback": true,   // default false
  "max_iterations": 7                // 0/absent = 5; allowed 1..10
}
```

| Option | Effect |
|---|---|
| `tool_errors_to_model` | A failing `http_request`, `upload_document` or `collection_match` tool no longer aborts the turn: the model receives `{"ok": false, "error": "<category>", …}` and answers anyway (apologize, retry, hand off). Categories: `http_status`, `transport`, `invalid_arguments`, `transform`, `missing_context` |
| `max_iterations_fallback` | When the per-turn cap is hit, the contact gets a fixed apology asking to repeat the message, instead of silence. The turn still counts as not attended. In test-chat you get the real error instead |
| `max_iterations` | Model calls allowed per turn. A script that chains several tools before answering (data → register → quote → text) can need more than 5 |

Independent options. `tool_errors_to_model` and `max_iterations_fallback`
need the same account switch as `turn_hooks` and never apply on an `on_tap`
turn. `max_iterations` needs no switch: it applies as soon as the version is
published. Raising it is a safety net: if a turn routinely needs 7 calls, fix
the script or the tools.

## `on_tap` — deterministic replies to button taps

When the inbound message is a **button tap** and the flow has `on_tap`, the
rules run first: no model call, no waiting on any HTTP. Use it for button
cascades (surveys, menus) where the next step is fixed. No account switch.

Taps come from: quick-reply buttons of a template, buttons sent by a
`reply_buttons` tool (ids are positional: `btn_1`, `btn_2`, `btn_3` — match
those by `tap.title`), and buttons sent by `on_tap` itself (ids you choose).
The `reply_buttons` tool is documented in [tools.md](tools.md).

```jsonc
"on_tap": {
  "rules": [                         // 1..30, first match wins
    {"id": "quiere_persona",
     "when": "tap.id == 'svc_persona' || tap.title contains 'persona'",
     "then": {"kind": "llm"}},
    {"id": "elige_hotel",
     "when": "tap.id == 'svc_hotel'",
     "then": {"kind": "buttons",
              "body": "¡Perfecto, {{meta_nombre}}! ¿Para cuántas noches sería el hotel?",
              "buttons": [{"id": "noches_1_2", "title": "1 o 2 noches"},
                          {"id": "noches_3_7", "title": "3 a 7 noches"},
                          {"id": "noches_mas", "title": "Más de 7"}]}},
    {"id": "noches",
     "when": "tap.id startsWith 'noches_'",
     "then": {"kind": "text", "text": "Gracias. ¿Me cuentas el nombre y la raza de tu perro?"}},
    {"id": "no_gracias",
     "when": "tap.id == 'svc_ninguno' && len(taps) == 0",
     "then": {"kind": "close", "text": "Entendido. Aquí estamos cuando lo necesites."}},
    {"id": "repetido",
     "when": "any(taps, #.id == tap.id)",
     "then": {"kind": "none"}}
  ],
  "default": {"kind": "llm"},        // optional; absent = {"kind": "llm"}
  "notify": {                        // optional
    "tool": "registrar_toque",       // an http_request tool of this flow
    "body_template": "{\"campana\":\"{{meta_campana}}\",\"boton\":\"{{tap_id}}\",\"titulo\":\"{{tap_title}}\"}"
  },
  "examples": [                      // max 100; they run on every save
    {"name": "hotel", "tap": {"id": "svc_hotel", "title": "Hotel"},
     "meta": {"nombre": "Laura"}, "expect_rule": "elige_hotel"},
    {"name": "noches", "tap": {"id": "noches_3_7", "title": "3 a 7 noches"},
     "taps": [{"id": "svc_hotel", "title": "Hotel"}], "expect_rule": "noches"},
    {"name": "botón del asistente", "tap": {"id": "btn_1", "title": "Peluquería"},
     "expect_rule": "default"}
    // … one per rule
  ]
}
```

**`when`** — expression → bool, max 4096 bytes. Variables:

| Name | Type | Content |
|---|---|---|
| `tap.id`, `tap.title` | string | the button just tapped |
| `meta` | map of strings | metadata of the outbound enrollment, keys WITHOUT the `meta_` prefix (`meta.nombre`). Empty for inbound conversations |
| `taps` | list of `{id, title}` | the contact's earlier taps in this conversation, oldest first, excluding the current one; last 50; limited to the current enrollment |

A typo in a name (`tap.idd`) is a 400 at save time. Clock, date and sorting
functions are not available.

**`then` / `default`** — literal data, not expressions:

| `kind` | Fields | Effect |
|---|---|---|
| `buttons` | `body` (1–1024 characters), `buttons` 1–3 × `{id, title}` | sends an interactive message. `id`: `^[a-z0-9_]{1,64}$`; `title`: max 20 characters, no line breaks, tabs or `\|`, no duplicates |
| `text` | `text` (1–1024 characters) | sends the text |
| `close` | `text`, optional `end_enrollment` (default `true`) | sends the text and releases the contact from the outbound enrollment |
| `llm` | — | hands the turn to the model, with an internal note saying which button was tapped |
| `none` | — | does nothing (swallow a repeated tap) |

Strings accept `{{meta_<key>}}`, `{{tap_id}}`, `{{tap_title}}`; a placeholder
with no value renders empty.

Rule `id`: `^[a-z][a-z0-9_]{0,31}$`, unique; `default` is reserved.

**`notify`** — after the reply is sent, POSTs `body_template` (valid JSON,
same placeholders) using the URL, method and headers of the named
`http_request` tool. Fire-and-forget: the result never changes the reply. It
fires for every resolved rule, including `llm` and `none`.

**Behaviour to know:**

- The same button tapped twice within 60 seconds is ignored.
- Any failure (expression error, send failure) falls back to the model with
  the full history. Once `on_tap` has sent a message, the model is never
  called for that turn.
- `on_tap` turns never run `turn_hooks` — an `llm` rule reaches the model
  unrouted (all blocks loaded).
- **Publish gate:** `POST /flows/{id}/publish` answers 400
  `on_tap.examples: rules without an example: …` unless every rule AND
  `default` is the `expect_rule` of at least one example. Saving a draft only
  requires that the examples you wrote pass.

### POST /flows/on-tap/eval — scope: flows:read

Pure dry run of a (possibly unsaved) config: no model, no send, no `notify`,
nothing stored.

```json
{"on_tap": { "rules": [], "default": {} },
 "tools": [],
 "tap": {"id": "svc_hotel", "title": "Hotel"},
 "meta": {"nombre": "Laura"},
 "taps": []}
```

`on_tap` and `tap.id` are required (400 otherwise). `tools` is optional;
without it `notify` is not checked.

```json
{"matched_rule": "elige_hotel",
 "next": {"kind": "buttons", "body": "¡Perfecto, Laura! ¿Para cuántas noches sería el hotel?",
          "buttons": [{"id": "noches_1_2", "title": "1 o 2 noches"}]}}
```

An invalid config or a failed evaluation still answers **200** with
`{"error": "on_tap.rules[1].when: …"}` — check for `error` before reading
`matched_rule`. `matched_rule` is `"default"` when no rule matched.

## Prompt variables

Per-contact values the model should see WITHOUT putting them in the prompt
text. Opt-in: nothing is shown unless `instructions` cites it.

| Token (in `instructions`) | Shows the model |
|---|---|
| `{{meta_<key>}}` | that metadata key of the outbound enrollment (`<key>`: `^[a-z][a-z0-9_]*$`) |
| `{{meta_*}}` | every metadata key of the enrollment |
| `{{estado_telefono}}` | whether a phone number is known for this contact (`disponible` / `no disponible…`). The only fact today |
| `{{estado_*}}` | every contact-state fact |

- The token is a **reference**, not a text substitution: each turn the model
  receives a separate section listing the values, and a fixed note telling it
  to never show them or the token to the contact. Write
  `Confirma la cita de {{meta_fecha_cita}}`, not a sentence that only reads
  well after substitution.
- Metadata exists only on conversations started with an outbound template
  send that carried `meta_data` (see
  [outbound-enrollment.md](outbound-enrollment.md)). On an inbound
  conversation a cited key shows `(no disponible)` — say in the prompt what to
  do then.
- A malformed name (`{{meta_OrderId}}`) or an unknown fact
  (`{{estado_nombre}}`) is a 400 at save time.
- A cited key the turn does not carry records a `prompt_metadata_missing`
  event with the key names.
- In tools the same metadata is `{{meta_<key>}}` in a `body_template` and
  `{meta_<key>}` (single braces) in a URL; a `groundable` tool cannot use it.
- `{{estado_telefono}}` is how a flow avoids asking for a number the business
  already has, or asks for it only when it is missing.

### POST /flows/context-preview — scope: flows:read

"See what the model will see" for unsaved instructions. Pure: no model call,
nothing stored. No flow id.

```json
{"instructions": "Confirma la cita de {{meta_fecha_cita}}. {{estado_telefono}}",
 "meta_data": {"fecha_cita": "martes 3:00 pm"},
 "has_phone": false}
```

`meta_data` and `has_phone` are optional (`has_phone` absent = `false`, the
contact with no known number). `meta_data` follows the enrollment limits: max
10 keys; key `^[a-z][a-z0-9_]*$`, max 32 characters, no `meta_` prefix; value
max 256 characters; 2 KB in total.

```json
{"refs": ["meta_fecha_cita"], "all": false, "missing": [],
 "block": "CONTEXTO DEL ENROLAMIENTO (valores para las referencias {{meta_…}} de las instrucciones):\n- meta_fecha_cita: \"martes 3:00 pm\"\n\nESTADO DEL CONTACTO:\n- telefono: no disponible — …",
 "contact_state_refs": ["estado_telefono"], "contact_state_all": false}
```

`block` is the exact text the model receives for those two sections (empty
when the instructions cite nothing). `missing` lists cited keys that
`meta_data` did not provide. An invalid reference answers 400 with the same
message a save would give. It previews `instructions` only — not blocks, not
the contact context.

## Tool guard: `requires_agent_text`

```jsonc
{"name": "despedida_informativa", "type": "handoff_message", "return_direct": true,
 "requires_agent_text": "¿Te puedo ayudar con algo más?",   // max 200 characters, not blank
 "…": "…"}
```

The tool only runs if the conversation already holds a message **from the
assistant** containing that text (case, accents and spacing ignored; messages
from the contact or from the business's team do not count). Otherwise nothing
executes, the model is told the tool is unavailable and must answer with text,
and the tool is withdrawn for the rest of the turn.

Use it for tools that are only valid as a second step: a goodbye, a closing
handoff. A prompt rule ("never say goodbye first") is best effort; this is a
hard stop. Works on any tool type, on any account. The text must appear
verbatim in what the assistant says, so quote it in the instructions exactly
as in the guard. Limit: it looks at the history the turn receives (the last 24
hours; up to 7 days where dated history applies).

## What you do not configure

**The business's team writing in the same chat.** When a person of the
business has written in the conversation, every flow — with no setup — gets:
that message shown to the model as a note from the human team, marked as
attending now (their last message is under 30 minutes old) or inactive; and a
built-in tool, `no_responder`, that lets the model send nothing rather than
step on the person. `no_responder` is a reserved tool name. You may add
business-specific rules to the core ("si el equipo ya está atendiendo una
queja, no intervengas"). To test it, send prior messages with
`"role": "business_owner"` (optional `"minutes_ago": 125`) in test-chat; the
response then carries `silent: true` and `silent_reason` when the model chose
not to answer.

**Dated history.** The model reads up to 7 days of the conversation (at most
40 messages), with time markers ("hace 2 días · martes…") inserted by the
platform, not just the last 24 hours. Not on conversations started by the
business (outbound template, emoji trigger, follow-up), and not in test-chat.
Consequences for prompt writing: do not instruct the model to "treat every
conversation as new"; rules like "one closing per conversation" should say
"per day" or "per request", because older closings are now visible.

## Worked example

[assets/flow-routed-blocks.json](../assets/flow-routed-blocks.json) — a
fictional dog centre with three services. Create it with `POST /flows`, or
send its versioned fields to `PUT /flows/{id}/draft`.

| Part | What it shows |
|---|---|
| `instructions` | the core: identity, tone, the rule for a generic first message, what to do when no script is loaded, handoff rule, goodbye rule |
| `instruction_blocks` | `hotel`, `peluqueria`, `guarderia` — each with its own steps and the tools only it uses |
| shared tools | `datos_del_centro` (`static_json`, `groundable`) and `pasar_al_equipo` are declared by no block → callable on every turn |
| scoped tools | each block has its price list (`static_json`) and its closing (`handoff_message`) |
| `despedida_informativa` | declared in all three blocks AND guarded by `requires_agent_text` → never offered on a turn with no script, never the first reply |
| `turn_hooks.pre_turn` | one `route` step, `use_ad_context: true`, business guidance in `route.instructions` |
| `agent_resilience` | `max_iterations_fallback` |

Expected routing:

| Contact says | `eleccion` | Loaded | Service tools callable |
|---|---|---|---|
| "Hola" | `ninguno` | — | none (shared tools only) |
| "¿Cuánto cuesta el baño para un labrador?" | `peluqueria` | `peluqueria` | `servicios_peluqueria`, `cierre_cita_peluqueria` |
| "Viajo en diciembre, ¿lo puedo dejar una semana?" | `hotel` | `hotel` | `tarifas_hotel`, `cierre_reserva_hotel` |
| "Pesa 12 kilos" (after talking about the hotel) | `hotel` | `hotel` | same |
| "¿Dónde quedan?" | `ninguno` | — | none; answered from `datos_del_centro` |

Adapt it, do not write one from scratch: replace the business, keep the shape.
The handoff tools mute the assistant for 120 minutes after closing; change
`also_mute_minutes` to what the business wants.

## Testing routed flows in test-chat

`POST /flows/{id}/test-chat` runs the same pipeline as production: `pre_turn`
(including `route`), block selection, tool scoping, `on_tap`, and `post_turn`
— behind the same account switch. Extra request fields that matter here:

```jsonc
{
  "messages": [{"role": "contact", "content": "Hola"},
               {"role": "agent", "content": "¡Hola! ¿Hotel, peluquería o guardería?"}],
  "user_message": "Quiero más información",
  "contact_phone": "+573001112233",
  "meta_data": {"nombre": "Laura"},              // stands in for outbound metadata
  "ad_referral": {"headline": "Peluquería canina a domicilio",
                  "body": "Baño y corte desde $45.000"},   // stands in for the ad the contact tapped
  "button_id": "svc_hotel"                       // this message is a tap; user_message = the button title
}
```

A prior message that was a tap takes `"button_id"` too
(`{"role": "contact", "content": "Hotel", "button_id": "svc_hotel"}`), so
`taps` sees it. `ad_referral` also accepts `source_type`, `source_id`,
`source_url`, `media_type`, `welcome_message` (each max 512 characters; `body`
max 4000).

Extra response fields:

```jsonc
{
  "response": "…", "return_direct": false,
  "blocks": {"loaded": ["peluqueria"], "routed": true, "shadow": false},
  "tools_called": ["servicios_peluqueria"],      // tools that actually ran this turn
  "tool_errors": ["cotizar_hotel"],              // failed or refused tools (resilience, context_ids, guard)
  "on_tap": {"rule": "elige_hotel", "kind": "buttons"},
  "media": [{"type": "buttons", "text": "…", "buttons": ["1 o 2 noches"], "button_ids": ["noches_1_2"]}],
  "turn_hooks": {
    "contexto": {"guion": {"eleccion": "peluqueria", "confianza": 0.91, "…": "…"}, "_estado": {"guion": "ok"}},
    "pre_turn": [{"name": "guion", "type": "route", "mode": "await", "status": "ok", "latency_ms": 640}],
    "post_turn": {"mode": "dry_run", "extraccion": {}, "dudas": [], "acciones": [], "destinos": []}
  }
}
```

Each key appears only when it applies (`blocks` only on flows with blocks,
`turn_hooks` only when hooks ran).

What differs from production:

| Thing | In test-chat |
|---|---|
| `await` steps | run for real — `http_request` steps hit the real endpoint |
| `fire_and_forget` steps | not sent; reported `skipped` / `sandbox` |
| `post_turn` | runs synchronously and follows `post_turn.sandbox`: `dry_run` (default) extracts and reconciles for real and reports each sink as `planned` with `request_url` and `request_body`, sending nothing; `off` skips it; `write` sends for real |
| `on_tap` | rules evaluate and the reply is returned; `notify` is NOT sent; `close` releases nothing |
| `max_iterations_fallback` | you get the real error instead of the apology |
| dated history | not applied (test messages carry no dates) |
| `tools_called` | present here only — use it to assert that a tool whose effect is invisible in the reply really ran |

`post_turn.sandbox` only affects test-chat; in production `post_turn` always
writes. Leave it on `dry_run` unless the endpoints point at a test system.

A routing suite worth running before every publish (3 runs each — the router
and the model are not deterministic):

1. One clear message per service → `blocks.loaded` is exactly that block.
2. Generic openers ("Hola", "Buenas", "Información") → `eleccion: "ninguno"`,
   and the reply asks which service, with no prices.
3. The same generic openers WITH an `ad_referral` for each service → that
   service's block.
4. A loose fact mid-conversation ("12 kilos", "sí", "gracias") → the block of
   the service under discussion.
5. A switch ("¿y también tienen guardería?") → the new block.
6. Two services in one message → both blocks loaded.
7. Shared topics (address, hours, payment, "quiero hablar con alguien") →
   answered or handed off with no block.
8. The first message of a conversation never triggers a goodbye or closing
   tool (`tools_called` must not list it).

## Design guide

**Core (`instructions`).** Identity, tone, rules that hold for every service,
handoff and goodbye rules, and three rules specific to routed flows:

- what to do on a generic first message (greet, ask which service — one
  question);
- what to do when the contact asks for a service and no script is loaded (ask
  one concrete question; never improvise prices or steps);
- "the core wins over any script".

No prices, no step lists, no service-specific exceptions in the core.

**Blocks.** One per service the contact can ask for, not one per topic.
`description` is the router's only criterion: write the contact's words
("baño, corte, uñas"), the boundaries ("no aplica si el perro se queda a
dormir"), and keep it to 1–3 sentences. Put a sub-stage that needs heavy extra
rules in its own block with `requires` pointing at the general one (a booking
stage on top of a service overview). Use `always` sparingly — an `always`
block is core text that happens to live elsewhere.

**Tools.** Leave undeclared what every turn may need (business data, generic
handoff). Declare everything service-specific. A tool the model must not call
without a script (a goodbye, a closing) → declare it in **every** block and
add `requires_agent_text`.

**`route.instructions`** (max 2000 characters). What works:

- one line per block id with its trigger words;
- tie-breakers between neighbouring blocks ("'hotel' siempre es guarderia;
  reserva además cuando ya hay fechas");
- "un dato suelto, un sí o un gracias pertenecen al servicio que la
  conversación venía tratando";
- what is NOT a service (address, hours, payments, asking for a person);
- with `use_ad_context`: which ad topics map to which block, and that the ad
  button text ("Quiero chatear con alguien") is not a request for a person.

Do not paste the scripts into it. The router already reads every block's
`title` and `description`.

**Thresholds.** Start with the defaults. Lower `confident_at` (e.g. 0.35) when
too many turns fall back to "load everything" on messages that are clear to a
human; raise it if wrong blocks load. Lower `candidate_at` when two related
blocks should usually travel together; raise it to keep turns lean.

### Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `blocks.routed: false`, all blocks loaded, no `turn_hooks` in the response | `turn_hooks.enabled: false`, or the draft under test has no `turn_hooks` | set `enabled: true` and re-test |
| `routed: false`, step status `ok`, `motivo: "baja_confianza"` | router unsure | sharpen `description`s and `route.instructions`; consider lowering `confident_at` |
| `routed: false`, step `skipped` / `decisions_unsupported` | the account has no OpenAI key | the user stores one in the web app |
| `routed: false`, step `timeout` | router slower than `timeout_ms` | raise it (max 3000); harmless otherwise — everything loaded |
| Generic first message → `ninguno` → the model improvises a script | expected routing, missing core rule | add the "generic first message" rule to the core; for ad leads set `use_ad_context` and map ads in `route.instructions` |
| Model says it will do something and does not; or loops until the turn cap | the tool belongs to a block that was not loaded | check `blocks.loaded` vs the block that declares the tool; fix routing, or leave the tool undeclared if it is truly shared |
| A goodbye or closing as the first reply | a closing tool available with no script | declare it in every block + `requires_agent_text` |
| Wrong block on "sí" / "gracias" / a number | `window` too small, or the service never named in recent messages | raise `window` (max 20); add the loose-fact line to `route.instructions` |
| Two services asked, only one script | second one under `candidate_at` | lower `candidate_at`; or `requires` if one always implies the other |
| 400 `instruction_blocks[i].tools: "x" is not a tool of this flow` | tool renamed or removed | fix the block's `tools` in the same save |
| 400 `route requiere al menos dos bloques enrutables` | fewer than 2 blocks without `always` | add a block or drop the route step |
| 400 `tool.<name>: references contexto.<x> but the flow has no turn_hooks.pre_turn step named <x>` | a tool uses the context but no `await` step builds it | add the step, or remove the reference |
| 400 on publish: `on_tap.examples: rules without an example` | a rule or `default` has no example | add one per rule |
| Tap answered by the model with every block loaded | an `on_tap` flow hands taps to the model unrouted | expected; make the rule answer with `text`/`buttons` if it should not reach the model |

## Saving these blocks

`PUT /flows/{id}/draft` treats the optional blocks specially: **a key that is
absent keeps what is stored; an explicit `null` clears it.** This applies to
`instruction_blocks`, `turn_hooks`, `agent_resilience`, `on_tap` (also
`reasoning_effort`, `follow_up`, `media_understanding`). So:

- to change only the core, send the usual fields and omit the blocks — they
  survive (the web editor does exactly that);
- to change one block, send that key in full (arrays and objects are replaced
  whole, not merged);
- to remove routing, send `"turn_hooks": null`; to remove the scripts,
  `"instruction_blocks": null` — and remove the route step in the same save,
  or it fails the "two routable blocks" check.

`POST /flows` takes them as part of the flow object. Single-tool edits
(`/draft/tools…`) keep all blocks untouched.

Publish re-validates what is about to go live: `on_tap` example coverage,
tools × `turn_hooks` references, blocks × tools. A draft that saved can still
be refused at publish with a 400 naming the field.

## Events for a live routed flow

`GET /agent-events?from=…&to=…&event_type=<type>` (scope `events:read`; add
`&source=sandbox` to see test-chat turns, which are excluded by default):

| `event_type` | Tells you |
|---|---|
| `blocks_routed` | per turn: `routed`, `shadow`, `blocks_loaded`, `choice`, `confidence`, `reason`, tools called |
| `context_source_fetched` | per `pre_turn` step: `step_name`, `step_type`, `step_status`, `hook_phase` |
| `tool_id_rejected` | a `context_ids` check refused a value |
| `post_turn_skipped`, `post_turn_extracted`, `post_turn_reconciled` | what `post_turn` did (no values) |
| `sink_write_failed`, `sink_skipped` | sink outcomes that were not a clean write |
| `on_tap_matched`, `on_tap_error`, `on_tap_notify_failed` | rule hit (`on_tap_rule`, `on_tap_kind`), fallback to the model, failed notify |
| `prompt_metadata_missing`, `tool_metadata_missing` | a cited variable had no value |
| `agent_no_reply` | the model chose `no_responder` |

`blocks_routed` with `shadow: true` is how you judge a router before turning
it on: compare `choice` with what the conversation was about.
