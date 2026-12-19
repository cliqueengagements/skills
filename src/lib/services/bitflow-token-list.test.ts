/**
 * Bitflow's token list with one broken row (src/lib/services/bitflow-token-list.ts).
 *
 * The recording is Bitflow's own answer at getAllTokensAndPools on 19 December 2026, byte for byte:
 * 205 rows, of which row 74 is blank, every field null and its decimals written `NaN`, which JSON
 * does not allow. The SDK's own read throws on it; these tests hold the tolerant read to four things:
 * it reads that list (dropping the blank row, with a note), it never guesses decimals, it never
 * rewrites text inside a string, and on a list the SDK CAN read it changes nothing at all.
 *
 * Every network call is answered here (a stand-in `fetch`, or a local server for the command line
 * tests), so nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BitflowSDK } from "@bitflowlabs/core-sdk";
import { configs as sdkConfigs } from "@bitflowlabs/core-sdk/dist/src/config.js";
import { fetchAllTokensFromAPI } from "@bitflowlabs/core-sdk/dist/src/helpers/fetchDataHelper.js";
import { getTokenDecimals } from "@bitflowlabs/core-sdk/dist/src/helpers/getTokenDecimalsHelper.js";
import {
  createBitflowSdk,
  getTokenListReport,
  readTokenListTolerantly,
  replaceBareNaN,
  screenTokenRows,
} from "./bitflow-token-list.js";
import { BitflowService } from "./bitflow.service.js";

const RECORDED = readFileSync(join(import.meta.dir, "fixtures", "bitflow-token-list-2026-12-19.txt"), "utf8");
const BLANK_ROW =
  '{"base":null,"bridge":null,"icon":null,"isKeeperToken":null,"layerOneAsset":null,"name":null,' +
  '"priceData":null,"status":null,"symbol":null,"token-id":null,"tokenContract":null,"tokenDecimals":NaN,' +
  '"tokenName":null,"type":null,"wrapTokens":null}';
/** The same answer with the blank row taken out: what the list will be once Bitflow fixes it. */
const CLEAN = RECORDED.replace(`${BLANK_ROW},`, "");

const HOST = "https://bitflow-list.test";
const LIST_URL = `${HOST}/getAllTokensAndPools`;
const REPO = join(import.meta.dir, "..", "..", "..");

/** Two real rows from the recording, as text, to build small lists from. */
function recordedRow(tokenId: string): string {
  const row = (JSON.parse(CLEAN).tokens as Record<string, unknown>[]).find((r) => r["token-id"] === tokenId);
  if (!row) throw new Error(`no ${tokenId} row in the recording`);
  return JSON.stringify(row);
}
const STX_ROW = recordedRow("token-stx");
const SBTC_ROW = recordedRow("token-sbtc");

// ---------------------------------------------------------------------------
// A stand-in fetch and the SDK's settings, both put back after each test
//
// The SDK starts a read of the list in its constructor and never waits on it. bun:test fails the
// running test on any such rejection, so in this process an SDK is only ever created while the
// answer is one its read survives; failures are then served to a later read through
// `readAgainWith`. What that background read does to a whole process is tested in a child process,
// at the end of this file.
// ---------------------------------------------------------------------------

interface Call {
  url: string;
  headers: Record<string, string>;
}
const realFetch = globalThis.fetch;
const realConfigs = { ...sdkConfigs };
const realConsoleError = console.error;
const realConsoleWarn = console.warn;
let calls: Call[] = [];

/** Answer every request with `body` (and `status`), recording where it went and what it sent. */
function serve(body: string, status = 200): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: { ...((init?.headers as Record<string, string>) ?? {}) } });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/** Let every read the SDK started settle: each answer above resolves on the next turns. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

/**
 * An SDK created against the clean list, its own background read settled, then emptied and pointed at
 * `body`: its next getAvailableTokens reads the list again, through the same path as the first time.
 */
async function readAgainWith(body: string, status = 200): Promise<ReturnType<typeof createBitflowSdk>> {
  serve(CLEAN);
  const sdk = createBitflowSdk({ BITFLOW_API_HOST: HOST });
  await settle();
  (sdk as unknown as { context: { availableTokens: unknown[] } }).context.availableTokens = [];
  calls = [];
  serve(body, status);
  return sdk;
}

