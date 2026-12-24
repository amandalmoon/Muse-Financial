// Stage 3 forecast/linkage deepening helpers (2026-12-24).
//
// - Consensus rotation: the Finnhub free earnings calendar is queried
//   per symbol for a rotating core/extended chunk (the market-wide
//   query only covers the next 14 days and is row-capped). Request
//   state is recorded so "asked, no estimate returned" rotates on
//   instead of blocking the queue head, and coverage can distinguish
//   checked from never-checked symbols.
// - House PTR detail: electronic PTR PDFs carry a text layer with a
//   ToUnicode map; this module extracts it (no external parser, no
//   OCR) and parses the standardized transaction table. Paper scans
//   have no text layer and are recorded as no_text by the caller —
//   their contents are never reconstructed or guessed.
import type { Ctx } from "@hatch/space-sdk";
import { sql } from "drizzle-orm";
import * as schema from "./schema";

// ---------------------------------------------------------- consensus
export async function selectConsensusRotation(
  ctx: Ctx,
  exclude: string[],
  limit: number,
): Promise<{ symbol: string; grade: string }[]> {
  if (limit <= 0) return [];
  const db = ctx.db<typeof schema>();
  const excluded = new Set(exclude.map((s) => s.toUpperCase()));
  const rows = await db.all<{ symbol: string; grade: string }>(sql`
    SELECT u.symbol AS symbol,
      COALESCE(u.grade, u.provisional_grade, 'unclassified') AS grade
    FROM universe_members u
    LEFT JOIN consensus_collection_state s ON s.symbol = u.symbol
    WHERE u.listed = 1 AND u.security_type IN ('common', 'adr')
      AND COALESCE(u.grade, u.provisional_grade) IN ('core', 'extended')
    ORDER BY
      CASE WHEN s.last_requested_at IS NOT NULL
        AND s.last_requested_at >= ${(Date.now() - 21 * 86400_000)}
        THEN 1 ELSE 0 END,
      CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'core'
        THEN 0 ELSE 1 END,
      COALESCE(s.last_requested_at, 0) ASC,
      u.market_cap DESC
    LIMIT ${limit + excluded.size + 8}`);
  return rows.filter((r) => !excluded.has(r.symbol)).slice(0, limit);
}

