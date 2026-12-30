# Contribute to KIE.AI MCP

This repository is archived. These development instructions are for people maintaining a fork.
For a new agent integration, start with [the direct API guide](docs/KIE_DIRECT_API.md).

For setup help, use the [documentation index](docs/README.md). For a code change, build the
repository and run the checks below. Describe the problem and how your change fixes it in the pull request.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run mcp:doctor
```

Claude Desktop extension:

```bash
npm run bundle:claude
```

## Pull Requests

- Keep API keys, `.env`, generated media, and local task outputs out of commits.
- Add or update tests for behavior changes.
- Update `README.md` or `docs/` when changing user-facing setup or tool behavior.
- Prefer friendly creative tools for user-facing workflows and keep raw API tools available for advanced control.

## Documentation Sources

The bundled catalogs are generated only from `https://docs.kie.ai/llms.txt` and the official `docs.kie.ai` Markdown pages it lists.

```bash
npm run docs:check
npm run docs:update
```

Review `src/data/docs_manifest.json` and the generated diff before changing code assumptions. Never hand-edit `src/data`, accept a partial crawl, or use third-party documentation as an API source. After a refresh, audit curated defaults in `src/server.ts` and product operations in `src/products.ts`, then run the normal test, typecheck, build, and package checks.
