# KIE.AI MCP

**Archived · [v1.4.1](https://github.com/alfman99/kie-ai-mcp/releases/tag/v1.4.1) is the final release.**
This independent MCP server connected desktop apps and coding agents to Kie's image, video and
speech models. The source and release files remain available under the [MIT license](LICENSE).
There are no planned catalog refreshes, fixes or security updates.

**[Use the Kie API directly from your agent →](docs/KIE_DIRECT_API.md)**

## Why I switched

My coding agent already has a terminal and can make HTTPS requests. Maintaining a second copy
of Kie's model catalog became the most fragile part of the workflow. For example, Kie added
word timestamps to [ElevenLabs Turbo 2.5](https://docs.kie.ai/market/elevenlabs/text-to-speech-turbo-2-5.md).
The validator in this release rejects `timestamps` because that field is missing from its
[December 21 snapshot](src/data/docs_manifest.json).

I now ask Kie for the available models and the selected model's schema before every job.
That lets the agent discover new parameters without waiting for a release of this server.
The same user-level API key works across projects. There is no MCP process to register or
restart, and requests go straight to Kie without a hosted relay.

The local MCP server also calls Kie directly. Its typed tools, batching and progress reporting
can still help clients that lack terminal access. The trade-off with this implementation is
that its built-in model lists and validation rules are frozen.

## Try it without generating anything

Give your agent access to `KIE_API_KEY` through your environment or secret manager, then ask it
to do the following.

> Use the Kie API directly. Search the live catalog for an image model, get its schema and
> show me the price and the request you would use for a square photo of a ceramic mug.
> Only make GET requests. Do not upload files, generate media or print the key.

The [migration guide](docs/KIE_DIRECT_API.md) includes a runnable read-only example,
the official API endpoints, and instructions for resuming a task without paying twice.
Kie also provides [agent skills](https://docs.kie.ai/ai-agent/what-can-do) and a
[standalone CLI](https://kie.ai/cli).

## Existing installations

Keep any outstanding task IDs before disconnecting. Removing the MCP server does not cancel
a task already running at Kie. Check [your Kie logs](https://kie.ai/logs) before resubmitting
if you lost the response. Availability of the legacy hosted service is not guaranteed.

- [Final extension and checksum](https://github.com/alfman99/kie-ai-mcp/releases/tag/v1.4.1)
- [Legacy setup and documentation](docs/README.md)
- [Release history](CHANGELOG.md) and [key handling](SECURITY.md)

This was a community project. For billing and service questions, contact [Kie](https://kie.ai).
