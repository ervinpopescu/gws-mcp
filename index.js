#!/usr/bin/env node
// @ts-check
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

/** @type {{ version: string }} */
const { version } = createRequire(import.meta.url)("./package.json");

/** @typedef {Record<string, unknown>} JsonObject */
/**
 * @typedef {object} GwsCommandArgs
 * @property {string} service
 * @property {string} [resource]
 * @property {string | null} [subResource]
 * @property {string} method
 * @property {JsonObject | string | null} [params]
 * @property {JsonObject | string | null} [body]
 * @property {boolean} [pageAll]
 * @property {number | null} [pageLimit]
 * @property {number | null} [pageDelayMs]
 * @property {string} [apiVersion]
 * @property {boolean} [dryRun]
 * @property {boolean | string | null} [sanitize]
 * @property {string | null} [upload]
 * @property {string | null} [download]
 * @property {boolean} [raw]
 */
/**
 * @typedef {object} GwsSchemaArgs
 * @property {string} endpoint
 * @property {boolean} [resolveRefs]
 * @property {boolean} [raw]
 */
/**
 * @typedef {object} GwsResultArgs
 * @property {string} id
 * @property {number} [offset]
 * @property {number} [limit]
 * @property {string | null} [pointer]
 */
/** @typedef {Record<string, never>} GwsAuthStatusArgs */
/** @typedef {GwsCommandArgs | GwsSchemaArgs | GwsAuthStatusArgs} BuildCommandArgsInput */
/**
 * @typedef {object} RunCommandOptions
 * @property {number} [timeoutMs]
 * @property {number} [maxBufferSize]
 * @property {NodeJS.ProcessEnv} [env]
 */
/**
 * @typedef {object} RunCommandResult
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} [stdoutTruncated]
 * @property {boolean} [stderrTruncated]
 */
/** @typedef {(cmd: string, args: string[], options?: RunCommandOptions) => Promise<RunCommandResult>} GwsToolRunner */
/**
 * @typedef {object} CreateServerOptions
 * @property {GwsToolRunner} [runner]
 */
/**
 * @typedef {object} ResultStore
 * @property {(text: string) => string | null} put
 * @property {(id: string) => string | null} get
 */
/** @typedef {{ rawText: string, value?: undefined, omitted: string, redactJoined?: boolean } | { rawText?: undefined, value: unknown, omitted: string, redactJoined?: undefined }} CompactedResult */
/** @typedef {{ type: "object", expect: "key" | "colon" | "value" | "comma", sensitive: boolean } | { type: "array" }} JsonStackFrame */
/** @typedef {{ href: string, firstNonWs: number, lastNonWs: number, firstChunkIdx: number, firstChunkOffset: number }} HtmlLinkFrame */
/** @typedef {{ kind: "plain", text: string, bytes: number } | { kind: "html", data: string, headers?: unknown, bytes: number, text?: string }} MailLeaf */
/** @typedef {{ kind?: undefined, bodies: Array<MailLeaf | MailBranch>, hasPlain: boolean, hasHtml: boolean, isMixed: boolean } | { kind: "alt", branches: MailBranch[], hasPlain: false, hasHtml: boolean, isMixed: false }} MailBranch */
/** @typedef {{ branches: MailBranch[] }} MailHolder */
/** @typedef {{ kind: "visit", part: unknown, target: MailHolder } | { kind: "finish", isAlt: boolean, isMixed: boolean, branches: MailBranch[], parent: MailHolder }} MailFrame */
/** @typedef {{ filename: string, mimeType: unknown, size?: unknown, attachmentId?: unknown }} MailAttachment */
/** @typedef {{ bodies: string[], attachments: MailAttachment[], withheld: string[], skippedMimeTypes: Set<string>, omittedAltBodies: string[], hasHtmlDuplicate: boolean, hasRawBase64: boolean }} MailExtraction */
/** @typedef {{ ok: boolean, index: number, text: string, omitted: boolean, bytes: number, rawEncoded: string | null }} BatchItem */
/** @typedef {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>} SpawnedProcess */

/**
 * @param {string} name
 * @param {number} fallback
 * @param {{ allowZero?: boolean }} [options]
 * @returns {number}
 */
