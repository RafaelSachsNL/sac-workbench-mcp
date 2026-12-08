#!/usr/bin/env node
// Starts the built server over stdio and lists its tools — a smoke check that needs no SAC tenant (used in CI).
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const server = (mode) => new StdioClientTransport({ command: "node", args: [fileURLToPath(new URL("../build/index.js", import.meta.url))], env: { ...process.env, SAC_TOOL_MODE: mode }, stderr: "ignore" });

// focus mode (default): grouped tools with an operation, plus sac_describe
const focused = new Client({ name: "list-tools", version: "0.0.1" });
await focused.connect(server("focused"));
const grouped = (await focused.listTools()).tools;
await focused.close();
console.log(`focus mode: ${grouped.length} tools`);
if (grouped.length < 15 || !grouped.some((t) => t.name === "sac_describe")) throw new Error("focus mode: grouped tools missing");

const client = new Client({ name: "list-tools", version: "0.0.1" });
await client.connect(server("full"));
const { tools } = await client.listTools();
const { prompts } = await client.listPrompts();
console.log(`full mode: ${tools.length} tools, ${prompts.length} prompts`);
if (tools.length < 100) throw new Error("too few tools registered");
const guide = await client.getPrompt({ name: "story_guidelines" });
if (!guide.messages[0]?.content?.text?.includes("Story guidelines")) throw new Error("story_guidelines prompt is broken");
await client.close();
