/**
 * A failed run says why, on stdout, as JSON with a status.
 *
 * `doctor` used to leave stdout empty when `--wallet` was missing, and print a bare `{ "error" }`
 * with no `status` when a read failed. A caller that keeps only stdout saw exit 1 and no reason,
 * and one that reads `status` took the failure for an answer. The reason is this skill's own words:
 * a server's answer is never quoted in it.
 *
 * Each case runs the real command line in its own process, with `fetch` answered by a preload, so
 * nothing leaves the machine.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "bitflow-hodlmm-withdraw.ts");
const WALLET = "SP2RGCKAQH0ZZD0WEVB38H128DZ1M2S5V3ST871NF";

const dir = mkdtempSync(join(tmpdir(), "hodlmm-withdraw-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A network where everything about pool dlmm_1 reads, except the wallet's position, which `position` answers. */
const pool = (position: string) => `
    if (url.includes("/positions/")) { if (!url.endsWith("/positions/dlmm_1/bins?fresh=true")) return Response.json({ manualPosition: null }); ${position} }
    if (url.includes("/pools/")) return Response.json({ poolId: "dlmm_1", poolStatus: true, poolContract: "SP000000000000000000002Q6VF78.pool", tokens: {
      tokenX: { contract: "SP000000000000000000002Q6VF78.x", symbol: "X", decimals: 8 }, tokenY: { contract: "SP000000000000000000002Q6VF78.y", symbol: "Y", decimals: 6 } } });
    if (url.includes("/quotes/v1/bins/")) return Response.json({ active_bin_id: 460, bins: [{ bin_id: 460, reserve_x: "1000", reserve_y: "1000", liquidity: "1000" }] });
    if (url.includes("/call-read/")) return new Response("PLANTED words", { status: 429 });
    if (url.includes("/v2/contracts/interface/")) return Response.json({ functions: [{ name: "withdraw-liquidity-same-multi", access: "public" }],
      fungible_tokens: [{ name: "pool-token" }], non_fungible_tokens: [{ name: "pool-token-id" }] });
    if (url.includes("/extended/v1/contract/")) return Response.json({ canonical: true });
    if (url.includes("/mempool")) return Response.json({ total: 0, results: [] });
    return Response.json({ balance: "7309349", locked: "0" });`;