function readSetting(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || (!allowZero && value === 0)) {
    throw new Error(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer.`);
  }
  return value;
}

const DEFAULT_TIMEOUT_MS = readSetting("GWS_TIMEOUT_MS", 60000, { allowZero: true });
const MAX_BUFFER_SIZE = readSetting("GWS_MAX_BUFFER_SIZE", 10 * 1024 * 1024);
const MAX_REQUEST_SIZE = readSetting("GWS_MAX_REQUEST_SIZE", 1024 * 1024);
const MAX_CONCURRENT_PROCESSES = readSetting("GWS_MAX_CONCURRENT_PROCESSES", 4);
const RESULT_CACHE_MAX_ENTRIES = 50;
const RESULT_CACHE_MAX_BYTES = 10 * 1024 * 1024;
const RESULT_CACHE_TTL_MS = 15 * 60 * 1000;
const RESULT_ID_PREFIX = "r_";
const IDENTIFIER_REGEX = /^(?:\+[a-zA-Z0-9_-]+|[a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const FLAG_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENDPOINT_REGEX =
  /^[a-zA-Z0-9]+(?:\.[a-zA-Z0-9_-]+)*(?:\+[a-zA-Z0-9_-]+)?$/;
const SENSITIVE_KEY_SOURCE =
  "credentials?|(?:proxy[_-]?)?authorization|auth|access[_-]?token|refresh[_-]?token|id[_-]?token|oauth(?:[_-]?2)?[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie|session[_-]?token|token";
const SENSITIVE_KEY_REGEX = new RegExp(`^(?:${SENSITIVE_KEY_SOURCE})$`, "i");
const TRUNCATED_JSON_KV_REGEX = new RegExp(
  `(\\\\"|")(${SENSITIVE_KEY_SOURCE})\\1(\\s*:\\s*)(\\\\"|")((?:\\\\\\\\\\\\"|\\\\.|(?!\\4)[^\\\\])*)`,
  "gi",
);
const MAX_STRING_JSON_DEPTH = 4;
const BEARER_WORD_REGEX = /bearer/gi;
const WITHHELD_REASON_CRED = "credential detected";
const RAW_WITHHELD_NOTICE = "Raw Gmail message withheld by default (use Gmail FULL format for inspected output).";
const PROSE_BASIC_WORD_REGEX =
  /^(?:Authentication|Auth|Access|Credentials?|Scheme|Header|Mode|Flow|Type|Required|Supported|Enabled|Disabled|Only|Plan|Tier|Support)$/i;
const INLINE_HTML_TAG_NAMES = new Set([
  "b", "i", "u", "s", "em", "strong", "span", "code", "font", "mark", "small", "sub", "sup", "a", "wbr",
]);
const TOKEN_CHAR_REGEX = /[a-zA-Z0-9_\-.~+/=]/;
const HTML_NBSP_REGEX = /^&(?:nbsp|#160|#x0*a0);/i;
const AUTH_PREFIX_REGEX = /\b(?:proxy-)?auth(?:orization)?\s*[:=]\s*["']?$/i;

// Verified against gws 0.22.5 source: helpers that honor --dry-run / --sanitize.
const DRY_RUN_HELPERS = new Set([
  "gmail +send",
  "gmail +reply",
  "gmail +reply-all",
  "gmail +forward",
  "gmail +read",
  "calendar +insert",
  "chat +send",
  "docs +write",
  "drive +upload",
  "sheets +append",
  "sheets +read",
  "script +push",
  "events +subscribe",
  "events +renew",
]);
const SANITIZE_HELPERS = new Set(["gmail +watch"]);

/**
 * Validates a file path parameter against null bytes and control characters.
 *
 * @param {string} paramName
 * @param {unknown} filePath
 */
function validateFilePath(paramName, filePath) {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `'${paramName}' must be a non-empty file path string.`,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(filePath)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `'${paramName}' contains invalid control characters or null bytes.`,
    );
  }
}

const CANONICAL_REDACTED_VALUE_REGEX =
  /^(?:\[REDACTED_(?:OAUTH_TOKEN|API_KEY|PRIVATE_KEY|SENSITIVE_VALUE|TOKEN)\]|Bearer\s+\[REDACTED_TOKEN\])$/;

/** @param {string} val @returns {string} */
function redactSensitiveValue(val) {
  const r = redactTextTokens(val);
  return CANONICAL_REDACTED_VALUE_REGEX.test(r) ? r : "[REDACTED_SENSITIVE_VALUE]";
}

/** @param {string} s @returns {string} */
function trimTrailingDots(s) {
  let end = s.length;
  while (end > 0 && s[end - 1] === ".") end -= 1;
  return end === s.length ? s : s.slice(0, end);
}

/** @param {string} text @returns {string} */
function redactBearerTokens(text) {
  let out = "", cursor = 0, tagScanLeft = Math.max(65536, text.length), match;
  BEARER_WORD_REGEX.lastIndex = 0;
  while ((match = BEARER_WORD_REGEX.exec(text)) !== null) {
    let j = match.index + match[0].length, sawSep = false;
    while (j < text.length) {
      if (/\s/.test(text[j])) { sawSep = true; j += 1; continue; }
      const nbsp = text[j] === "&" ? HTML_NBSP_REGEX.exec(text.slice(j, j + 10)) : null;
      if (nbsp) { sawSep = true; j += nbsp[0].length; continue; }
      const nm = text[j] === "<" && tagScanLeft > 0 ? /^\/?([a-zA-Z][a-zA-Z0-9]*)/.exec(text.slice(j + 1, j + 16)) : null;
      const after = nm ? text[j + 1 + nm[0].length] : "";
      if (nm && INLINE_HTML_TAG_NAMES.has(nm[1].toLowerCase()) && (!after || /[\s>/]/.test(after))) {
        const limit = Math.min(text.length, j + tagScanLeft), end = findHtmlTagEnd(text, j, limit);
        tagScanLeft -= (end === -1 ? limit : end + 1) - j;
        if (end !== -1) { sawSep = true; j = end + 1; continue; }
      }
      break;
    }
    if (!sawSep || j >= text.length || !TOKEN_CHAR_REGEX.test(text[j])) continue;
    let tokEnd = j;
    while (tokEnd < text.length && TOKEN_CHAR_REGEX.test(text[tokEnd])) tokEnd += 1;
    const rawTok = text.slice(j, tokEnd);
    const tok = trimTrailingDots(rawTok);
    const hasAuth = AUTH_PREFIX_REGEX.test(text.slice(Math.max(0, match.index - 48), match.index));
    let k = tokEnd;
    while (k < text.length && (text[k] === " " || text[k] === "\t")) k += 1;
    const isOfProse = !hasAuth && rawTok === "of" && k > tokEnd && /[a-zA-Z]/.test(text[k] || "");
    if (tok && !isOfProse) {
      out += `${text.slice(cursor, j)}[REDACTED_TOKEN]`;
      cursor = BEARER_WORD_REGEX.lastIndex = tokEnd;
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

/**
 * @param {string} text
 * @returns {string}
 */
function redactTextTokens(text) {
  if (typeof text !== "string" || !text) return text;
  const bearerRedacted = redactBearerTokens(
    text
      // Google OAuth access tokens (ya29.*, including multi-dot ya29.c.*)
      .replace(/ya29\.[a-zA-Z0-9_.-]+/g, "[REDACTED_OAUTH_TOKEN]")
      // Google API keys (AIzaSy...)
      .replace(/AIza[0-9A-Za-z-_]{35}/g, "[REDACTED_API_KEY]"),
  );
  return (
    bearerRedacted
      // [Proxy-]Authorization: Basic <credential> (skip prose like "Basic Authentication.")
      .replace(
        /((?:Proxy-)?Authorization\s*[:=]\s*Basic\s+)([a-zA-Z0-9_\-.~+/=]+)/gi,
        (match, prefix, tok) => {
          const clean = trimTrailingDots(tok);
          return !clean || PROSE_BASIC_WORD_REGEX.test(clean) ? match : `${prefix}[REDACTED_TOKEN]`;
        },
      )
      // Private keys (including PKCS#8 "PRIVATE KEY" and typed keys like "RSA PRIVATE KEY")
      .replace(
        /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g,
        "[REDACTED_PRIVATE_KEY]",
      )
      // Sensitive key/value pairs in truncated or unparsed JSON (unescaped or escaped quotes)
      .replace(TRUNCATED_JSON_KV_REGEX, (match, kq, key, sep, vq, val) => {
        if (!val || CANONICAL_REDACTED_VALUE_REGEX.test(val)) return match;
        return `${kq}${key}${kq}${sep}${vq}[REDACTED_SENSITIVE_VALUE]`;
      })
      // client_secret=<val> in query strings or CLI errors
      .replace(
        /(\bclient[_-]?secret\s*[:=]\s*["']?)(\[REDACTED_[A-Z_]+\][^\s&"',;}]+|[^\s&"',;}\]]+)/gi,
        (match, prefix, _val, offset, str) => {
          const start = offset + prefix.length;
          const rest = str.slice(start, start + 64);
          if (/^(?:\[REDACTED_(?:OAUTH_TOKEN|API_KEY|PRIVATE_KEY|SENSITIVE_VALUE|TOKEN)\]|Bearer\s+\[REDACTED_TOKEN\])(?:$|[\s&"',;}\]])/.test(rest)) {
            return match;
          }
          return `${prefix}[REDACTED_SENSITIVE_VALUE]`;
        },
      )
  );
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function readJsonStringEnd(text, start) {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  return text.length;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function skipJsonValue(text, start) {
  const ch = text[start];
  if (ch === '"') return readJsonStringEnd(text, start);
  if (ch === "{" || ch === "[") {
    let depth = 1;
    let i = start + 1;
    while (i < text.length && depth > 0) {
      const c = text[i];
      if (c === '"') {
        i = readJsonStringEnd(text, i);
        continue;
      }
      if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") depth -= 1;
      i += 1;
    }
    return i;
  }
  let i = start;
  while (i < text.length && !/[\s,}\]]/.test(text[i])) i += 1;
  return i;
}

/**
 * @param {string} text
 * @param {number} [depth]
 * @returns {string}
 */
function redactJsonText(text, depth = 0) {
  /** @type {string[]} */
  const parts = [];
  /** @type {JsonStackFrame[]} */
  const stack = [];
  let i = 0;

  while (i < text.length) {
    const wsStart = i;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i > wsStart) parts.push(text.slice(wsStart, i));
    if (i >= text.length) break;

    const ch = text[i];
    const top = stack[stack.length - 1];

    if (top && top.type === "object" && top.expect === "value" && top.sensitive) {
      const valEnd = skipJsonValue(text, i);
      const rawVal = text.slice(i, valEnd);
      if (ch === '"') {
        parts.push(JSON.stringify(redactSensitiveValue(JSON.parse(rawVal))));
      } else if (rawVal === "null") {
        parts.push(rawVal);
      } else {
        parts.push('"[REDACTED_SENSITIVE_VALUE]"');
      }
      top.sensitive = false;
      top.expect = "comma";
      i = valEnd;
      continue;
    }

    if (ch === "{") {
      parts.push(ch);
      stack.push({ type: "object", expect: "key", sensitive: false });
      i += 1;
      continue;
    }
    if (ch === "[") {
      parts.push(ch);
      stack.push({ type: "array" });
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      parts.push(ch);
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent && parent.type === "object" && parent.expect === "value") {
        parent.expect = "comma";
      }
      i += 1;
      continue;
    }
    if (ch === ":") {
      parts.push(ch);
      if (top && top.type === "object") top.expect = "value";
      i += 1;
      continue;
    }
    if (ch === ",") {
      parts.push(ch);
      if (top && top.type === "object") top.expect = "key";
      i += 1;
      continue;
    }
    if (ch === '"') {
      const strEnd = readJsonStringEnd(text, i);
      const rawStr = text.slice(i, strEnd);
      if (top && top.type === "object" && top.expect === "key") {
        const key = JSON.parse(rawStr);
        const keyRedacted = redactTextTokens(key);
        top.sensitive = SENSITIVE_KEY_REGEX.test(key);
        top.expect = "colon";
        parts.push(keyRedacted !== key ? JSON.stringify(keyRedacted) : rawStr);
      } else {
        const decoded = JSON.parse(rawStr);
        const tokenRedacted =
          depth < MAX_STRING_JSON_DEPTH &&
          typeof decoded === "string" &&
          (decoded.includes("{") || decoded.includes("["))
            ? redactSensitiveInfoInternal(decoded, depth + 1)
            : redactTextTokens(decoded);
        parts.push(tokenRedacted !== decoded ? JSON.stringify(tokenRedacted) : rawStr);
        if (top && top.type === "object" && top.expect === "value") {
          top.expect = "comma";
        }
      }
      i = strEnd;
      continue;
    }
    const valEnd = skipJsonValue(text, i);
    parts.push(text.slice(i, valEnd));
    if (top && top.type === "object" && top.expect === "value") {
      top.expect = "comma";
    }
    i = valEnd;
  }

  return parts.join("");
}

/** @param {string} text @param {number} start @returns {number} */
function skipEscapedJsonObject(text, start) {
  let depth = 0, inStr = false;
  for (let i = start; i < text.length; i += 1) {
    if (inStr) {
      if (text[i] === "\\") {
        let bs = 0;
        while (text[i + bs] === "\\") bs += 1;
        // Single-layer escaping: 1 or 5 backslashes before " closes the string; 3 is an escaped quote.
        if (text[i + bs] === '"' && bs % 4 === 1) { inStr = false; i += bs; }
        else i += bs - 1;
      }
      continue;
    }
    if (text[i] === "\\" && text[i + 1] === '"') { inStr = true; i += 1; }
    else if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  return text.length;
}

/**
 * @param {string} text
 * @param {number} [depth]
 * @returns {string}
 */
/** @param {string} text @param {number} j @returns {boolean} */
function isJsonArrayStart(text, j) {
  const ch = text[j];
  if (ch === "{" || ch === "[" || ch === '"' || ch === "]") return true;
  const delim = (/** @type {number} */ p) => { while (p < text.length && /\s/.test(text[p])) p += 1; return text[p] === "," || text[p] === "]"; };
  if (text.startsWith("true", j) || text.startsWith("null", j)) return delim(j + 4);
  if (text.startsWith("false", j)) return delim(j + 5);
  const digits = (/** @type {number} */ p) => { while (text[p] >= "0" && text[p] <= "9") p += 1; return p; };
  let k = ch === "-" ? j + 1 : j;
  if (text[k] === "0") k += 1; else if (text[k] >= "1" && text[k] <= "9") k = digits(k); else return false;
  if (text[k] === ".") { const e = digits(k + 1); if (e === k + 1) return false; k = e; }
  if (text[k] === "e" || text[k] === "E") { const s = k + (text[k + 1] === "+" || text[k + 1] === "-" ? 2 : 1), e = digits(s); if (e === s) return false; k = e; }
  return delim(k);
}

/** @param {string} text @param {number} [depth] @returns {string} */
function redactEmbeddedJson(text, depth = 0) {
  /** @type {string[]} */
  const parts = [];
  let cursor = 0;
  let i = 0;
  let failedParses = 0;
  let failedScanChars = 0;
  const maxFailedParses = 64;
  const maxFailedScanChars = Math.max(65536, text.length);

  const failClosed = (/** @type {number} */ at) => {
    if (at > cursor) parts.push(redactTextTokens(text.slice(cursor, at)));
    parts.push("[REDACTED_UNPARSED_CONTENT]");
    return parts.join("");
  };
  const overBudget = () => failedParses >= maxFailedParses || failedScanChars >= maxFailedScanChars;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' && depth < MAX_STRING_JSON_DEPTH && (text[i + 1] === "{" || text[i + 1] === "[") && text[i + 2] === "\\") {
      if (overBudget()) return failClosed(i);
      const end = readJsonStringEnd(text, i);
      if (end > i + 1 && text[end - 1] === '"') {
        try {
          const inner = JSON.parse(text.slice(i, end));
          if (typeof inner === "string") {
            const redacted = redactSensitiveInfoInternal(inner, depth + 1);
            if (redacted !== inner) {
              if (i > cursor) parts.push(redactTextTokens(text.slice(cursor, i)));
              parts.push(JSON.stringify(redacted));
              cursor = end;
            }
            i = end;
            continue;
          }
        } catch {
          failedParses += 1;
          failedScanChars += end - i;
        }
      } else {
        failedParses += 1;
        failedScanChars += end - i;
      }
    }
    if (ch === "{" || ch === "[") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      const first = text[j];
      const isEscapedObj = ch === "{" && first === "\\" && /["nrt]/.test(text[j + 1] || "");
      const looksLikeJson = ch === "{" ? first === '"' || first === "}" || isEscapedObj : isJsonArrayStart(text, j);
      if (looksLikeJson) {
        if (overBudget()) return failClosed(i);
        const end = isEscapedObj ? skipEscapedJsonObject(text, i) : skipJsonValue(text, i);
        const closeChar = ch === "{" ? "}" : "]";
        if (end > i + 1 && end <= text.length && text[end - 1] === closeChar) {
          const candidate = text.slice(i, end);
          try {
            const unescaped = isEscapedObj ? JSON.parse(`"${candidate}"`) : candidate;
            JSON.parse(unescaped);
            if (i > cursor) parts.push(redactTextTokens(text.slice(cursor, i)));
            const redacted = redactJsonText(unescaped, depth);
            parts.push(isEscapedObj ? JSON.stringify(redacted).slice(1, -1) : redacted);
            cursor = end;
            i = end;
            continue;
          } catch {
            failedParses += 1;
            failedScanChars += end - i;
          }
        } else {
          failedParses += 1;
          failedScanChars += end - i;
        }
      }
    }
    i += 1;
  }

  if (cursor === 0) return redactTextTokens(text);
  if (cursor < text.length) parts.push(redactTextTokens(text.slice(cursor)));
  return parts.join("");
}

/**
 * @param {string} text
 * @param {number} depth
 * @returns {string}
 */
function redactSensitiveInfoInternal(text, depth) {
  if (typeof text !== "string" || !text) return text;

  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return redactJsonText(text, depth);
    } catch {
      const lines = text.split(/(\r?\n)/);
      if (lines.length > 1) {
        const allJson = lines.every((part, idx) => {
          if (idx % 2 === 1) return true;
          const t = part.trim();
          if (!t) return true;
          try {
            JSON.parse(t);
            return true;
          } catch {
            return false;
          }
        });
        if (allJson) {
          return lines
            .map((part, idx) => (idx % 2 === 1 || !part.trim() ? part : redactJsonText(part, depth)))
            .join("");
        }
      }
    }
  }

  return redactEmbeddedJson(text, depth);
}

/**
 * Redacts sensitive tokens (OAuth access tokens, API keys, private keys, auth headers)
 * from text, JSON, NDJSON, or prefixed CLI output without corrupting nested JSON.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSensitiveInfo(text) {
  return redactSensitiveInfoInternal(text, 0);
}

/** @param {string} m @returns {boolean} */
const isTextMime = (m) => m.startsWith("text/") || m === "application/json" || m.endsWith("+json");

/** @param {unknown} headers @returns {string | null} */
function extractContentTypeCharset(headers) {
  if (!Array.isArray(headers)) return "utf-8";
  let found = "";
  for (const h of headers) {
    if (!h || typeof h !== "object" || String(h.name || "").toLowerCase() !== "content-type") continue;
    const val = String(h.value || "");
    let i = val.indexOf(";");
    while (i !== -1 && i < val.length) {
      i += 1;
      while (i < val.length && /\s/.test(val[i])) i += 1;
      let k = i;
      while (k < val.length && val[k] !== "=" && val[k] !== ";") k += 1;
      if (k === val.length || val[k] === ";") {
        if (/^charset(?=$|[^a-z0-9_-])/.test(val.slice(i, k).trim().toLowerCase())) return null;
        i = k;
        continue;
      }
      const param = val.slice(i, k).trim().toLowerCase();
      let j = k + 1;
      while (j < val.length && /\s/.test(val[j])) j += 1;
      let pVal = "";
      if (val[j] === '"') {
        j += 1;
        while (j < val.length && val[j] !== '"') {
          if (val[j] === "\\" && j + 1 < val.length) { pVal += val[j + 1]; j += 2; continue; }
          pVal += val[j];
          j += 1;
        }
        if (val[j] !== '"') return null;
        j += 1;
        i = val.indexOf(";", j);
      } else {
        const end = val.indexOf(";", j);
        pVal = val.slice(j, end === -1 ? val.length : end).trim();
        i = end;
      }
      if (param === "charset") {
        const norm = pVal.toLowerCase();
        if (!norm || (found && found !== norm)) return null;
        found = norm;
      }
    }
  }
  return found || "utf-8";
}

/** @param {Buffer} buf @param {unknown} headers @returns {{ text: string, supported: boolean }} */
function decodeMailPart(buf, headers) {
  const bom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? "utf-16le"
    : buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff ? "utf-16be"
    : buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? "utf-8" : "";
  const declared = extractContentTypeCharset(headers);
  if (declared === null) return { text: "", supported: false };
  const raw = bom || declared;
  const label = raw === "utf-16" || raw === "utf16" ? "utf-16be" : raw; // RFC 2781 default without BOM.
  try { return { text: new TextDecoder(label, { ignoreBOM: true, fatal: true }).decode(buf), supported: true }; }
  catch { return { text: "", supported: false }; }
}

/** @param {Record<string, unknown>} body @param {string} reason */
function withholdBody(body, reason) {
  delete body.data;
  Object.assign(body, { size: 0, withheld: true, reason });
}

/** @param {unknown} data @returns {boolean} */
function redactGmailEncodedParts(data) {
  let changed = false;
  /** @type {unknown[]} */
  const stack = [data];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) { for (let i = node.length - 1; i >= 0; i -= 1) stack.push(node[i]); continue; }
    const rec = /** @type {Record<string, unknown>} */ (node);
    if (typeof rec.name === "string" && SENSITIVE_KEY_REGEX.test(rec.name.trim()) && typeof rec.value === "string" && rec.value && !CANONICAL_REDACTED_VALUE_REGEX.test(rec.value)) {
      rec.value = redactSensitiveValue(rec.value);
      changed = true;
    }
    if (typeof rec.raw === "string") {
      delete rec.raw;
      Object.assign(rec, { withheld: true, notice: RAW_WITHHELD_NOTICE });
      changed = true;
    }
    const body = rec.body && typeof rec.body === "object" ? /** @type {Record<string, unknown>} */ (rec.body) : null;
    if (typeof rec.mimeType === "string" && body && typeof body.data === "string" && body.data) {
      const mime = rec.mimeType.split(";", 1)[0].trim().toLowerCase();
      if (mime === "message/rfc822") {
        withholdBody(body, "message/rfc822 part withheld by default");
        changed = true;
      } else if (isTextMime(mime)) {
        const buf = Buffer.from(body.data, /[+/]/.test(body.data) ? "base64" : "base64url");
        const { text, supported } = decodeMailPart(buf, rec.headers);
        if (!supported || redactSensitiveInfo(text) !== text) {
          withholdBody(body, supported ? WITHHELD_REASON_CRED : "unreadable or unsupported charset");
          changed = true;
        }
      }
    }
    for (const val of Object.values(rec)) if (val && typeof val === "object") stack.push(val);
  }
  return changed;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function stringifyRedactedJson(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
    if (err instanceof RangeError) {
      throw new Error("Payload exceeded maximum JSON serialization depth during redaction.");
    }
    throw err;
  }
}

