import { readFile } from "node:fs/promises";
import { CliError, rpcCall, type CliEnv, type Command } from "../../cli/index.js";

export function contentKey(to: string, kind: string, body: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(`${to}|${kind}|${body}`)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return `mail:${hash.toString(16).padStart(16, "0")}`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

export async function mail(
  env: CliEnv,
  [verb, ...args]: readonly string[],
  stdin: () => Promise<string> = readStdin,
  call = rpcCall,
): Promise<string> {
  const usage = (message: string) => new CliError(2, message);
  if (verb !== "send") {
    throw usage("usage: quaqua mail send --to <agent> --kind <kind> [--body-file -|<path>]");
  }
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    if (flag === "--from") throw usage("--from is not permitted; the sender is the calling agent");
    if (!["--to", "--kind", "--body-file", "--body", "--client-id"].includes(flag)) {
      throw usage(`unknown option for mail send: ${flag}`);
    }
    const value = args[i + 1];
    if (value === undefined) throw usage(`${flag} needs a value`);
    values.set(flag, value);
  }
  const to = values.get("--to");
  const kind = values.get("--kind");
  if (to === undefined) throw usage("missing required flag: --to <name>");
  if (kind === undefined) throw usage("missing required flag: --kind <kind>");
  const file = values.get("--body-file");
  let body = values.get("--body");
  if (body === undefined) {
    const source = file !== undefined && file !== "-" ? file : undefined;
    try {
      body = source === undefined ? await stdin()
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(source));
    } catch (err) {
      const label = source === undefined ? "stdin" : `body file '${source}'`;
      throw new CliError(1, `failed to read ${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const sent = await call(env, "mail.send", {
    to, kind, body, dedupe_key: values.get("--client-id") ?? contentKey(to, kind, body),
  });
  const row = sent && typeof sent === "object" && !Array.isArray(sent) ? sent : {};
  return `mail id=${JSON.stringify(row.id ?? null)} ${row.created === false ? "duplicate" : "created"}`;
}

export const command: Command = {
  name: "mail",
  help: "mail send --to <agent> --kind <kind> [--body-file -|<path>] [--body <text>] [--client-id <key>]",
  run: (env, args) => mail(env, args),
};
