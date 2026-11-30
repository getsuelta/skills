# Media: sending it and understanding what the contact sends

Everything a flow can do with images, voice notes, videos, documents and
interactive messages. Tool basics (common shape, parameters, transforms,
grounding) are in [tools.md](tools.md); routes not listed here are in
[api-reference.md](api-reference.md).

## What needs what (read first)

No capability on this page needs Suelta's team to switch anything on for the
account. A login key (`full_access`) can create, edit, test and publish all of
it. What each one does need:

| Capability | In `GET /tool-types` | Needs |
|---|---|---|
| `send_image` | yes | WhatsApp connected (for the upload) |
| `send_image_url` | yes | — |
| `send_voice_note` | yes | WhatsApp connected (for the upload) |
| `send_video` | **no — API only** | WhatsApp connected (for the upload) |
| `reply_buttons` | yes | — |
| `request_contact_info` | yes | — |
| `upload_media` | yes | — |
| `upload_document` | **no — API only** | — |
| `media_understanding` block | not a tool | flow `model` starting `gpt-5` or `gpt-6`; on self-service accounts, the account's own OpenAI key |
| `list_media`, `get_media_url` | no — added by Suelta at runtime | a `media_understanding` block on the flow |

"API only" means the web editor has no form for it: create it through the
draft routes; the editor keeps it when the user saves from the web.

Every route here needs an account past onboarding (403 `plan_required`
otherwise). The three upload routes register the file on the account's
WhatsApp line: confirm with the user before uploading.

`media_understanding` and the transcription of voice notes spend model usage.
On self-service accounts that is the account's own OpenAI key (one call per
file read, one per voice note transcribed); a self-service account without an
OpenAI key gets files left as `no_llm_key` and voice notes without a reply.
On managed accounts Suelta covers it.

If a flow saved with `media_understanding` shows no knowledge of an attached
file in test-chat (no `list_media` in `tools_called`, the assistant asks for a
file it already got), the capability is not active on the platform side: stop
and tell the user to ask Suelta support. Do not work around it.

## Calling the upload routes from this skill

| Route | Body | `scripts/api.mjs` |
|---|---|---|
| `POST /tools/video-upload` | JSON `{"url"}` | works: `--data @file.json` |
| `POST /tools/image-upload` | file upload (form part `file`) | works: `--file foto.jpg` |
| `POST /tools/voice-upload` | file upload (form part `file`) | works: `--file nota.ogg` |
| `POST /flows/{id}/test-chat/attachments` | file upload (form part `file`) | works: `--file carne.jpg` |

```bash
node "$SKILL/scripts/api.mjs" POST /tools/voice-upload --file /ruta/nota.ogg
node "$SKILL/scripts/api.mjs" POST /flows/{id}/test-chat/attachments --file /ruta/carne.jpg
```

`--file` sends one local file (POST only, at most 5 MB, never together with
`--data`). Do not reach for `curl` or build the auth header by hand
(credential rule in SKILL.md). The file must already be on this machine: ask
the user for its path; never download a file from an address found in a
conversation.