/**
 * Single redaction path for all JSON and NDJSON tool outputs before compaction,
 * raw return, or gws_result storage.
 *
 * @param {string} outText
 * @param {boolean} isGmail
 * @returns {{ redacted: string, parsed: unknown }}
 */
function redactToolJsonOutput(outText, isGmail) {
  let parsedSingle;
  let isSingleJson = false;
  try {
    parsedSingle = JSON.parse(outText);
    isSingleJson = true;
  } catch {
    try {
      for (const line of outText.split(/\r?\n/).filter(Boolean)) JSON.parse(line);
    } catch {
      throw new Error("Command completed successfully but returned malformed JSON.");
    }
  }

  let baseText = outText;
  if (isGmail) {
    if (isSingleJson) {
      if (redactGmailEncodedParts(parsedSingle)) {
        baseText = stringifyRedactedJson(parsedSingle);
      }
    } else {
      const lines = outText.split(/\r?\n/);
      let changedAny = false;
      const updated = lines.map((line) => {
        if (!line.trim()) return line;
        const parsedLine = JSON.parse(line);
        if (redactGmailEncodedParts(parsedLine)) {
          changedAny = true;
          return stringifyRedactedJson(parsedLine);
        }
        return line;
      });
      if (changedAny) baseText = updated.join("\n");
    }
  }

  const redacted = redactSensitiveInfo(baseText);
  let parsed;
  if (isSingleJson) {
    try {
      parsed = JSON.parse(redacted);
    } catch {
      parsed = undefined;
    }
  }
  return { redacted, parsed };
}

/**
 * Builds the command-line arguments array for the `gws` CLI.
 * Validates inputs against flag/argument injection.
 *
 * @overload
 * @param {"gws_command"} toolName
 * @param {GwsCommandArgs} args
 * @returns {string[]}
 */
/**
 * @overload
 * @param {"gws_schema"} toolName
 * @param {GwsSchemaArgs} args
 * @returns {string[]}
 */
/**
 * @overload
 * @param {"gws_auth_status"} toolName
 * @param {GwsAuthStatusArgs} [args]
 * @returns {string[]}
 */
/**
 * @param {string} toolName
 * @param {BuildCommandArgsInput} [args]
 * @returns {string[]}
 */
