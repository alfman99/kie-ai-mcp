#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initSentry } from "./sentry.js";
import { createKieMcpServer } from "./server.js";

initSentry();

const server = createKieMcpServer();
const transport = new StdioServerTransport();

await server.connect(transport);

