/**
 * Bitflow's token list, read so that one broken row cannot take the whole list down.
 *
 * ## Plain version
 *
 * Bitflow publishes the tokens it trades at `getAllTokensAndPools`. Since at least 19 December 2026
 * that list carries one blank row: every field empty, and its decimals written as `NaN`. `NaN` is not
 * allowed in JSON, so the Bitflow SDK's own read of the list throws "Failed to parse JSON" and every
 * command that needs the list fails with it. The SDK also starts that read by itself the moment it is
 * created, and nothing waits on it, so under Bun the failure ends the whole process with exit code 1,
 * even in commands that never use the list.
 *
 * What this changes:
 *
 * - The SDK's own read runs first, unchanged. When it succeeds, its result is used exactly as before.
 * - Only when it fails to PARSE is the same address fetched again, with the same headers, and every
 *   bare `NaN` value (a value outside any string) read as `null`. Nothing else in the text changes.
 * - A row with no contract cannot be traded, so it is dropped. A row whose decimals are not a whole
 *   number from 0 to 18 (its own, or any wrapped contract's) is dropped too: decimals size every
 *   amount, so one is never guessed or filled in.
 * - What was dropped, and why, is kept with the SDK (`getTokenListReport`) for commands to print.
 *
 * Any other failure (an HTTP error, a network error) is the SDK's own, untouched. Error messages here
 * never name the address, which can be a private gateway set through BITFLOW_API_HOST.
 */

import { BitflowSDK, type BitflowSDKConfig, type Token } from "@bitflowlabs/core-sdk";
// The SDK's own settings object, the one its read of the list uses, after its constructor has merged
// in what it was given. Reading the host and key from here is what sends the second read to the same
// place, with the same key, as the first. (bitflow-token-list.test.ts holds this to the SDK.)
import { configs as sdkConfigs } from "@bitflowlabs/core-sdk/dist/src/config.js";

export const TOKEN_LIST_PATH = "/getAllTokensAndPools";

/** The most decimal places a Stacks token is read with here. More is treated as broken, not as real. */
export const MAX_DECIMALS = 18;

export type SkipReason = "no contract" | "decimals not a whole number from 0 to 18";

export interface SkippedRow {
  /** Position in Bitflow's list, counting from 1. */
  row: number;
  tokenId: string | null;
  reason: SkipReason;
}

/** Present only when the tolerant read was used. */
export interface TokenListReport {
  read: "tolerant";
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
 * The rows that can be traded, and the ones that cannot with the reason. A row needs a contract, and
 * whole decimals from 0 to 18 for itself and for every wrapped contract it lists.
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
    const wrapped = row.wrapTokens !== null && typeof row.wrapTokens === "object" ? Object.values(row.wrapTokens) : [];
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
 * The tolerant read: the SDK's address and headers, bare NaN read as null, untradeable rows dropped.
 * Used only after the SDK's own read has failed to parse.
 */
export async function readTokenListTolerantly(): Promise<{ tokens: Token[]; report: TokenListReport }> {
  const response = await fetch(`${sdkConfigs.BITFLOW_API_HOST}${TOKEN_LIST_PATH}`, { headers: bitflowHeaders() });
  if (!response.ok) throw new Error(`Bitflow's token list answered HTTP ${response.status}`);
  const { text, replaced } = replaceBareNaN(await response.text());
  let data: any;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw new Error("Bitflow's token list is not valid JSON, even with each bare NaN read as null", { cause });
  }
  if (!data || !Array.isArray(data.tokens)) throw new Error("Bitflow's token list has no list of tokens");
  const { kept, skipped } = screenTokenRows(data.tokens);
  return {
    tokens: kept.map(toSdkToken),
    report: {
      read: "tolerant",
      nanReadAsNull: replaced,
      rowsListed: data.tokens.length,
      rowsKept: kept.length,
      note: describeSkipped(skipped),
      skipped,
    },
  };
}

/** The two private parts of the SDK this reaches: where it keeps the list, and the read that fills it. */
interface SdkInternals {
  context: { availableTokens: Token[] };
  initializeContext(): Promise<void>;
}
const StrictSdk = BitflowSDK as unknown as new (config?: Partial<BitflowSDKConfig>) => SdkInternals;

const REPORTS = new WeakMap<object, TokenListReport>();

/**
 * The SDK with one change: its read of the list falls back to the tolerant read when, and only when,
 * its own read fails to parse. Overriding the read itself (rather than wrapping the callers) is what
 * also covers the read the SDK starts in its constructor, and its quotes, which size amounts from the
 * decimals in this same list.
 */
class TolerantBitflowSdk extends StrictSdk {
  override async initializeContext(): Promise<void> {
    try {
      await super.initializeContext();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const { tokens, report } = await readTokenListTolerantly();
      this.context.availableTokens = tokens;
      REPORTS.set(this, report);
    }
  }
}

/** A Bitflow SDK whose token list survives a broken row. Takes what `new BitflowSDK(config)` takes. */
export function createBitflowSdk(config?: Partial<BitflowSDKConfig> & Record<string, unknown>): BitflowSDK {
  return new TolerantBitflowSdk(config) as unknown as BitflowSDK;
}

/** What the tolerant read dropped, or null when the SDK's own read was used (or none has run). */
export function getTokenListReport(sdk: object | null | undefined): TokenListReport | null {
  return (sdk && REPORTS.get(sdk)) ?? null;
}