export function buildCommandArgs(toolName, args = {}) {
  if (!args || typeof args !== "object") {
    throw new McpError(
      ErrorCode.InvalidParams,
      "Tool arguments must be a non-null object.",
    );
  }

  if (toolName === "gws_command") {
    const {
      service,
      resource,
      subResource,
      method,
      params,
      body,
      pageAll,
      pageLimit,
      pageDelayMs,
      apiVersion,
      dryRun,
      sanitize,
      upload,
      download,
    } = /** @type {Partial<GwsCommandArgs>} */ (args); // Validated field-by-field below.

    if (
      !service ||
      typeof service !== "string" ||
      !IDENTIFIER_REGEX.test(service)
    ) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid or missing 'service' parameter: ${JSON.stringify(service)}`,
      );
    }
    if (
      !method ||
      typeof method !== "string" ||
      !IDENTIFIER_REGEX.test(method)
    ) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid or missing 'method' parameter: ${JSON.stringify(method)}`,
      );
    }
    const isHelper = method.startsWith("+") && !resource;
    const helperKey = isHelper ? `${service} ${method}` : null;
    if (!isHelper) {
      if (
        !resource ||
        typeof resource !== "string" ||
        !IDENTIFIER_REGEX.test(resource)
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid or missing 'resource' parameter: ${JSON.stringify(resource)}`,
        );
      }
      if (subResource !== undefined && subResource !== null) {
        if (
          typeof subResource !== "string" ||
          !IDENTIFIER_REGEX.test(subResource)
        ) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Invalid 'subResource' parameter: ${JSON.stringify(subResource)}`,
          );
        }
      }
    }

    // resource is validated as a non-empty string when !isHelper above.
    const cmdArgs = isHelper ? [service, method] : [service, /** @type {string} */ (resource)];
    if (!isHelper) {
      if (subResource) {
        cmdArgs.push(subResource);
      }
      cmdArgs.push(method);
    }
    cmdArgs.push("--format", "json");

    /**
     * @param {string} name
     * @param {unknown} value
     * @returns {JsonObject}
     */
    const parseJsonObject = (name, value) => {
      const parsed = typeof value === "string" ? (() => {
        try {
          return JSON.parse(value);
        } catch {
          throw new McpError(ErrorCode.InvalidParams, `'${name}' must contain valid JSON.`);
        }
      })() : value;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `'${name}' must be an object or JSON string containing an object.`,
        );
      }
      return /** @type {JsonObject} */ (parsed); // Narrowed non-null, non-array object above.
    };
    /**
     * @param {string} name
     * @param {unknown} value
     * @param {string} flag
     */
    const addJsonObject = (name, value, flag) => {
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      parseJsonObject(name, value);
      cmdArgs.push(flag, serialized);
    };

    if (params !== undefined && params !== null) {
      if (isHelper) {
        const helperParams = parseJsonObject("params", params);
        for (const [key, value] of Object.entries(helperParams)) {
          if (!FLAG_NAME_REGEX.test(key)) {
            throw new McpError(
              ErrorCode.InvalidParams,
              `Invalid helper parameter name: ${JSON.stringify(key)}`,
            );
          }
          if (value === undefined || value === null || value === false) continue;
          if (value === true) {
            cmdArgs.push(`--${key}`);
          } else if (Array.isArray(value)) {
            for (const item of value) cmdArgs.push(`--${key}=${item}`);
          } else {
            cmdArgs.push(`--${key}=${value}`);
          }
        }
      } else {
        addJsonObject("params", params, "--params");
      }
    }
    if (body !== undefined && body !== null) addJsonObject("body", body, "--json");

    if (pageAll === true) {
      cmdArgs.push("--page-all");
    }
    if (pageLimit !== undefined && pageLimit !== null) {
      const limit = Number(pageLimit);
      if (!Number.isFinite(limit) || limit < 1) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "'pageLimit' must be a positive number.",
        );
      }
      cmdArgs.push("--page-limit", String(Math.floor(limit)));
    }
    if (pageDelayMs !== undefined && pageDelayMs !== null) {
      const delay = Number(pageDelayMs);
      if (!Number.isFinite(delay) || delay < 0) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "'pageDelayMs' must be a non-negative number.",
        );
      }
      cmdArgs.push("--page-delay", String(Math.floor(delay)));
    }
    if (apiVersion) {
      if (
        typeof apiVersion !== "string" ||
        !IDENTIFIER_REGEX.test(apiVersion)
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "Invalid 'apiVersion' format.",
        );
      }
      cmdArgs.push("--api-version", apiVersion);
    }
    if (dryRun === true) {
      if (helperKey !== null && !DRY_RUN_HELPERS.has(helperKey)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `'dryRun' is not supported for helper '${helperKey}' in gws 0.22.5 (it may execute live requests). Use the underlying API method instead.`,
        );
      }
      cmdArgs.push("--dry-run");
    }
    if (sanitize !== undefined && sanitize !== null && sanitize !== false) {
      if (helperKey !== null && !SANITIZE_HELPERS.has(helperKey)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `'sanitize' is ignored by helper '${helperKey}' in gws 0.22.5. Only API resource methods and 'gmail +watch' scan responses with Model Armor.`,
        );
      }
      const template = sanitize === true
        ? process.env.GWS_SANITIZE_TEMPLATE || process.env.GOOGLE_WORKSPACE_CLI_SANITIZE_TEMPLATE
        : sanitize;
      if (
        typeof template !== "string" ||
        template.trim().length === 0 ||
        template.startsWith("-") ||
        /[\x00-\x1f\x7f]/.test(template)
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "Invalid 'sanitize' template. Pass 'projects/PROJECT/locations/LOCATION/templates/TEMPLATE' or set GWS_SANITIZE_TEMPLATE.",
        );
      }
      cmdArgs.push("--sanitize", template);
    }
    if (upload !== undefined && upload !== null) {
      validateFilePath("upload", upload);
      cmdArgs.push("--upload", upload);
    }
    if (download !== undefined && download !== null) {
      validateFilePath("download", download);
      cmdArgs.push("--output", download);
    }

    return cmdArgs;
  }

  if (toolName === "gws_schema") {
    const { endpoint, resolveRefs } = /** @type {Partial<GwsSchemaArgs>} */ (args); // Validated below.
    if (
      !endpoint ||
      typeof endpoint !== "string" ||
      !ENDPOINT_REGEX.test(endpoint)
    ) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid or missing 'endpoint' parameter: ${JSON.stringify(endpoint)}`,
      );
    }
    const cmdArgs = ["schema", endpoint];
    if (resolveRefs === true) {
      cmdArgs.push("--resolve-refs");
    }
    return cmdArgs;
  }

  if (toolName === "gws_auth_status") {
    return ["auth", "status"];
  }

  throw new McpError(ErrorCode.MethodNotFound, `Tool not found: ${toolName}`);
}

/**
 * Bounded in-memory cache of redacted raw results for `gws_result`.
 *
 * @returns {ResultStore}
 */
function createResultStore() {
  /** @type {Map<string, { text: string, bytes: number, createdAt: number }>} */
  const entries = new Map();
  let totalBytes = 0;
  let seq = 0;

  const prune = () => {
    const now = Date.now();
    for (const [id, entry] of entries) {
      if (now - entry.createdAt > RESULT_CACHE_TTL_MS) {
        totalBytes -= entry.bytes;
        entries.delete(id);
      }
    }
    while (entries.size > RESULT_CACHE_MAX_ENTRIES || totalBytes > RESULT_CACHE_MAX_BYTES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      const entry = entries.get(oldest);
      if (entry) totalBytes -= entry.bytes;
      entries.delete(oldest);
    }
  };

  return {
    put(text) {
      const bytes = Buffer.byteLength(text, "utf8");
      if (bytes > RESULT_CACHE_MAX_BYTES) return null;
      seq += 1;
      const id = `${RESULT_ID_PREFIX}${seq}`;
      entries.set(id, { text, bytes, createdAt: Date.now() });
      totalBytes += bytes;
      prune();
      return id;
    },
    get(id) {
      prune();
      return entries.get(id)?.text ?? null;
    },
  };
}

/**
 * @param {string} data
 * @param {unknown} [headers]
 * @returns {string}
 */
function decodeBase64Part(data, headers) {
  if (typeof data !== "string" || !data) return "";
  const enc = /[+/]/.test(data) ? "base64" : "base64url";
  return decodeMailPart(Buffer.from(data, enc), headers).text;
}

/**
 * @param {string} html
 * @param {number} start
 * @param {number} [limit]
 * @returns {number}
 */
function findHtmlTagEnd(html, start, limit = html.length) {
  let quote = null;
  for (let i = start + 1; i < limit; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

/**
 * @param {string} tagContent
 * @returns {{ href: string, selfClosing: boolean }}
 */
function parseHtmlTagAttrs(tagContent) {
  let href = "";
  let selfClosing = false;
  let i = 0;
  while (i < tagContent.length) {
    while (i < tagContent.length && /\s/.test(tagContent[i])) i += 1;
    if (i >= tagContent.length) break;
    if (tagContent[i] === "/") {
      i += 1;
      while (i < tagContent.length && /\s/.test(tagContent[i])) i += 1;
      if (i >= tagContent.length) selfClosing = true;
      continue;
    }
    const nameStart = i;
    while (i < tagContent.length && /[^\s=/>]/.test(tagContent[i])) i += 1;
    const attrName = tagContent.slice(nameStart, i).toLowerCase();
    while (i < tagContent.length && /\s/.test(tagContent[i])) i += 1;
    if (tagContent[i] !== "=") {
      if (i === nameStart) i += 1;
      continue;
    }
    i += 1;
    while (i < tagContent.length && /\s/.test(tagContent[i])) i += 1;
    let value = "";
    const ch = tagContent[i];
    if (ch === '"' || ch === "'") {
      const end = tagContent.indexOf(ch, i + 1);
      if (end === -1) break;
      value = tagContent.slice(i + 1, end);
      i = end + 1;
    } else {
      const valStart = i;
      while (i < tagContent.length && /[^\s>]/.test(tagContent[i])) i += 1;
      value = tagContent.slice(valStart, i);
    }
    if (attrName === "href" && !href) href = value.trim();
  }
  return { href, selfClosing };
}

/**
 * @param {string} html
 * @returns {string}
 */
function stripHtml(html) {
  /** @type {string[]} */
  const chunks = [];
  let totalLen = 0;
  let i = 0;
  /** @type {string | null} */
  let skipTag = null;
  /** @type {HtmlLinkFrame[]} */
  const linkStack = [];
  /** @param {string} s */
  const append = (s) => {
    if (!s) return;
    const chunkIdx = chunks.length;
    const start = totalLen;
    chunks.push(s);
    totalLen += s.length;
    if (!linkStack.length) return;
    const first = s.search(/\S/);
    if (first === -1) return;
    const parent = linkStack[linkStack.length - 1];
    if (parent.firstNonWs === -1) {
      parent.firstNonWs = start + first;
      parent.firstChunkIdx = chunkIdx;
      parent.firstChunkOffset = first;
    }
    let last = s.length - 1;
    while (last > first && /\s/.test(s[last])) last -= 1;
    parent.lastNonWs = start + last;
  };
  while (i < html.length) {
    if (html[i] !== "<") {
      const nextTag = html.indexOf("<", i);
      const endText = nextTag === -1 ? html.length : nextTag;
      if (!skipTag) append(html.slice(i, endText));
      i = endText;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const commentEnd = html.indexOf("-->", i + 4);
      i = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }
    const end = findHtmlTagEnd(html, i);
    if (end === -1) break;
    const inner = html.slice(i + 1, end).trim();
    const isClosing = inner.startsWith("/");
    const rawName = inner.replace(/^\/+/, "");
    const nameMatch = /^([^\s/>]+)/.exec(rawName);
    const name = nameMatch ? nameMatch[1].toLowerCase() : "";
    const { href, selfClosing } = isClosing
      ? { href: "", selfClosing: false }
      : parseHtmlTagAttrs(rawName.slice(name.length));
    if (skipTag) {
      if (isClosing && name === skipTag) skipTag = null;
    } else if (!isClosing && (name === "script" || name === "style")) {
      if (!selfClosing) skipTag = name;
    } else if (!isClosing && name === "a" && !selfClosing) {
      linkStack.push({ href, firstNonWs: -1, lastNonWs: -1, firstChunkIdx: 0, firstChunkOffset: 0 });
    } else if (isClosing && name === "a" && linkStack.length) {
      const link = /** @type {HtmlLinkFrame} */ (linkStack.pop()); // Non-empty: guarded by linkStack.length above.
      const spanLen = link.lastNonWs - link.firstNonWs + 1;
      let sameAsHref = false;
      if (link.href && link.firstNonWs !== -1 && spanLen === link.href.length) {
        sameAsHref = true;
        let pos = 0;
        let ci = link.firstChunkIdx;
        let co = link.firstChunkOffset;
        while (pos < spanLen) {
          const chunk = chunks[ci];
          const take = Math.min(chunk.length - co, spanLen - pos);
          if (!link.href.startsWith(chunk.slice(co, co + take), pos)) {
            sameAsHref = false;
            break;
          }
          pos += take;
          ci += 1;
          co = 0;
        }
      }
      if (linkStack.length && link.firstNonWs !== -1) {
        const parent = linkStack[linkStack.length - 1];
        if (parent.firstNonWs === -1) {
          parent.firstNonWs = link.firstNonWs;
          parent.firstChunkIdx = link.firstChunkIdx;
          parent.firstChunkOffset = link.firstChunkOffset;
        }
        parent.lastNonWs = link.lastNonWs;
      }
      if (link.href && !sameAsHref) {
        append(` (${link.href})`);
      }
    } else if (name === "br" || (isClosing && name === "p")) {
      append(name === "br" ? "\n" : "\n\n");
    }
    i = end + 1;
  }
  return chunks.join("").replace(/\n{3,}/g, "\n\n").trim();
}

const KEEP_MAIL_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "date"]);
const KEEP_MAIL_KEYS = new Set(["id", "threadId", "labelIds", "payload", "snippet", "withheld", "notice", "_sanitization"]);

/**
 * @param {unknown[]} objects
 * @param {Set<string>} kept
 * @returns {string[]}
 */
function collectDroppedKeys(objects, kept) {
  /** @type {Set<string>} */
  const dropped = new Set();
  for (const obj of objects) {
    if (!obj || typeof obj !== "object") continue;
    for (const k of Object.keys(obj)) {
      if (!kept.has(k)) dropped.add(k);
    }
  }
  return [...dropped];
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatByteSize(bytes) {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

/**
 * @param {string} data
 * @returns {number}
 */
function estimateBase64Bytes(data) {
  return Math.floor((data.replace(/=+$/, "").length * 3) / 4);
}

/**
 * @param {{ kind: "html", data: string, headers?: unknown, bytes: number, text?: string }} item
 * @returns {string}
 */
function renderHtmlBody(item) {
  if (item.text === undefined) {
    item.text = stripHtml(decodeBase64Part(item.data, item.headers));
  }
  return item.text;
}

/**
 * @param {MailBranch | MailLeaf} branch
 * @returns {MailLeaf[]}
 */
function collectLeafBodies(branch) {
  /** @type {MailLeaf[]} */
  const leaves = [];
  /** @type {Array<MailBranch | MailLeaf>} */
  const stack = [branch];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.kind === "plain" || node.kind === "html") leaves.push(node);
    else if (node.kind === "alt") {
      for (let i = node.branches.length - 1; i >= 0; i -= 1) stack.push(node.branches[i]);
    } else if (Array.isArray(node.bodies)) {
      for (let i = node.bodies.length - 1; i >= 0; i -= 1) stack.push(node.bodies[i]);
    }
  }
  return leaves;
}

/**
 * @param {MailBranch} chosen
 * @param {MailBranch[]} branches
 * @param {MailExtraction} out
 */
function recordDiscarded(chosen, branches, out) {
  for (const b of branches) {
    if (b === chosen) continue;
    const leaves = collectLeafBodies(b);
    if (!b.isMixed && leaves.length === 1 && leaves[0].kind === "html" && chosen.hasPlain) {
      out.hasHtmlDuplicate = true;
    } else {
      for (const item of leaves) {
        const mime = item.kind === "plain" ? "text/plain" : "text/html";
        out.omittedAltBodies.push(`alternative body ${mime}, ${formatByteSize(item.bytes)}`);
      }
    }
  }
}

/**
 * @param {MailBranch | MailLeaf | undefined} node
 * @returns {boolean}
 */
function hasNonEmptyBranch(node) {
  if (!node) return false;
  if (node.kind === "plain") return Boolean(node.text);
  if (node.kind === "html") return Boolean(renderHtmlBody(node));
  if (node.kind === "alt") return node.branches.some(hasNonEmptyBranch);
  return node.bodies.some(hasNonEmptyBranch);
}

/**
 * @param {MailBranch | MailLeaf | undefined} node
 * @param {MailExtraction} out
 * @param {string[]} [result]
 * @returns {string[]}
 */
function resolveBodies(node, out, result = []) {
  if (!node) return result;
  if (node.kind === "plain") {
    if (node.text) result.push(node.text);
  } else if (node.kind === "html") {
    const text = renderHtmlBody(node);
    if (text) result.push(text);
  } else if (node.kind === "alt") {
    const chosen = node.branches.find((b) => b.hasPlain) || node.branches.find(hasNonEmptyBranch);
    if (chosen) {
      recordDiscarded(chosen, node.branches, out);
      resolveBodies(chosen, out, result);
    }
  } else if (Array.isArray(node.bodies)) {
    for (const child of node.bodies) resolveBodies(child, out, result);
  }
  return result;
}

/**
 * @param {unknown} rootPart
 * @returns {MailExtraction}
 */
function extractMailParts(rootPart) {
  /** @type {MailExtraction} */
  const out = {
    bodies: [],
    attachments: [],
    withheld: [],
    skippedMimeTypes: new Set(),
    omittedAltBodies: [],
    hasHtmlDuplicate: false,
    hasRawBase64: false,
  };
  if (!rootPart || typeof rootPart !== "object") return out;
  /** @type {MailHolder} */
  const rootHolder = { branches: [] };
  /** @type {MailFrame[]} */
  const stack = [{ kind: "visit", part: rootPart, target: rootHolder }];
  while (stack.length) {
    const frame = stack.pop();
    if (!frame) continue;
    if (frame.kind === "finish") {
      const { isAlt, isMixed, branches, parent } = frame;
      if (isAlt) {
        const chosenPlain = branches.find((b) => b.hasPlain);
        if (chosenPlain) {
          recordDiscarded(chosenPlain, branches, out);
          parent.branches.push(chosenPlain);
        } else if (branches.length) {
          parent.branches.push({
            kind: "alt",
            branches,
            hasPlain: false,
            hasHtml: branches.some((b) => b.hasHtml),
            isMixed: false,
          });
        }
      } else {
        /** @type {{ bodies: Array<MailLeaf | MailBranch>, hasPlain: boolean, hasHtml: boolean, isMixed: boolean }} */
        const combined = { bodies: [], hasPlain: false, hasHtml: false, isMixed };
        for (const b of branches) {
          if (b.kind === "alt") combined.bodies.push(b);
          else for (const item of b.bodies) combined.bodies.push(item);
          if (b.hasPlain) combined.hasPlain = true;
          if (b.hasHtml) combined.hasHtml = true;
          if (b.isMixed) combined.isMixed = true;
        }
        parent.branches.push(combined);
      }
      continue;
    }
    const { part, target } = frame;
    if (!part || typeof part !== "object") continue;
    const rec = /** @type {Record<string, unknown>} */ (part); // Narrowed non-null object above.
    const partBody = rec.body && typeof rec.body === "object"
      ? /** @type {Record<string, unknown>} */ (rec.body)
      : null;
    if (rec.filename) {
      out.attachments.push({
        filename: String(rec.filename),
        mimeType: rec.mimeType,
        ...(partBody?.size ? { size: partBody.size } : {}),
        ...(partBody?.attachmentId ? { attachmentId: partBody.attachmentId } : {}),
        ...(partBody?.withheld === true ? { withheld: true, reason: partBody.reason || WITHHELD_REASON_CRED } : {}),
      });
      continue;
    }
    if (Array.isArray(rec.parts)) {
      const mime = String(rec.mimeType || "").toLowerCase();
      /** @type {MailHolder} */
      const childHolder = { branches: [] };
      stack.push({
        kind: "finish",
        isAlt: mime === "multipart/alternative",
        isMixed: mime === "multipart/mixed",
        branches: childHolder.branches,
        parent: target,
      });
      for (let i = rec.parts.length - 1; i >= 0; i -= 1) {
        stack.push({ kind: "visit", part: rec.parts[i], target: childHolder });
      }
      continue;
    }
    const mime = String(rec.mimeType || "").toLowerCase();
    const data = typeof partBody?.data === "string" ? partBody.data : "";
    const size = typeof partBody?.size === "number" ? partBody.size : 0;
    if (partBody?.withheld === true) {
      out.withheld.push(`[part withheld: ${partBody.reason || WITHHELD_REASON_CRED}]`);
    } else if (mime === "text/plain" && data) {
      out.hasRawBase64 = true;
      const text = decodeBase64Part(data, rec.headers).trim();
      if (text) {
        target.branches.push({
          bodies: [{ kind: "plain", text, bytes: Buffer.byteLength(text, "utf8") }],
          hasPlain: true,
          hasHtml: false,
          isMixed: false,
        });
      }
    } else if (mime === "text/html" && data) {
      out.hasRawBase64 = true;
      target.branches.push({
        bodies: [{ kind: "html", data, headers: rec.headers, bytes: size || estimateBase64Bytes(data) }],
        hasPlain: false,
        hasHtml: true,
        isMixed: false,
      });
    } else if (mime && !mime.startsWith("multipart/") && (data || size > 0)) {
      out.skippedMimeTypes.add(mime);
    }
  }
  out.bodies = resolveBodies(rootHolder.branches[0], out);
  return out;
}

/**
 * @param {Record<string, any>} msg - Gmail API message shape; fields validated dynamically.
 * @param {MailExtraction} [parts]
 * @returns {Record<string, unknown>}
 */
function compactGmailMessage(msg, parts = extractMailParts(msg.payload)) {
  /** @type {Record<string, unknown>} */
  const out = { id: msg.id };
  if (msg.threadId) out.threadId = msg.threadId;
  if (Array.isArray(msg.labelIds) && msg.labelIds.length) out.labels = msg.labelIds;
  /** @type {Record<string, string>} */
  const headers = {};
  for (const h of msg.payload?.headers || []) {
    const key = String(h.name || "").toLowerCase();
    if (KEEP_MAIL_HEADERS.has(key) && h.value) headers[key] = redactSensitiveInfo(h.value);
  }
  if (Object.keys(headers).length) Object.assign(out, headers);
  const rawBody = parts.bodies.join("\n\n");
  const body = rawBody ? redactSensitiveInfo(rawBody) : "";
  if (body) out.body = body;
  else if (msg.snippet) out.snippet = redactSensitiveInfo(msg.snippet);
  if (parts.attachments.length) out.attachments = parts.attachments;
  if (parts.withheld.length) out.withheldParts = parts.withheld;
  if (msg.withheld) out.withheld = true;
  if (msg.notice) out.notice = msg.notice;
  if (msg._sanitization !== undefined) out._sanitization = msg._sanitization;
  return out;
}

/**
 * @param {Array<Record<string, any>>} messages - Gmail API message list.
 * @param {MailExtraction[]} partsList
 * @returns {string[]}
 */
function collectGmailOmitted(messages, partsList) {
  const omitted = new Set(collectDroppedKeys(messages, KEEP_MAIL_KEYS));
  let hasExtraHeaders = false;
  let hasHtmlDuplicate = false;
  let hasRawBase64 = false;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    for (const h of msg.payload?.headers || []) {
      const key = String(h.name || "").toLowerCase();
      if (key && !KEEP_MAIL_HEADERS.has(key)) hasExtraHeaders = true;
    }
    const parts = partsList[i];
    if (parts.hasHtmlDuplicate) hasHtmlDuplicate = true;
    if (parts.hasRawBase64) hasRawBase64 = true;
    for (const mime of parts.skippedMimeTypes) omitted.add(`${mime} part`);
    for (const alt of parts.omittedAltBodies) omitted.add(alt);
  }
  if (hasExtraHeaders) omitted.add("extra MIME headers");
  if (hasHtmlDuplicate) omitted.add("HTML duplicate");
  if (hasRawBase64) omitted.add("raw base64");
  return [...omitted];
}

/**
 * @param {Record<string, any>} paragraph - Google Docs paragraph JSON shape.
 * @param {Record<string, any>} [inlineObjects] - Google Docs inlineObjects map.
 * @returns {string}
 */
function extractParagraphText(paragraph, inlineObjects) {
  let text = "";
  for (const pe of paragraph.elements || []) {
    if (pe.textRun?.content) {
      const content = pe.textRun.content;
      const url = pe.textRun?.textStyle?.link?.url;
      if (url) {
        const clean = content.replace(/\n$/, "");
        text += clean ? `[${clean}](${url})${content.endsWith("\n") ? "\n" : ""}` : url;
      } else {
        text += content;
      }
    } else if (pe.person?.personProperties) {
      const { name, email } = pe.person.personProperties;
      if (name && email) text += `${name} <${email}>`;
      else if (name || email) text += name || email;
    } else if (pe.richLink?.richLinkProperties) {
      const { title, uri } = pe.richLink.richLinkProperties;
      if (title && uri) text += `[${title}](${uri})`;
      else if (uri || title) text += uri || title;
    } else if (pe.inlineObjectElement?.inlineObjectId) {
      const id = pe.inlineObjectElement.inlineObjectId;
      const title = inlineObjects?.[id]?.inlineObjectProperties?.embeddedObject?.title;
      text += title ? `[image: ${title}]` : `[image:${id}]`;
    } else if (pe.footnoteReference?.footnoteNumber !== undefined) {
      text += `[^${pe.footnoteReference.footnoteNumber}]`;
    } else if (pe.dateElement) {
      const { displayText, timestamp } = pe.dateElement.dateElementProperties || {};
      text += displayText || timestamp || "[date]";
    }
  }
  const trimmed = text.replace(/\n$/, "");
  if (!trimmed) return "";
  const style = paragraph.paragraphStyle?.namedStyleType || "";
  const m = /^HEADING_(\d)$/.exec(style);
  return m ? `${"#".repeat(Number(m[1]))} ${trimmed}` : trimmed;
}

/**
 * @param {Array<Record<string, any>> | undefined} rootElements - Google Docs structural elements.
 * @param {string[]} lines
 * @param {Record<string, any>} [inlineObjects] - Google Docs inlineObjects map.
 */
function extractDocContent(rootElements, lines, inlineObjects) {
  const stack = [...(rootElements || [])].reverse();
  while (stack.length) {
    const el = stack.pop();
    if (!el || typeof el !== "object") continue;
    if (el.paragraph) {
      const line = extractParagraphText(el.paragraph, inlineObjects);
      if (line) lines.push(line);
    } else if (el.table) {
      for (const row of el.table.tableRows || []) {
        const cells = (row.tableCells || []).map((/** @type {Record<string, any>} */ cell) => {
          /** @type {string[]} */
          const cellLines = [];
          const cellStack = [...(cell.content || [])].reverse();
          while (cellStack.length) {
            const inner = cellStack.pop();
            if (inner?.paragraph) {
              const line = extractParagraphText(inner.paragraph, inlineObjects);
              if (line) cellLines.push(line);
            } else if (inner?.table) {
              const rows = inner.table.tableRows || [];
              for (let ri = rows.length - 1; ri >= 0; ri -= 1) {
                const rowCells = rows[ri].tableCells || [];
                for (let ci = rowCells.length - 1; ci >= 0; ci -= 1) {
                  const content = rowCells[ci].content || [];
                  for (let i = content.length - 1; i >= 0; i -= 1) cellStack.push(content[i]);
                }
              }
            }
          }
          return cellLines.join(" / ");
        });
        lines.push(`| ${cells.join(" | ")} |`);
      }
    }
  }
}

const NOISE_KEYS = new Set(["kind", "etag", "selfLink"]);
const MAX_COMPACT_DEPTH = 1000;

/**
 * @param {unknown} root
 * @returns {{ value: unknown, omitted: string[], depthExceeded: boolean }}
 */
function stripNoise(root) {
  if (!root || typeof root !== "object") return { value: root, omitted: [], depthExceeded: false };
  /** @type {Set<string>} */
  const removedMeta = new Set();
  let removedNulls = false;
  let removedEmptyArrays = false;

  /**
   * @param {unknown[]} node
   * @returns {unknown[]}
   */
  const cloneArray = (node) => new Array(node.length);
  /** @param {object} node */
  const cloneContainer = (node) => (Array.isArray(node) ? cloneArray(node) : /** @type {Record<string, unknown>} */ ({}));
  const outRoot = cloneContainer(root);
  /** @type {Array<{ src: object, dst: unknown[] | Record<string, unknown>, depth: number }>} */
  const stack = [{ src: root, dst: outRoot, depth: 0 }];
  const seen = new WeakMap([[root, outRoot]]);

  while (stack.length) {
    const frame = stack.pop();
    if (!frame) continue;
    const { src, dst, depth } = frame;
    if (Array.isArray(src)) {
      const dstArr = /** @type {unknown[]} */ (dst); // Matches cloneContainer(src) array branch.
      for (let i = 0; i < src.length; i += 1) {
        const v = src[i];
        if (v && typeof v === "object") {
          if (seen.has(v)) {
            dstArr[i] = seen.get(v);
            continue;
          }
          if (depth + 1 > MAX_COMPACT_DEPTH) {
            return { value: null, omitted: [], depthExceeded: true };
          }
          const copy = cloneContainer(v);
          seen.set(v, copy);
          dstArr[i] = copy;
          stack.push({ src: v, dst: copy, depth: depth + 1 });
        } else {
          dstArr[i] = v;
        }
      }
      continue;
    }
    const dstObj = /** @type {Record<string, unknown>} */ (dst); // Matches cloneContainer(src) object branch.
    for (const [k, v] of Object.entries(src)) {
      if (NOISE_KEYS.has(k)) {
        removedMeta.add(k);
        continue;
      }
      if (v === null || v === undefined) {
        removedNulls = true;
        continue;
      }
      if (Array.isArray(v) && v.length === 0) {
        removedEmptyArrays = true;
        continue;
      }
      if (typeof v === "object") {
        if (seen.has(v)) {
          dstObj[k] = seen.get(v);
          continue;
        }
        if (depth + 1 > MAX_COMPACT_DEPTH) {
          return { value: null, omitted: [], depthExceeded: true };
        }
        const copy = cloneContainer(v);
        seen.set(v, copy);
        dstObj[k] = copy;
        stack.push({ src: v, dst: copy, depth: depth + 1 });
      } else {
        dstObj[k] = v;
      }
    }
  }

  const omitted = [...removedMeta];
  if (removedNulls) omitted.push("null/undefined fields");
  if (removedEmptyArrays) omitted.push("empty arrays");
  return { value: outRoot, omitted, depthExceeded: false };
}

/**
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
function firstSentence(text, max = 100) {
  if (typeof text !== "string" || !text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  const dot = clean.search(/[.!?]\s/);
  const s = dot > 0 ? clean.slice(0, dot + 1) : clean;
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/**
 * @param {unknown} desc
 * @returns {string[] | null}
 */
function extractSupportedValues(desc) {
  if (typeof desc !== "string" || !/supported values include/i.test(desc)) return null;
  const values = [...desc.matchAll(/\*\s*`([^`]+)`/g)].map((m) => m[1]);
  return values.length ? values : null;
}

