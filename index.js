#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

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
const IDENTIFIER_REGEX = /^(?:\+[a-zA-Z0-9_-]+|[a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const FLAG_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENDPOINT_REGEX =
  /^[a-zA-Z0-9]+(?:\.[a-zA-Z0-9_-]+)*(?:\+[a-zA-Z0-9_-]+)?$/;

/**
 * Validates a file path parameter against null bytes and control characters.
 *
 * @param {string} paramName
 * @param {any} filePath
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

/**
 * Redacts sensitive tokens (OAuth access tokens, API keys, private keys, auth headers)
 * from text output to prevent accidental credential leakage into LLM context.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSensitiveInfo(text) {
  if (typeof text !== "string" || !text) return text;

  return (
    text
      // Google OAuth access tokens (ya29.*)
      .replace(/ya29\.[a-zA-Z0-9_-]+/g, "[REDACTED_OAUTH_TOKEN]")
      // Google API keys (AIzaSy...)
      .replace(/AIza[0-9A-Za-z-_]{35}/g, "[REDACTED_API_KEY]")
      // Bearer authorization tokens in header or JSON formats
      .replace(
        /((?:Bearer\s+|"authorization"\s*:\s*"Bearer\s+))([a-zA-Z0-9_\-.~+/=]+)/gi,
        "$1[REDACTED_TOKEN]",
      )
      // Generic credential-bearing JSON fields (including raw authorization values).
      .replace(
        /("(?:credentials?|authorization|auth|access[_-]?token|refresh[_-]?token|id[_-]?token|oauth(?:[_-]?2)?[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie|session[_-]?token|token)"\s*:\s*)(\{[^{}]*\}|\[[^\[\]]*\])/gi,
        (match, prefix, value) => value.includes("[REDACTED_") ? match : `${prefix}"[REDACTED_SENSITIVE_VALUE]"`,
      )
      .replace(
        /("(?:credentials?|authorization|auth|access[_-]?token|refresh[_-]?token|id[_-]?token|oauth(?:[_-]?2)?[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret|cookie|session[_-]?token|token)"\s*:\s*)("(?:\\.|[^"\\])*"|[^,}\]\s]+)/gi,
        (match, prefix, value) => value.includes("[REDACTED_") ? match : `${prefix}"[REDACTED_SENSITIVE_VALUE]"`,
      )
      // Private keys
      .replace(
        /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g,
        "[REDACTED_PRIVATE_KEY]",
      )
  );
}

/**
 * Builds the command-line arguments array for the `gws` CLI.
 * Validates inputs against flag/argument injection.
 *
 * @param {string} toolName
 * @param {Record<string, any>} [args]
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
    } = args;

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

    const cmdArgs = isHelper ? [service, method] : [service, resource];
    if (!isHelper) {
      if (subResource) {
        cmdArgs.push(subResource);
      }
      cmdArgs.push(method);
    }
    cmdArgs.push("--format", "json");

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
      return parsed;
    };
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
      cmdArgs.push("--dry-run");
    }
    if (sanitize !== undefined && sanitize !== null && sanitize !== false) {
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
    const { endpoint, resolveRefs } = args;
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

/** Active child processes are terminated before the server exits. */
const activeProcesses = new Set();

function validateRunSetting(name, value, { allowZero = false } = {}) {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || (!allowZero && value === 0)) {
    throw new TypeError(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer.`);
  }
}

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

function serializedArgSize(args) {
  return Buffer.byteLength(JSON.stringify(args), "utf8");
}

/**
 * Spawns a CLI process with stream decoding, byte bounds, and timeout management.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [options]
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
    let killTimer = null;

    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killProcessTree(proc, "SIGTERM");
      killTimer = setTimeout(() => killProcessTree(proc, "SIGKILL"), 2000);
      if (killTimer.unref) killTimer.unref();
    }, timeoutMs) : null;
    if (timer?.unref) timer.unref();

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
    proc.stdout.on("data", (chunk) => appendChunk(chunk, "stdout"));
    proc.stderr.on("data", (chunk) => appendChunk(chunk, "stderr"));

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      activeProcesses.delete(proc);
    };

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
        const detail = stderr.trim() || stdout.trim() || "No error output provided";
        reject(new Error(`Command failed with ${exitDesc}:\n${detail}`));
      }
    };
    proc.on("close", finish);
    // Kill the process group even when the leader exits first.
    proc.on("exit", () => killProcessTree(proc, "SIGTERM"));

    proc.on("error", (err) => {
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
  await Promise.all(processes.map((proc) => new Promise((resolve) => {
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
  })));
}

/**
 * Creates and configures the MCP Server instance.
 * Accepts an optional runner override for testing.
 *
 * @param {object} [options]
 * @param {(cmd: string, args: string[]) => Promise<{ stdout: string, stderr: string }>} [options.runner]
 * @returns {Server}
 */
export function createServer(options = {}) {
  const runner = options.runner || runCommand;

  const server = new Server(
    {
      name: "google-workspace-mcp",
      version: "1.0.0",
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
            "Execute a Google Workspace CLI (gws) command to interact with Google Workspace APIs (e.g. drive, docs, sheets, gmail, calendar, etc). Supports dynamic API discovery, pagination, safety dry-runs, and file transfers.",
          inputSchema: {
            type: "object",
            properties: {
              service: {
                type: "string",
                description:
                  "The Google Workspace service (e.g. 'drive', 'sheets', 'gmail', 'calendar', 'docs', 'admin').",
              },
              resource: {
                type: "string",
                description:
                  "The resource (e.g. 'files', 'spreadsheets', 'users').",
              },
              subResource: {
                type: "string",
                description:
                  "An optional sub-resource (e.g. 'messages' for 'gmail users messages' or '+send' for helper).",
              },
              method: {
                type: "string",
                description:
                  "The method to call (e.g. 'list', 'get', 'create', 'update', 'delete').",
              },
              params: {
                anyOf: [{ type: "object" }, { type: "string" }],
                description: "URL/query parameters as an object or a JSON string containing an object.",
              },
              body: {
                anyOf: [{ type: "object" }, { type: "string" }],
                description: "Request body as an object or a JSON string containing an object (for POST/PATCH/PUT).",
              },
              pageAll: {
                type: "boolean",
                description:
                  "Auto-paginate all result pages, returning one JSON line per page (NDJSON).",
              },
              pageLimit: {
                type: "number",
                description:
                  "Maximum number of pages to fetch when pageAll is true (default: 10).",
              },
              pageDelayMs: {
                type: "number",
                description:
                  "Delay in milliseconds between page fetches to respect API rate limits.",
              },
              apiVersion: {
                type: "string",
                description: "Override the API version (e.g. 'v2', 'v3').",
              },
              dryRun: {
                type: "boolean",
                description:
                  "Inspect the HTTP request (method, URI, headers, body) without executing it.",
              },
              sanitize: {
                anyOf: [{ type: "boolean" }, { type: "string" }],
                description:
                  "Model Armor template ('projects/PROJECT/locations/LOCATION/templates/TEMPLATE'), or true to use GWS_SANITIZE_TEMPLATE.",
              },
              upload: {
                type: "string",
                description:
                  "Local file path to upload (multipart/media upload).",
              },
              download: {
                type: "string",
                description:
                  "Local file destination path to download media content directly to disk.",
              },
            },
            required: ["service", "method"],
          },
        },
        {
          name: "gws_schema",
          description:
            "Get the API schema for a specific gws endpoint (e.g. 'drive.files.list', 'gmail.users.messages.send') to inspect parameters and payload structure.",
          inputSchema: {
            type: "object",
            properties: {
              endpoint: {
                type: "string",
                description:
                  "The endpoint to get schema for (e.g. 'drive.files.list').",
              },
              resolveRefs: {
                type: "boolean",
                description:
                  "Whether to resolve JSON schema references inline.",
              },
            },
            required: ["endpoint"],
          },
        },
        {
          name: "gws_auth_status",
          description:
            "Check the active Google Workspace CLI authentication status, user identity, token expiration, and granted OAuth scopes.",
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    try {
      const cmdArgs = buildCommandArgs(name, args);
      const result = await runner("gws", cmdArgs);
      const { stdout = "", stderr = "", stdoutTruncated = false, stderrTruncated = false } = result;
      const rawText = stdout.trim() || stderr.trim();
      if (!rawText) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
        };
      }
      if (stdoutTruncated || stderrTruncated) {
        return {
          content: [{ type: "text", text: "Command output exceeded the maximum buffer size and was truncated." }],
          isError: true,
        };
      }
      try {
        JSON.parse(rawText);
      } catch {
        try {
          for (const line of rawText.split(/\r?\n/).filter(Boolean)) JSON.parse(line);
        } catch {
          throw new Error("Command completed successfully but returned malformed JSON.");
        }
      }
      const resultText = redactSensitiveInfo(rawText);
      return {
        content: [
          {
            type: "text",
            text: resultText,
          },
        ],
      };
    } catch (err) {
      if (err instanceof McpError) {
        throw err;
      }
      return {
        content: [
          {
            type: "text",
            text: redactSensitiveInfo(err.message || String(err)),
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