/** The same network, where Bitflow gives the pool's contract this name. */
const misnamed = (contract: string) => `if (url.includes("PLANTED")) throw new Error("asked: " + url);
    if (url.includes("/pools/")) return Response.json({ poolId: "dlmm_1", poolStatus: true, poolContract: "${contract}", tokens: {
      tokenX: { contract: "SP000000000000000000002Q6VF78.x", symbol: "X" }, tokenY: { contract: "SP000000000000000000002Q6VF78.y", symbol: "Y" } } });
    ${pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: "100" }] });`)}`;

/** What the network does in one case: the body of a `fetch` that is given the address asked for. */
const NETWORK = {
  down: `throw new Error("Unable to connect");`,
  "down without a word": `throw new Error(" ");`,
  "answering 503": `return new Response("PLANTED words", { status: 503 });`,
  "answering 404 about something else": `return Response.json({ detail: "PLANTED words" }, { status: 404 });`,
  "answering something that is not JSON": `return new Response("PLANTED words", { status: 200 });`,
  up: `
    if (url.includes("/v2/contracts/interface/")) return Response.json({ functions: [{ name: "withdraw-liquidity-same-multi", access: "public" }] });
    if (url.includes("/extended/v1/contract/")) return Response.json({ canonical: true });
    if (url.includes("/mempool")) return Response.json({ total: 0, results: [] });
    if (url.includes("/extended/v1/address/")) return Response.json({ balance: "7309349", locked: "0", stx: { balance: "7309349", locked: "0" } });
    throw new Error("unstubbed address in test: " + url);`,
  "up, and the wallet never held the pool": pool(`return Response.json({ detail: "Pool dlmm_1 not found or user X has no pool bins" }, { status: 404 });`),
  "up, and the wallet left the pool": pool(`return Response.json({ bins: [{ bin_id: 460, price: 1, userLiquidity: 0 }] });`),
  "up, and the position cannot be read": pool(`return Response.json({ detail: "PLANTED words" }, { status: 404 });`),
  "up, and the wallet holds the pool": pool(`return Response.json({ bins: [{ bin_id: 460, price: 1, userLiquidity: "100" }, { bin_id: 461, price: 1, userLiquidity: 0 }] });`),
  "up, and the position has no list": pool(`return Response.json({});`),
  "up, and the position's list is not one": pool(`return Response.json({ bins: { 460: 100 } });`),
  "up, and a bin has no id": pool(`return Response.json({ bins: [{ binId: 460, userLiquidity: "100" }] });`),
  "up, and a bin's id is not a number": pool(`return Response.json({ bins: [{ bin_id: "PLANTED words", userLiquidity: "100" }] });`),
  "up, and a bin has no amount": pool(`return Response.json({ bins: [{ bin_id: 460, shares: "100" }] });`),
  "up, and a bin's amount is blank": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: " " }] });`),
  "up, and a bin's amount is words": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: "PLANTED words" }] });`),
  "up, and a bin's amount is a fraction": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: 0.5 }] });`),
  "up, and a bin's amount is below zero": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: "-5" }] });`),
  "up, and a bin has two amounts, the first blank": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: "", liquidity: "0" }] });`),
  "up, and a bin has two amounts": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: "100", liquidity: "0" }] });`),
  "up, and the position is null": pool(`return Response.json(null);`),
  "up, and a bin is null": pool(`return Response.json({ bins: [null] });`),
  "up, and Bitflow has not caught up, no bins": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: 2 } });`),
  "up, and Bitflow has not caught up, bins at zero": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: 0 }], meta: { unprocessedLiquidityEventCount: "1" } });`),
  "up, and Bitflow has not caught up, bins held": pool(`return Response.json({ bins: [{ bin_id: 460, userLiquidity: "100" }], meta: { unprocessedLiquidityEventCount: 2 } });`),
  "up, and Bitflow has caught up, no bins": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: 0 } });`),
  "up, and Bitflow has caught up, in words": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: "0" } });`),
  "up, and Bitflow gives no count": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: null } });`),
  "up, and the count is below zero": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: -1 } });`),
  "up, and the count is words": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: "PLANTED words" } });`),
  "up, and the count is blank": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: "" } });`),
  "up, and the count is a list": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: [] } });`),
  "up, and the count is false": pool(`return Response.json({ bins: [], meta: { unprocessedLiquidityEventCount: false } });`),
  "answering null": `return Response.json(null);`,
  "up, and Bitflow names a contract with more after it": misnamed("SP000000000000000000002Q6VF78.pool?PLANTED"),
  "up, and Bitflow names a contract that starts with a digit": misnamed("SP000000000000000000002Q6VF78.0PLANTED"),
  "up, and Bitflow names a contract at no address": misnamed("SP0/PLANTED.pool"),
  "up, and Bitflow names an address alone": misnamed("SP000000000000000000002Q6VF78"),
  "up, and a 500 carries the words of an empty position": pool(`return Response.json({ detail: "Pool dlmm_1 not found or user X has no pool bins" }, { status: 500 });`),
  "up, and there is no such pool": `
    if (url.includes("/positions/")) return Response.json({ detail: "Pool dlmm_1 not found or user X has no pool bins" }, { status: 404 });
    if (url.includes("/pools/")) return Response.json({ detail: "PLANTED words" }, { status: 404 });
    await new Promise((later) => setTimeout(later, 50));
    return Response.json({});`,
} as const;