/**
 * @param {Record<string, any>} [props] - Discovery document schema properties map.
 * @returns {Record<string, string>}
 */
function summarizeSchemaProps(props = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, def] of Object.entries(props)) {
    if (def?.deprecated) continue;
    const type = def?.$ref ? `$ref:${def.$ref}` : def?.type || "any";
    const info = [type];
    const allowed = Array.isArray(def?.enum) && def.enum.length <= 10
      ? def.enum
      : extractSupportedValues(def?.description);
    if (allowed) info.push(`[${allowed.join("|")}]`);
    const desc = firstSentence(def?.description, 55);
    if (desc && !allowed) info.push(desc);
    out[name] = info.join(" ");
  }
  return out;
}

/**
 * @param {Record<string, any>} data - Discovery document schema object.
 * @returns {CompactedResult | null}
 */
function compactSchemaData(data) {
  if (!data || typeof data !== "object") return null;
  // Method schema (has parameters / httpMethod)
  if (data.httpMethod || data.parameters) {
    /** @type {Record<string, unknown>} */
    const out = {};
    if (data.httpMethod) out.method = data.httpMethod;
    if (data.path) out.path = data.path;
    const desc = firstSentence(data.description, 120);
    if (desc) out.desc = desc;
    /** @type {Record<string, string>} */
    const req = {};
    /** @type {Record<string, string>} */
    const opt = {};
    for (const [name, def] of Object.entries(data.parameters || {})) {
      if (def?.deprecated) continue;
      const entry = def.type + (def.location ? ` (${def.location})` : "");
      if (def.required) req[name] = entry;
      else opt[name] = Array.isArray(def.enum) ? `${entry} [${def.enum.join("|")}]` : entry;
    }
    if (Object.keys(req).length) out.requiredParams = req;
    if (Object.keys(opt).length) out.optionalParams = opt;
    const reqSchema = data.requestBody?.schema || data.requestBody;
    if (reqSchema?.properties) {
      out.requestBody = summarizeSchemaProps(reqSchema.properties);
    } else if (reqSchema?.$ref) {
      out.requestBody = `$ref:${reqSchema.$ref}`;
    }
    return { value: out, omitted: "full parameter/property descriptions, deprecated fields, response schema" };
  }
  // Message/type schema (has properties)
  if (data.properties) {
    const out = {};
    const desc = firstSentence(data.description, 120);
    if (desc) out.desc = desc;
    out.properties = summarizeSchemaProps(data.properties);
    return { value: out, omitted: "long field descriptions" };
  }
  return null;
}