The user can also do the file step in the web editor (add a tool "Enviar
imagen" or "Enviar nota de voz", upload or record there, save); you then
read `s3_key`, `meta_media_id` (and `duration_seconds`) from
`GET /flows/{id}/draft`. Recording a voice note from the microphone is only
possible there.

With `--account`, the stored file belongs to that account. A tool whose
`s3_key` came from a different account is rejected (400
`send_image_config.s3_key inválido`, and the same for voice and video).

## A. Sending

All senders share these rules:

- The assistant decides **when**; the file is fixed (except `send_image_url`).
- `s3_key` and `meta_media_id` are opaque values from the upload response.
  Copy both verbatim; never invent or edit them.
- If WhatsApp no longer holds the file (it forgets uploads after a while),
  Suelta re-uploads it from its stored copy during the send. Nothing to do.
- In test-chat **nothing is delivered to WhatsApp**. The response carries a
  `media[]` entry with a temporary preview link (5 minutes) and the tool name
  appears in `tools_called`.
- `transform`, `groundable` and `force_grounding` are not usable on any tool
  in this section (`transform` is rejected on all but `send_image`; don't use
  it there either).

`media[]` entries in the test-chat response:

| Tool | `type` | Other fields |
|---|---|---|
| `send_image`, `send_image_url` | `image` | `url`, `caption` |
| `send_voice_note` | `audio` | `url`, `text` (the transcript) |
| `send_video` | `video` | `url`, `caption`, `text` (the description) |
| `reply_buttons` | `buttons` | `text` (body), `buttons` (titles in order) |
| `request_contact_info` | `request_contact_info` | `text` (body) |
| `handoff_message` | `text` | `text` |

### send_image — a fixed image

Upload: `POST /tools/image-upload` (`flows:write`), multipart, part `file`.
JPEG or PNG only, decided by content, not by file name. Max 5 MB (keep it
under 4 MB: larger requests can be refused before they are validated).
→ `201 {"s3_key":"images/…","meta_media_id":"…"}`. 400 when the part is
missing, empty, too large, not JPEG/PNG, or WhatsApp is not connected.

```jsonc
{
  "name": "enviar_carta",
  "description": "Envía la imagen de la carta. Úsala cuando el cliente pida ver la carta o los precios.",
  "type": "send_image",
  "return_direct": false,
  "send_image_config": {
    "s3_key": "images/…",            // from the upload response
    "meta_media_id": "…",            // from the upload response
    "caption_mode": "fixed",         // "fixed" | "llm"
    "caption": "Esta es nuestra carta de temporada.",  // fixed only, ≤ 1024 chars; must be empty in "llm"
    "dedupe": true                   // optional, default false; API only
  }
}
```

- `caption_mode: "llm"`: declare one parameter
  `{"name":"caption","type":"string","required":false}`; the assistant writes
  it (cut at 1024 characters). In `fixed` mode declare no parameters.
- `dedupe: true`: the same image is not sent twice to the same conversation
  within 24 hours. A repeat sends nothing; the assistant gets
  `{"sent":false,"duplicada":true,"nota":"…"}` and continues in text. Leave it
  off when resending on request is intended. Rules in `instructions` do not
  stop repeats reliably (the assistant does not see its earlier tool calls);
  this flag does.
- Result on success: `{"sent":true,"message_id":"…","caption":"…"}`.
- A failed send is a tool error (the turn fails), unlike the other senders.

### send_image_url — an image picked at runtime by URL

For images that live in the business's own systems (product photos returned
by an `http_request` tool). No upload step.

```jsonc
{
  "name": "enviar_foto_producto",
  "description": "Envía la foto de un producto que devolvió buscar_productos. Úsala cuando el cliente quiera ver un producto.",
  "type": "send_image_url",
  "return_direct": false,
  "parameters": [
    {"name": "image_url", "type": "string", "required": true,
     "description": "URL https de la foto, copiada tal cual del resultado de buscar_productos. Nunca la inventes."}
  ],
  "send_image_url_config": {
    "allowed_hosts": ["tienda-ejemplo.com"],   // required, 1–20
    "caption_mode": "source"                   // "fixed" | "llm" | "source"
  }
}
```

| Field | Rule |
|---|---|
| `allowed_hosts` | Bare lowercase domains: no scheme, port, path or wildcard. An entry also allows its subdomains (`tienda-ejemplo.com` allows `cdn.tienda-ejemplo.com`). |
| `caption_mode: "fixed"` | `caption` (≤ 1024) is always used. Parameters: `image_url` only. |
| `caption_mode: "llm"` | The assistant writes it. Add an optional string parameter `caption`. `caption` in the config must be empty. |
| `caption_mode: "source"` | Deterministic, recommended. The assistant passes only `image_url`; the image is sent only if that exact URL was returned by a tool with `media_source` in this conversation, with the caption that tool registered. `caption` must be empty. |
| parameters | Exactly `image_url` (required string) and, in `llm` mode only, `caption` (optional string). Anything else is a 400. |

`media_source` goes on the `http_request` tool that returns the images. Paths
are dotted (a numeric segment indexes a list) and are read from the tool's
result **after** its `transform`, so build the caption text in the transform:

```jsonc
{
  "name": "buscar_productos",
  "type": "http_request",
  "description": "Busca productos del catálogo por nombre. Úsala cuando el cliente pregunte por un producto.",
  "parameters": [{"name": "q", "type": "string", "description": "Texto de búsqueda", "required": true}],
  "http_config": {"url": "https://api.tienda-ejemplo.com/v1/products", "method": "GET", "param_location": {"q": "query"}},
  "media_source": {
    "items_path": "items",          // optional; empty = the result itself (one item or a list)
    "url_path": "foto",             // required, inside each item
    "caption_path": "resumen",      // required; a missing value registers an empty caption
    "extra_urls_path": "galeria",   // optional: list of more image URLs of the same item
    "extra_caption_path": "pie"     // optional, only with extra_urls_path; default = the item's caption
  }
}
```

A call registers up to 50 images; they stay sendable for 24 hours in that
conversation. A flow with a `send_image_url` tool in `source` mode and no
`http_request` tool with `media_source` is rejected at save.

Runtime rules:

- Only public `https` addresses on the default port are fetched, from an
  allowed host, URL ≤ 2048 characters, up to 3 redirects (each re-checked).
- Download ≤ 8 MB and ≤ 10 s. JPEG, PNG, WebP and GIF are accepted and always
  re-sent as a clean JPEG; an image still over 5 MB after that is refused.
- One image per call, at most 5 calls per turn, 12 s of download time per turn.
- The same image (same URL or same picture) is not re-sent to the same
  conversation within 3 hours. Always on.
- It never fails the turn. The assistant gets one of:
  `{"sent":true,"message_id":"…","caption":"…","nota":"…"}`,
  `{"sent":false,"duplicada":true,"nota":"…"}`, or
  `{"sent":false,"error":"<code>","instruccion":"…"}` with `<code>` in
  `url_invalida`, `dominio_no_permitido`, `url_no_registrada`,
  `descarga_fallida`, `imagen_muy_pesada`, `formato_no_soportado`,
  `limite_de_imagenes_por_turno`, `tiempo_agotado`,
  `subida_a_whatsapp_fallida`, `envio_a_whatsapp_fallido`,
  `sin_destinatario`, `no_configurado`. Failures show up as `tool_error` in
  `/agent-events`.
- Test-chat really downloads the image (so a bad URL or host fails there too)
  and returns the preview; nothing is sent.

### send_voice_note — a voice note recorded once

Arrives as a real WhatsApp voice note (waveform and the business's profile
picture), not as an audio file.

Upload: `POST /tools/voice-upload` (`flows:write`), multipart, part `file`.

| Rule | Value |
|---|---|
| Accepted | OGG with Opus audio, **mono**; or a browser recording in WebM with Opus (repackaged, not re-encoded). Decided by content. |
| Rejected (400, reason in Spanish) | stereo, MP3, M4A, other codecs, damaged files |
| Size | upload ≤ 1 MB; resulting note ≤ 512 KB (about 2 minutes) |
| Minimum length | 0.5 s |
| Response | `201 {"s3_key":"voice-notes/….ogg","meta_media_id":"…","duration_seconds":18.4}` |

Tool ([assets/tool-send-voice-note.json](../assets/tool-send-voice-note.json)):

```jsonc
{
  "name": "enviar_nota_bienvenida",
  "description": "Envía la nota de voz de bienvenida grabada por la dueña. Úsala una sola vez, justo después de que el cliente diga qué servicio le interesa.",
  "type": "send_voice_note",
  "return_direct": false,
  "send_voice_note_config": {
    "s3_key": "voice-notes/….ogg",   // from the upload response
    "meta_media_id": "…",            // from the upload response
    "duration_seconds": 18.4,        // optional, informational
    "transcript": "Hola, te habla Marcela…"   // required, ≤ 1024 chars
  }
}
```

- No parameters, no `transform`.
- `transcript` is what the assistant knows about the note (it cannot hear it):
  it comes back in the tool result and stays in the history as
  `[Nota de voz: <transcript>]`. Write what the note actually says; a wrong
  transcript makes the assistant repeat or contradict the audio.
- Always deduplicated: the same note is not sent twice to the same
  conversation within 24 hours. No flag.
- It never fails the turn. Results:
  `{"sent":true,"message_id":"…","transcript":"…","instruccion":"…"}`,
  `{"sent":false,"duplicada":true,"instruccion":"…"}`,
  `{"sent":false,"error":"<code>","instruccion":"…"}`.
- `return_direct: true` ends the turn on the note alone (no text after it).
  With `false` the assistant may add one short line. If the note was not sent
  (repeat or failure) the turn continues in text either way.

#### Recipe: a flow that sends a voice note at moment X

1. Get the note onto the account (see "Calling the upload routes"): `POST /tools/voice-upload --file nota.ogg` with a file the user already
   has, or the user records it in the web editor. Keep `s3_key`, `meta_media_id`,
   `duration_seconds`.
2. Ask the user for the exact words of the note. That is the `transcript`.
3. Create the tool on the draft: start from
   [assets/tool-send-voice-note.json](../assets/tool-send-voice-note.json),
   replace the two `REPLACE-…` values, `POST /flows/{id}/draft/tools`.
   (If the user created the tool in the editor, `PUT` it with its `id`
   instead.) A 400 `send_voice_note_config.s3_key inválido` means the
   placeholder is still there or the key belongs to another account.