beforeEach(() => {
  calls = [];
  // The SDK logs every failed read with its address; the tests assert on results, not on logs.
  console.error = () => {};
  console.warn = () => {};
});

afterEach(async () => {
  await settle();
  globalThis.fetch = realFetch;
  Object.assign(sdkConfigs, realConfigs);
  console.error = realConsoleError;
  console.warn = realConsoleWarn;
});

// ---------------------------------------------------------------------------
// Reading NaN as null: only bare values, never inside a string
// ---------------------------------------------------------------------------

describe("replaceBareNaN", () => {
  test("a bare NaN becomes null wherever a value can stand", () => {
    const { text, replaced } = replaceBareNaN('{"a":NaN,"b":[NaN, 1,NaN],"c": NaN }');
    expect(text).toBe('{"a":null,"b":[null, 1,null],"c": null }');
    expect(replaced).toBe(4);
    expect(JSON.parse(text)).toEqual({ a: null, b: [null, 1, null], c: null });
  });

  test("NaN inside a string value is left untouched", () => {
    // Each string below would read as a bare value if the reader lost track of where strings start
    // and end: "a, NaN, b" sits between commas, and the escaped quote in "q\", NaN, \"q" would end
    // the string early if escapes were not followed.
    const source = String.raw`{"name":"NaN","s":"a NaN b","t":"a, NaN, b","u":"[NaN]","e":"q\", NaN, \"q","k":NaN}`;
    const { text, replaced } = replaceBareNaN(source);
    expect(replaced).toBe(1);
    expect(JSON.parse(text)).toEqual({ name: "NaN", s: "a NaN b", t: "a, NaN, b", u: "[NaN]", e: 'q", NaN, "q', k: null });
  });

  test("a NaN that is not a whole value is left for the parse to refuse", () => {
    for (const source of ['{"a":NaNx}', '{"a":xNaN}', '{"a":-NaN}', '{"a":NaN1}']) {
      expect(replaceBareNaN(source)).toEqual({ text: source, replaced: 0 });
    }
  });

  test("the recording holds exactly one, the blank row's decimals, and nothing else changes", () => {
    const { text, replaced } = replaceBareNaN(RECORDED);
    expect(replaced).toBe(1);
    expect(text).toBe(RECORDED.replace('"tokenDecimals":NaN', '"tokenDecimals":null'));
  });
});

// ---------------------------------------------------------------------------
// Which rows are kept: a contract, and whole decimals from 0 to 18
// ---------------------------------------------------------------------------

describe("screenTokenRows", () => {
  const row = (fields: Record<string, unknown>) => ({ "token-id": "token-x", tokenContract: "SP000.x", tokenDecimals: 6, ...fields });

  test("a row with no contract is dropped", () => {
    const blank = JSON.parse(replaceBareNaN(BLANK_ROW).text);
    const { kept, skipped } = screenTokenRows([blank, row({ tokenContract: "" }), row({ tokenContract: undefined })]);
    expect(kept).toEqual([]);
    expect(skipped).toEqual([
      { row: 1, tokenId: null, reason: "no contract" },
      { row: 2, tokenId: "token-x", reason: "no contract" },
      { row: 3, tokenId: "token-x", reason: "no contract" },
    ]);
  });

  test("a row with a contract but no whole decimals from 0 to 18 is dropped, never filled in", () => {
    const bad = [null, 6.5, -1, 19, "6", undefined, Number.NaN];
    const { kept, skipped } = screenTokenRows([...bad.map((d) => row({ tokenDecimals: d })), row({ tokenDecimals: 0 }), row({ tokenDecimals: 18 })]);
    expect(kept.map((r) => r.tokenDecimals)).toEqual([0, 18]);
    expect(skipped.map((s) => s.reason)).toEqual(bad.map(() => "decimals not a whole number from 0 to 18"));
  });

  test("a wrapped contract with broken decimals drops the row too", () => {
    const wrapTokens = { ALEX: { tokenContract: "SP000.w", tokenDecimals: null, tokenName: "w" } };
    const { kept, skipped } = screenTokenRows([row({ wrapTokens })]);
    expect(kept).toEqual([]);
    expect(skipped).toEqual([{ row: 1, tokenId: "token-x", reason: "decimals not a whole number from 0 to 18" }]);
  });

  test("STX, which Bitflow lists with the text \"null\" as its contract, is kept", () => {
    const stx = JSON.parse(STX_ROW);
    expect(stx.tokenContract).toBe("null");
    expect(screenTokenRows([stx]).kept).toEqual([stx]);
  });
});

