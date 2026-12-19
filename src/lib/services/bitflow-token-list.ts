/**
 * Bitflow's token list, read so that one broken row cannot take the whole list down.
 *
 * ## Plain version
 *
 * Bitflow publishes the tokens it trades at `getAllTokensAndPools`. Since at least 19 December 2026
 * the list served by the gateway `bitflow-sdk-api-gateway-7owjsmt8.uc.gateway.dev` carries one blank
 * row: every field empty, and its decimals written as `NaN`. (The list at `api.bitflowapis.finance`,
 * the aggregator's default host, was clean that day.) `NaN` is not allowed in JSON, so the Bitflow
 * SDK's own read of the list throws "Failed to parse JSON" and every command that needs the list
 * fails with it. The SDK also starts that read by itself the moment it is
 * created, and nothing waits on it, so under Bun the failure ends the whole process with exit code 1,
 * even in commands that never use the list.
 *
 * What this changes: the SDK's one read of the list is replaced by this one, whatever the list holds.
 *
 * - It asks the same address with the same headers and key as the SDK would (its own settings).
 * - The text is parsed as it stands. Only when that fails is every bare `NaN` value (a value outside
 *   any string) read as `null` and the text parsed again. Nothing else in the text changes.
 * - Every row is then checked, on BOTH paths, before the SDK's mapping can turn a missing figure into
 *   0. A row with no contract cannot be traded, so it is dropped. A row whose decimals are not a whole
 *   number from 0 to 18 (its own, or any wrapped contract's), or whose wrapped contracts are not an
 *   object, is dropped too: decimals size every amount, so one is never guessed or filled in.
 * - The rows kept are mapped field for field as the SDK maps them, so a clean list reads exactly as
 *   the SDK would have read it.
 * - Whenever anything was dropped or read as null, what and why is kept with the SDK
 *   (`getTokenListReport`) for commands to print.
 *
 * An HTTP error, a network error or a list with no tokens fails with the SDK's own words, as before.
 * No error or report names the configured address, which can be a private gateway set through
 * BITFLOW_API_HOST.
 */

import { BitflowSDK, type BitflowSDKConfig, type Token } from "@bitflowlabs/core-sdk";
// The SDK's own settings object, the one its read of the list uses, after its constructor has merged
// in what it was given. Reading the host and key from here is what sends this read to the place, with
// the key, the SDK's own read would have used. (bitflow-token-list.test.ts holds this to the SDK.)
import { configs as sdkConfigs } from "@bitflowlabs/core-sdk/dist/src/config.js";

export const TOKEN_LIST_PATH = "/getAllTokensAndPools";

/** The most decimal places a Stacks token is read with here. More is treated as broken, not as real. */
export const MAX_DECIMALS = 18;

export type SkipReason = "no contract" | "decimals not a whole number from 0 to 18" | "wrapped contracts not an object";

export interface SkippedRow {
  /** Position in Bitflow's list, counting from 1. */
  row: number;
  tokenId: string | null;
  reason: SkipReason;
}

/** Present only when a row was dropped or a bare NaN was read as null. */
export interface TokenListReport {
  /** How many bare NaN values were read as null. */
  nanReadAsNull: number;
  rowsListed: number;
  rowsKept: number;
  /** For example "1 row skipped: no contract". */
  note: string;
  skipped: SkippedRow[];
}

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

/** True when the text before `at` puts a value there: the start, or after `:`, `,` or `[`. */
function startsValue(text: string, at: number): boolean {
  let j = at - 1;
  while (j >= 0 && WHITESPACE.has(text[j]!)) j--;
  return j < 0 || text[j] === ":" || text[j] === "," || text[j] === "[";
}

/** True when a value ending at `at` is followed by the end, `,`, `}` or `]`. */
function endsValue(text: string, at: number): boolean {
  let j = at;
  while (j < text.length && WHITESPACE.has(text[j]!)) j++;
  return j >= text.length || text[j] === "," || text[j] === "}" || text[j] === "]";
}

/**
 * Every `NaN` that stands as a JSON value, outside any string, written as `null`. A `NaN` inside a
 * string (a name, say) is text and stays as it is, and so is one that is not a whole value.
 */