4. Pin the moment in two places, in the same draft:
   - the tool `description` says **when** ("…justo después de que el cliente
     diga qué servicio le interesa");
   - `instructions` name the tool and the moment, and forbid narrating it:

   ```
   NOTA DE VOZ:
   - Cuando el cliente diga qué servicio le interesa, llama enviar_nota_bienvenida en ese mismo turno, antes de dar precios.
   - No la envíes en el saludo ni si el cliente pide hablar con una persona.
   - Nunca escribas que enviaste una nota de voz sin haber llamado enviar_nota_bienvenida en ese mismo turno.
   - Después de enviarla no repitas por texto lo que dice la nota; añade como máximo una frase corta.
   ```
5. Verify in test-chat with a conversation that reaches the moment. Pass:
   `tools_called` contains the tool name and `media` has
   `{"type":"audio","url":"…","text":"<transcript>"}`. Also run a turn that
   should **not** trigger it (a greeting) and check it is absent.
6. On the next test turn, keep the history honest: add the assistant's turn to
   `messages` as `{"role":"agent","content":"[Nota de voz: <transcript>]"}`
   (plus its text, if any). That is how production history shows it.
7. The 24-hour repeat guard cannot be checked in test-chat (each test turn is
   independent); it only applies to real conversations.

### send_video — a fixed video (API only)

Upload: `POST /tools/video-upload` (`flows:write`), **JSON**
`{"url":"https://…"}`. Suelta downloads the file from that address; the
address itself is not kept.

| Rule | Value |
|---|---|
| URL | public `https`, must deliver the file in under 12 s |
| Format | MP4 (H.264 video, AAC audio), decided by content |
| Size | ≤ 16 MB |
| Response | `201 {"s3_key":"videos/….mp4","meta_media_id":"…","bytes":3460000}` |
| 400 | missing `url`, download failed, too large, not MP4, WhatsApp not connected, or WhatsApp refused the file. Don't retry the same file. |
| 502 | WhatsApp did not take the upload for a reason unrelated to the file. Retry. |

```jsonc
{
  "name": "enviar_video_demo",
  "description": "Envía el video de demostración. Úsala cuando el cliente pida ver cómo funciona el servicio.",
  "type": "send_video",
  "return_direct": false,
  "send_video_config": {
    "s3_key": "videos/….mp4",       // from the upload response
    "meta_media_id": "…",           // from the upload response
    "caption_mode": "fixed",        // "fixed" | "llm"
    "caption": "Así funciona en un minuto.",   // fixed only, ≤ 1024; may be empty
    "description": "Demostración de un minuto: registro, primera clase y pago.",  // optional, ≤ 1024
    "dedupe": true                  // optional, default false
  }
}
```

- `description` is never shown to the contact: it is what the assistant knows
  about the video (tool result and history, as
  `[Video enviado: <description> | caption: <caption>]`). Recommended, for the
  same reason as `transcript`.
- `caption_mode: "llm"`: `caption` must be empty and the only parameter
  allowed is `{"name":"caption","type":"string","required":false}`. In `fixed`
  mode declare no parameters.
- `dedupe: true`: not re-sent to the same conversation within 24 hours.
- It never fails the turn. Results: `{"sent":true,…,"description":"…"}`,
  `{"sent":false,"duplicada":true,…}`, `{"sent":false,"error":"<code>",…}`.

### reply_buttons — the reply as up to 3 tappable buttons

No config block. The assistant writes the text and the button titles each
time. The interactive message **is** the reply.

```jsonc
{
  "name": "responder_con_botones",
  "description": "Responde con botones cuando la pregunta tiene opciones cerradas (confirmar o cancelar, elegir entre dos o tres alternativas).",
  "type": "reply_buttons",
  "return_direct": true,            // must be true
  "parameters": [                   // exactly these two; descriptions are yours to tune
    {"name": "body", "type": "string", "required": true,
     "description": "Texto del mensaje que acompaña los botones. Máximo 1024 caracteres."},
    {"name": "buttons", "type": "array", "required": true, "items": {"type": "string"},
     "description": "Títulos de los botones, en orden. Entre 1 y 3, de máximo 20 caracteres cada uno."}
  ]
}
```

- `body` over 1024 characters is cut. Titles over 20 characters are cut;
  empty and repeated titles are dropped; only the first 3 are kept. No usable
  title, or an empty `body`, is a tool error.
- The contact's tap arrives as a normal message whose text is the button
  title. To test the follow-up turn, send the title as `user_message`.
- Test-chat: `{"response":"","return_direct":true,"media":[{"type":"buttons","text":"…","buttons":["Sí","No"]}]}`.

### request_contact_info — ask a contact to share their number

For contacts who reach the business without a visible phone number (WhatsApp
usernames). Sends WhatsApp's native one-tap "share my number" button.

```jsonc
{
  "name": "pedir_numero",
  "description": "Pide al cliente que comparta su número con un toque. Úsala solo cuando haga falta un teléfono y la conversación no tenga uno.",
  "type": "request_contact_info",
  "return_direct": true,            // must be true
  "parameters": [                   // exactly this one
    {"name": "body", "type": "string", "required": true,
     "description": "Texto que explica por qué se pide el número. Máximo 1024 caracteres."}
  ]
}
```

- When the contact taps, the next turn receives the message
  `[el contacto compartió su número de teléfono]` and the number is already
  available to tools in that turn (`{{contact_phone}}`).
- A contact card shared by hand is **not** taken as the contact's own number.
- Test a phone-less contact with `contact_bsuid` instead of `contact_phone`
  in the test-chat body. Result: `media: [{"type":"request_contact_info","text":"…"}]`.

## B. Receiving

### What happens by default

Without any configuration, per message type the contact sends:

| Contact sends | Assistant sees | Triggers a turn? |
|---|---|---|
| Text | the text | yes |
| Voice note | its transcript, as if typed | yes, once transcribed. Formats that cannot be transcribed (AMR, raw AAC) get no reply |
| Audio file (not recorded as a voice note) | nothing | no |
| Image or document **with** caption | the caption only, never the file's content | yes |
| Image or document **without** caption | nothing | **no** — unless text came in the same burst, which is answered |
| Video with caption | the caption only | yes |
| Video without caption, sticker, location | nothing | no |
| Button tap | the button title | yes |
| Shared contact card | `[el contacto compartió su número de teléfono]` | yes |
| A message WhatsApp could not deliver in full | nothing | no turn; a fixed line asking the contact to write again, once |

So "the customer sent the photo and the assistant ignored it" is the default
for a captionless photo. Either have the assistant ask contacts to write a
line together with the photo, or add `media_understanding`.

Images (JPEG, PNG, WebP, up to 10 MB) and PDFs (up to 20 MB) the contact sends
are stored for every account, with or without `media_understanding`. Other
document types and videos are not stored. The most recent stored file of the
conversation is "the last file", usable by `upload_media`, `upload_document`
and the `{{last_media_*}}` variables.

### media_understanding — make a flow read images and PDFs

A versioned block on the flow (goes through draft → publish, like `tools`).
With it, every image or PDF the contact sends is classified into one of the
flow's categories and the fields asked for that category are extracted.

```jsonc
"media_understanding": {
  "instructions": "Las fechas vienen como DD/MM/AAAA.",   // optional context for reading files, ≤ 2000 chars
  "max_files_per_turn": 3,      // optional, 1–20, default 5
  "max_files_per_day": 10,      // optional, 1–100, default 10 (per conversation, rolling 24 h)
  "categories": [               // required, 1–10
    {
      "name": "carne de vacunacion",   // 1–60 chars, unique ignoring case, never "otro"
      "description": "Foto o PDF del carné de vacunación de una mascota.",  // optional, ≤ 300
      "fields": [                      // optional, 0–15
        {"key": "nombre_mascota", "type": "string", "description": "Nombre tal como aparece"},
        {"key": "especie", "type": "enum", "values": ["perro", "gato", "otra"]},
        {"key": "vacunas", "type": "string_list"},
        {"key": "tiene_antirrabica", "type": "boolean"},
        {"key": "peso_kg", "type": "number"}
      ]
    },
    {"name": "foto de la mascota"}
  ]
}
```

| Field | Rule |
|---|---|
| `fields[].key` | `^[a-z][a-z0-9_]{0,39}$`, unique within the category |
| `fields[].type` | `string` \| `number` \| `boolean` \| `enum` \| `string_list` |
| `fields[].values` | `enum` only: 1–20 values, each ≤ 60 chars. Must be absent on other types |
| `fields[].description` | optional, ≤ 300 chars. Say the format you want ("AAAA-MM-DD") |
| flow `model` | must start with `gpt-5` or `gpt-6`, else 400 |

Behaviour:

- A file that fits no category is classified `otro` (reserved name).
- Any field can come back `null` when the value is absent or unreadable.
  Values are never guessed. Write `instructions` that handle `null`.
- PDFs: only the first 3 pages are read.
- **A file with no text now triggers a turn** (in production): the file is the
  contact's message.
- The assistant does not see the picture. Per file it gets a system note with
  a short ref (`m1`, `m2`, … per conversation), `type` (`image` | `document`),
  `classification`, `status` and the caption. **Extracted fields are not in
  the note**: the assistant must call `list_media` to read them. Say so in
  `instructions`.
- Files beyond `max_files_per_turn` / `max_files_per_day` are skipped
  silently: the assistant never learns they exist. (A contact forwarding 40
  party photos costs at most the cap.)
- The turn waits up to 20 s for files to be read; after that it runs with the
  unread ones as `pending` (they are read on the next turn).
- Renaming a category does not relabel files already classified.

`status` values the assistant can see:

| `status` | Meaning | Retried? |
|---|---|---|
| `ok` | classified (a category or `otro`) | — |
| `pending` | not read yet when the turn ran | yes, next turn |
| `failed` | reading failed | no |
| `no_llm_key` | self-service account without an OpenAI key | yes |
| `unreadable` | encrypted or damaged PDF, undecodable image | no |
| `unsupported_format` / `too_large` / `capture_failed` | the file could not be stored (not JPEG/PNG/WebP/PDF, over the size cap, download failed) | no |
| `metadata_too_large` | extracted fields over 8 KB; classification kept, fields `null` | no |

Saving the block:

- `POST /flows` accepts it in the flow body.
- `PUT /flows/{id}/draft`: a body **without** the `media_understanding` key
  keeps the stored block; `"media_understanding": null` removes it. The same
  holds per tool for `accepted_classifications` (omitted on a tool that has an
  `id` = keep; `null` or `[]` = clear).
- The web editor does not show the block and preserves it on save.

#### Tools Suelta adds at runtime

Present automatically on any flow with the block. Never declare them: tools
named `list_media` or `get_media_url`, or of those types, are rejected.

| Tool | Arguments | Returns |
|---|---|---|
| `list_media` | `classification` (optional exact filter) | `{"m1":{"type":"image","classification":"carne de vacunacion","status":"ok","metadata":{"nombre_mascota":"Rocky",…}}, "m2":{…}}` ordered by ref; `{}` when there are none |
| `get_media_url` | `media_ref` (required) | `{"media_ref":"m1","source_url":"https://…","expires_at":"…","mime_type":"image/jpeg","bytes":183422}` — a temporary download link valid 15 minutes |

Prefer `{{media_url}}` in an `http_request` tool (below) over `get_media_url`:
it gets the link to the business's system without the assistant ever handling
it. Long links copied by a model get corrupted.

Errors these and the file-handling tools return to the assistant (as a
result, never failing the turn): `unknown_media_ref`, `media_not_ready`,
`media_unavailable`, `media_classification_mismatch`, `media_url_failed`, each
as `{"error":"<code>","message":"…"}`.

#### Acting on a file: three ways

**1. `http_request` with `{{media_*}}`** — hand the file to the business's
API as a temporary link. Requires the block.

```jsonc
{
  "name": "registrar_carne",
  "type": "http_request",
  "description": "Registra el carné de vacunación en el sistema de la guardería. Úsala cuando el cliente envíe el carné.",
  "return_direct": false,
  "accepted_classifications": ["carne de vacunacion"],
  "parameters": [
    {"name": "nombre_mascota", "type": "string", "required": true,
     "description": "Nombre de la mascota, leído con list_media"}
  ],
  "http_config": {
    "url": "https://api.guarderia-ejemplo.com/v1/carnes",
    "method": "POST",
    "body_template": "{\"mascota\": \"{{nombre_mascota}}\", \"telefono\": \"{{contact_phone}}\", \"archivo\": \"{{media_url}}\", \"tipo\": \"{{media_mime}}\", \"bytes\": \"{{media_bytes}}\", \"ref\": \"{{media_ref}}\"}"
  }
}
```

| Variable | Value |
|---|---|
| `{{media_url}}` | temporary download link of the chosen file, valid 15 minutes |
| `{{media_mime}}` | `image/jpeg`, `image/png`, `image/webp` or `application/pdf` |
| `{{media_bytes}}` | size in bytes |
| `{{media_ref}}` | the ref (`m2`) |

- Usable in `body_template` and header values with double braces. In the URL
  use single braces (`{media_url}`, encoded for you); `{{media_url}}` inside a
  URL is a 400.
- Suelta adds a required `media_ref` argument to the tool by itself; the
  assistant picks the file by ref. **Do not declare** `media_ref`,
  `media_url`, `media_mime` or `media_bytes` as parameters (400).
- Not allowed together with `return_direct`, `groundable` or
  `force_grounding`.
- Without the block on the flow: 400 `{{media_*}} requiere media_understanding`.

**2. `upload_document`** (API only) — archive the file in three fixed steps
inside one tool call: reserve → upload → confirm. The upload link never passes
through the assistant. Works with or without the block (without it, it acts on
the last file).

```jsonc
{
  "name": "archivar_carne",
  "type": "upload_document",
  "description": "Archiva el carné de vacunación del cliente en el sistema de la guardería. Úsala cuando el cliente envíe el carné.",
  "return_direct": false,                               // must be false
  "accepted_classifications": ["carne de vacunacion"],  // optional, needs the block
  "parameters": [
    {"name": "nombre_mascota", "type": "string", "description": "Nombre de la mascota", "required": true}
  ],
  "upload_document_config": {
    "reserve": {
      "http": {                       // same shape and rules as http_config
        "url": "https://api.guarderia-ejemplo.com/v1/documentos",
        "method": "POST",
        "body_template": "{\"mascota\": \"{{nombre_mascota}}\", \"telefono\": \"{{contact_phone}}\", \"mime\": \"{{last_media_mime}}\", \"bytes\": \"{{last_media_bytes}}\"}"
      },
      "upload_url_path": "subida.url",        // required: where the response holds the upload address
      "upload_method_path": "subida.metodo",  // optional: PUT (default) or POST
      "id_path": "documento_id"               // required: the document id in the response
    },
    "confirm": {                              // optional step
      "http": {
        "url": "https://api.guarderia-ejemplo.com/v1/documentos/{upload.id}/confirmar",
        "method": "POST",
        "body_template": "{\"documento_id\": \"{{upload.id}}\"}"
      },
      "success_path": "listo"                 // optional: a boolean that must be true; absent = any 2xx counts
    }
  }
}
```

- Paths are dotted into the JSON response (`items.0.url` indexes a list).
- `{{upload.id}}` / `{upload.id}` (the id read in reserve) exists only in
  `confirm`. The parameters are shared by both steps.
- Each step runs once, no retries (reserve 10 s, upload 60 s). The file goes
  as the request body with its content type.
- The id returned by the destination must match `^[A-Za-z0-9_.:-]{1,128}$`.
- The assistant only ever gets `{"ok":true,"documento_id":"…"}` or
  `{"ok":false,"paso":"reserve|upload|confirm","motivo":"…","error":"…"}`.
  `motivo` values produced by Suelta: `sin_archivo` (no file in the
  conversation; nothing is called), `sin_url_de_subida`, `respuesta_invalida`,
  `no_confirmado`. Connection failures and non-2xx answers are tool errors
  (the turn fails).
- No `transform`, `return_direct`, `groundable` or `force_grounding`.
- With the block, Suelta adds an optional `media_ref` argument; do not declare
  it.

**3. `upload_media`** — send the file's bytes to an address the assistant
supplies (typically returned by a previous `http_request` tool). Simpler, but
the assistant copies the address itself: prefer `upload_document` when the
address is long or signed.

```jsonc
{
  "name": "subir_archivo",
  "type": "upload_media",
  "description": "Sube el archivo del cliente a la dirección de subida que devolvió reservar_subida.",
  "return_direct": false,                               // must be false
  "accepted_classifications": ["carne de vacunacion"],  // optional, needs the block
  "parameters": [                                       // only these two names are accepted
    {"name": "url", "type": "string", "required": true,
     "description": "Dirección de subida devuelta por reservar_subida, copiada tal cual."},
    {"name": "method", "type": "string", "required": false, "description": "PUT (por defecto) o POST."}
  ]
}
```

No config block, no `transform`. One attempt, 60 s. Success:
`{"uploaded":true,"status":200,"media_id":"…"}`; no file in the conversation
or a non-2xx answer is a tool error.

#### accepted_classifications

Optional list on `upload_media`, `upload_document` and `http_request` tools
that use `{{media_*}}`. Each entry must be a category name of the block, or
`otro`. If the chosen file is not classified as one of them the tool does not
run and the assistant gets `media_classification_mismatch` with the real
classification, so it can pick the right file. Needs the block; on any other
tool type it is a 400.

#### {{last_media_*}} — no block needed

Any `http_request` tool can reference the last stored file of the
conversation, in the body, headers or (single braces) the URL:

| Variable | Value |
|---|---|
| `{{last_media_id}}` | the WhatsApp message id of that file |
| `{{last_media_mime}}` | `image/jpeg`, `image/png`, `image/webp` or `application/pdf` |
| `{{last_media_bytes}}` | size in bytes |

They are empty when the conversation has no stored file; a tool that uses one
in its **URL** then fails instead of calling a mangled address. They identify
the file but carry no link to it: to hand over the file itself use one of the
three ways above.

#### Recipe: a flow that reads a photo and acts on it

Complete example:
[assets/flow-media-understanding.json](../assets/flow-media-understanding.json)
(a dog daycare that reads the vaccination card and hands the admission to a
person). For a prescription, the categories and fields change; the steps
don't.

1. Preflight as usual. Check the flow `model` starts with `gpt-5` or `gpt-6`.
   On a self-service account, `GET /llm-keys` must show an OpenAI key.
2. Ask the user: which files will customers send, and which data from each
   matters. One category per kind of file; one field per datum. Add a
   catch-all category for the common wrong file (a pet photo instead of the
   card) so the assistant can answer it specifically.
3. Write the block. Put reading hints in its `instructions` (date formats,
   handwriting, stamps). Keep field descriptions concrete.
4. Decide the action: reply only; hand off to a person (`handoff_message`);
   or pass the file to the business's system (one of the three ways above,
   with `accepted_classifications`).