export async function recordConsensusRequested(
  ctx: Ctx,
  rows: { symbol: string; grade: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db.insert(schema.consensusCollectionState).values(rows.map((r) => ({
    symbol: r.symbol,
    grade: r.grade,
    lastRequestedAt: now,
    status: "requested",
  }))).onConflictDoUpdate({
    target: schema.consensusCollectionState.symbol,
    set: {
      grade: sql`excluded.grade`,
      lastRequestedAt: now,
      status: "requested",
    },
  });
}

export async function recordConsensusSeen(
  ctx: Ctx,
  symbols: string[],
): Promise<void> {
  const unique = [...new Set(symbols.map((s) => s.toUpperCase()))]
    .filter((s) => s.length > 0);
  if (unique.length === 0) return;
  const db = ctx.db<typeof schema>();
  const grades = await db.all<{ symbol: string; grade: string }>(sql`
    SELECT symbol, COALESCE(grade, provisional_grade, 'unclassified') AS grade
    FROM universe_members
    WHERE symbol IN (${sql.join(unique.map((s) => sql`${s}`), sql`, `)})`);
  const gradeBy = new Map(grades.map((g) => [g.symbol, g.grade]));
  const now = new Date();
  for (let i = 0; i < unique.length; i += 200) {
    await db.insert(schema.consensusCollectionState)
      .values(unique.slice(i, i + 200).map((symbol) => ({
        symbol,
        grade: gradeBy.get(symbol) ?? null,
        lastRequestedAt: now,
        lastSeenAt: now,
        status: "seen",
      }))).onConflictDoUpdate({
        target: schema.consensusCollectionState.symbol,
        set: { lastSeenAt: now, status: "seen" },
      });
  }
}

// ---------------------------------------------------------- PTR PDF
export const PTR_PARSER_VERSION = 1;

export interface PtrTransaction {
  ownerCode: string | null;
  assetName: string;
  ticker: string | null;
  assetType: string | null;
  transactionType: string;
  transactionDate: string | null;
  notificationDate: string | null;
  amountMin: number | null;
  amountMax: number | null;
  amountLabel: string | null;
  filingStatus: string | null;
  subholdingOf: string | null;
  description: string | null;
}

async function inflate(bytes: Uint8Array): Promise<string | null> {
  const attempts: { format: "deflate" | "deflate-raw"; data: Uint8Array }[] = [
    { format: "deflate", data: bytes },
    { format: "deflate-raw", data: bytes },
  ];
  // Some PTR generators emit a small-window zlib header (0x58..) that
  // Bun's DecompressionStream rejects although the deflate payload is
  // valid; stripping the 2-byte header + 4-byte Adler trailer and
  // inflating raw recovers it (verified on House PTR PDFs).
  if (bytes.length > 6 && ((bytes[0] ?? 0) & 0x0f) === 8) {
    attempts.push({ format: "deflate-raw", data: bytes.slice(2, -4) });
  }
  for (const attempt of attempts) {
    try {
      const stream = new Blob([new Uint8Array(attempt.data)]).stream()
        .pipeThrough(new DecompressionStream(attempt.format));
      return await new Response(stream).text();
    } catch {
      // try the next framing
    }
  }
  return null;
}

function parseCmap(text: string): Map<number, string> {
  const map = new Map<number, string>();
  const decode = (hex: string): string => {
    let out = "";
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      const code = Number.parseInt(hex.slice(i, i + 4), 16);
      if (code > 0) out += String.fromCodePoint(code);
    }
    return out;
  };
  for (const section of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const entry of (section[1] ?? "").matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(Number.parseInt(entry[1] ?? "0", 16), decode(entry[2] ?? ""));
    }
  }
  for (const section of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = section[1] ?? "";
    for (const entry of body.matchAll(
      /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g,
    )) {
      const start = Number.parseInt(entry[1] ?? "0", 16);
      const end = Number.parseInt(entry[2] ?? "0", 16);
      if (entry[3]) {
        const base = Number.parseInt(entry[3].slice(0, 4), 16);
        for (let code = start; code <= end; code += 1) {
          map.set(code, String.fromCodePoint(base + code - start));
        }
      } else if (entry[4]) {
        const targets = [...entry[4].matchAll(/<([0-9A-Fa-f]+)>/g)];
        targets.forEach((target, i) => {
          map.set(start + i, decode(target[1] ?? ""));
        });
      }
    }
  }
  return map;
}

/** Extract the PDF text layer in stream order, one positioned text
 * run per line. Returns "" for scanned PDFs with no text layer. */
