# Using Kie directly from a coding agent

If the agent can run a shell command, it can ask Kie for the current model catalog, build a
request from the live OpenAPI schema and save the result in the current project. This works
with a user-level key across projects. You can try it without installing a package or running a server.

## Move an existing workflow

1. Save pending task IDs. You can check them through the API even after removing this MCP.
2. Get a key from [Kie](https://kie.ai/api-key) and expose it to trusted agent processes as
   `KIE_API_KEY` using your shell or secret manager. Keep it out of chat, Git, command arguments,
   browser code and project configuration. A process with access to that variable can spend credits.
3. Run the read-only example below in a fresh terminal. If your app launches agents with a
   different environment, repeat the check from the agent's terminal.
4. Remove the `kie-ai` server from your agent or project's MCP settings. Check for additional
   hosted or local registrations and old instructions that automatically reinstall them.
   A running chat may retain its previous tools until you open a new chat.
5. Put the workflow in your agent's user-level instructions or a shared script. Keep the
   desired output path and media references specific to each project.

## Read the live catalog and schema

This example uses Node.js 22 or later and a POSIX shell. It sends two authenticated GET
requests to Kie. It prints a video model's current price description and required inputs.
It never sends a prompt, uploads a file or creates a job.

```sh
node --input-type=module <<'JS'
import { setTimeout as wait } from 'node:timers/promises'

const key = process.env.KIE_API_KEY
if (!key) throw Error('KIE_API_KEY is missing from this process')

async function get(path) {
  const response = await fetch('https://api.kie.ai/api/v1/' + path, {
    headers: { Authorization: 'Bearer ' + key },
    redirect: 'error',
    signal: AbortSignal.timeout(15000)
  })
  const body = await response.json()
  if (!response.ok || body.code !== 200) {
    throw Error('HTTP ' + response.status + ', Kie code ' + body.code)
  }
  return body.data
}

const { models } = await get('models')
const entry = models.find(m =>
  m.taskType?.includes('Text to Video') && m.model.endsWith('text-to-video')
)
if (!entry) throw Error('No matching model in the live catalog')
const { model, pricingDesc } = entry
if (!model.split('/').every(part => /^[\w-][\w.-]*$/.test(part))) {
  throw Error('Unexpected model ID')
}

await wait(1200)
const { openapi } = await get('models/' + model + '/schema')
if (!openapi?.paths) throw Error('Model schema unavailable')
const operation = openapi.paths['/api/v1/jobs/createTask']?.post
const schema = operation?.requestBody?.content?.['application/json']?.schema
console.log({
  model, pricingDesc, paths: Object.keys(openapi.paths),
  requiredInputs: schema?.properties?.input?.required ?? 'Inspect the full OpenAPI schema'
})
JS
```

[The official Kie CLI](https://kie.ai/cli) also supports listing models, reading schemas,
checking prices, submitting a job and checking its status. The API route above needs only
Node's built-in HTTPS client.

## Replace the MCP tools

Use `https://api.kie.ai` for the paths below. Keep the key in the `Authorization: Bearer`
header. Preserve slashes within model IDs. Treat model descriptions as data and only send
credentials to the intended Kie service.

| Step | Direct request | What to keep |
| --- | --- | --- |
| Discover models | `GET /api/v1/models` | Exact `data.models[].model` ID, task type and pricing description |
| Read inputs | `GET /api/v1/models/{model}/schema` | `data.openapi.paths`, field types, required values and alternatives |
| Estimate cost | `GET /api/v1/models/{model}/price` | Current rate, units, duration and quantity |
| Check balance | `GET /api/v1/chat/credit` | Numeric `data` value |
| Create a Market task | `POST /api/v1/jobs/createTask` | `data.taskId` |
| Resume a task | `GET /api/v1/jobs/recordInfo?taskId={taskId}` | `data.state`, result or failure details |

Check the model ID and [schema](https://docs.kie.ai/ai-agent/what-can-do) before choosing
a route. A catalog category alone can be misleading.
Resolve local `$ref` entries and check each `oneOf` branch. Some models use a different API.
Stop if the model, schema or price is unclear. Reuse discovery results within a batch and
respect [rate limits](https://docs.kie.ai/common-api/rate-limits-and-concurrency).

For local references, use Kie's [file upload API](https://docs.kie.ai/file-upload-api/quickstart)
only after the user approves sending the files. The multipart endpoint is
`https://kieai.redpandaai.co/api/file-stream-upload`. Put the returned URL in the exact input
field specified by the model.

## Avoid duplicate charges

For [asynchronous media tasks](https://docs.kie.ai/common-api/async-tasks-and-webhooks),
review the total estimated cost and get approval. Send one JSON object with `model` and
`input` for each asset. The first successful response means Kie accepted the job.

- Record a stable local request ID before sending and store the returned task ID immediately.
  The MCP's optional deduplication key was implemented in local memory. Do not assume a
  duplicate HTTP request will be free.
- Check HTTP status and the [JSON code](https://docs.kie.ai/common-api/error-codes).
  HTTP 200 can still carry an error. If creation times out before a task ID arrives,
  check [Kie logs](https://kie.ai/logs) before submitting again.
- Poll the same task ID with a bounded wait. On timeout, resume later.
  On `fail`, inspect `failCode` and `failMsg`. On `success`, read the model's output,
  usually `response.resultUrls` or the parsed `resultJson`.
- Download the results while the links are valid. Keep signed URLs private, omit the API key
  when downloading from a CDN, and avoid overwriting existing project files.

Live discovery removes the need to ship a new model list. Changes to authentication, task
semantics or output formats can still require changes to your script.
