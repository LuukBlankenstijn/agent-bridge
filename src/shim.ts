import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ensureSetup, folderName, VERSION, type Config } from "./config.js";
import { CLIENT_HEADER, linkSession, readEvents, type Claim, type PushEvent } from "./events.js";
import { connectionRefused, ensureDaemon } from "./launch.js";

const SESSION_TIMEOUT_MS = 15_000;
const RECONNECT_ATTEMPTS = 30;

function retryable(error: unknown): boolean {
  return connectionRefused(error) || (error instanceof StreamableHTTPError && error.code === 409);
}

async function connect(config: Config, client: string): Promise<Client> {
  const mcp = new Client({ name: "agent-bridge-stdio", version: VERSION });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${config.mcpPort}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${config.adminToken}`, [CLIENT_HEADER]: client } },
    }),
  );
  return mcp;
}

function owningClient(): string {
  const owner = process.env.PI_TERMINAL_OWNER_PID;
  if (owner === undefined) return String(process.ppid);
  try {
    const parent = execFileSync("ps", ["-o", "args=", "-p", String(process.ppid)], { encoding: "utf8" });
    return parent.includes("__omp_worker_daemon") ? owner : String(process.ppid);
  } catch {
    return String(process.ppid);
  }
}

export async function runStdioShim(name: string | undefined, dir: string): Promise<void> {
  process.stdin.on("end", () => process.exit(0));
  const config = await ensureSetup(dir);
  const client = owningClient();
  const claim: Claim = { folder: folderName(), ...(name === undefined ? {} : { name }) };
  let session = Promise.withResolvers<void>();
  let deliver: ((event: PushEvent) => Promise<void>) | undefined;
  const early: PushEvent[] = [];

  await ensureDaemon(config, dir);
  void (async () => {
    while (true) {
      try {
        for await (const event of readEvents(config, client, claim)) {
          if (event.meta.kind === "identity" || event.meta.kind === "hello") claim.resume = event.meta.id;
          if (event.meta.kind === "hello") session.resolve();
          else if (deliver === undefined) early.push(event);
          else await deliver(event);
        }
      } catch (error) {
        if (connectionRefused(error)) await ensureDaemon(config, dir).catch(() => {});
      }
      session = Promise.withResolvers<void>();
      await sleep(1000);
    }
  })();
  const opened = await Promise.race([session.promise.then(() => true), sleep(SESSION_TIMEOUT_MS, false)]);
  if (!opened) throw new Error("the agent-bridge daemon did not open a session for this agent");
  const claudeSession = process.env.CLAUDE_CODE_SESSION_ID;
  const startedByClaude = process.env.CLAUDE_CODE_MESSAGING_SOCKET?.endsWith(`/${process.ppid}.sock`) === true;
  if (claudeSession !== undefined && startedByClaude) await linkSession(config, client, claudeSession).catch(() => {});

  let mcp = await connect(config, client);
  let reconnecting: Promise<Client> | undefined;
  const reconnect = async (): Promise<Client> => {
    for (let attempt = 1; ; attempt++) {
      await session.promise;
      try {
        return await connect(config, client);
      } catch (error) {
        if (!retryable(error) || attempt === RECONNECT_ATTEMPTS) throw error;
        await sleep(500);
      }
    }
  };
  const forward = async <T>(request: (mcp: Client) => Promise<T>): Promise<T> => {
    try {
      return await request(mcp);
    } catch (error) {
      if (!retryable(error)) throw error;
      reconnecting ??= reconnect().finally(() => {
        reconnecting = undefined;
      });
      mcp = await reconnecting;
      return request(mcp);
    }
  };

  const server = new Server(
    { name: "agent-bridge", version: VERSION },
    {
      capabilities: { tools: {}, prompts: {}, experimental: { "claude/channel": {} } },
      instructions: mcp.getInstructions(),
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, (request) => forward((c) => c.listTools(request.params)));
  server.setRequestHandler(CallToolRequestSchema, (request) =>
    forward((c) => c.callTool(request.params, undefined, { timeout: (config.waitCapSeconds + 10) * 1000 })),
  );
  server.setRequestHandler(ListPromptsRequestSchema, (request) => forward((c) => c.listPrompts(request.params)));
  server.setRequestHandler(GetPromptRequestSchema, (request) => forward((c) => c.getPrompt(request.params)));
  await server.connect(new StdioServerTransport());

  deliver = (event) => server.notification({ method: "notifications/claude/channel", params: event });
  for (const event of early.splice(0)) await deliver(event);
}