// ---------------------------------------------------------------------------
// The recorded answer, through the SDK
// ---------------------------------------------------------------------------

describe("the recorded answer of 19 December 2026, with the blank row", () => {
  test("the SDK's own read fails on it, which is the fault being fixed", async () => {
    serve(RECORDED);
    Object.assign(sdkConfigs, { BITFLOW_API_HOST: HOST });
    await expect(fetchAllTokensFromAPI()).rejects.toBeInstanceOf(SyntaxError);
  });

  test("the read succeeds: 204 tokens, the blank row skipped with a note", async () => {
    serve(RECORDED);
    const sdk = createBitflowSdk({ BITFLOW_API_HOST: HOST });
    const tokens = await sdk.getAvailableTokens();
    expect(tokens).toHaveLength(204);
    expect(tokens.some((t) => t.tokenId === "")).toBe(false);
    expect(tokens.find((t) => t.tokenId === "token-stx")?.tokenDecimals).toBe(6);
    expect(tokens.find((t) => t.tokenId === "token-sbtc")?.tokenDecimals).toBe(8);
    expect(getTokenListReport(sdk)).toEqual({
      read: "tolerant",
      nanReadAsNull: 1,
      rowsListed: 205,
      rowsKept: 204,
      note: "1 row skipped: no contract",
      skipped: [{ row: 74, tokenId: null, reason: "no contract" }],
    });
  });

  test("it is exactly the list the SDK reads once the blank row is gone", async () => {
    serve(CLEAN);
    const strict = await new BitflowSDK({ BITFLOW_API_HOST: HOST }).getAvailableTokens();
    serve(RECORDED);
    const tolerant = await createBitflowSdk({ BITFLOW_API_HOST: HOST }).getAvailableTokens();
    expect(strict).toHaveLength(204);
    expect(tolerant).toEqual(strict);
  });

  test("the SDK's own quotes size amounts from the same list", async () => {
    // getQuoteForRoute scales the amount by these decimals. With an empty list it skips the
    // scaling and quotes the raw number, so the list must reach the SDK, not only the caller.
    serve(RECORDED);
    const sdk = createBitflowSdk({ BITFLOW_API_HOST: HOST });
    await sdk.getAvailableTokens();
    const context = (sdk as unknown as { context: Parameters<typeof getTokenDecimals>[1] }).context;
    expect(getTokenDecimals("token-sbtc", context)).toContainEqual({
      tokenContract: "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token",
      tokenDecimals: 8,
    });
    const before = calls.length;
    expect(await sdk.getAvailableTokens()).toHaveLength(204);
    expect(calls.length).toBe(before); // held, not read again
  });

  test("the second read goes to the same address with the same headers and key as the SDK's own", async () => {
    serve(RECORDED);
    await createBitflowSdk({ BITFLOW_API_HOST: HOST, BITFLOW_API_KEY: "test-key" }).getAvailableTokens();
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      expect(call.url).toBe(LIST_URL);
      expect(call.headers).toEqual({ Accept: "application/json", "Content-Type": "application/json", "x-api-key": "test-key" });
    }
    calls = [];
    await createBitflowSdk({ BITFLOW_API_HOST: HOST, BITFLOW_API_KEY: undefined }).getAvailableTokens();
    for (const call of calls) expect(call.headers).toEqual({ Accept: "application/json", "Content-Type": "application/json" });
  });

  test("the host and key it reads are the SDK's own settings", () => {
    serve(CLEAN);
    new BitflowSDK({ BITFLOW_API_HOST: "https://elsewhere.test", BITFLOW_API_KEY: "k2" });
    expect(sdkConfigs.BITFLOW_API_HOST).toBe("https://elsewhere.test");
    expect(sdkConfigs.BITFLOW_API_KEY).toBe("k2");
  });
});