export function replaceBareNaN(text: string): { text: string; replaced: number } {
  let out = "";
  let from = 0;
  let replaced = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++; // the escaped character, whatever it is, belongs to the string
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === "N" && text.startsWith("NaN", i) && startsValue(text, i) && endsValue(text, i + 3)) {
      out += text.slice(from, i) + "null";
      from = i + 3;
      i += 2;
      replaced++;
    }
  }
  return { text: out + text.slice(from), replaced };
}

function wholeDecimals(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

/**
 * The rows that can be traded, and the ones that cannot with the reason. A row needs a contract, whole
 * decimals from 0 to 18 for itself and for every wrapped contract it lists, and its wrapped contracts
 * (when it has any) as an object: a non-empty string there would be split into letters by the SDK's
 * mapping.
 *
 * STX is listed with the TEXT "null" as its contract, which is how Bitflow marks the native coin, so
 * only a missing or empty contract counts as none.
 */
export function screenTokenRows(rows: unknown[]): { kept: Record<string, any>[]; skipped: SkippedRow[] } {
  const kept: Record<string, any>[] = [];
  const skipped: SkippedRow[] = [];
  rows.forEach((raw, index) => {
    const row = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, any>;
    const id = row["token-id"];
    const tokenId = typeof id === "string" && id !== "" ? id : null;
    const skip = (reason: SkipReason) => skipped.push({ row: index + 1, tokenId, reason });
    if (typeof row.tokenContract !== "string" || row.tokenContract.trim() === "") {
      skip("no contract");
      return;
    }
    // A falsy value (null, false, 0, "") means no wrapped contracts, as the SDK's mapping reads it.
    if (row.wrapTokens && typeof row.wrapTokens !== "object") {
      skip("wrapped contracts not an object");
      return;
    }
    const wrapped = row.wrapTokens ? Object.values(row.wrapTokens) : [];
    if (!wholeDecimals(row.tokenDecimals) || wrapped.some((w: any) => !wholeDecimals(w?.tokenDecimals))) {
      skip("decimals not a whole number from 0 to 18");
      return;
    }
    kept.push(row);
  });
  return { kept, skipped };
}

/** "1 row skipped: no contract", or each reason with its count when there are several. */
export function describeSkipped(skipped: SkippedRow[]): string {
  if (skipped.length === 0) return "no rows skipped";
  const counts = new Map<SkipReason, number>();
  for (const s of skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  const head = `${skipped.length} row${skipped.length === 1 ? "" : "s"} skipped`;
  if (counts.size === 1) return `${head}: ${skipped[0]!.reason}`;
  return `${head}: ${[...counts].map(([reason, n]) => `${n} ${reason}`).join(", ")}`;
}

/**
 * One row as the SDK's own read maps it (`fetchAllTokensFromAPI` in @bitflowlabs/core-sdk 3.0.0),
 * field for field, so a list read here is the list the SDK would have held.
 */
export function toSdkToken(token: Record<string, any>): Token {
  const mapped: Record<string, any> = {
    icon: token.icon || "",
    name: token.name || "",
    status: token.status || "",
    symbol: token.symbol || "",
    "token-id": token["token-id"] || "",
    tokenId: token["token-id"] || "",
    tokenContract: token.tokenContract || null,
    tokenDecimals: token.tokenDecimals || 0,
    tokenName: token.tokenName || null,
    wrapTokens: null,
    base: token.base || "",
    type: token.type || "",
    isKeeperToken: token.isKeeperToken || false,
    bridge: token.bridge || "FALSE",
    layerOneAsset: token.layerOneAsset || null,
    priceData: token.priceData || {
      "1h_change": null,
      "1yr_change": null,
      "24h_change": null,
      "30d_change": null,
      "7d_change": null,
      last_price: null,
      last_updated: null,
    },
  };
  if (token.wrapTokens) {
    mapped.wrapTokens = Object.keys(token.wrapTokens).reduce((acc: Record<string, any>, key) => {
      acc[key] = {
        tokenContract: token.wrapTokens[key].tokenContract,
        tokenDecimals: token.wrapTokens[key].tokenDecimals,
        tokenName: token.wrapTokens[key].tokenName || null,
      };
      return acc;
    }, {});
  }
  if (token.layerOneAsset && Object.keys(token.layerOneAsset).length > 0) {
    mapped.layerOneAsset = {
      address: token.layerOneAsset.address || "",
      // As in the SDK, a missing divisibility becomes 0; nothing in these skills reads it.
      divisibility: token.layerOneAsset.divisibility || 0,
      icon: token.layerOneAsset.icon || "",
      isBitcoin: token.layerOneAsset.isBitcoin || false,
      runeid: token.layerOneAsset.runeid || "",
      spacedRune: token.layerOneAsset.spacedRune || "",
      symbol: token.layerOneAsset.symbol || null,
    };
  }
  return mapped as Token;
}

/** The headers the SDK sends for the list, built the way it builds them. */
function bitflowHeaders(): Record<string, string> {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(sdkConfigs.BITFLOW_API_KEY && { "x-api-key": sdkConfigs.BITFLOW_API_KEY }),
  };
}

/**
 * The list: the SDK's address and headers, bare NaN read as null only when the text does not parse,
 * every row checked, and the rows kept mapped as the SDK maps them. The report is null when nothing
 * was dropped and nothing read as null.
 */
export async function readTokenList(): Promise<{ tokens: Token[]; report: TokenListReport | null }> {
  const response = await fetch(`${sdkConfigs.BITFLOW_API_HOST}${TOKEN_LIST_PATH}`, { headers: bitflowHeaders() });
  // The SDK's own words for this failure and the last one below, so callers see what they saw before.
  if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
  const raw = await response.text();
  let data: any;
  let nanReadAsNull = 0;
  try {
    data = JSON.parse(raw);
  } catch {
    const { text, replaced } = replaceBareNaN(raw);
    nanReadAsNull = replaced;
    try {
      data = JSON.parse(text);
    } catch (cause) {
      throw new Error(
        replaced > 0
          ? "Bitflow's token list is not valid JSON, even with each bare NaN read as null"
          : "Bitflow's token list is not valid JSON",
        { cause },
      );
    }
  }
  if (!data || !Array.isArray(data.tokens)) throw new Error("Unexpected data structure returned by API");
  const { kept, skipped } = screenTokenRows(data.tokens);
  const report: TokenListReport | null =
    skipped.length > 0 || nanReadAsNull > 0
      ? { nanReadAsNull, rowsListed: data.tokens.length, rowsKept: kept.length, note: describeSkipped(skipped), skipped }
      : null;
  return { tokens: kept.map(toSdkToken), report };
}

/** The two private parts of the SDK this reaches: where it keeps the list, and the read that fills it. */
interface SdkInternals {
  context: { availableTokens: Token[] };
  initializeContext(): Promise<void>;
}
const SdkBase = BitflowSDK as unknown as new (config?: Partial<BitflowSDKConfig>) => SdkInternals;

const REPORTS = new WeakMap<object, TokenListReport>();

/**
 * The SDK with one change: its read of the list is `readTokenList`. Replacing the read itself (rather
 * than wrapping the callers) is what also covers the read the SDK starts in its constructor, and its
 * quotes, which size amounts from the decimals in this same list.
 */
class TolerantBitflowSdk extends SdkBase {
  override async initializeContext(): Promise<void> {
    const { tokens, report } = await readTokenList();
    this.context.availableTokens = tokens;
    if (report) REPORTS.set(this, report);
    else REPORTS.delete(this);
  }
}

/** A Bitflow SDK whose token list survives a broken row. Takes what `new BitflowSDK(config)` takes. */
export function createBitflowSdk(config?: Partial<BitflowSDKConfig> & Record<string, unknown>): BitflowSDK {
  return new TolerantBitflowSdk(config) as unknown as BitflowSDK;
}

/** What the last read of the list dropped or read as null, and why; null when nothing (or none has run). */
export function getTokenListReport(sdk: object | null | undefined): TokenListReport | null {
  return (sdk && REPORTS.get(sdk)) ?? null;
}