export async function extractPdfText(buffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buffer);
  const latin = new TextDecoder("iso-8859-1").decode(bytes);
  interface PdfObject { id: number; dict: string; stream: string | null }
  const objects: PdfObject[] = [];
  for (const match of latin.matchAll(/(\d+)\s+0\s+obj([\s\S]*?)endobj/g)) {
    const body = match[2] ?? "";
    const streamAt = body.indexOf("stream");
    let stream: string | null = null;
    if (streamAt >= 0) {
      const dict = body.slice(0, streamAt);
      let start = (match.index ?? 0) + match[0].indexOf(body) + streamAt + 6;
      if (latin[start] === "\r") start += 1;
      if (latin[start] === "\n") start += 1;
      const end = latin.indexOf("endstream", start);
      if (end > start) {
        let raw = bytes.slice(start, end);
        while (raw.length > 0 && (raw[raw.length - 1] === 10 || raw[raw.length - 1] === 13)) {
          raw = raw.slice(0, -1);
        }
        stream = dict.includes("FlateDecode")
          ? await inflate(raw)
          : new TextDecoder("iso-8859-1").decode(raw);
      }
      objects.push({ id: Number(match[1]), dict, stream });
    } else {
      objects.push({ id: Number(match[1]), dict: body, stream });
    }
  }
  const cmapByObject = new Map<number, Map<number, string>>();
  for (const obj of objects) {
    if (obj.stream && obj.stream.includes("beginbf")) {
      cmapByObject.set(obj.id, parseCmap(obj.stream));
    }
  }
  const cmapByFontObject = new Map<number, Map<number, string>>();
  for (const obj of objects) {
    const toUnicode = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (toUnicode) {
      const cmap = cmapByObject.get(Number(toUnicode[1]));
      if (cmap) cmapByFontObject.set(obj.id, cmap);
    }
  }
  const globalFonts = new Map<string, Map<number, string>>();
  for (const obj of objects) {
    for (const ref of obj.dict.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const cmap = cmapByFontObject.get(Number(ref[2]));
      if (cmap && !globalFonts.has(ref[1] ?? "")) {
        globalFonts.set(ref[1] ?? "", cmap);
      }
    }
  }
  const lines: string[] = [];
  for (const obj of objects) {
    const content = obj.stream;
    if (!content || (!content.includes(" Tj") && !content.includes(" TJ"))) {
      continue;
    }
    const fonts = new Map(globalFonts);
    for (const ref of obj.dict.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const cmap = cmapByFontObject.get(Number(ref[2]));
      if (cmap) fonts.set(ref[1] ?? "", cmap);
    }
    let current: Map<number, string> | null = null;
    let line = "";
    const flush = () => {
      const trimmed = line.replace(/\s+/g, " ").trim();
      if (trimmed) lines.push(trimmed);
      line = "";
    };
    const decodeHex = (hex: string): string => {
      let out = "";
      for (let i = 0; i + 4 <= hex.length; i += 4) {
        const code = Number.parseInt(hex.slice(i, i + 4), 16);
        out += current?.get(code) ?? "";
      }
      return out;
    };
    const tokenRe = /\/(F\d+)\s+[\d.]+\s+Tf|1\s+0\s+0\s+-1\s+[\d.]+\s+[\d.]+\s+Tm|(-?[\d.]+)\s+(-?[\d.]+)\s+Td|<([0-9A-Fa-f]+)>\s*Tj|\[([^\]]*)\]\s*TJ/g;
    for (const token of content.matchAll(tokenRe)) {
      if (token[1]) {
        current = fonts.get(token[1]) ?? current;
      } else if (token[4]) {
        line += decodeHex(token[4]);
      } else if (token[5]) {
        for (const part of token[5].matchAll(/<([0-9A-Fa-f]+)>/g)) {
          line += decodeHex(part[1] ?? "");
        }
      } else if (token[2] !== undefined && token[3] !== undefined) {
        if (Number(token[3]) !== 0) flush();
      } else {
        flush();
      }
    }
    flush();
  }
  return lines.join("\n");
}

const PTR_HEADER_LINES = new Set([
  "ID", "Owner", "Asset", "Transaction", "Type", "Date", "Notification",
  "Amount", "Cap.", "Gains >", "$200?", "T", "P T R",
]);
const PTR_TYPE = /^(P|S|E)(\s*\(partial\))?$/;
const PTR_DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

function ptrDate(line: string): string | null {
  const m = line.match(PTR_DATE);
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null;
}

function parseAmount(label: string): { min: number | null; max: number | null } {
  const numbers = [...label.matchAll(/\$([\d,]+)/g)]
    .map((m) => Number((m[1] ?? "").replace(/,/g, "")));
  if (/^over/i.test(label)) return { min: numbers[0] ?? null, max: null };
  return { min: numbers[0] ?? null, max: numbers[1] ?? null };
}

/** Parse the standardized PTR transaction table from extracted text.
 * Rows split across page breaks are rejoined by skipping the repeated
 * page header. Anything unrecognized stays out of the rows. */