describe("a row with a contract but NaN decimals", () => {
  test("is dropped with its reason, never given a guessed figure", async () => {
    const broken = '{"token-id":"token-broken","symbol":"BRK","tokenContract":"SP000.broken","tokenDecimals":NaN,"wrapTokens":null}';
    serve(`{"tokens":[${STX_ROW},${broken},${SBTC_ROW}]}`);
    const sdk = createBitflowSdk({ BITFLOW_API_HOST: HOST });
    const tokens = await sdk.getAvailableTokens();
    expect(tokens.map((t) => t.tokenId)).toEqual(["token-stx", "token-sbtc"]);
    expect(getTokenListReport(sdk)?.note).toBe("1 row skipped: decimals not a whole number from 0 to 18");
    expect(getTokenListReport(sdk)?.skipped).toEqual([{ row: 2, tokenId: "token-broken", reason: "decimals not a whole number from 0 to 18" }]);
  });
});

describe("NaN inside a string value", () => {
  test("is read as the text it is", async () => {
    const named = JSON.stringify({ ...JSON.parse(STX_ROW), name: "NaN", symbol: "a NaN" });
    expect(named).toContain('"name":"NaN"');
    serve(`{"tokens":[${named},${BLANK_ROW},${SBTC_ROW}]}`);
    const tokens = await createBitflowSdk({ BITFLOW_API_HOST: HOST }).getAvailableTokens();
    const stx = tokens.find((t) => t.tokenId === "token-stx");
    expect(stx?.name).toBe("NaN");
    expect(stx?.symbol).toBe("a NaN");
  });
});

describe("a clean answer", () => {
  test("the tolerant read gives exactly what the SDK's own read gives", async () => {
    serve(CLEAN);
    const strict = await new BitflowSDK({ BITFLOW_API_HOST: HOST }).getAvailableTokens();
    const { tokens, report } = await readTokenListTolerantly();
    expect(tokens).toEqual(strict);
    expect(report).toMatchObject({ nanReadAsNull: 0, rowsListed: 204, rowsKept: 204, skipped: [] });
  });

  test("when the SDK's own read succeeds nothing changes: same list, no second read, no note", async () => {
    serve(CLEAN);
    const strict = await new BitflowSDK({ BITFLOW_API_HOST: HOST }).getAvailableTokens();
    await settle();
    const strictCalls = calls.length;
    calls = [];
    const sdk = createBitflowSdk({ BITFLOW_API_HOST: HOST });
    const tokens = await sdk.getAvailableTokens();
    await settle();
    expect(tokens).toEqual(strict);
    expect(calls.length).toBe(strictCalls);
    expect(getTokenListReport(sdk)).toBeNull();
  });
});

describe("any other failure stays the SDK's own", () => {
  test("an HTTP error is not read tolerantly", async () => {
    const sdk = await readAgainWith("not found", 404);
    await expect(sdk.getAvailableTokens()).rejects.toThrow("HTTP error! status: 404");
    // The SDK's own read and nothing more.
    expect(calls).toHaveLength(1);
    expect(getTokenListReport(sdk)).toBeNull();
  });

  test("the same blank row read again after a clean list is still read tolerantly", async () => {
    const sdk = await readAgainWith(RECORDED);
    expect(await sdk.getAvailableTokens()).toHaveLength(204);
    expect(calls).toHaveLength(2); // the SDK's own read, then the tolerant one
    expect(getTokenListReport(sdk)?.note).toBe("1 row skipped: no contract");
  });

  test("text that is still not JSON is refused, and the message never names the address", async () => {
    const sdk = await readAgainWith('{"tokens":[Infinity]}');
    const error = await sdk.getAvailableTokens().then(() => null, (e: Error) => e);
    expect(error?.message).toBe("Bitflow's token list is not valid JSON, even with each bare NaN read as null");
    expect(error?.message).not.toContain(HOST);
  });
});

// ---------------------------------------------------------------------------
// The bitflow skill's service, and both skills' commands, end to end
// ---------------------------------------------------------------------------