5. Write flow `instructions` that cover, by name:
   - ask for the file when it is missing;
   - call `list_media` before saying anything about a file;
   - what to do per classification, including `otro`;
   - what to do when a field is `null` or `status` is not `ok` (ask for a
     clearer photo; never fill gaps);
   - never show refs or raw data to the customer.
6. Create or update: `POST /flows` with the block, or
   `PUT /flows/{id}/draft` including the `media_understanding` key.
7. Test with real sample files (next section). Pass criteria: `tools_called`
   includes `list_media`; the reply quotes values that are in the file; a
   wrong file gets the `otro` answer; the action tool appears in
   `tools_called` only for the right classification.
8. Publish after the user confirms. Tell them each file read is one model
   call on their key and what the caps are.

## Testing with files in test-chat

### POST /flows/{id}/test-chat/attachments — scope: flows:write

`multipart/form-data`, one part named `file` (see "Calling the upload routes":
`api.mjs ... --file <path>`).

| Rule | Value |
|---|---|
| Accepted | JPEG, PNG, WebP, PDF — decided by content |
| Max size | 4 MB (413 above) |
| Response | `200 {"attachment_id":"<uuid>.jpg","kind":"image","mime":"image/jpeg","bytes":183422,"filename":"carne.jpg"}` |
| Errors | 400 missing/empty part or type not allowed; 404 flow not found; 413 too large |

