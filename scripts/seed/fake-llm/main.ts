import process from "node:process";
import { FakeLlm } from "./server";

/**
 * Runs the fake LLM as a process of its own (a compose service, or a local
 * check): `tsx scripts/seed/fake-llm/main.ts [port] [host]`. The seed starts
 * its own in-process stub unless SEED_FAKE_LLM_URL points at one of these.
 */
const port = Number(process.argv[2] ?? process.env.FAKE_LLM_PORT ?? 4010);
const host = process.argv[3] ?? process.env.FAKE_LLM_HOST ?? "127.0.0.1";

const fake = await FakeLlm.start({ port, host });
process.stderr.write(`fake-llm listening on ${host}:${port} (API ${fake.baseUrl})\n`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void fake.stop().then(() => process.exit(0));
  });
}
// A standalone stub is the process: keep it alive.
setInterval(() => undefined, 1 << 30);