describe("the bitflow skill's service", () => {
  const realHost = process.env.BITFLOW_API_HOST;
  afterEach(() => {
    if (realHost === undefined) delete process.env.BITFLOW_API_HOST;
    else process.env.BITFLOW_API_HOST = realHost;
  });

  test("reads the recorded list and reports the skipped row", async () => {
    process.env.BITFLOW_API_HOST = HOST;
    serve(RECORDED);
    const service = new BitflowService("mainnet");
    const tokens = await service.getAvailableTokens();
    expect(tokens).toHaveLength(204);
    expect(tokens.find((t) => t.id === "token-sbtc")).toMatchObject({ contractId: "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token", decimals: 8 });
    expect(service.getTokenListReport()?.note).toBe("1 row skipped: no contract");
  });
});

describe("the commands, against a local copy of the recorded answer", () => {
  let server: ReturnType<typeof Bun.serve>;
  let home: string;
  beforeEach(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        new URL(req.url).pathname === "/getAllTokensAndPools"
          ? new Response(RECORDED, { headers: { "content-type": "application/json" } })
          : new Response("not found", { status: 404 }),
    });
    home = mkdtempSync(join(tmpdir(), "bitflow-list-"));
  });
  afterEach(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  });

  /** Run a skill command as a person would, with no wallet and no key, against the local server. */
  async function run(...args: string[]): Promise<{ code: number; json: any }> {
    const proc = Bun.spawn([process.execPath, "run", ...args], {
      cwd: REPO,
      env: { PATH: process.env.PATH ?? "", HOME: home, NETWORK: "mainnet", BITFLOW_API_HOST: `http://127.0.0.1:${server.port}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, json: out.trim() ? JSON.parse(out) : null };
  }

  /** Create an SDK and nothing else, then say so a moment later, if the process is still alive. */
  async function createOnly(make: string): Promise<{ code: number; out: string }> {
    const script = `${make}; setTimeout(() => console.log("alive"), 500);`;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: REPO,
      env: { PATH: process.env.PATH ?? "", HOME: home, H: `http://127.0.0.1:${server.port}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, out: out.trim() };
  }

  test("the read the SDK starts when it is created no longer ends the process", async () => {
    // The control: the SDK alone dies on its own background read, before it can do anything else.
    // That is why every bitflow command exited 1 under the fault, even ones that never use the list.
    const plain = await createOnly(`const { BitflowSDK } = require("@bitflowlabs/core-sdk"); new BitflowSDK({ BITFLOW_API_HOST: process.env.H })`);
    expect(plain).toEqual({ code: 1, out: "" });
    const tolerant = await createOnly(`const { createBitflowSdk } = require("./src/lib/services/bitflow-token-list.ts"); createBitflowSdk({ BITFLOW_API_HOST: process.env.H })`);
    expect(tolerant).toEqual({ code: 0, out: "alive" });
  }, 30_000);

  test("bitflow get-tokens lists 204 tokens with the note, and exits 0", async () => {
    const { code, json } = await run("bitflow/bitflow.ts", "get-tokens");
    expect(json?.tokenCount).toBe(204);
    expect(json?.tokenList?.note).toBe("1 row skipped: no contract");
    expect(code).toBe(0);
  }, 30_000);

  test("bitflow-swap-aggregator tokens and doctor do the same", async () => {
    const tokens = await run("bitflow-swap-aggregator/bitflow-swap-aggregator.ts", "tokens");
    expect(tokens.json?.status).toBe("success");
    expect(tokens.json?.data?.count).toBe(204);
    expect(tokens.json?.data?.tokenList?.note).toBe("1 row skipped: no contract");
    expect(tokens.code).toBe(0);
    const doctor = await run("bitflow-swap-aggregator/bitflow-swap-aggregator.ts", "doctor");
    expect(doctor.json?.status).toBe("success");
    expect(doctor.json?.data?.tokenCount).toBe(204);
    expect(doctor.json?.data?.tokenList?.skipped).toEqual([{ row: 74, tokenId: null, reason: "no contract" }]);
    expect(doctor.code).toBe(0);
  }, 30_000);
});