function run(args: string[], network: keyof typeof NETWORK) {
  const preload = join(dir, `${network.replace(/ /g, "-")}.ts`);
  const asked = join(dir, "asked.txt");
  writeFileSync(asked, "");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
globalThis.fetch = (async (input: any) => { const url = String(input?.url ?? input); appendFileSync(${JSON.stringify(asked)}, url + "\\n"); ${NETWORK[network]} }) as any;\n`);
  const done = Bun.spawnSync([process.execPath, "--preload", preload, SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString(), asked: readFileSync(asked, "utf8").split("\n").filter(Boolean) };
}

describe("a failed run says why on stdout", () => {
  const FAILS: [string, string[], keyof typeof NETWORK, string, RegExp][] = [
    ["doctor with no wallet", ["doctor"], "up", "doctor", /^required option '--wallet <address>' not specified$/],
    ["doctor with an option it does not have", ["doctor", "--wallet", WALLET, "--bogus"], "up", "doctor", /^unknown option '--bogus'$/],
    ["doctor with the network down", ["doctor", "--wallet", WALLET], "down", "doctor", /^Unable to connect$/],
    ["doctor when the failure has no words", ["doctor", "--wallet", WALLET], "down without a word", "doctor", /^doctor failed without a reason \(Error\)$/],
    ["doctor when a read answers 503", ["doctor", "--wallet", WALLET], "answering 503", "doctor", /^HTTP 503 from https:\/\/\S+$/],
    ["doctor when a read answers 404", ["doctor", "--wallet", WALLET], "answering 404 about something else", "doctor", /^HTTP 404 from https:\/\/\S+$/],
    ["doctor when a read is not JSON", ["doctor", "--wallet", WALLET], "answering something that is not JSON", "doctor", /^The answer from https:\/\/\S+ was not JSON$/],
    ["doctor on a pool, with the network down", ["doctor", "--wallet", WALLET, "--pool-id", "dlmm_1"], "down", "doctor", /Unable to connect/],
    ["status with no pool", ["status", "--wallet", WALLET], "up", "status", /^--pool-id is required$/],
    ["plan with the network down", ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], "down", "plan", /Unable to connect/],
    ["plan when the position cannot be read", ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], "up, and the position cannot be read", "plan", /^HTTP 404 from \S+\/positions\/\S+$/],
    ["plan on a pool that does not exist", ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], "up, and there is no such pool", "plan", /^HTTP 404 from \S+\/pools\/dlmm_1$/],
    ["plan when the pool contract cannot be read", ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], "up, and the wallet holds the pool", "plan", /^The pool contract's get-user-bins could not be read \(HTTP 429\)\. Nothing was built\.$/],
    ["doctor when a read answers null", ["doctor", "--wallet", WALLET], "answering null", "doctor", /^The answer from https:\/\/\S+ was empty$/],
    ["plan when a read answers null", ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], "answering null", "plan", /^The answer from https:\/\/\S+ was empty$/],
    ...(["up, and Bitflow names a contract with more after it", "up, and Bitflow names a contract that starts with a digit", "up, and Bitflow names a contract at no address",
      "up, and Bitflow names an address alone"] as const).map((network): [string, string[], keyof typeof NETWORK, string, RegExp] =>
      [`plan: ${network}`, ["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], network, "plan", /^A contract's name is not one Stacks mainnet can hold$/]),
    ["a command it does not have", ["nope"], "up", "unknown", /^unknown command 'nope'$/],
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

describe("a wallet that holds nothing in the pool is told so: an answer, not a failure", () => {
  for (const network of ["up, and the wallet never held the pool", "up, and the wallet left the pool", "up, and Bitflow has caught up, no bins", "up, and Bitflow has caught up, in words",
    "up, and Bitflow gives no count"] as const) {
    for (const action of ["plan", "status", "doctor"]) {
      test(`${action}: ${network}`, () => {
        const r = run([action, "--wallet", WALLET, "--pool-id", "dlmm_1"], network);
        expect({ code: r.code, said: JSON.parse(r.out) }).toEqual({
          code: 0,
          said: {
            status: "blocked", action, data: { poolId: "dlmm_1", wallet: WALLET },
            error: { code: "NO_POSITION", message: "Bitflow shows nothing held by this wallet in pool dlmm_1", next: expect.stringContaining("Check which pool") },
          },
        });
      });
    }
  }
});

describe("a position answer that was not read whole is a failure, never \"nothing held\"", () => {
  const UNREAD: [keyof typeof NETWORK, RegExp][] = [
    ["up, and the position has no list", /^Bitflow's position answer for dlmm_1 has no list of bins$/],
    ["up, and the position's list is not one", /^Bitflow's position answer for dlmm_1 has no list of bins$/],
    ["up, and a bin has no id", /^a user bin's id is missing$/],
    ["up, and a bin's id is not a number", /^a user bin's id is not a valid integer$/],
    ["up, and a bin has no amount", /^a user bin's liquidity is missing$/],
    ["up, and a bin's amount is blank", /^a user bin's liquidity is not a valid integer$/],
    ["up, and a bin's amount is words", /^a user bin's liquidity is not a valid integer$/],
    ["up, and a bin's amount is a fraction", /^a user bin's liquidity is not a valid integer$/],
    ["up, and a bin has two amounts, the first blank", /^a user bin's liquidity is missing$/],
    ["up, and a bin's amount is below zero", /^a user bin's liquidity is below zero$/],
    ["up, and the position is null", /^The answer from \S+\/positions\/\S+ was empty$/],
    ["up, and a bin is null", /^a user bin's id is missing$/],
    ["up, and Bitflow has not caught up, no bins", /^Bitflow may not have finished reading the latest changes in dlmm_1, so its empty answer is not taken as nothing held\. Try again shortly$/],
    ["up, and Bitflow has not caught up, bins at zero", /^Bitflow may not have finished reading the latest changes in dlmm_1/],
    ["up, and the count is below zero", /^Bitflow may not have finished/],
    ["up, and the count is words", /^Bitflow may not have finished/],
    ["up, and the count is blank", /^Bitflow may not have finished/],
    ["up, and the count is a list", /^Bitflow may not have finished/],
    ["up, and the count is false", /^Bitflow may not have finished/],
    ["up, and a 500 carries the words of an empty position", /^HTTP 500 from \S+\/positions\/\S+$/],
  ];
  for (const [network, why] of UNREAD) {
    test(network, () => {
      const r = run(["plan", "--wallet", WALLET, "--pool-id", "dlmm_1"], network);
      expect({ code: r.code, said: JSON.parse(r.out) }).toEqual({ code: 1, said: { status: "error", action: "plan", error: expect.stringMatching(why) } });
    });
  }

  test("a pool id that would ask Bitflow a different question is refused", () => {
    for (const id of ["dlmm_1?", "dlmm_1?x=1", "dlmm_1#x", "dlmm_1/x", "../dlmm_1", "dlmm_1 ", "dlmm%5f1"]) {
      const r = run(["status", "--wallet", WALLET, "--pool-id", id], "up, and the wallet holds the pool");
      expect({ id, code: r.code, said: JSON.parse(r.out) }).toEqual({
        id, code: 1, said: { status: "error", action: "status", error: "--pool-id may hold only letters, digits, - and _" },
      });
    }
  });
});

describe("the wallet address is checked before it goes into a web address", () => {
  const OTHERS: [string, string][] = [
    ["a query added", `${WALLET}?x=1`], ["a path", `../${WALLET}`], ["a contract with a query added", `${WALLET}.pool?x=1`], ["a contract with a path", `${WALLET}.pool/x`], ["a contract with no name", `${WALLET}.`],
    ["a contract whose name starts with a digit", `${WALLET}.0pool`], ["two names", `${WALLET}.pool.x`], ["a contract at no real address", `${WALLET.slice(0, -1)}G.pool`],
    ["a testnet address", "ST2CY5V39NHDPWSXMW9QDT3HC3GD6Q6XX4CFRK9AG"],
    ["one letter wrong", `${WALLET.slice(0, -1)}G`], ["a space after it", `${WALLET} `], ["words", "PLANTED words"], ["nothing", ""],
    ["small letters", WALLET.toLowerCase()], ["small letters after SP", `SP${WALLET.slice(2).toLowerCase()}`], ["O written for 0", WALLET.replace(/0/g, "O")], ["a name", "someone.btc"],
    ["no hash behind it", "SP37JJX3D"], ["half a hash behind it", "SP2NTQAXBNENTQAXBNECQ2QH8"],
  ];
  for (const [name, wallet] of OTHERS) {
    test(name, () => {
      for (const args of [["doctor", "--wallet", wallet], ["plan", "--wallet", wallet, "--pool-id", "dlmm_1"]]) {
        const r = run(args, "up, and the wallet holds the pool");
        expect({ code: r.code, asked: r.asked, said: JSON.parse(r.out) }).toEqual({
          code: 1, asked: [], said: { status: "error", action: args[0], error: expect.stringMatching(/^--wallet (?:must be a Stacks mainnet address \(it starts with SP or SM\), or a contract's full name|is required)$/) },
        });
      }
    });
  }

  test("a wallet held by several keys, one that begins with zeros, and a contract that holds the pool, are wallets", () => {
    for (const wallet of ["SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4", "SP000000000000000000002Q6VF78", `${WALLET}.q518wb`]) {
      const r = run(["status", "--wallet", wallet, "--pool-id", "dlmm_1"], "up, and the wallet holds the pool");
      expect({ wallet, code: r.code, status: JSON.parse(r.out).status, asked: r.asked.some((url) => url.includes(`/users/${wallet}/`)) })
        .toEqual({ wallet, code: 0, status: "success", asked: true });
    }
  });
});

describe("what did not fail is unchanged", () => {
  test("a wallet that holds the pool is shown the bins it holds", () => {
    const r = run(["status", "--wallet", WALLET, "--pool-id", "dlmm_1"], "up, and the wallet holds the pool");
    const said = JSON.parse(r.out);
    expect({ code: r.code, status: said.status, bins: said.data.selectedBins.map((bin: { binId: number }) => bin.binId) }).toEqual({ code: 0, status: "success", bins: [460] });
  });

  test("a held position is shown though Bitflow has more to read, and the first of two amounts counts", () => {
    for (const network of ["up, and Bitflow has not caught up, bins held", "up, and a bin has two amounts"] as const) {
      const r = run(["status", "--wallet", WALLET, "--pool-id", "dlmm_1"], network);
      const said = JSON.parse(r.out);
      expect({ network, code: r.code, bins: said.data?.selectedBins?.map((bin: { binId: number }) => bin.binId) }).toEqual({ network, code: 0, bins: [460] });
    }
  });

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
