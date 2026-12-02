import { dataDir, ensureSetup, type Config } from "./config.js";
import { completeCommand, linkSession, pushEvent, renderEvent, sendCommand } from "./events.js";
import { ensureDaemon } from "./launch.js";
import { USAGE } from "./usage.js";

interface McpNotification {
  server: string;
  method: string;
  params: unknown;
}

interface SessionContext {
  sessionManager: { getSessionId(): string };
}

interface Completion {
  label: string;
  value: string;
  description: string;
}

interface OmpExtensionApi {
  on(event: "mcp_notification", handler: (event: McpNotification) => void): void;
  on(event: "session_start" | "session_switch", handler: (event: unknown, ctx: SessionContext) => Promise<void>): void;
  sendUserMessage(content: string, options: { deliverAs: "aside"; attribution: "agent" }): void;
  sendMessage(message: { customType: string; content: string; display: boolean }): void;
  registerCommand(
    name: string,
    command: {
      description: string;
      handler: (args: string) => Promise<void>;
      getArgumentCompletions: (prefix: string) => Promise<Completion[] | null>;
    },
  ): void;
}

const client = String(process.pid);

async function daemon(): Promise<Config> {
  const dir = dataDir();
  const config = await ensureSetup(dir);
  await ensureDaemon(config, dir);
  return config;
}

export default function agentBridge(pi: OmpExtensionApi): void {
  const link = async (_event: unknown, ctx: SessionContext) => {
    await linkSession(await daemon(), client, ctx.sessionManager.getSessionId()).catch(() => {});
  };
  pi.on("session_start", link);
  pi.on("session_switch", link);

  pi.on("mcp_notification", (event) => {
    if (event.method !== "notifications/claude/channel") return;
    const parsed = pushEvent.safeParse(event.params);
    if (!parsed.success || parsed.data.meta.bridge !== "agent-bridge") return;
    pi.sendUserMessage(renderEvent(parsed.data), {
      deliverAs: "aside",
      attribution: "agent",
    });
  });

  pi.registerCommand("bridge", {
    description: `agent-bridge: ${USAGE}`,
    async handler(args) {
      const text = await daemon()
        .then((config) => sendCommand(config, client, args))
        .catch((error: unknown) => `agent-bridge failed: ${error}`);
      pi.sendMessage({ customType: "agent-bridge", content: text, display: true });
    },
    async getArgumentCompletions(prefix) {
      const config = await ensureSetup(dataDir());
      const items = await completeCommand(config, client, prefix).catch(() => []);
      return items.length > 0 ? items : null;
    },
  });
}
