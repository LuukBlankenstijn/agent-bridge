import { setTimeout as sleep } from "node:timers/promises";
import { dataDir, ensureSetup, folderName } from "./config.js";
import { linkSession, readEvents, renderEvent, sendCommand, TRUST_GUIDE, type Claim, type PushEvent } from "./events.js";
import { connectionRefused, ensureDaemon } from "./launch.js";
import { USAGE } from "./usage.js";

interface OpencodeEvent {
  type: string;
  location?: { directory?: string };
  data?: { sessionID?: string };
}

interface OpencodeContext {
  location: { directory: string };
  options: Record<string, unknown>;
  event: { subscribe(options: { types?: string[]; signal?: AbortSignal }): AsyncIterable<OpencodeEvent> };
  session: {
    prompt(input: { sessionID: string; text: string }): Promise<unknown>;
    synthetic(input: { sessionID: string; text: string }): Promise<unknown>;
    instructions: { entry: { put(input: { sessionID: string; key: string; value: string }): Promise<void> } };
  };
  command: {
    transform(
      callback: (editor: {
        add(definition: {
          name: string;
          description: string;
          execute(input: { sessionID: string; prompt: { text?: string } }): Promise<void>;
        }): void;
      }) => void,
    ): Promise<unknown>;
  };
}

const RETRY_MS = 2_000;

export default {
  id: "agent-bridge",
  setup(ctx: OpencodeContext) {
    const directory = ctx.location.directory;
    const claim: Claim = {
      folder: folderName(directory),
      ...(typeof ctx.options.agent === "string" ? { name: ctx.options.agent } : {}),
    };
    const client = String(process.pid);
    const dir = dataDir();
    const controller = new AbortController();
    const waiting: PushEvent[] = [];
    let sessionID: string | undefined;

    const deliver = async (event: PushEvent) => {
      if (sessionID === undefined) waiting.push(event);
      else await ctx.session.prompt({ sessionID, text: renderEvent(event) });
    };

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.inbox.enqueued"], signal: controller.signal })) {
        if (event.location?.directory !== directory || !event.data?.sessionID) continue;
        const id = event.data.sessionID;
        if (sessionID !== id) {
          const first = sessionID === undefined;
          sessionID = id;
          await ctx.session.instructions.entry.put({ sessionID: id, key: "agent-bridge", value: TRUST_GUIDE }).catch(() => {});
          await ensureSetup(dir)
            .then((config) => linkSession(config, client, id, !first))
            .catch(() => {});
        }
        for (const pending of waiting.splice(0)) await deliver(pending);
      }
    })().catch(() => {});

    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const config = await ensureSetup(dir);
          for await (const event of readEvents(config, client, claim, controller.signal)) {
            if (event.meta.kind === "hello" || event.meta.kind === "identity") claim.resume = event.meta.id;
            if (event.meta.kind !== "hello") await deliver(event);
          }
        } catch (error) {
          if (connectionRefused(error)) await ensureDaemon(await ensureSetup(dir), dir).catch(() => {});
          await sleep(RETRY_MS);
        }
      }
    })();

    void ctx.command.transform((editor) => {
      editor.add({
        name: "bridge",
        description: `agent-bridge: ${USAGE}`,
        async execute({ sessionID: commandSession, prompt }) {
          const config = await ensureSetup(dir);
          await ensureDaemon(config, dir).catch(() => {});
          const text = await sendCommand(config, client, prompt.text ?? "").catch(
            (error: unknown) => `agent-bridge failed: ${error}`,
          );
          await ctx.session.synthetic({ sessionID: commandSession, text });
        },
      });
    });

    return () => controller.abort();
  },
};
