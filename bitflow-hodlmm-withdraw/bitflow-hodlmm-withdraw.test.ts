/**
 * A failed run says why, on stdout, as JSON with a status.
 *
 * `doctor` used to leave stdout empty when `--wallet` was missing, and print a bare `{ "error" }`
 * with no `status` when a read failed. A caller that keeps only stdout saw exit 1 and no reason,
 * and one that reads `status` took the failure for an answer.
 *
 * Each case runs the real command line in its own process, with `fetch` answered by a preload, so
 * nothing leaves the machine.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "bitflow-hodlmm-withdraw.ts");
const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";

const dir = mkdtempSync(join(tmpdir(), "hodlmm-withdraw-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What the network does in one case: the body of a `fetch` that is given the address asked for. */
const NETWORK = {
  down: `throw new Error("Unable to connect");`,
  "down without a word": `throw new Error("");`,
  "answering 503": `return new Response("busy", { status: 503 });`,
  "answering something that is not JSON": `return new Response("<html>", { status: 200 });`,
  up: `
    if (url.includes("/v2/contracts/interface/")) return Response.json({ functions: [{ name: "withdraw-liquidity-same-multi", access: "public" }] });
    if (url.includes("/extended/v1/contract/")) return Response.json({ canonical: true });
    if (url.includes("/mempool")) return Response.json({ total: 0, results: [] });
    if (url.includes("/extended/v1/address/")) return Response.json({ balance: "7309349", locked: "0", stx: { balance: "7309349", locked: "0" } });
    throw new Error("unstubbed address in test: " + url);`,
} as const;

function run(args: string[], network: keyof typeof NETWORK) {
  const preload = join(dir, `${network.replace(/ /g, "-")}.ts`);
  writeFileSync(preload, `globalThis.fetch = (async (input: any) => { const url = String(input?.url ?? input); ${NETWORK[network]} }) as any;\n`);
  const done = Bun.spawnSync([process.execPath, "--preload", preload, SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString() };
}

describe("a failed run says why on stdout", () => {
  const FAILS: [string, string[], keyof typeof NETWORK, string, RegExp][] = [
    ["doctor with no wallet", ["doctor"], "up", "doctor", /'--wallet <address>' not specified/],
    ["doctor with an option it does not have", ["doctor", "--wallet", WALLET, "--bogus"], "up", "doctor", /unknown option '--bogus'/],
    ["doctor with the network down", ["doctor", "--wallet", WALLET], "down", "doctor", /Unable to connect/],
    ["doctor when the failure has no words", ["doctor", "--wallet", WALLET], "down without a word", "doctor", /doctor failed without a reason \(Error\)/],
    ["doctor when a read answers 503", ["doctor", "--wallet", WALLET], "answering 503", "doctor", /HTTP 503 from https:\/\//],
    ["doctor when a read is not JSON", ["doctor", "--wallet", WALLET], "answering something that is not JSON", "doctor", /\S/],
    ["doctor on a pool, with the network down", ["doctor", "--wallet", WALLET, "--pool-id", "dlmm_1"], "down", "doctor", /Unable to connect/],
    ["status with no pool", ["status", "--wallet", WALLET], "up", "status", /--pool-id is required/],
    ["plan with the network down", ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], "down", "plan", /Unable to connect/],
    ["a command it does not have", ["nope"], "up", "unknown", /unknown command 'nope'/],
  ];
  for (const [name, args, network, action, why] of FAILS) {
    test(name, () => {
      const r = run(args, network);
      expect(r.code).toBe(1);
      const said = JSON.parse(r.out);
      expect(said).toEqual({ status: "error", action, error: expect.stringMatching(why) });
    });
  }
});

describe("what did not fail is unchanged", () => {
  test("doctor on a wallet it could read succeeds, exit 0", () => {
    const r = run(["doctor", "--wallet", WALLET], "up");
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(r.out)).toMatchObject({ status: "success", action: "doctor", error: null });
  });

  test("--help prints the help and exits 0; a bare call prints it on stderr and exits 1", () => {
    const help = run(["--help"], "up");
    expect({ code: help.code, usage: help.out.startsWith("Usage: ") }).toEqual({ code: 0, usage: true });
    const bare = run([], "up");
    expect({ code: bare.code, out: bare.out, usage: bare.err.startsWith("Usage: ") }).toEqual({ code: 1, out: "", usage: true });
  });
});