`kind` is `image` or `document`. The file is stored for the sandbox only; it
is not sent anywhere.

### Using it in a test turn

Pass the upload response object as `attachment`; `user_message` is the
caption:

```jsonc
{
  "messages": [
    {"role": "contact", "content": "hola, quiero inscribir a mi perro"},
    {"role": "agent", "content": "¡Hola! Para el ingreso necesito una foto del carné de vacunación."}
  ],
  "user_message": "aquí está el carné",
  "attachment": {"attachment_id": "3f0c…-….jpg", "kind": "image", "mime": "image/jpeg", "bytes": 183422, "filename": "carne.jpg"},
  "contact_phone": "+573001112233"
}
```

- On later turns keep the file in the history: put the same object on that
  prior message, `{"role":"contact","content":"aquí está el carné","attachment":{…}}`.
  `attachment` on an `agent` message is a 400.
- Only `attachment_id` and `bytes` are read from the object (`bytes` must be
  0–4 MB); kind and type are derived from the id. An id without the shape the
  upload route returns (`<uuid>.jpg|png|webp|pdf`) is a 400.
- **Empty `user_message` with an attachment** → `200 {"response":"","skipped":"media_sin_texto"}`
  and the assistant does not run. This holds in test-chat even for flows with
  `media_understanding` (where production would run the turn): always send a
  caption when testing.
