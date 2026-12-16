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

interface Stream {
  claim: Claim;
  abort: AbortController;
  ready: Promise<void>;
}

export default {
  id: "agent-bridge",
  setup(ctx: OpencodeContext) {
    const directory = ctx.location.directory;
    const folder = folderName(directory);
    const name = typeof ctx.options.agent === "string" ? ctx.options.agent : undefined;
    // The OpenCode server hosts many sessions in one process. Each session gets
    // its own bridge client and event stream, so identities never merge and a
    // message is delivered to the session it belongs to.
    const base = String(process.pid);
    const dir = dataDir();
    const controller = new AbortController();
    const streams = new Map<string, Stream>();

    const clientOf = (sessionID: string) => `${base}:${sessionID}`;

    const start = (sessionID: string): Stream => {
      const existing = streams.get(sessionID);
      if (existing !== undefined) return existing;
      let ready!: () => void;
      const stream: Stream = {
        claim: { folder, ...(name === undefined ? {} : { name }) },
        abort: new AbortController(),
        ready: new Promise<void>((resolve) => (ready = resolve)),
      };
      streams.set(sessionID, stream);
      const client = clientOf(sessionID);
      void (async () => {
        let linked = false;
        while (!stream.abort.signal.aborted) {
          try {
            const config = await ensureSetup(dir);
            for await (const event of readEvents(config, client, stream.claim, stream.abort.signal)) {
              if (event.meta.kind === "hello" || event.meta.kind === "identity") stream.claim.resume = event.meta.id;
              if (event.meta.kind === "hello") {
                if (!linked) {
                  linked = true;
                  await linkSession(config, client, sessionID).catch(() => {});
                  ready();
                }
              } else {
                await ctx.session.prompt({ sessionID, text: renderEvent(event) });
              }
            }
          } catch (error) {
            if (stream.abort.signal.aborted) return;
            if (connectionRefused(error)) await ensureDaemon(await ensureSetup(dir), dir).catch(() => {});
          }
          await sleep(RETRY_MS);
        }
      })();
      return stream;
    };

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.inbox.enqueued"], signal: controller.signal })) {
        if (event.location?.directory !== directory || !event.data?.sessionID) continue;
        const id = event.data.sessionID;
        start(id);
        await ctx.session.instructions.entry.put({ sessionID: id, key: "agent-bridge", value: TRUST_GUIDE }).catch(() => {});
      }
    })().catch(() => {});

    void ctx.command.transform((editor) => {
      editor.add({
        name: "bridge",
        description: `agent-bridge: ${USAGE}`,
        async execute({ sessionID: commandSession, prompt }) {
          const config = await ensureSetup(dir);
          await ensureDaemon(config, dir).catch(() => {});
          const stream = start(commandSession);
          await Promise.race([stream.ready, sleep(5_000)]);
          const text = await sendCommand(config, clientOf(commandSession), prompt.text ?? "").catch(
            (error: unknown) => `agent-bridge failed: ${error}`,
          );
          await ctx.session.synthetic({ sessionID: commandSession, text });
        },
      });
    });

    return () => {
      controller.abort();
      for (const stream of streams.values()) stream.abort.abort();
    };
  },
};
