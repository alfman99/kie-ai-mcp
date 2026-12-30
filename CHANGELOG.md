# Changelog

## 1.4.1 - 2026-12-30

Final MCP release. Coding agents with terminal access can [use the Kie API directly](docs/KIE_DIRECT_API.md).

- Moved the MCP skill to `legacy/skills/kie-ai` so this checkout no longer shadows a user's Kie workflow.
- Updated the locked Hono dependency from 4.13.23 to 4.13.28 ([#19](https://github.com/alfman99/kie-ai-mcp/pull/19)).
- Preserved the MCP tools, server entry points and December 21 catalog for existing clients. Check Kie for current model availability and prices.

## 1.4.0 - 2026-12-21

- **Official KIE catalog refresh:** Refresh 345 official pages, 308 OpenAPI operations, and 245 Market models (up from 230 in 1.3.0) with zero failures.
  - Added on 2026-12-21: `bytedance/seedance-2-6`, `bytedance/seed3d-3-0-image-to-3d`, `bytedance/seed3d-3-0-mesh-to-texture`, `ideogram/v4-6-dev-edit`, `ideogram/v4-6-dev-text-to-image`, `kling-4.5-preview/image-to-video`, `kling-4.5-preview/text-to-video`, `muse/video-2-0`, `nano-banana-3-segment`, `nano-banana-3-upscale`, `pixverse-v7/image-to-video`, `pixverse-v7/reference-to-video`, `pixverse-v7/text-to-video`, and the `POST /codex/v1/responses` GPT 6.3 Astra endpoint.
  - Added on 2026-12-09: `nano-banana-3` and `nano-banana-3-layer-decomposition`.
  - Updated schemas include optional `mask_url`, `output_format`, and `video_url` on `nano-banana-3`, `aspect_ratio`/`layer_prompts`/`num_layers` on `nano-banana-3-layer-decomposition`, `dynamic_range` on `happywan/video-prime`, and `max_mode`/`model` additions across `ai-music-api/*`.
- **Seedance 2.6 in `kie_create_video`:** Add `bytedance/seedance-2-6` with 720p/1080p/4k resolution, `mp4`/`mov` output, `adaptive` aspect ratio, 4–30s or `-1` auto duration bounds, and mutual-exclusion checks for first/last frames vs multimodal references. Pass `omni_reference_task_type`, `return_last_frame`, `web_search`, and `nsfw_checker` through `additionalInput`.
- **Nano Banana 3 in `kie_create_image`:** Route `nano-banana-3` directly through `kie_create_image` (reference images mapped to `image_input`) and list both Nano Banana 3 and Seedance 2.6 in tool descriptions and the creator guide.
- **Optional Sentry error tracking:** Wire `@sentry/node` (disabled unless `SENTRY_DSN` is set) with header redaction, `sendDefaultPii: false`, and flush on shutdown.
- **Docs sync fix:** Send `Accept: */*` in `scripts/kie-docs.ts` so `docs.kie.ai` serves cached Markdown consistently instead of returning an HTML shell on pages such as `common-api/download-url.md`.
- **Dependencies:** Bump `fast-uri` to 3.1.9 (#13) and `body-parser` to 2.4.0 (#14).

## 1.3.0 - 2026-12-07

- **Security and dependencies:** Update `@modelcontextprotocol/sdk` to 1.32.2, `zod` to 4.6.7, `yaml` to 2.9.1, and `vitest` to 4.1.12. This clears all 12 reported npm audit vulnerabilities. Raise the declared Node engine floor to `>=20.19.0` to match the updated runtime and toolchain.
- **Hosted HTTP relay hardening:** Fix crashes on `//` paths and bad `Host` headers and return `400`. Share each tenant's concurrency gate and generation rate limiter across HTTP requests without raw keys in memory. Clear `webhookHmacKey` inside `tenantConfig` and hide local catalog paths so remote callers never see server secrets or filesystem paths. Reject non-JSON `Content-Type` (`415`) and invalid `Accept` (`406`) `POST /mcp` requests before the tenant cache runs. Track active HTTP requests in `TenantRegistry`, evict idle entries in O(1) LRU up to 2000 tenants, and return `503` when every slot is busy.
- **Relay headers and lifecycle:** Switch `X-KIE-Access-Token` checks to constant-time SHA-256 comparison. Keep `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on `/mcp` SSE responses. Add `X-Frame-Options`, `Referrer-Policy`, and landing-page CSP headers. Validate `PORT` on startup and return `503` on `/healthz` during shutdown. Catch server setup errors inside the generic `500` JSON-RPC handler and bound graceful shutdown to 15 seconds.
- **Deadlines, cancellation, and retries:** Set default HTTP deadlines inside `KieHttpClient` (20s reads, 60s minimum creates, size-scaled uploads up to 10 minutes including response reads). Forward MCP `AbortSignal` cancellation on every live tool and reject aborted calls before limiter slots. Keep shared deduplicated submissions alive until every waiting caller cancels, and remove aborted entries immediately so fast retries work. Cap `Retry-After` waits at 60 seconds, ignore blank `Retry-After` headers, and fail fast on larger values.
- **Safer billing and error handling:** Mark ambiguous create failures (deadlines, transport errors, and HTTP or envelope `408`, `455`, and `5xx`) as `retryable: false`, and expose `errorCategory`, `retryable`, and `nextStep` on failed creation rows. Report poll timeouts, cancellations, and transient poll errors after KIE accepts a task as `outcome: "pending"` with a poll-only `nextStep`. Retry `TimeoutError` and raw HTTP `408`/`501` status checks without caching false failures, and stop fast on non-retryable `KieError` status errors. Scope friendly batch `idempotencyKey` values by media kind so image, video, and speech calls never collide.
- **Typed errors and input checks:** Replace regex error checks with typed `KieError` categories for Undici, stream, string-abort, and `455` maintenance failures. Accept explicit `0` on optional disable-able env knobs and enforce `http`/`https` URLs on tool inputs. Reject directories on local uploads and omit `expectedSignature` on failed webhook checks.
- **Official KIE catalog refresh:** Refresh 230 Market models (up from 224) and 292 OpenAPI operations from 329 official pages with zero failures. Add ElevenLabs TTS V4 and V4 Turbo, Seed Audio 1.5 (four models), HappyWan Video and Prime, and LongCat Avatar 1.6. KIE removed the three MAGI-2 pages upstream. Memoize external `KIE_DOCS_DATA_DIR` catalog loads with file stat checks.
- **Flagship models in friendly tools:** Add `seedream/5-5`, `seedream/5-pro`, `seedream/5-flash`, `gpt-image-2-6/flare`, and `gpt-image-2-6/sunburst` (both family shorthands and full catalog IDs) to `kie_create_image`, plus Seedream 5.5 3K `auto` validation. Add `google/gemini-omni-flash-1-2` to `kie_create_video` with `referenceVideoUrls` video-edit mapping and frame-duration validation. Enforce Wan 3.0 `-1` or 2 to 30 second bounds and Seedance 2 `-1` or 4 to 15 second bounds. Add `elevenlabs/text-to-speech-v4` and `elevenlabs/text-to-speech-v4-turbo` to `kie_create_speech`. Keep every default model unchanged.
- **Agent usability and discovery:** Add MCP `ToolAnnotations` to all 21 tools. Add `idempotencyKey`, canonical model normalization, and top-level `taskId` and `nextStep` to `kie_market_create_task` with all raw KIE fields intact. Upgrade `kie_market_list_models` with word-bounded phrase search (including source paths for Suno), accurate categories (including Imagen 4), `offset` pagination, and a default `limit` of 25. Strip null metadata keys from `kie_market_get_model_schema` (about 60% smaller payloads) and synthesize valid `exampleInput` skeletons for all 230 models. Show close matches on unknown models (including Suno paths) and documented field names on unknown input fields.
- **Compact output and maintenance:** Include `deduplicated`, `category`, `retryable`, `nextStep`, and `resultObject` in plain-text creation summaries, and propagate `nextStep` when `waitForResult` is false. Compact JSON tool output, trim echoed prompts in `structuredContent` to 240 characters, and loosen `outputUrls` output validation to plain strings for Zod 4 safety. Scope `vitest` to `tests/**/*.test.ts`, sync `.env.example` with `src/config.ts`, update `mcp-doctor` checks, and update the bundled `kie-ai` skill instructions.

## 1.2.6 - 2026-11-25

- Refresh the KIE catalog: 224 Market models, up from 202.
- New: Seedance 2.5 Flash (`kie_create_video` model `bytedance/seedance-2-5-flash`, 480p or 720p), Seedream 5.5 (text-to-image, image-to-image, layer decomposition), Kling 4.0 image and long image, LTX 2.5 Fast and Pro, Magi 2, MiniMax H3 text-to-image and image edit, Gemini Omni Flash 1.2, image and video upscale, NSFW moderation and Generate Speech (`ai-music-api/speech`). Models outside the friendly tools are available through the Market tools.
- Fix: the speech default voice is now one the official catalog lists. `additionalInput.timestamps` was removed upstream and is no longer sent by the friendly speech tool.

## 1.2.5 - 2026-11-08

- Rebuild the Claude Desktop extension so it includes the setup-first landing page and agent guidance (#16). The 1.2.4 extension was built without them; the model catalog is the same as 1.2.4.

## 1.2.4 - 2026-11-08

- Refresh the KIE catalog: 202 Market models, up from 190.
- New: GPT Image 2.6 (Economy, Flare and Sunburst, text-to-image and image-to-image), Kling 4.0 Flash keyframe and reference to video, PixVerse V6 Max text and image to video, OmniHuman 2.0 and Nemotron 3.5 Transcribe. Use them through the Market tools; `kie_create_image` still covers GPT Image 2 and 2.5.

## 1.2.3 - 2026-10-22

- Refreshed the official KIE documentation snapshot (2026-10-22): 190 market models, 240 OpenAPI
  operations. Added FLUX 3 Klein (`flux-3/klein-text-to-image`, `flux-3/klein-edit-image`),
  Kling 4.0 (`kling-4.0/keyframe-to-video`, `kling-4.0/reference-to-video`), Vidu Q4
  (`vidu-q4/image-to-video`, `vidu-q4/reference-to-video`), and Seedance 2.5 Draft
  (`bytedance/seedance-2-5-draft`, which renders a Seedance 2.5 `draft: true` preview at 1080p). All are
  reachable through `kie_market_create_task`. KIE no longer documents `bytedance/seedance-1.5-pro`.
- The catalog now lists the Gemini 4 Argon chat endpoints and drops the legacy Suno `/api/v1/generate`
  paths, which the server did not use.
- `kie_create_image` follows GPT Image 2's updated resolution rules: 2K rejects 5:4, 4:5, 3:1, 1:3,
  and 9:21; 4K rejects 3:1, 1:3, and 9:21. 1:1 at 4K and `auto` above 1K are no longer blocked.

## 1.2.2 - 2026-10-07

- Refreshed the official KIE documentation snapshot (2026-10-07): 184 market models, 240 OpenAPI
  operations. Added Nano Banana 2.1 (`nano-banana-2-1`), reachable through `kie_market_create_task`.
  Several Imagen 4, Grok Imagine, Hailuo, Kling, and Wan 2.5 schemas now document `aspect_ratio`,
  `duration`, or `resolution`. The Wan 3.0 schema corrections are no longer needed.
- Seedance 2.5's documented prompt limit is now 20480 characters (was 30000); validation follows the catalog.

## 1.2.1 - 2026-10-01

- Refreshed 279 official documentation pages: 183 model schemas and 241 OpenAPI operations.
  Added 40 model identifiers, including Seedream 5.0 Flash, Qwen 2.1, Gemini 3.8 speech,
  and the unified Veo, Suno, Runway, Flux Kontext, and 4o operations. No model identifiers were removed.
- Updated dependencies and removed all reported npm security vulnerabilities.
- Migrated product operations to KIE's unified task endpoints. Product creation now uses
  `{model, input, callBackUrl}`. Each operation validates against its own official source schema.
- Included unified product models and all documented model variants in the Market registry.
- Corrected empty object schemas for media URLs when official request examples use URL strings.
  The manifest records each correction. Documentation retries bypass cached invalid responses.
- Fixed Gemini Omni's default duration, frame/reference validation, and unsupported reference errors.
- Started request timeouts after a connection slot becomes available. The MCP server reports the
  package version.

## 1.2.0 - 2026-09-09

- Refreshed the official KIE documentation snapshot (2026-09-09): 143 market models, 244 OpenAPI
  operations. New in the catalog: GPT Image 2.5 Flare and Sunburst (text-to-image and
  image-to-image), Gemini Omni 1.1 Flash, Wan 3.0 Video and Video Prime, and Grok Imagine Image 2.0
  segment edit. All are reachable through `kie_market_create_task`.
- `kie_create_image` now accepts the four GPT Image 2.5 models via `model`; GPT Image 2 stays the
  default. The 2.5 aspect ratios (27:16, 16:27, 9:8, 8:9) are accepted and per-model enums are
  enforced from the catalog.
- `kie_create_video` now accepts `wan/3-0-video`, `wan/3-0-video-prime`, and
  `google/gemini-omni-flash-1-1` alongside Seedance. Friendly fields are mapped to each model's
  native names (`audio`, uppercase Wan resolutions, Gemini `image_urls` and string durations).

## 1.1.1 - 2026-08-19

Removes the `POST /upload` endpoint added in 1.1.0. It did not buy what its release notes claimed:
the key a caller connects with is the same key KIE's own upload API accepts, so the endpoint proxied
a request the agent could already make directly. 1.1.0 described this as making local files "work
against the hosted relay", which was wrong — nothing was unlocked, only rerouted through an extra
hop.

- Removed `POST /upload`, along with `KIE_PUBLIC_URL` and `KIE_MAX_UPLOAD_BYTES`, which only existed
  to serve it. It also authenticated nothing: it checked that a bearer token was present, not that
  it was valid, leaving a deployment without `KIE_REMOTE_ACCESS_TOKEN` acting as an open 100MB
  proxy to KIE for anyone.
- Kept what actually changed agent behaviour, repointed at KIE. The server instructions, the
  `kie_upload_media` description, and the error for a `local_file` attempt still carry an exact
  working command; it now names `/api/file-stream-upload` on the configured KIE upload host instead
  of this server. That error is still classified as an input error rather than unknown, so an agent
  is not advised to retry a call that can never succeed.

The MCP surface is unchanged in both releases: `allowLocalFileUploads` stays false on the relay and
`sourceType: "local_file"` remains unavailable over MCP. What a remote agent gains is being told
where to send the bytes, not a transfer through MCP.

## 1.1.0 - 2026-08-19

Local files now work against the hosted relay. A remote server has no access to the caller's disk and
must never touch its own, which left base64 as the only route — unusable in practice, since a 1MB
image is roughly 350k tokens of context.

- Added `POST /upload` to the remote server. It takes a `multipart/form-data` file off the wire and
  forwards it to KIE's temporary File Upload API under the caller's own key, returning the resulting
  URL. Authentication matches `/mcp`. The body is streamed socket to socket and never buffered or
  written to disk, so a large file costs one connection and no memory.
- Added `uploadPath` and `fileName` as query parameters on that endpoint. Both are validated — the
  path against the same rules as the tools, the name against anything that could break out of the
  multipart header — and injected into the body, so the form itself needs only a `file` field.
- Added `KIE_MAX_UPLOAD_BYTES` (default 100MB, KIE's own ceiling). An oversized upload is refused with
  `413`, before forwarding when `Content-Length` declares it and mid-stream otherwise.
- Added the endpoint to what agents are told: the server instructions, the `kie_upload_media`
  description, and the error returned for a `local_file` attempt now all carry the exact command.
  Previously that error read as a misconfiguration to fix, naming an environment variable a remote
  caller has no way to set. This guidance appears only when running as the relay.
- Added `KIE_PUBLIC_URL` for deployments behind a proxy that does not send `X-Forwarded-Host` or
  `X-Forwarded-Proto`. It is what the addresses handed to agents are built from.

## 1.0.0 - 2026-08-19

Deciding whether a KIE task finished, failed, or is still running is now read from one place, against
the documented contract of `GET /api/v1/jobs/recordInfo`. This was the largest source of tasks that
appeared to hang, and of failures reported as flaky infrastructure.

- Fixed a failed generation being reported as still processing. `recordInfo` answers HTTP 200 with an
  envelope `code`, and `501 Generation Failed` and `408` (upstream produced nothing for over ten
  minutes) both mean the task is finished and unsuccessful. Those were being thrown as generic server
  errors and retried six times before surfacing as an infrastructure fault. They now end the wait
  immediately and report the failure with its code.
- Fixed a freshly created task being declared dead. `recordInfo` can briefly answer `422 recordInfo is
  null` or `404 Task not found` before a just-submitted task becomes queryable; `422` was classified as
  a caller input error and aborted the whole wait on the first poll. A not-yet-queryable record now
  gets its own 90-second grace budget, separate from the consecutive-error allowance, and a task id
  that never appears fails with a message saying so instead of timing out.
- Fixed the task state being read from the wrong field. The documented field is `data.state`; `status`
  is now only a fallback. The two readers in this server disagreed about which came first.
- Added `outcome` to every generation row — `pending`, `success`, `failed`, or `unrecognized` — as the
  single field callers should branch on. An undocumented state is reported as unfinished and named,
  rather than being silently treated as either done or broken.
- Fixed generated assets being mixed up with echoed input URLs. Results are now read from the fields
  the reference documents (`resultUrls`, `firstFrameUrl`/`lastFrameUrl`, `resultObject.mask_urls`) in
  their documented order, with a whole-payload scan kept only as a fallback.
- Added the non-URL `resultObject` to the result, for models documented to return one, and surfaced
  `failCode` alongside `failMsg`.
- A task KIE calls successful but returns nothing for is now flagged instead of reported as a clean
  success with an empty URL list.
- A wait that times out now names the last state KIE reported and says to collect the task rather than
  resubmit it.
- `kie_get_creation` now states the documented result-URL lifetime (as little as 24 hours, with generated media deleted after 14 days), and `kie_get_download_url` states that the link it returns expires after 20 minutes.
- Fixed generation requests being able to exceed KIE's documented account rate limit. KIE allows 20 new
  generation requests per 10 seconds and does **not** queue the excess — it rejects it, so an overrun lost
  work rather than delaying it. `KIE_MAX_CONCURRENT_REQUESTS` capped concurrency, not rate, and nothing
  retried a refused submission. Task creation now takes a slot from a sliding window before being sent, and
  a submission refused with 429 is re-sent honouring `Retry-After`. Only 429 is retried: a create request
  that may have landed is never sent twice. Tunable via `KIE_GENERATION_RATE_LIMIT`,
  `KIE_GENERATION_RATE_WINDOW_MS`, and `KIE_GENERATION_MAX_RETRIES`.
- Verified all 47 endpoints this server calls against the endpoint catalog extracted from the official docs:
  every path and method matches.
- Refreshed the official documentation snapshot to 2026-08-19. Same page, operation, and model counts, with
  upstream schema corrections picked up (Grok Imagine Image 2.0 segment-map inputs, a removed `nsfw_checker`
  field, clarified `task_id` semantics).
- `kie_upload_media` and the transport-specific upload tools now state the documented limits they are subject
  to: uploads are deleted after 3 days, base64 is for small files with the stream path preferred above 10MB,
  and URL uploads must resolve within a 30 second download timeout under a ~100MB ceiling.
- Polling now runs at a flat 3 second cadence by default, matching the interval KIE recommends for
  `recordInfo`. The fast initial ramp and the long-render ease are still implemented and still configurable
  via `KIE_POLL_FIRST_DELAY_MS` and `KIE_POLL_MAX_INTERVAL_MS`; they are simply inert at the new defaults.
- Added a landing page at `/` on the hosted relay, so someone who opens the bare hostname gets a short
  explanation, a copy-paste client configuration, a one-click-copy prompt they can hand to their IDE agent,
  and a link to the source, instead of a JSON 404.
- Cut the README roughly in half. It now leads with the agent prompt that does the setup, and sends readers to
  the site for the rest rather than repeating it.
- Documented throughout that this is an unofficial, community-built server with no affiliation to the
  KIE.ai team, and that the hosted instance is not run by them either.
- Rewrote the README around the hosted server as the default path, with local stdio installation as the
  alternative for anyone who wants local file uploads or wants nothing but API calls leaving their machine.
- Added a remote Streamable HTTP transport so the server can be hosted at a URL and used without installing anything locally. `npm run start:http` serves `POST /mcp` plus a `/healthz` probe, and a root `Dockerfile` deploys it on any container host.
- Made the hosted path a multi-tenant relay: every request carries its own KIE key in an `Authorization: Bearer` or `X-KIE-API-Key` header, so many people share one deployment without sharing credits. The relay keeps no key of its own, refuses keyless requests, and disables local file uploads. Optional `KIE_REMOTE_ACCESS_TOKEN` gates the deployment itself.

## 0.7.0 - 2026-08-18

- Refreshed the official KIE documentation snapshot from 254 to 264 pages, 220 to 230 OpenAPI operations, and 128 to 135 Market models. No model or endpoint was removed.
- Added seven newly documented models: Kling 3.0 Omni (text-to-video, image-to-video, reference-to-video, transformation) and Grok Imagine Image 2.0 (text-to-image, image-edit, segment-map).
- Fixed Seedance 2.5 rejecting inputs KIE now accepts. The catalog widened it to 1080p output and a 30000 character prompt, but hardcoded copies of the old limits still refused both.
- Stopped restating per-field model limits in the friendly video tool. Resolution and format enums, prompt length, reference-array sizes, and unsupported fields are now validated straight from the official catalog, so a `docs:update` keeps them correct instead of leaving hardcoded copies to drift. Cross-field rules that no schema can express are unchanged.
- Raised the video prompt ceiling to the highest documented model limit; the narrower per-model limits are still enforced before any billable request.

## 0.6.0 - 2026-08-18

Breaking: the create tools now take a `jobs` array, and the batch variants added in 0.5.0 are gone.
`kie_create_images`, `kie_create_videos`, and `kie_create_speeches` are folded into `kie_create_image`,
`kie_create_video`, and `kie_create_speech`; `kie_get_creations` is folded into `kie_get_creation`,
which now takes `taskIds`. One tool per media type, always parallel-shaped, so an agent has no
single-versus-batch decision to get wrong and no reason to loop.

- Cut the default tool surface from 25 tools and about 6,800 tokens of schema per model request to 11 tools and about 4,000. `KIE_TOOL_PROFILE=full` restores the advanced upload, Market status, product-API, webhook, and catalog tools.
- Added `idempotencyKey` to every create tool. Reusing a key replays the original submission instead of paying for a second generation, and a duplicate arriving while the first is in flight joins it rather than racing it. Keys are scoped per job position, so two deliberately identical jobs in one call still produce two tasks.
- Added an in-memory cache for finished tasks, so repeated status checks return instantly without touching the network.
- Added `category`, `retryable`, and `nextStep` to every error, so automated callers branch on fields instead of parsing messages.
- A call is now marked `isError` only when every job failed; a partial success stays a success with per-job error rows.
- Rewrote the server instructions around the parallel-by-default workflow, idempotency, and the error contract.
- Added a startup connection pre-warm so the first live call skips DNS, TCP, and the TLS handshake. Disable with `KIE_PREWARM_CONNECTION=false`.
- Single-job progress messages now report the task status instead of a "1/1 finished" tally.
- Added `KIE_TOOL_PROFILE`, `KIE_SUBMISSION_TTL_MS`, `KIE_RESULT_CACHE_TTL_MS`, and `KIE_PREWARM_CONNECTION`.

## 0.5.0 - 2026-08-18

- Removed the exponential backoff that was applied to healthy status polls. The cadence now ramps quickly to a steady interval and only eases for clearly long renders, cutting average result-detection lag from about 13s to about 1.4s and worst case from about 30s to under 4s on a typical video.
- Added a fast first status re-check (about 0.6s) so short image and voice jobs are returned almost as soon as KIE finishes them.
- Reserved exponential backoff for failures only, and honoured `Retry-After` when KIE rate limits a status check.
- Added a per-request deadline so one stalled socket is retried instead of consuming the whole wait budget, and raised the transient-failure tolerance from three consecutive errors to six.
- Added `kie_create_images` and `kie_create_speeches` for parallel submission of up to 16 independent image or voice jobs, closing the gap where only video had a parallel tool.
- Kept batches alive when one job fails validation: the bad job is reported on its own row and the rest are still submitted.
- Added jittered poll sleeps and a `KIE_MAX_CONCURRENT_REQUESTS` ceiling so parallel batches do not reach KIE in one synchronized burst.
- Made progress notifications coalescing and non-blocking, so parallel poll loops no longer queue behind each other's client notifications.
- Added `KIE_POLL_FIRST_DELAY_MS`, `KIE_POLL_MAX_INTERVAL_MS`, `KIE_POLL_EASE_AFTER_MS`, `KIE_REQUEST_TIMEOUT_MS`, and `KIE_MAX_CONCURRENT_REQUESTS`, and lowered the default `KIE_POLL_INTERVAL_MS` from 3000 to 2500.

## 0.4.0 - 2026-08-10

- Added parallel submission for up to 16 independent Seedance video jobs and parallel status checks for up to 32 KIE tasks.
- Added standard MCP progress notifications with heartbeat updates, cancellation, request deadlines, and retry rules for temporary status failures.
- Added normalized friendly-tool results with structured task IDs, partial-failure handling, direct media links, and URL-derived MIME types.
- Preserved accepted KIE task IDs when waiting fails, so users can resume a paid task without submitting it again.
- Added Seedance 2 Fast and Seedance 2 Mini support, including a low-cost Mini smoke-test workflow.
- Split friendly media tools, Market task submission, progress reporting, and result formatting into focused modules.

## 0.3.0 - 2026-08-07

- Renamed the project and extension to KIE.AI MCP, with the `kie-ai-mcp` repository, package, server, and release-asset names.
- Reorganized the README into a shorter creator-first quick start with focused links to installation, compatibility, technical, privacy, cost, and troubleshooting documentation.

## 0.2.3 - 2026-08-07

- Updated transitive `fast-uri`, `hono`, and `ip-address` dependencies to patched releases, resolving five Dependabot advisories covering host confusion, SSRF/trust-boundary bypasses, and CORS middleware ReDoS.

## 0.2.2 - 2026-08-07

- Refreshed the official KIE documentation snapshot from 244 to 254 pages, 210 to 220 OpenAPI operations, and 119 to 128 Market models.
- Added nine newly documented models across Seedance 2.5, MiniMax H3, Qwen3, and Seedream 5 Pro Layer Decomposition.
- Added Seedance 2.5 to the friendly video tool with its official duration, resolution, reference-media, prompt, and output-format limits.
- Updated changed official schemas for existing Grok, Wan, Topaz, Omnihuman, Bytedance, Hailuo, Qwen, Seedream, Flux, and Z-Image models.

## 0.2.1 - 2026-07-31

- Added focused setup guidance for Claude, ChatGPT/Codex, Cursor, VS Code/Copilot, and Windsurf.
- Documented the separate remote HTTPS requirement for ChatGPT web instead of misrepresenting the local stdio release as browser-compatible.
- Restricted local reference uploads to a required, user-selected media folder with canonical-path and symlink containment.
- Replaced Unix-only build commands with a cross-platform Node build and added Windows CI coverage.
- Added release tag/version validation and a SHA-256 checksum asset.
- Aligned the MCP protocol version with the package and extension release version.
- Refreshed the official KIE snapshot for current safety-checker fields across Bytedance, Hailuo, Qwen2, and Z-Image schemas.

## 0.2.0 - 2026-07-30

- Added a one-file Claude Desktop extension with secure KIE key configuration and bundled runtime dependencies.
- Repositioned the project as KIE Creator for Claude, a pay-as-you-go alternative to subscription-based creative MCPs.
- Rewrote the README for non-technical creators and moved source installation, tools, configuration, and maintenance details to a technical reference.
- Removed Docker, Docker Compose, Docker scripts, and container-specific documentation.
- Added validated `.mcpb` release packaging and an automated tagged-release workflow.
- Fixed `$kie-ai update` handling of the updater's intentional drift-detected exit status.
- Refreshed the official snapshot for the latest Market schema changes, including `nsfw_checker` placement across Seedance, Bytedance, Wan, and Qwen2 models.
- Added a deterministic `$kie-ai update` maintenance script with checkout discovery, no-op drift checks, full release validation, and generated-snapshot rollback on failure.
- Added the `kie-ai-docs` official-documentation sync CLI and routed, repo-scoped `$kie-ai` agent skill.
- Added provenance hashes, freshness metadata, schema-conflict reporting, transactional snapshot replacement, and an optional validated `KIE_DOCS_DATA_DIR`.
- Added executable-endpoint correction records for the three native KIE upload APIs when stale OpenAPI server declarations conflict with official request URLs.
- Added `kie_upload_media`, native file-backed multipart streaming, and an MCP doctor that verifies initialization, discovery, optional live authentication, shutdown, and child-process cleanup.
- Refreshed the bundled snapshot from `https://docs.kie.ai/llms.txt` to 244 pages, 210 OpenAPI operations, 78 paths, and 119 unique Market models.
- Corrected the Suno voice-availability operation to the officially documented `POST` method.
- Added updater rollback, origin, schema-invariant, package, MCP-resource, and curated-operation conformance coverage.
- Added official-schema validation for Market inputs and product-specific query/body parameters, plus a product operation schema discovery tool.
- Aligned friendly GPT Image 2, Seedance 2, and ElevenLabs Turbo 2.5 limits and cross-field rules with their official KIE schemas.
- Added exponential Market task polling and robust OpenAPI fence parsing for official pages containing nested code examples.

## 0.1.0 - 2026-07-02

- Initial local MCP server for KIE.AI.
- Added friendly creation tools for image, video, speech, and task result polling.
- Added raw KIE Market, product API, upload, credits, download URL, webhook verification, and local documentation tools.
- Bundled docs-derived KIE endpoint and model catalogs from the official KIE documentation crawl.
- Added MCP client examples, tests, and direct stdio MCP smoke verification.