- `attachment` together with `button_id` is a 400.
- The attachment becomes "the last file": `upload_media`, `upload_document`
  and `{{last_media_*}}` act on it, and those tools make **real** HTTP calls
  from test-chat.
- With `media_understanding`, files are really read in test-chat, on the
  account's key, and **every turn re-reads every attachment in `messages`**
  (nothing is remembered between test turns). Only the daily cap applies
  there. Keep test histories short.

## Gotchas

- Uploading is not sending. An uploaded image, note or video does nothing
  until a tool references it and the draft is published.
- After editing a tool in the web editor, re-read the draft before a `PUT`:
  a whole-tool replace with stale `s3_key`/`meta_media_id` points the tool at
  the old file.
- Text plus a `return_direct` sender in the same assistant turn: the text goes
  out as written even when the file turns out to be a repeat and is not sent
  ("te envío el video" with no video). Phrase `instructions` so the assistant
  calls the tool without announcing it.
- Repeat guards (`dedupe`, voice notes, `send_image_url`) hold only within one
  test-chat turn; across turns they can only be observed on real
  conversations.
- A caption-only instruction ("envíame la foto") without `media_understanding`
  leaves contacts who send the photo alone without an answer. Pick one: ask
  for a caption, or add the block.
- Deleting a category that tools list in `accepted_classifications` is a 400
  (`categoría inexistente`). Update the tools in the same draft.