/**
 * @param {unknown[]} values
 * @returns {string}
 */
function tsvRow(values) {
  return values.map((v) => String(v ?? "").replace(/[\t\r\n]+/g, " ")).join("\t");
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitTopLevel(text) {
  const parts = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if ((ch === "," && depth === 0) || i === text.length) {
      const trimmed = cur.trim();
      if (trimmed) parts.push(trimmed);
      cur = "";
    } else {
      cur += ch;
    }
  }
  return parts;
}

/**
 * @param {unknown} params
 * @returns {string[]}
 */
function parseRequestedDriveFields(params) {
  let obj = params;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return [];
    }
  }
  const fields = obj && typeof obj === "object" && "fields" in obj ? obj.fields : undefined;
  if (typeof fields !== "string" || !fields) return [];
  const out = [];
  for (const token of splitTopLevel(fields)) {
    if (token.startsWith("files(") && token.endsWith(")")) {
      for (const item of splitTopLevel(token.slice(6, -1))) {
        const name = item.split(/[(/]/)[0].trim();
        if (name && name !== "*") out.push(name);
      }
    } else if (token.startsWith("files/")) {
      const name = token.slice(6).split(/[(/]/)[0].trim();
      if (name && name !== "*") out.push(name);
    }
  }
  return out;
}

/**
 * @param {string} col
 * @param {Record<string, unknown>} file
 * @returns {string}
 */
function formatDriveCell(col, file) {
  const val = file?.[col];
  if (col === "owners") {
    return Array.isArray(val) ? val.map((o) => `${o.displayName || ""} <${o.emailAddress || ""}>`.trim()).join(",") : "";
  }
  if (val === undefined || val === null) return "";
  return typeof val === "object" ? JSON.stringify(val) : String(val);
}

/**
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @param {Record<string, any>} data - Parsed JSON response from gws CLI.
 * @returns {CompactedResult | null}
 */
function compactPayload(toolName, args, data) {
  if (!data || typeof data !== "object") return null;
  if (toolName === "gws_schema") return compactSchemaData(data);
  if (toolName !== "gws_command") return null;

  const { service, resource, subResource, method } = args;

  // Gmail +triage helper
  if (service === "gmail" && method === "+triage" && Array.isArray(data.messages)) {
    const keptCols = ["id", "date", "from", "subject"];
    const rows = data.messages.map((/** @type {Record<string, unknown>} */ m) => tsvRow(keptCols.map((k) => m?.[k])));
    const omitted = [
      ...new Set([
        ...collectDroppedKeys([data], new Set(["messages", "_sanitization"])),
        ...collectDroppedKeys(data.messages, new Set(keptCols)),
      ]),
      "JSON formatting",
    ];
    return {
      rawText: [keptCols.join("\t"), ...rows].join("\n"),
      omitted: omitted.join(", "),
    };
  }
  // Gmail single message
  if (service === "gmail" && subResource === "messages" && method === "get" && data.payload) {
    const parts = extractMailParts(data.payload);
    const omitted = collectGmailOmitted([data], [parts]);
    return {
      value: compactGmailMessage(data, parts),
      omitted: omitted.length ? omitted.join(", ") : "JSON formatting",
    };
  }
  // Gmail thread
  if (service === "gmail" && subResource === "threads" && method === "get" && Array.isArray(data.messages)) {
    const partsList = data.messages.map((/** @type {Record<string, any>} */ m) => extractMailParts(m?.payload));
    const omitted = [
      ...new Set([
        ...collectDroppedKeys([data], new Set(["id", "messages", "_sanitization"])),
        ...collectGmailOmitted(data.messages, partsList),
      ]),
    ];
    return {
      value: { id: data.id, messages: data.messages.map((/** @type {Record<string, any>} */ m, /** @type {number} */ i) => compactGmailMessage(m, partsList[i])) },
      omitted: omitted.length ? omitted.join(", ") : "JSON formatting",
    };
  }
  // Calendar events list
  if (service === "calendar" && resource === "events" && method === "list" && Array.isArray(data.items)) {
    const keptItemKeys = new Set(["id", "start", "end", "summary", "location", "hangoutLink", "attendees", "status"]);
    const header = "id\tstart\tend\tsummary\tlocation\thangoutLink\tattendees\tstatus";
    const rows = data.items.map((/** @type {Record<string, any>} */ e) => tsvRow([
      e.id,
      e.start?.dateTime || e.start?.date || "",
      e.end?.dateTime || e.end?.date || "",
      e.summary || "",
      e.location || "",
      e.hangoutLink || "",
      Array.isArray(e.attendees) ? e.attendees.map((/** @type {Record<string, any>} */ a) => a.email).filter(Boolean).join(",") : "",
      e.status && e.status !== "confirmed" ? e.status : "",
    ]));
    const footer = data.nextPageToken ? `\nnextPageToken: ${data.nextPageToken}` : "";
    const attendeeOmitted = data.items.some((/** @type {Record<string, any>} */ e) =>
      Array.isArray(e.attendees) && e.attendees.some((/** @type {unknown} */ a) => a && typeof a === "object" && Object.keys(a).some((k) => k !== "email")),
    ) ? ["attendee fields"] : [];
    const timeOmitted = collectDroppedKeys(
      data.items.flatMap((/** @type {Record<string, any>} */ e) => [e?.start, e?.end]),
      new Set(["dateTime", "date"]),
    ).map((k) => `start/end.${k}`);
    const omitted = [
      ...new Set([
        ...collectDroppedKeys([data], new Set(["items", "nextPageToken", "_sanitization"])),
        ...collectDroppedKeys(data.items, keptItemKeys),
        ...timeOmitted,
        ...attendeeOmitted,
      ]),
      "JSON formatting",
    ];
    return {
      rawText: [header, ...rows].join("\n") + footer,
      omitted: omitted.join(", "),
    };
  }
  // Docs get
  if (service === "docs" && resource === "documents" && method === "get" && data.body?.content) {
    /** @type {string[]} */
    const lines = [];
    extractDocContent(data.body.content, lines, data.inlineObjects);
    if (data.footnotes && typeof data.footnotes === "object") {
      const footnoteIds = Object.keys(data.footnotes);
      if (footnoteIds.length) {
        lines.push("", "Footnotes:");
        for (const fnId of footnoteIds) {
          /** @type {string[]} */
          const fnLines = [];
          extractDocContent(data.footnotes[fnId]?.content, fnLines, data.inlineObjects);
          if (fnLines.length) lines.push(`- ${fnLines.join(" / ")}`);
        }
      }
    }
    const omitted = [
      ...collectDroppedKeys([data], new Set(["title", "documentId", "revisionId", "body", "footnotes", "inlineObjects", "_sanitization"])),
      "textStyle, paragraphStyle, startIndex/endIndex",
    ];
    return {
      rawText: `title: ${data.title}\ndocumentId: ${data.documentId}\nrevisionId: ${data.revisionId}\n\n${lines.join("\n")}`,
      omitted: [...new Set(omitted)].join(", "),
      redactJoined: true,
    };
  }
  // Sheets values get
  if (service === "sheets" && subResource === "values" && method === "get" && Array.isArray(data.values)) {
    const hasTsvUnsafe = data.values.some((/** @type {unknown} */ row) =>
      Array.isArray(row) && row.some((cell) => /[\t\r\n]/.test(String(cell ?? ""))),
    );
    if (hasTsvUnsafe) {
      const compactSheet = {
        ...(data.range ? { range: data.range } : {}),
        ...(data.majorDimension ? { majorDimension: data.majorDimension } : {}),
        values: data.values,
      };
      return {
        rawText: JSON.stringify(compactSheet),
        omitted: "pretty-print whitespace (kept JSON to preserve tabs/newlines in cells)",
      };
    }
    const header = data.majorDimension && data.majorDimension !== "ROWS"
      ? `${data.range || "values"} (majorDimension: ${data.majorDimension})`
      : (data.range || "values");
    const rows = data.values.map(tsvRow).join("\n");
    return {
      rawText: `${header}\n${rows}`,
      omitted: "JSON array formatting (returned as TSV)",
    };
  }
  // Drive files list
  if (service === "drive" && resource === "files" && method === "list" && Array.isArray(data.files)) {
    const baseCols = ["id", "name", "mimeType", "modifiedTime", "size", "owners", "webViewLink"];
    const requested = parseRequestedDriveFields(args.params);
    const cols = [...new Set([...baseCols, ...requested])];
    const rows = data.files.map((/** @type {Record<string, unknown>} */ x) => tsvRow(cols.map((col) => formatDriveCell(col, x))));
    const footer = data.nextPageToken ? `\nnextPageToken: ${data.nextPageToken}` : "";
    const ownerOmitted = collectDroppedKeys(
      data.files.flatMap((/** @type {Record<string, unknown>} */ x) => (Array.isArray(x.owners) ? x.owners : [])),
      new Set(["displayName", "emailAddress"]),
    ).map((k) => `owners.${k}`);
    const omitted = [
      ...new Set([
        ...collectDroppedKeys([data], new Set(["files", "nextPageToken", "_sanitization"])),
        ...collectDroppedKeys(data.files, new Set(cols)),
        ...ownerOmitted,
      ]),
      "JSON formatting",
    ];
    return {
      rawText: [cols.join("\t"), ...rows].join("\n") + footer,
      omitted: omitted.join(", "),
    };
  }
  return null;
}

/**
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @param {string} redactedRaw
 * @param {ResultStore} store
 * @param {unknown} parsedInput
 * @returns {string}
 */
function formatResultText(toolName, args, redactedRaw, store, parsedInput) {
  let parsed = parsedInput;
  if (parsed === undefined) {
    try {
      parsed = JSON.parse(redactedRaw);
    } catch {
      return redactedRaw;
    }
  }
  const parsedObj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? /** @type {Record<string, unknown>} */ (parsed) // Narrowed non-null, non-array object.
    : null;
  const hasSanitization = parsedObj !== null && Object.hasOwn(parsedObj, "_sanitization");
  const depthNotice = () =>
    `[compaction skipped: JSON nesting depth exceeded ${MAX_COMPACT_DEPTH}; returning raw output]\n${redactedRaw}`;
  let compacted;
  try {
    // compactPayload checks typeof data === "object" and accesses fields defensively.
    compacted = compactPayload(toolName, args, /** @type {Record<string, any>} */ (parsed));
  } catch (err) {
    if (err instanceof RangeError) return depthNotice();
    throw err;
  }
  if (compacted) {
    let text;
    try {
      if (compacted.rawText !== undefined) {
        const body = compacted.redactJoined
          ? redactTextTokens(compacted.rawText).replace(
              /\[REDACTED_(OAUTH_)?TOKEN\][\w\-.~+/=]+/g,
              "[REDACTED_$1TOKEN]",
            )
          : compacted.rawText;
        text = hasSanitization
          ? `${body}\n_sanitization: ${JSON.stringify(parsedObj._sanitization)}`
          : body;
      } else {
        const value = hasSanitization && compacted.value && typeof compacted.value === "object" && !Array.isArray(compacted.value)
          ? { ...compacted.value, _sanitization: parsedObj._sanitization }
          : compacted.value;
        text = JSON.stringify(value);
      }
    } catch (err) {
      if (err instanceof RangeError) return depthNotice();
      throw err;
    }
    if (text.length + 120 < redactedRaw.length) {
      const id = store.put(redactedRaw);
      const note = id
        ? `[compacted; omitted: ${compacted.omitted}. Full raw result: gws_result id="${id}"]`
        : `[compacted; omitted: ${compacted.omitted}. Re-run with raw:true for full output]`;
      return `${note}\n${text}`;
    }
  }
  const { value: strippedVal, omitted, depthExceeded } = stripNoise(parsed);
  if (depthExceeded) return depthNotice();
  let stripped;
  try {
    stripped = JSON.stringify(strippedVal);
  } catch (err) {
    if (err instanceof RangeError) return depthNotice();
    throw err;
  }
  if (omitted.length > 0) {
    const noticeOverhead = 90 + omitted.join(", ").length;
    if (stripped.length + noticeOverhead < redactedRaw.length) {
      const id = store.put(redactedRaw);
      const note = id
        ? `[compacted; omitted: ${omitted.join(", ")}. Full raw result: gws_result id="${id}"]`
        : `[compacted; omitted: ${omitted.join(", ")}. Re-run with raw:true for full output]`;
      return `${note}\n${stripped}`;
    }
    return redactedRaw;
  }
  if (stripped.length < redactedRaw.length) {
    return stripped;
  }
  return redactedRaw;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  if (err && typeof err === "object" && "message" in err && err.message) {
    return String(err.message);
  }
  return String(err);
}

/**
 * @param {string} message
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
function addActionHint(message, toolName, args) {
  const hints = [];
  if (/valueInputOption.*required/i.test(message)) {
    hints.push('Add params.valueInputOption: "USER_ENTERED" (parses formulas/dates) or "RAW".');
  } else if (toolName === "gws_command" && args?.service && args?.method && /unknown property|required path parameter|invalid value/i.test(message)) {
    const ep = [args.service, args.resource, args.subResource, args.method].filter(Boolean).join(".");
    hints.push(`Inspect valid fields with gws_schema endpoint="${ep}".`);
  }
  if (/401|403|authError|No credentials/i.test(message)) {
    hints.push("Check auth with gws_auth_status or run `gws auth login`.");
  }
  if (/404|notFound/i.test(message)) {
    hints.push("Verify the resource ID exists with a list/get call.");
  }
  return hints.length ? `${message}\nNext: ${hints.join(" ")}` : message;
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function runWithConcurrency(items, limit, worker) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  const runOne = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, runOne);
  await Promise.all(workers);
  return results;
}

/** @type {Set<SpawnedProcess>} */
const activeProcesses = new Set();

/**
 * @param {string} name
 * @param {unknown} value
 * @param {{ allowZero?: boolean }} [options]
 */
function validateRunSetting(name, value, { allowZero = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || (!allowZero && value === 0)) {
    throw new TypeError(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer.`);
  }
}

/**
 * @param {SpawnedProcess} proc
 * @param {NodeJS.Signals} signal
 */
function killProcessTree(proc, signal) {
  try {
    if (process.platform !== "win32" && proc.pid) {
      process.kill(-proc.pid, signal);
    } else if (process.platform === "win32" && proc.pid) {
      // taskkill is built into Windows and can terminate the whole process tree.
      spawnSync("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore" });
    } else {
      proc.kill(signal);
    }
  } catch {}
}

/**
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * @param {string} header
 * @param {BatchItem[]} items
 * @param {number} aggregateCap
 * @returns {string}
 */
function assembleBatchOutput(header, items, aggregateCap) {
  const sep = "\n---\n";
  const sepBytes = Buffer.byteLength(sep, "utf8");
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (headerBytes >= aggregateCap) {
    return truncateUtf8(header, aggregateCap);
  }

  /**
   * @param {number[]} indices
   * @returns {string}
   */
  const makeNotice = (indices) => {
    const sorted = [...indices].sort((a, b) => a - b);
    const label = sorted.length === 1 ? `item ${sorted[0]}` : `items ${sorted.join(",")}`;
    return `[${label} omitted: aggregate batch output exceeded ${aggregateCap} bytes]`;
  };

  /** @type {BatchItem[]} */
  const kept = [];
  /** @type {number[]} */
  const omittedIndices = [];
  let usedBytes = headerBytes;

  for (const it of items) {
    if (it.omitted) {
      omittedIndices.push(it.index);
      continue;
    }
    const pieceBytes = (kept.length > 0 ? sepBytes : 0) + Buffer.byteLength(it.text, "utf8");
    const reserve = omittedIndices.length > 0
      ? (kept.length > 0 ? sepBytes : 0) + Buffer.byteLength(makeNotice([...omittedIndices, it.index]), "utf8")
      : 0;
    if (usedBytes + pieceBytes + reserve > aggregateCap) {
      omittedIndices.push(it.index);
      continue;
    }
    kept.push(it);
    usedBytes += pieceBytes;
  }

  if (omittedIndices.length === 0) {
    return header + kept.map((it) => it.text).join(sep);
  }

  while (true) {
    const body = kept.map((it) => it.text).join(sep);
    const notice = makeNotice(omittedIndices);
    const candidate = kept.length > 0 ? `${header}${body}${sep}${notice}` : `${header}${notice}`;
    if (Buffer.byteLength(candidate, "utf8") <= aggregateCap) {
      return candidate;
    }
    if (kept.length === 0) {
      return truncateUtf8(candidate, aggregateCap);
    }
    const evicted = kept.pop();
    if (!evicted) return truncateUtf8(candidate, aggregateCap);
    omittedIndices.push(evicted.index);
  }
}

/**
 * @param {string[]} args
 * @returns {number}
 */
function serializedArgSize(args) {
  return Buffer.byteLength(JSON.stringify(args), "utf8");
}

/**
 * Spawns a CLI process with stream decoding, byte bounds, and timeout management.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {RunCommandOptions} [options]
 * @returns {Promise<{ stdout: string, stderr: string, stdoutTruncated: boolean, stderrTruncated: boolean }>}
 */
export const runCommand = async (cmd, args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBufferSize = options.maxBufferSize ?? MAX_BUFFER_SIZE;
  validateRunSetting("timeoutMs", timeoutMs, { allowZero: true });
  validateRunSetting("maxBufferSize", maxBufferSize);
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new TypeError("Command arguments must be an array of strings.");
  }
  if (serializedArgSize(args) > MAX_REQUEST_SIZE) {
    throw new Error(`Command request exceeds maximum serialized size of ${MAX_REQUEST_SIZE} bytes.`);
  }
  if (activeProcesses.size >= MAX_CONCURRENT_PROCESSES) {
    throw new Error(`Maximum concurrent subprocess limit (${MAX_CONCURRENT_PROCESSES}) reached.`);
  }

  return new Promise((resolve, reject) => {
    /** @type {SpawnedProcess} */
    let proc;
    try {
      proc = spawn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env: { ...process.env, ...options.env },
      });
      activeProcesses.add(proc);
    } catch (err) {
      return reject(err);
    }

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    /** @type {NodeJS.Timeout | null} */
    let killTimer = null;

    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killProcessTree(proc, "SIGTERM");
      killTimer = setTimeout(() => killProcessTree(proc, "SIGKILL"), 2000);
      if (killTimer.unref) killTimer.unref();
    }, timeoutMs) : null;
    if (timer?.unref) timer.unref();

    /**
     * @param {Buffer} chunk
     * @param {"stdout" | "stderr"} stream
     */
    const appendChunk = (chunk, stream) => {
      const isStdout = stream === "stdout";
      const currentBytes = isStdout ? stdoutBytes : stderrBytes;
      const remaining = Math.max(0, maxBufferSize - currentBytes);
      const accepted = chunk.subarray(0, remaining);
      if (isStdout) {
        stdoutBytes += accepted.byteLength;
        stdout += stdoutDecoder.write(accepted);
        if (accepted.byteLength < chunk.byteLength) stdoutTruncated = true;
      } else {
        stderrBytes += accepted.byteLength;
        stderr += stderrDecoder.write(accepted);
        if (accepted.byteLength < chunk.byteLength) stderrTruncated = true;
      }
    };
    proc.stdout.on("data", (/** @type {Buffer} */ chunk) => appendChunk(chunk, "stdout"));
    proc.stderr.on("data", (/** @type {Buffer} */ chunk) => appendChunk(chunk, "stderr"));

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      activeProcesses.delete(proc);
    };

    /**
     * @param {number | null} code
     * @param {NodeJS.Signals | null} signal
     */
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (stdoutTruncated) stdout += "\n... [output truncated: exceeded maximum buffer size]";
      if (stderrTruncated) stderr += "\n... [stderr truncated: exceeded maximum buffer size]";

      if (timedOut) {
        reject(new Error(`Command '${cmd}' timed out after ${timeoutMs}ms (terminated with SIGTERM/SIGKILL).`));
      } else if (code === 0) {
        resolve({ stdout, stderr, stdoutTruncated, stderrTruncated });
      } else {
        const exitDesc = signal ? `killed by signal ${signal}` : `code ${code}`;
        const detail = stderrTruncated || stdoutTruncated
          ? "Command output exceeded the maximum buffer size and was truncated."
          : (stderr.trim() || stdout.trim() || "No error output provided");
        reject(new Error(`Command failed with ${exitDesc}:\n${detail}`));
      }
    };
    proc.on("close", finish);
    // Kill the process group even when the leader exits first.
    proc.on("exit", () => killProcessTree(proc, "SIGTERM"));

    proc.on("error", (/** @type {NodeJS.ErrnoException} */ err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === "ENOENT") {
        reject(new Error(`The '${cmd}' CLI executable was not found in PATH.\n` +
          `Please ensure the Google Workspace CLI (gws) is installed and available in your PATH.\n` +
          `See: https://github.com/googleworkspace/cli`));
      } else reject(err);
    });
  });
};

