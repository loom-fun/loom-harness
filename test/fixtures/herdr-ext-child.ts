// Child for test/herdrstate.test.ts: loads extensions/herdr.ts as pi would, writes what pi writes, then shuts down.
// It runs in its own process because the extension wraps process.stdout, which node --test uses for its reports.
import herdrExt from "../../extensions/herdr.ts";

const handlers: Record<string, Function> = {};
herdrExt({ on: (e: string, f: Function) => (handlers[e] = f) } as any);
handlers.session_start({}, { mode: "interactive" });
process.stdout.write(process.argv[2]);
await new Promise((r) => setTimeout(r, 100));
await handlers.session_shutdown({});