export function parsePtrTransactions(text: string): PtrTransaction[] {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const out: PtrTransaction[] = [];
  let assetLines: string[] = [];
  let ownerCode: string | null = null;
  let inTable = false;
  const skipHeader = (i: number): number => {
    let j = i;
    while (j < lines.length) {
      const line = lines[j] ?? "";
      if (PTR_HEADER_LINES.has(line) || /^Filing ID #/.test(line)) { j += 1; continue; }
      break;
    }
    return j;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line === "$200?") { inTable = true; continue; }
    if (!inTable) continue;
    if (PTR_HEADER_LINES.has(line) || /^Filing ID #/.test(line)) continue;
    if (/^\* For the complete list/.test(line)
      || line.startsWith("https://fd.house.gov")) {
      inTable = false;
      assetLines = [];
      ownerCode = null;
      continue;
    }
    if (/^(SP|JT|DC)$/.test(line) && assetLines.length === 0) {
      ownerCode = line;
      continue;
    }
    if (!PTR_TYPE.test(line) || assetLines.length === 0) {
      assetLines.push(line);
      continue;
    }
    // Transaction row: type, transaction date, notification date,
    // amount (possibly wrapped), then F S / S O / D metadata lines.
    let j = skipHeader(i + 1);
    const transactionDate = ptrDate(lines[j] ?? "");
    if (transactionDate) j = skipHeader(j + 1);
    const notificationDate = ptrDate(lines[j] ?? "");
    if (notificationDate) j = skipHeader(j + 1);
    let amountLabel: string | null = null;
    const amountStart = lines[j] ?? "";
    if (/^(over\s+)?\$/i.test(amountStart)) {
      amountLabel = amountStart;
      j = skipHeader(j + 1);
      if (/-\s*$/.test(amountLabel) && /^\$/.test(lines[j] ?? "")) {
        amountLabel = `${amountLabel} ${lines[j]}`;
        j = skipHeader(j + 1);
      }
    }
    // A row split by a page break can put the asset continuation
    // ("Stock (AXP)" / "[ST]") after the amount and repeated header.
    // It is a continuation only when metadata follows before the next
    // transaction type; otherwise it is the next row's asset.
    while (j < lines.length && !/^(F S|S O|D|C)\s*:/.test(lines[j] ?? "")) {
      if (amountLabel && /-\s*$/.test(amountLabel)
        && /^\$[\d,]+$/.test(lines[j] ?? "")) {
        amountLabel = `${amountLabel} ${lines[j]}`;
        j = skipHeader(j + 1);
        continue;
      }
      let continuation = false;
      for (let k = j; k < Math.min(lines.length, j + 5); k += 1) {
        const ahead = lines[k] ?? "";
        if (/^(F S|S O|D|C)\s*:/.test(ahead)) { continuation = true; break; }
        if (PTR_TYPE.test(ahead)) break;
      }
      if (!continuation) break;
      assetLines.push(lines[j] ?? "");
      j = skipHeader(j + 1);
    }
    let filingStatus: string | null = null;
    let subholdingOf: string | null = null;
    let description: string | null = null;
    while (j < lines.length) {
      const meta = (lines[j] ?? "").match(/^(F S|S O|D|C)\s*:\s*(.*)$/);
      if (!meta) break;
      let value = (meta[2] ?? "").trim();
      j = skipHeader(j + 1);
      if (!value && j < lines.length
        && !/^(F S|S O|D|C)\s*:/.test(lines[j] ?? "")) {
        value = lines[j] ?? "";
        j = skipHeader(j + 1);
      }
      if (meta[1] === "F S") filingStatus = value || null;
      else if (meta[1] === "S O") subholdingOf = value || null;
      else description = [description, value].filter(Boolean).join(" ") || null;
    }
    const assetRaw = assetLines.join(" ").replace(/\s+/g, " ").trim();
    const typeMatch = assetRaw.match(/\[([A-Z]{2,4})\]\s*$/);
    const assetType = typeMatch?.[1] ?? null;
    const withoutType = assetRaw.replace(/\s*\[[A-Z]{2,4}\]\s*$/, "").trim();
    const tickerMatch = withoutType.match(/\(([A-Z][A-Z0-9.\-/]{0,9})\)\s*$/);
    const amount = amountLabel
      ? parseAmount(amountLabel) : { min: null, max: null };
    out.push({
      ownerCode,
      assetName: withoutType,
      ticker: tickerMatch?.[1] ?? null,
      assetType,
      transactionType: line.replace(/\s+/g, " "),
      transactionDate,
      notificationDate,
      amountMin: amount.min,
      amountMax: amount.max,
      amountLabel,
      filingStatus,
      subholdingOf,
      description,
    });
    assetLines = [];
    ownerCode = null;
    i = j - 1;
  }
  return out;
}