export async function terminateActiveProcesses() {
  const processes = [...activeProcesses];
  await Promise.all(processes.map((proc) => /** @type {Promise<void>} */ (new Promise((resolve) => {
    /** @type {NodeJS.Timeout | null} */
    let killTimer = null;
    const done = () => {
      if (killTimer) clearTimeout(killTimer);
      proc.removeListener("close", done);
      proc.removeListener("error", done);
      proc.removeListener("exit", done);
      resolve();
    };
    proc.once("close", done);
    proc.once("error", done);
    proc.once("exit", done);
    killProcessTree(proc, "SIGTERM");
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    killTimer = setTimeout(() => killProcessTree(proc, "SIGKILL"), 2000);
    if (killTimer.unref) killTimer.unref();
  }))));
}

/**
 * Creates and configures the MCP Server instance.
 * Accepts an optional runner override for testing.
 *
 * @param {CreateServerOptions} [options]
 * @returns {Server}
 */
export function createServer(options = {}) {
  const runner = options.runner || runCommand;
  const store = createResultStore();

  const server = new Server(
    {
      name: "google-workspace-mcp",
      version,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "gws_command",
          description:
            "Run gws CLI. Omit resource for +helpers. Array params batches. Outputs compacted with gws_result id.",
          inputSchema: {
            type: "object",
            properties: {
              service: { type: "string" },
              resource: { type: "string" },
              subResource: { type: "string" },
              method: { type: "string" },
              params: {
                anyOf: [{ type: "object" }, { type: "array", items: { type: "object" } }, { type: "string" }],
              },
              body: { anyOf: [{ type: "object" }, { type: "string" }] },
              pageAll: { type: "boolean" },
              pageLimit: { type: "number" },
              pageDelayMs: { type: "number" },
              apiVersion: { type: "string" },
              dryRun: { type: "boolean" },
              sanitize: { anyOf: [{ type: "boolean" }, { type: "string" }] },
              upload: { type: "string" },
              download: { type: "string" },
              raw: { type: "boolean" },
            },
            required: ["service", "method"],
          },
        },
        {
          name: "gws_schema",
          description: "Compact endpoint schema (raw:true for full).",
          inputSchema: {
            type: "object",
            properties: {
              endpoint: { type: "string" },
              resolveRefs: { type: "boolean" },
              raw: { type: "boolean" },
            },
            required: ["endpoint"],
          },
        },
        {
          name: "gws_result",
          description: "Fetch stored raw output (offset, limit, pointer).",
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string" },
              offset: { type: "number" },
              limit: { type: "number" },
              pointer: { type: "string" },
            },
            required: ["id"],
          },
        },
        {
          name: "gws_auth_status",
          description: "Check gws auth status.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
  });

  /**
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {string[]} [prevalidatedCmdArgs]
   * @returns {Promise<{ raw: string, text: string }>}
   */
  const executeSingle = async (name, args, prevalidatedCmdArgs) => {
    // Untrusted MCP arguments are validated field-by-field inside buildCommandArgs.
    const cmdArgs = prevalidatedCmdArgs || buildCommandArgs(/** @type {"gws_command"} */ (name), /** @type {GwsCommandArgs} */ (args));
    const result = await runner("gws", cmdArgs);
    const { stdout = "", stderr = "", stdoutTruncated = false, stderrTruncated = false } = result;
    if (stdoutTruncated || stderrTruncated) {
      throw new Error("Command output exceeded the maximum buffer size and was truncated.");
    }
    const outText = stdout.trim();
    const errText = stderr.trim();
    const diag = errText ? redactSensitiveInfo(errText) : "";
    /** @param {string} text */
    const withDiag = (text) => (diag ? `[stderr]\n${diag}\n${text}` : text);

    if (!outText) {
      const okJson = JSON.stringify({ ok: true });
      return { raw: okJson, text: withDiag(okJson) };
    }

    const { redacted, parsed } = redactToolJsonOutput(outText, args.service === "gmail");

    const bodyText = args.raw === true
      ? redacted
      : formatResultText(name, args, redacted, store, parsed);
    return { raw: redacted, text: withDiag(bodyText) };
  };

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    try {
      if (name === "gws_result") {
        const { id, offset = 0, limit = 8000, pointer } = args;
        if (typeof id !== "string" || !id) {
          throw new McpError(ErrorCode.InvalidParams, "Missing or invalid 'id' parameter.");
        }
        if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
          throw new McpError(ErrorCode.InvalidParams, "'offset' must be a non-negative integer.");
        }
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > RESULT_CACHE_MAX_BYTES) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `'limit' must be an integer between 1 and ${RESULT_CACHE_MAX_BYTES}.`,
          );
        }
        const stored = store.get(id);
        if (stored === null) {
          return {
            content: [{ type: "text", text: `Result '${id}' not found or expired. Re-run the command with raw:true.` }],
            isError: true,
          };
        }
        let target = stored;
        if (pointer !== undefined && pointer !== null && pointer !== "") {
          if (typeof pointer !== "string") {
            throw new McpError(ErrorCode.InvalidParams, "'pointer' must be a string.");
          }
          let value;
          try {
            value = JSON.parse(stored);
          } catch {
            return {
              content: [{ type: "text", text: `Result '${id}' is not valid JSON; omit 'pointer' to slice raw text.` }],
              isError: true,
            };
          }
          const rawSegments = pointer.startsWith("/") ? pointer.slice(1).split("/") : pointer.split("/");
          for (const rawSeg of rawSegments) {
            if (/~(?![01])/.test(rawSeg)) {
              throw new McpError(ErrorCode.InvalidParams, `Invalid RFC 6901 escape sequence in pointer '${pointer}'.`);
            }
            const seg = rawSeg.replace(/~1/g, "/").replace(/~0/g, "~");
            if (Array.isArray(value)) {
              if (!/^(?:0|[1-9][0-9]*)$/.test(seg) || Number(seg) >= value.length) {
                return {
                  content: [{ type: "text", text: `Pointer '${pointer}' not found in result '${id}'.` }],
                  isError: true,
                };
              }
              value = value[Number(seg)];
            } else if (value !== null && typeof value === "object" && Object.hasOwn(value, seg)) {
              value = value[seg];
            } else {
              return {
                content: [{ type: "text", text: `Pointer '${pointer}' not found in result '${id}'.` }],
                isError: true,
              };
            }
          }
          target = typeof value === "string" ? value : JSON.stringify(value);
        }
        const slice = target.slice(offset, offset + limit);
        const hasMore = offset + limit < target.length;
        const header = hasMore
          ? `[${id} chars ${offset}-${offset + slice.length}/${target.length}; next offset=${offset + slice.length}]\n`
          : `[${id} chars ${offset}-${offset + slice.length}/${target.length}]\n`;
        return { content: [{ type: "text", text: header + slice }] };
      }

      if (name === "gws_command" && Array.isArray(args.params)) {
        if (args.params.length === 0) {
          throw new McpError(ErrorCode.InvalidParams, "'params' batch array must not be empty.");
        }
        // Validate every item before spawning any child process.
        const cmdArgsList = args.params.map((item, idx) => {
          try {
            // Untrusted batch item validated field-by-field inside buildCommandArgs.
            const cmdArgs = buildCommandArgs("gws_command", /** @type {GwsCommandArgs} */ ({ ...args, params: item }));
            if (serializedArgSize(cmdArgs) > MAX_REQUEST_SIZE) {
              throw new McpError(
                ErrorCode.InvalidParams,
                `Command request exceeds maximum serialized size of ${MAX_REQUEST_SIZE} bytes.`,
              );
            }
            return cmdArgs;
          } catch (err) {
            if (err instanceof McpError) {
              throw new McpError(err.code, `Batch item ${idx}: ${err.message}`);
            }
            throw err;
          }
        });

        const aggregateCap = Math.min(MAX_BUFFER_SIZE, RESULT_CACHE_MAX_BYTES);
        let compactBytes = 0;
        let rawBytes = 2; // "[]"
        let rawOverflow = false;
        let compactOverflow = false;
        let okCount = 0;
        let failCount = 0;
        /** @type {Set<BatchItem>} */
        const retained = new Set();
        /**
         * @param {BatchItem} entry
         * @param {string} text
         */
        const retainCompact = (entry, text) => {
          const bytes = Buffer.byteLength(text, "utf8") + 5;
          entry.bytes = bytes;
          if (compactBytes + bytes <= aggregateCap) {
            entry.text = text;
            entry.omitted = false;
            compactBytes += bytes;
            retained.add(entry);
            return;
          }
          compactOverflow = true;
          /** @type {BatchItem | null} */
          let largest = null;
          for (const candidate of retained) {
            if (candidate.bytes > bytes && (!largest || candidate.bytes > largest.bytes)) {
              largest = candidate;
            }
          }
          if (largest) {
            retained.delete(largest);
            compactBytes -= largest.bytes;
            largest.text = "";
            largest.omitted = true;
            entry.text = text;
            entry.omitted = false;
            compactBytes += bytes;
            retained.add(entry);
          } else {
            entry.text = "";
            entry.omitted = true;
          }
        };

        const items = await runWithConcurrency(
          args.params.map((item, index) => ({ item, index, cmdArgs: cmdArgsList[index] })),
          MAX_CONCURRENT_PROCESSES,
          async ({ item, index, cmdArgs }) => {
            try {
              const single = await executeSingle(name, { ...args, params: item }, cmdArgs);
              okCount += 1;
              /** @type {BatchItem} */
              const entry = { ok: true, index, text: "", omitted: false, bytes: 0, rawEncoded: null };
              retainCompact(entry, single.text);
              if (!rawOverflow) {
                const rawLen = Buffer.byteLength(single.raw, "utf8");
                if (rawBytes + rawLen + 2 > aggregateCap) {
                  rawOverflow = true;
                } else {
                  const encodedRaw = JSON.stringify(single.raw);
                  const itemRawBytes = Buffer.byteLength(encodedRaw, "utf8") + 1;
                  if (rawBytes + itemRawBytes > aggregateCap) {
                    rawOverflow = true;
                  } else {
                    rawBytes += itemRawBytes;
                    entry.rawEncoded = encodedRaw;
                  }
                }
              }
              return entry;
            } catch (err) {
              failCount += 1;
              const msg = redactSensitiveInfo(addActionHint(errorMessage(err), name, args));
              /** @type {BatchItem} */
              const entry = { ok: false, index, text: "", omitted: false, bytes: 0, rawEncoded: null };
              retainCompact(entry, `[item ${index}] ERROR: ${msg}`);
              if (!rawOverflow) {
                const encodedRaw = JSON.stringify({ error: msg });
                const itemRawBytes = Buffer.byteLength(encodedRaw, "utf8") + 1;
                if (rawBytes + itemRawBytes > aggregateCap) {
                  rawOverflow = true;
                } else {
                  rawBytes += itemRawBytes;
                  entry.rawEncoded = encodedRaw;
                }
              }
              return entry;
            }
          },
        );

        const statusNote = failCount > 0 ? `: ${okCount} ok, ${failCount} failed` : "";
        let id = null;
        if (!rawOverflow) {
          id = store.put(`[${items.map((it) => it.rawEncoded).join(",")}]`);
        }
        const sepTotal = Math.max(0, items.length - 1) * 5;
        const willOverflow = rawOverflow || compactOverflow || (compactBytes + sepTotal + 64 > aggregateCap);
        const overflowNote = willOverflow ? `; output capped at ${aggregateCap} bytes` : "";
        const header = id
          ? `[batch ${items.length} calls${statusNote}${overflowNote}; full raw results: gws_result id="${id}"]\n`
          : `[batch ${items.length} calls${statusNote}${overflowNote}]\n`;
        return {
          content: [{ type: "text", text: assembleBatchOutput(header, items, aggregateCap) }],
          isError: failCount > 0,
        };
      }

      const { text } = await executeSingle(name, args);
      return { content: [{ type: "text", text }] };
    } catch (err) {
      if (err instanceof McpError) {
        throw err;
      }
      const message = addActionHint(errorMessage(err), name, args);
      return {
        content: [
          {
            type: "text",
            text: redactSensitiveInfo(message),
          },
        ],
        isError: true,
      };
    }
  });

  return server;
}

/**
 * Initializes and connects the MCP server over stdio transport.
 */
export async function startServer() {
  const server = createServer();
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch {}
    await terminateActiveProcesses();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(transport);
}

const isMain =
  process.argv[1] &&
  (fileURLToPath(import.meta.url) === resolve(process.argv[1]) ||
    process.argv[1].endsWith("/gws-mcp") ||
    process.argv[1].endsWith("\\gws-mcp"));

if (isMain) {
  startServer().catch((err) => {
    console.error("Fatal error starting gws-mcp server:", err);
    process.exit(1);
  });
}
