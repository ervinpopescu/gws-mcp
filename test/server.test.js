import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  buildCommandArgs,
  createServer,
  runCommand,
  redactSensitiveInfo,
} from "../index.js";
import { summarizeSamples } from "../bench/run.js";

describe("buildCommandArgs", () => {
  describe("gws_command", () => {
    it("should build basic command arguments", () => {
      const args = buildCommandArgs("gws_command", {
        service: "drive",
        resource: "files",
        method: "list",
      });
      assert.deepEqual(args, ["drive", "files", "list", "--format", "json"]);
    });

    it("should include subResource when provided", () => {
      const args = buildCommandArgs("gws_command", {
        service: "gmail",
        resource: "users",
        subResource: "messages",
        method: "list",
      });
      assert.deepEqual(args, [
        "gmail",
        "users",
        "messages",
        "list",
        "--format",
        "json",
      ]);
    });

    it("should serialize params and body objects to JSON strings", () => {
      const args = buildCommandArgs("gws_command", {
        service: "drive",
        resource: "files",
        method: "create",
        params: { supportsAllDrives: true },
        body: {
          name: "Report.docx",
          mimeType: "application/vnd.google-apps.document",
        },
      });
      assert.deepEqual(args, [
        "drive",
        "files",
        "create",
        "--format",
        "json",
        "--params",
        JSON.stringify({ supportsAllDrives: true }),
        "--json",
        JSON.stringify({
          name: "Report.docx",
          mimeType: "application/vnd.google-apps.document",
        }),
      ]);
    });

    it("should accept valid JSON strings for params and body without double-encoding", () => {
      const paramsJson = JSON.stringify({ q: "mimeType='image/png'" });
      const bodyJson = JSON.stringify({ title: "My Sheet" });
      const args = buildCommandArgs("gws_command", {
        service: "sheets",
        resource: "spreadsheets",
        method: "create",
        params: paramsJson,
        body: bodyJson,
      });
      assert.deepEqual(args, [
        "sheets",
        "spreadsheets",
        "create",
        "--format",
        "json",
        "--params",
        paramsJson,
        "--json",
        bodyJson,
      ]);
    });

    it("should handle pagination, delay, and version flags", () => {
      const args = buildCommandArgs("gws_command", {
        service: "calendar",
        resource: "events",
        method: "list",
        pageAll: true,
        pageLimit: 5,
        pageDelayMs: 250,
        apiVersion: "v3",
      });
      assert.deepEqual(args, [
        "calendar",
        "events",
        "list",
        "--format",
        "json",
        "--page-all",
        "--page-limit",
        "5",
        "--page-delay",
        "250",
        "--api-version",
        "v3",
      ]);
    });

    it("should handle safety and file transfer flags (dryRun, sanitize, upload, download)", () => {
      const template = "projects/p/locations/l/templates/t";
      const args = buildCommandArgs("gws_command", {
        service: "drive",
        resource: "files",
        method: "create",
        dryRun: true,
        sanitize: template,
        upload: "/tmp/upload.pdf",
        download: "/tmp/download.pdf",
      });
      assert.deepEqual(args, [
        "drive",
        "files",
        "create",
        "--format",
        "json",
        "--dry-run",
        "--sanitize",
        template,
        "--upload",
        "/tmp/upload.pdf",
        "--output",
        "/tmp/download.pdf",
      ]);
    });

    it("should require a sanitize template when sanitize is true without env var", () => {
      const prevA = process.env.GWS_SANITIZE_TEMPLATE;
      const prevB = process.env.GOOGLE_WORKSPACE_CLI_SANITIZE_TEMPLATE;
      delete process.env.GWS_SANITIZE_TEMPLATE;
      delete process.env.GOOGLE_WORKSPACE_CLI_SANITIZE_TEMPLATE;
      try {
        assert.throws(
          () =>
            buildCommandArgs("gws_command", {
              service: "drive",
              resource: "files",
              method: "list",
              sanitize: true,
            }),
          (err) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
        );
        process.env.GWS_SANITIZE_TEMPLATE = "projects/p/locations/l/templates/env-t";
        assert.deepEqual(
          buildCommandArgs("gws_command", {
            service: "drive",
            resource: "files",
            method: "list",
            sanitize: true,
          }),
          [
            "drive",
            "files",
            "list",
            "--format",
            "json",
            "--sanitize",
            "projects/p/locations/l/templates/env-t",
          ],
        );
      } finally {
        if (prevA === undefined) delete process.env.GWS_SANITIZE_TEMPLATE;
        else process.env.GWS_SANITIZE_TEMPLATE = prevA;
        if (prevB === undefined) delete process.env.GOOGLE_WORKSPACE_CLI_SANITIZE_TEMPLATE;
        else process.env.GOOGLE_WORKSPACE_CLI_SANITIZE_TEMPLATE = prevB;
      }
    });

    it("should build helper commands like +triage and +send", () => {
      assert.deepEqual(
        buildCommandArgs("gws_command", {
          service: "gmail",
          method: "+triage",
          params: { query: "from:dana", max: 10 },
        }),
        ["gmail", "+triage", "--format", "json", "--query=from:dana", "--max=10"],
      );
      assert.deepEqual(
        buildCommandArgs("gws_command", {
          service: "gmail",
          method: "+send",
          params: { to: "dana@example.com", subject: "--dash", body: "hi", html: true, draft: false },
          dryRun: true,
        }),
        [
          "gmail",
          "+send",
          "--format",
          "json",
          "--to=dana@example.com",
          "--subject=--dash",
          "--body=hi",
          "--html",
          "--dry-run",
        ],
      );
      assert.throws(
        () =>
          buildCommandArgs("gws_command", {
            service: "gmail",
            method: "+send",
            params: { "--bad": "x" },
          }),
        (err) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });

    it("should reject file paths with null bytes or control characters", () => {
      assert.throws(
        () =>
          buildCommandArgs("gws_command", {
            service: "drive",
            resource: "files",
            method: "create",
            upload: "/tmp/exploit\0.pdf",
          }),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );

      assert.throws(
        () =>
          buildCommandArgs("gws_command", {
            service: "drive",
            resource: "files",
            method: "create",
            download: "/tmp/exploit\x08.pdf",
          }),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });

    it("should throw InvalidParams when missing required fields", () => {
      assert.throws(
        () =>
          buildCommandArgs("gws_command", {
            service: "drive",
            resource: "files",
          }),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });

    it("should reject flag-like positional parameters to prevent injection", () => {
      assert.throws(
        () =>
          buildCommandArgs("gws_command", {
            service: "--danger",
            resource: "files",
            method: "list",
          }),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });

    it("should reject invalid pageLimit values", () => {
      assert.throws(
        () =>
          buildCommandArgs("gws_command", {
            service: "drive",
            resource: "files",
            method: "list",
            pageLimit: -1,
          }),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
      assert.throws(
        () => buildCommandArgs("gws_command", {
          service: "drive", resource: "files", method: "list", pageLimit: Infinity,
        }),
        (err) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });

    it("should reject malformed JSON strings instead of double-encoding them", () => {
      assert.throws(
        () => buildCommandArgs("gws_command", {
          service: "drive", resource: "files", method: "create", body: "{bad",
        }),
        (err) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });
  });

  describe("gws_schema", () => {
    it("should build schema inspection command", () => {
      const args = buildCommandArgs("gws_schema", {
        endpoint: "drive.files.list",
      });
      assert.deepEqual(args, ["schema", "drive.files.list"]);
    });

    it("should include resolveRefs flag when true", () => {
      const args = buildCommandArgs("gws_schema", {
        endpoint: "gmail.users.messages.send",
        resolveRefs: true,
      });
      assert.deepEqual(args, [
        "schema",
        "gmail.users.messages.send",
        "--resolve-refs",
      ]);
    });

    it("should throw on invalid endpoint format", () => {
      assert.throws(
        () =>
          buildCommandArgs("gws_schema", {
            endpoint: "invalid;endpoint& injection",
          }),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.InvalidParams,
      );
    });
  });

  describe("gws_auth_status", () => {
    it("should build auth status command", () => {
      const args = buildCommandArgs("gws_auth_status", {});
      assert.deepEqual(args, ["auth", "status"]);
    });
  });

  describe("unknown tool", () => {
    it("should throw MethodNotFound for unrecognized tool names", () => {
      assert.throws(
        () => buildCommandArgs("nonexistent_tool", {}),
        (err) =>
          err instanceof McpError && err.code === ErrorCode.MethodNotFound,
      );
    });
  });
});

describe("redactSensitiveInfo", () => {
  it("should redact Google OAuth tokens (ya29.*)", () => {
    const token = ["ya29", "mock_oauth_token_12345"].join(".");
    const raw = `Authenticated with token: ${token}`;
    const redacted = redactSensitiveInfo(raw);
    assert.equal(redacted, "Authenticated with token: [REDACTED_OAUTH_TOKEN]");
  });

  it("should redact Google API keys (AIza...)", () => {
    const key = "AI" + "zaSyD1234567890abcdef1234567890abcdef";
    const raw = `Using API Key: ${key}`;
    const redacted = redactSensitiveInfo(raw);
    assert.equal(redacted, "Using API Key: [REDACTED_API_KEY]");
  });

  it("should redact Bearer authorization headers", () => {
    const raw =
      '{"error": "Failed", "authorization": "Bearer secret_token_12345"}';
    const redacted = redactSensitiveInfo(raw);
    assert.equal(
      redacted,
      '{"error": "Failed", "authorization": "Bearer [REDACTED_TOKEN]"}',
    );
  });

  it("should redact Private Key blocks", () => {
    const raw =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----";
    const redacted = redactSensitiveInfo(raw);
    assert.equal(redacted, "[REDACTED_PRIVATE_KEY]");
  });

  it("should redact generic sensitive JSON fields", () => {
    const raw = JSON.stringify({ nested: { password: "secret", clientSecret: "also-secret" } });
    const redacted = redactSensitiveInfo(raw);
    assert.ok(!redacted.includes("secret"));
    assert.ok(redacted.includes("[REDACTED_SENSITIVE_VALUE]"));
  });

  it("should redact OAuth JSON keys and raw authorization values", () => {
    const raw = JSON.stringify({
      oauth_token: "oauth-secret",
      oauth2_token: "oauth2-secret",
      authorization: "raw-auth-secret",
    });
    const redacted = redactSensitiveInfo(raw);
    assert.ok(!redacted.includes("oauth-secret"));
    assert.ok(!redacted.includes("oauth2-secret"));
    assert.ok(!redacted.includes("raw-auth-secret"));
  });
});

describe("MCP Server Integration (InMemoryTransport)", () => {
  it("should list all available tools and their schemas", async () => {
    const server = createServer();
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name);

    assert.ok(toolNames.includes("gws_command"));
    assert.ok(toolNames.includes("gws_schema"));
    assert.ok(toolNames.includes("gws_auth_status"));

    await client.close();
    await server.close();
  });

  it("should successfully execute tool calls with mock runner and redact tokens", async () => {
    const mockToken = ["ya29", "mock_oauth_secret_token"].join(".");
    const mockKey = "AI" + "zaSyABCDE1234567890123456789012345678";
    const mockOutput = JSON.stringify({
      status: "authenticated",
      email: "user@example.com",
      token: mockToken,
      apiKey: mockKey,
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    });

    const recordedCalls = [];
    const mockRunner = async (cmd, args) => {
      recordedCalls.push({ cmd, args });
      return { stdout: mockOutput, stderr: "" };
    };

    const server = createServer({ runner: mockRunner });
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "gws_auth_status",
      arguments: {},
    });

    assert.equal(recordedCalls.length, 1);
    assert.equal(recordedCalls[0].cmd, "gws");
    assert.deepEqual(recordedCalls[0].args, ["auth", "status"]);
    assert.ok(result.content[0].text.includes("[REDACTED_OAUTH_TOKEN]"));
    assert.ok(result.content[0].text.includes("[REDACTED_API_KEY]"));
    assert.ok(!result.content[0].text.includes(mockToken));
    assert.equal(result.isError, undefined);

    await client.close();
    await server.close();
  });

  it("should succeed when a command exits 0 with empty output (e.g. drive files delete)", async () => {
    const mockRunner = async () => ({ stdout: "", stderr: "" });
    const server = createServer({ runner: mockRunner });
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "gws_command",
      arguments: {
        service: "drive",
        resource: "files",
        method: "delete",
        params: { fileId: "old-file-id" },
      },
    });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.ok, true);

    await client.close();
    await server.close();
  });

  it("should handle runner failure gracefully with isError: true", async () => {
    const mockRunner = async () => {
      throw new Error(
        "CLI authentication required. Please run 'gws auth login'.",
      );
    };

    const server = createServer({ runner: mockRunner });
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "gws_command",
      arguments: {
        service: "drive",
        resource: "files",
        method: "list",
      },
    });

    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes("CLI authentication required"));

    await client.close();
    await server.close();
  });

  it("should compact large results, expose raw via gws_result, and honor raw:true", async () => {
    const rawDoc = JSON.stringify({
      documentId: "doc1",
      title: "Plan",
      revisionId: "rev1",
      documentStyle: { pageSize: { width: { magnitude: 612 } } },
      body: {
        content: [
          {
            paragraph: {
              paragraphStyle: { namedStyleType: "HEADING_1" },
              elements: [
                {
                  textRun: {
                    content: "Heading\n",
                    textStyle: { bold: true },
                  },
                },
              ],
            },
          },
          {
            paragraph: {
              elements: [
                {
                  textRun: {
                    content: "See details\n",
                    textStyle: { link: { url: "https://example.com/details" } },
                  },
                },
              ],
            },
          },
        ],
      },
    });

    const server = createServer({ runner: async () => ({ stdout: rawDoc, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const compacted = await client.callTool({
      name: "gws_command",
      arguments: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc1" } },
    });
    const text = compacted.content[0].text;
    assert.ok(text.includes("[compacted; omitted:"));
    assert.ok(text.includes("# Heading"));
    assert.ok(text.includes("[See details](https://example.com/details)"));
    assert.ok(!text.includes("pageSize"));

    const match = text.match(/gws_result id="([^"]+)"/);
    assert.ok(match, "expected gws_result id in notice");
    const full = await client.callTool({ name: "gws_result", arguments: { id: match[1], limit: 2000 } });
    assert.ok(full.content[0].text.includes("documentStyle"));

    const ptr = await client.callTool({ name: "gws_result", arguments: { id: match[1], pointer: "title" } });
    assert.ok(ptr.content[0].text.endsWith("Plan"));

    const missing = await client.callTool({ name: "gws_result", arguments: { id: "r_999" } });
    assert.equal(missing.isError, true);
    assert.ok(missing.content[0].text.includes("raw:true"));

    const rawRes = await client.callTool({
      name: "gws_command",
      arguments: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc1" }, raw: true },
    });
    assert.ok(rawRes.content[0].text.includes("documentStyle"));

    await client.close();
    await server.close();
  });

  it("should add actionable hints to common errors", async () => {
    const server = createServer({
      runner: async () => {
        throw new Error("'valueInputOption' is required but not specified");
      },
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: {
        service: "sheets",
        resource: "spreadsheets",
        subResource: "values",
        method: "update",
        params: { spreadsheetId: "s", range: "A1" },
      },
    });
    assert.equal(res.isError, true);
    assert.ok(res.content[0].text.includes("USER_ENTERED"));
    assert.ok(res.content[0].text.includes("RAW"));

    await client.close();
    await server.close();
  });

  it("should batch array params in a single gws_command call", async () => {
    const seen = [];
    const server = createServer({
      runner: async (_cmd, args) => {
        seen.push(args);
        const p = JSON.parse(args[args.indexOf("--params") + 1]);
        return { stdout: JSON.stringify({ id: p.id, labelIds: ["DONE"] }), stderr: "" };
      },
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: {
        service: "gmail",
        resource: "users",
        subResource: "messages",
        method: "modify",
        params: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
        body: { removeLabelIds: ["INBOX"] },
      },
    });
    assert.equal(res.isError, false);
    assert.equal(seen.length, 3);
    assert.ok(res.content[0].text.includes("[batch 3 calls"));
    assert.ok(res.content[0].text.includes("m1"));
    assert.ok(res.content[0].text.includes("m3"));

    await assert.rejects(() =>
      client.callTool({
        name: "gws_command",
        arguments: { service: "gmail", resource: "users", subResource: "messages", method: "modify", params: [] },
      }),
    );

    await client.close();
    await server.close();
  });

  it("should reject dryRun for helpers that ignore --dry-run", () => {
    for (const [service, method] of [
      ["workflow", "+email-to-task"],
      ["workflow", "+file-announce"],
      ["calendar", "+agenda"],
    ]) {
      assert.throws(
        () => buildCommandArgs("gws_command", { service, method, dryRun: true }),
        (err) => err instanceof McpError && err.code === ErrorCode.InvalidParams && err.message.includes("dryRun"),
      );
    }
    const args = buildCommandArgs("gws_command", {
      service: "gmail",
      method: "+send",
      params: { to: "a@example.com", subject: "s", body: "b" },
      dryRun: true,
    });
    assert.ok(args.includes("--dry-run"));
  });

  it("should reject sanitize for helpers other than gmail +watch", () => {
    const template = "projects/p/locations/l/templates/t";
    for (const [service, method] of [
      ["gmail", "+send"],
      ["gmail", "+triage"],
      ["calendar", "+insert"],
    ]) {
      assert.throws(
        () => buildCommandArgs("gws_command", { service, method, sanitize: template }),
        (err) => err instanceof McpError && err.code === ErrorCode.InvalidParams && err.message.includes("sanitize"),
      );
    }
    const watchArgs = buildCommandArgs("gws_command", {
      service: "gmail",
      method: "+watch",
      sanitize: template,
    });
    assert.ok(watchArgs.includes("--sanitize"));
  });

  it("should preserve valid JSON when redacting nested credential objects", () => {
    const raw = JSON.stringify({
      ok: true,
      credentials: { nested: { token: "super-secret", list: [1, 2] } },
      nested: { secret: "another-secret" },
    });
    const redacted = redactSensitiveInfo(raw);
    const parsed = JSON.parse(redacted);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.credentials, "[REDACTED_SENSITIVE_VALUE]");
    assert.equal(parsed.nested.secret, "[REDACTED_SENSITIVE_VALUE]");
    assert.ok(!redacted.includes("super-secret"));
    assert.ok(!redacted.includes("another-secret"));
  });

  it("should preserve _sanitization diagnostics and stderr warnings in compacted output", async () => {
    const cal = JSON.stringify({
      kind: "calendar#events",
      etag: '"123"',
      _sanitization: { filterMatchState: "MATCH_FOUND" },
      items: Array.from({ length: 12 }, (_, i) => ({
        id: `ev${i}`,
        summary: `Event ${i} with extra metadata to force compaction`,
        start: { dateTime: "2026-12-14T10:00:00Z" },
        end: { dateTime: "2026-12-14T11:00:00Z" },
        htmlLink: "https://calendar.example.com/event/very/long/link/path",
        conferenceData: { conferenceId: "abc-def-ghi", notes: "metadata" },
      })),
    });
    const server = createServer({
      runner: async () => ({
        stdout: cal,
        stderr: "Model Armor: prompt injection detected (filterMatchState: MATCH_FOUND)\n",
      }),
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: { service: "calendar", resource: "events", method: "list", params: { calendarId: "primary" } },
    });
    const text = res.content[0].text;
    assert.ok(text.includes("MATCH_FOUND"));
    assert.ok(text.includes("[stderr]"));
    assert.ok(text.includes("_sanitization"));
    assert.ok(text.includes("[compacted; omitted:"));

    await client.close();
    await server.close();
  });

  it("should validate entire batch before spawning and report partial failures clearly", async () => {
    let calls = 0;
    const server = createServer({
      runner: async () => {
        calls += 1;
        return { stdout: "{}", stderr: "" };
      },
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    await assert.rejects(
      () =>
        client.callTool({
          name: "gws_command",
          arguments: {
            service: "drive",
            resource: "files",
            method: "delete",
            params: [{ fileId: "a" }, { fileId: "b" }, { fileId: "c" }, "{bad-json", { fileId: "d" }],
          },
        }),
      (err) => err.message.includes("Batch item 3"),
    );
    assert.equal(calls, 0);

    let runCount = 0;
    const partialServer = createServer({
      runner: async (_cmd, args) => {
        runCount += 1;
        const p = JSON.parse(args[args.indexOf("--params") + 1]);
        if (p.id === "m2") throw new Error("API 404 notFound");
        return { stdout: JSON.stringify({ id: p.id }), stderr: "" };
      },
    });
    const partialClient = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [pct, pst] = InMemoryTransport.createLinkedPair();
    await Promise.all([partialServer.connect(pst), partialClient.connect(pct)]);

    const partial = await partialClient.callTool({
      name: "gws_command",
      arguments: {
        service: "gmail",
        resource: "users",
        subResource: "messages",
        method: "modify",
        params: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
        body: { removeLabelIds: ["INBOX"] },
      },
    });
    assert.equal(runCount, 3);
    assert.equal(partial.isError, true);
    assert.ok(partial.content[0].text.includes("2 ok, 1 failed"));
    assert.ok(partial.content[0].text.includes("[item 1] ERROR:"));

    await partialClient.close();
    await partialServer.close();
    await client.close();
    await server.close();
  });

  it("should cap aggregate batch output before buffering past cache limit", async () => {
    const big = JSON.stringify({ payload: "x".repeat(4 * 1024 * 1024) });
    const server = createServer({
      runner: async () => ({ stdout: big, stderr: "" }),
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: {
        service: "drive",
        resource: "files",
        method: "get",
        params: [{ fileId: "f1" }, { fileId: "f2" }, { fileId: "f3" }],
      },
    });
    const text = res.content[0].text;
    assert.ok(text.includes("output capped at"));
    assert.ok(text.includes("omitted: aggregate batch output exceeded"));
    assert.ok(!text.includes("gws_result id="));

    await client.close();
    await server.close();
  });

  it("should treat exit 0 with empty stdout and stderr warning as success", async () => {
    const server = createServer({
      runner: async () => ({ stdout: "", stderr: "Warning: no matching messages found\n" }),
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const okRes = await client.callTool({
      name: "gws_command",
      arguments: { service: "gmail", method: "+triage", params: { query: "from:nobody" } },
    });
    assert.equal(okRes.isError, undefined);
    assert.ok(okRes.content[0].text.includes("[stderr]"));
    assert.ok(okRes.content[0].text.includes("no matching messages"));
    assert.ok(okRes.content[0].text.includes('{"ok":true}'));

    const badServer = createServer({
      runner: async () => ({ stdout: '{"partial":', stderr: "" }),
    });
    const badClient = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [bct, bst] = InMemoryTransport.createLinkedPair();
    await Promise.all([badServer.connect(bst), badClient.connect(bct)]);
    const badRes = await badClient.callTool({
      name: "gws_command",
      arguments: { service: "gmail", method: "+triage", params: { query: "x" } },
    });
    assert.equal(badRes.isError, true);
    assert.ok(badRes.content[0].text.includes("malformed JSON"));

    await badClient.close();
    await badServer.close();
    await client.close();
    await server.close();
  });

  it("should redact base64url mail bodies in both compact output and gws_result", async () => {
    const secret = "tok_super_secret_mail_bearer_12345";
    const encoded = Buffer.from(`Hello, use Bearer ${secret} to verify.`, "utf8").toString("base64url");
    const mail = JSON.stringify({
      id: "m1",
      threadId: "t1",
      historyId: "99999",
      sizeEstimate: 5000,
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "a@example.com" },
          { name: "X-Noise", value: "z".repeat(400) },
        ],
        parts: [
          { mimeType: "text/plain", body: { data: encoded } },
          { mimeType: "application/pdf", filename: "doc.pdf", body: { size: 42, attachmentId: "att-99" } },
        ],
      },
    });
    const server = createServer({ runner: async () => ({ stdout: mail, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m1" } },
    });
    const text = res.content[0].text;
    assert.ok(!text.includes(secret));
    assert.ok(text.includes("[part withheld: credential detected]"));
    assert.ok(text.includes('"attachmentId":"att-99"'));

    const match = text.match(/gws_result id="([^"]+)"/);
    assert.ok(match);
    const raw = await client.callTool({ name: "gws_result", arguments: { id: match[1], limit: 4000 } });
    assert.ok(!raw.content[0].text.includes(encoded));
    assert.ok(!raw.content[0].text.includes(secret));
    assert.ok(raw.content[0].text.includes('"withheld":true'));

    await client.close();
    await server.close();
  });

  it("should preserve HTML href links and handle > inside quoted attributes", async () => {
    const html = '<p title="a > b">Read <a href="https://example.com/guide?a=1&amp;b=2">the guide</a> now.</p><script>alert(1)</script><STYLE>body{}</STYLE>';
    const encoded = Buffer.from(html, "utf8").toString("base64url");
    const mail = JSON.stringify({
      id: "m2",
      payload: {
        mimeType: "text/html",
        headers: [
          { name: "Subject", value: "Guide" },
          { name: "X-Pad", value: "p".repeat(300) },
        ],
        body: { data: encoded },
      },
    });
    const server = createServer({ runner: async () => ({ stdout: mail, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m2" } },
    });
    const text = res.content[0].text;
    assert.ok(text.includes("the guide (https://example.com/guide?a=1&amp;b=2)"));
    assert.ok(text.includes("now."));
    assert.ok(!text.includes("alert(1)"));
    assert.ok(!text.includes("body{}"));

    await client.close();
    await server.close();
  });

  it("should keep fallback omissions explicit, preserve Sheets newlines/majorDimension, and handle deep JSON", async () => {
    // 1) Small response with etag/empty array stays intact rather than dropping silently
    const small = JSON.stringify({ etag: '"abc"', items: [], name: "x" });
    const s1 = createServer({ runner: async () => ({ stdout: small, stderr: "" }) });
    const c1 = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    await Promise.all([s1.connect(st1), c1.connect(ct1)]);
    const smallRes = await c1.callTool({
      name: "gws_command",
      arguments: { service: "drive", resource: "about", method: "get" },
    });
    assert.ok(smallRes.content[0].text.includes('"etag"'));
    assert.ok(smallRes.content[0].text.includes('"items":[]'));
    await c1.close();
    await s1.close();

    // 2) Larger fallback response with noise emits explicit omission notice + gws_result id
    const noisy = JSON.stringify({
      etag: '"big"',
      empty: [],
      rows: Array.from({ length: 20 }, (_, i) => ({ id: i, kind: "item", etag: `"e${i}"`, nothing: null, list: [] })),
    });
    const s2 = createServer({ runner: async () => ({ stdout: noisy, stderr: "" }) });
    const c2 = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([s2.connect(st2), c2.connect(ct2)]);
    const noisyRes = await c2.callTool({
      name: "gws_command",
      arguments: { service: "custom", resource: "items", method: "list" },
    });
    assert.ok(noisyRes.content[0].text.includes("[compacted; omitted:"));
    assert.ok(noisyRes.content[0].text.includes('gws_result id="'));
    await c2.close();
    await s2.close();

    // 3) Sheets preserves embedded newlines and majorDimension: COLUMNS
    const sheet = JSON.stringify(
      {
        range: "Sheet1!A1:B2",
        majorDimension: "COLUMNS",
        values: Array.from({ length: 20 }, (_, i) => [`First\nSecond ${i}`, `Col\t${i}`]),
      },
      null,
      2,
    );
    const s3 = createServer({ runner: async () => ({ stdout: sheet, stderr: "" }) });
    const c3 = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct3, st3] = InMemoryTransport.createLinkedPair();
    await Promise.all([s3.connect(st3), c3.connect(ct3)]);
    const sheetRes = await c3.callTool({
      name: "gws_command",
      arguments: { service: "sheets", resource: "spreadsheets", subResource: "values", method: "get", params: { spreadsheetId: "s", range: "A1:B2" } },
    });
    assert.ok(sheetRes.content[0].text.includes("First\\nSecond 0"));
    assert.ok(sheetRes.content[0].text.includes('"majorDimension":"COLUMNS"'));
    await c3.close();
    await s3.close();

    // 4) Deeply nested JSON does not stack-overflow
    let deep = '{"leaf":1}';
    for (let i = 0; i < 1500; i += 1) deep = `{"a":${deep}}`;
    const s4 = createServer({ runner: async () => ({ stdout: deep, stderr: "" }) });
    const c4 = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct4, st4] = InMemoryTransport.createLinkedPair();
    await Promise.all([s4.connect(st4), c4.connect(ct4)]);
    const deepRes = await c4.callTool({
      name: "gws_command",
      arguments: { service: "custom", resource: "deep", method: "get" },
    });
    assert.equal(deepRes.isError, undefined);
    assert.ok(deepRes.content[0].text.includes('"leaf":1'));
    await c4.close();
    await s4.close();
  });

  it("should validate gws_result pointers (own props + RFC 6901) and offset/limit", async () => {
    const payload = JSON.stringify({
      "a/b": { "c~d": "found-value" },
      pad: "z".repeat(400),
      etag: '"v1"',
      kind: "custom#obj",
      empty: [],
      extra: Array.from({ length: 10 }, (_, i) => ({ id: i, kind: "x", nothing: null })),
    });
    const server = createServer({ runner: async () => ({ stdout: payload, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "gws_command",
      arguments: { service: "custom", resource: "obj", method: "get" },
    });
    const match = res.content[0].text.match(/gws_result id="([^"]+)"/);
    assert.ok(match);
    const id = match[1];

    const unescaped = await client.callTool({ name: "gws_result", arguments: { id, pointer: "/a~1b/c~0d" } });
    assert.equal(unescaped.isError, undefined);
    assert.ok(unescaped.content[0].text.endsWith("found-value"));

    const proto = await client.callTool({ name: "gws_result", arguments: { id, pointer: "constructor/name" } });
    assert.equal(proto.isError, true);

    await assert.rejects(() => client.callTool({ name: "gws_result", arguments: { id, pointer: "a~2b" } }));
    await assert.rejects(() => client.callTool({ name: "gws_result", arguments: { id, offset: -1 } }));
    await assert.rejects(() => client.callTool({ name: "gws_result", arguments: { id, limit: 0 } }));
    await assert.rejects(() => client.callTool({ name: "gws_result", arguments: { id, limit: 20 * 1024 * 1024 } }));

    await client.close();
    await server.close();
  });

  it("should redact synthetic credentials across all output modes (table test)", async () => {
    const bearerTok = "tok_table_bearer_98765";
    const keyTok = "ya29.fake_key_secret_999";
    const nestedSecret = "nested_cred_secret_444";
    const mimeTok = "tok_mime_body_55555";
    const mimeEncoded = Buffer.from(`Verify with Bearer ${mimeTok}`, "utf8").toString("base64url");

    const singleMail = JSON.stringify({
      id: "m1",
      threadId: "t1",
      historyId: "99999",
      sizeEstimate: 5000,
      [keyTok]: "exposed-key-entry",
      credentials: { nested: { token: nestedSecret } },
      _sanitization: { note: `Bearer ${bearerTok}`, credentials: { nested: { token: nestedSecret } } },
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          { name: "From", value: "a@example.com" },
          { name: "Subject", value: `Auth Bearer ${bearerTok}` },
          { name: "X-Pad", value: "p".repeat(400) },
        ],
        parts: [
          { mimeType: "text/plain", body: { data: mimeEncoded } },
          { filename: `invoice Bearer ${bearerTok}.pdf`, mimeType: "application/pdf", body: { size: 120, attachmentId: "att1" } },
        ],
      },
    });

    const ndjsonWatch = [
      JSON.stringify({ id: "w1", [keyTok]: "k1", payload: { mimeType: "text/plain", body: { data: mimeEncoded } } }),
      JSON.stringify({ id: "w2", credentials: { deep: { secret: nestedSecret } }, payload: { mimeType: "text/plain", body: { data: mimeEncoded } } }),
    ].join("\n");

    const prefixedErr = `Command failed with code 1:\nerror[api]: ${JSON.stringify({
      error: `Bearer ${bearerTok}`,
      [keyTok]: "leak",
      credentials: { nested: { token: nestedSecret } },
    })}`;

    const cases = [
      {
        label: "compact single gmail",
        runner: async () => ({ stdout: singleMail, stderr: "" }),
        tool: "gws_command",
        args: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m1" } },
        expectResultId: true,
      },
      {
        label: "raw single gmail",
        runner: async () => ({ stdout: singleMail, stderr: "" }),
        tool: "gws_command",
        args: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m1" }, raw: true },
      },
      {
        label: "batch gmail",
        runner: async () => ({ stdout: singleMail, stderr: "" }),
        tool: "gws_command",
        args: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: [{ userId: "me", id: "m1" }, { userId: "me", id: "m2" }] },
        expectResultId: true,
      },
      {
        label: "NDJSON gmail +watch raw",
        runner: async () => ({ stdout: ndjsonWatch, stderr: "" }),
        tool: "gws_command",
        args: { service: "gmail", method: "+watch", raw: true },
      },
      {
        label: "NDJSON gmail +watch compact",
        runner: async () => ({ stdout: ndjsonWatch, stderr: "" }),
        tool: "gws_command",
        args: { service: "gmail", method: "+watch" },
      },
      {
        label: "prefixed CLI error",
        runner: async () => { throw new Error(prefixedErr); },
        tool: "gws_command",
        args: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m1" } },
        expectError: true,
      },
    ];

    const failures = [];
    for (const c of cases) {
      const server = createServer({ runner: c.runner });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const res = await client.callTool({ name: c.tool, arguments: c.args });
        const text = res.content[0].text;
        assert.equal(Boolean(res.isError), Boolean(c.expectError), c.label);

        for (const forbidden of [bearerTok, keyTok, nestedSecret, mimeTok, mimeEncoded]) {
          if (text.includes(forbidden)) failures.push(`${c.label} leaked ${forbidden}`);
        }

        if (c.expectResultId) {
          const match = text.match(/gws_result id="([^"]+)"/);
          assert.ok(match, `${c.label} missing gws_result id`);
          const rawRes = await client.callTool({ name: "gws_result", arguments: { id: match[1], limit: 20000 } });
          const rawText = rawRes.content[0].text;
          for (const forbidden of [bearerTok, keyTok, nestedSecret, mimeTok, mimeEncoded]) {
            if (rawText.includes(forbidden)) failures.push(`${c.label} gws_result leaked ${forbidden}`);
          }
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
    assert.deepEqual(failures, []);
  });

  it("should preserve nested Docs table cell order", async () => {
    const para = (text) => ({ paragraph: { elements: [{ textRun: { content: `${text}\n` } }] } });
    const cell = (...content) => ({ content });
    const table = (rows) => ({ table: { tableRows: rows.map((tableCells) => ({ tableCells })) } });
    const doc = JSON.stringify({
      documentId: "doc-table",
      title: "Tables",
      revisionId: "r1",
      documentStyle: { pageSize: { width: { magnitude: 612 } }, marginTop: { magnitude: 72 }, extra: "z".repeat(400) },
      body: {
        content: [
          table([
            [
              cell(
                para("BEFORE"),
                table([
                  [cell(para("FIRST")), cell(para("SECOND"))],
                  [cell(para("THIRD")), cell(para("FOURTH"), table([[cell(para("DEEP_A")), cell(para("DEEP_B"))]]))],
                ]),
                para("AFTER"),
              ),
              cell(para("OUTER_TWO")),
            ],
          ]),
        ],
      },
    });
    const server = createServer({ runner: async () => ({ stdout: doc, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "gws_command",
        arguments: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc-table" } },
      });
      const text = res.content[0].text;
      const expected = ["BEFORE", "FIRST", "SECOND", "THIRD", "FOURTH", "DEEP_A", "DEEP_B", "AFTER", "OUTER_TWO"];
      const positions = expected.map((token) => text.indexOf(token));
      for (let i = 0; i < positions.length; i += 1) {
        assert.ok(positions[i] >= 0, `missing ${expected[i]} in: ${text}`);
        if (i > 0) assert.ok(positions[i - 1] < positions[i], `wrong cell order (${expected[i - 1]} before ${expected[i]}): ${text}`);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should validate request size for all batch items before spawning", async () => {
    let calls = 0;
    const server = createServer({
      runner: async () => {
        calls += 1;
        return { stdout: '{"ok":true}', stderr: "" };
      },
    });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const oversized = "x".repeat(1024 * 1024 + 100);
      await assert.rejects(
        () =>
          client.callTool({
            name: "gws_command",
            arguments: {
              service: "drive",
              resource: "files",
              method: "delete",
              params: [{ fileId: "ok1" }, { fileId: "ok2" }, { fileId: oversized }],
            },
          }),
        (err) => err.message.includes("Batch item 2") && err.message.includes("maximum serialized size"),
      );
      assert.equal(calls, 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should enforce strict aggregate batch byte cap including headers and separators", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const tmpRoot = join(process.cwd(), "tmp");
    mkdirSync(tmpRoot, { recursive: true });
    const dir = mkdtempSync(join(tmpRoot, "cap-test-"));
    const client = new Client({ name: "cap-test", version: "1.0.0" });
    try {
      const bin = join(dir, "gws");
      writeFileSync(bin, '#!/bin/sh\necho \'{"data":"' + "a".repeat(200) + '"}\'\n');
      chmodSync(bin, 0o755);

      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [new URL("../index.js", import.meta.url).pathname],
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GWS_MAX_BUFFER_SIZE: "512" },
      }));

      const res = await client.callTool({
        name: "gws_command",
        arguments: {
          service: "drive",
          resource: "files",
          method: "get",
          params: Array.from({ length: 12 }, (_, i) => ({ fileId: `f${i}` })),
        },
      });
      const outBytes = Buffer.byteLength(res.content[0].text, "utf8");
      assert.ok(outBytes <= 512, `expected <= 512 bytes, got ${outBytes}: ${res.content[0].text}`);
    } finally {
      await client.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should handle 15,000-level deep JSON with a clear depth marker and no overflow", async () => {
    let deep = '{"leaf":1}';
    for (let i = 0; i < 15000; i += 1) deep = `{"a":${deep}}`;
    const server = createServer({ runner: async () => ({ stdout: deep, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "gws_command",
        arguments: { service: "custom", resource: "deep", method: "get" },
      });
      assert.equal(res.isError, undefined, res.content[0].text);
      assert.ok(res.content[0].text.includes("depth"), `expected depth marker, got: ${res.content[0].text.slice(0, 120)}`);
      assert.ok(res.content[0].text.includes('"leaf":1'));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should preserve unquoted HTML mail links ending with slash", async () => {
    const html = '<p>Visit <a href=https://example.com/>Example</a> and <a href=https://example.org/ title=hi>Two</a> today.</p><script src=https://example.com/>hidden</script>';
    const encoded = Buffer.from(html, "utf8").toString("base64url");
    const mail = JSON.stringify({
      id: "m-slash",
      payload: {
        mimeType: "text/html",
        headers: [
          { name: "Subject", value: "Slash link" },
          { name: "X-Pad", value: "p".repeat(300) },
        ],
        body: { data: encoded },
      },
    });
    const server = createServer({ runner: async () => ({ stdout: mail, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "gws_command",
        arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m-slash" } },
      });
      const text = res.content[0].text;
      assert.ok(text.includes("Example (https://example.com/)"), `missing link in: ${text}`);
      assert.ok(text.includes("Two (https://example.org/)"), `missing second link in: ${text}`);
      assert.ok(!text.includes("hidden"), `script text leaked in: ${text}`);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should fully redact multi-dot ya29 tokens, PKCS#8 keys, and mixed sensitive values", async () => {
    const oauthTail = "SYNTHETIC_PART_123";
    const oauthTok = ["ya29", "c", oauthTail].join(".");
    const keyBody = "fake_pkcs8_body_000";
    const pkcs8Key = `-----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----`;
    const mixVal = "fake-pwd-111";
    const bearerTail = "tok_mix_abc_111";

    assert.equal(redactSensitiveInfo(`tok=${oauthTok}`), "tok=[REDACTED_OAUTH_TOKEN]");
    assert.ok(!redactSensitiveInfo(`tok=${oauthTok}`).includes(oauthTail));
    assert.equal(redactSensitiveInfo(pkcs8Key), "[REDACTED_PRIVATE_KEY]");

    const mixedJson = JSON.stringify({
      password: `${mixVal} Bearer ${bearerTail}`,
      note: `${mixVal} [REDACTED_TOKEN]`,
      secret: `${mixVal} [REDACTED_TOKEN]`,
      key: pkcs8Key,
      tok: oauthTok,
      pad: "z".repeat(300),
    });

    const server = createServer({ runner: async () => ({ stdout: mixedJson, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      for (const raw of [false, true]) {
        const res = await client.callTool({
          name: "gws_command",
          arguments: { service: "custom", resource: "creds", method: "get", raw },
        });
        const text = res.content[0].text;
        for (const forbidden of [oauthTail, keyBody, bearerTail]) {
          assert.ok(!text.includes(forbidden), `raw=${raw} leaked ${forbidden}: ${text}`);
        }
        const jsonPart = raw ? text : text.slice(text.indexOf("\n") + 1);
        const parsed = JSON.parse(jsonPart);
        assert.ok(!parsed.password.includes(mixVal), `raw=${raw} password leaked secret: ${parsed.password}`);
        assert.ok(!parsed.secret.includes(mixVal), `raw=${raw} secret leaked secret: ${parsed.secret}`);
        if (!raw) {
          const match = text.match(/gws_result id="([^"]+)"/);
          if (match) {
            const cached = await client.callTool({ name: "gws_result", arguments: { id: match[1], limit: 20000 } });
            assert.ok(!cached.content[0].text.includes(oauthTail));
            assert.ok(!cached.content[0].text.includes(keyBody));
            assert.ok(!JSON.parse(cached.content[0].text.slice(cached.content[0].text.indexOf("\n") + 1)).password.includes(mixVal));
          }
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should redact secrets joined across Docs text runs and paragraphs in compact view", async () => {
    const splitTok = "SYNTHETIC_SPLIT_BEARER_777";
    const keyLine = "MIIE_SPLIT_KEY_LINE_888";
    const doc = JSON.stringify({
      documentId: "doc-split-sec",
      title: "Split Secrets",
      revisionId: "r1",
      documentStyle: { extra: "d".repeat(300) },
      body: {
        content: [
          {
            paragraph: {
              elements: [
                { textRun: { content: "Authorization: Bearer " } },
                { textRun: { content: `${splitTok}\n` } },
              ],
            },
          },
          { paragraph: { elements: [{ textRun: { content: "-----BEGIN PRIVATE KEY-----\n" } }] } },
          { paragraph: { elements: [{ textRun: { content: `${keyLine}\n` } }] } },
          { paragraph: { elements: [{ textRun: { content: "-----END PRIVATE KEY-----\n" } }] } },
        ],
      },
    });
    const server = createServer({ runner: async () => ({ stdout: doc, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "gws_command",
        arguments: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc-split-sec" } },
      });
      const text = res.content[0].text;
      assert.ok(!text.includes(splitTok), `Docs compact leaked split bearer: ${text}`);
      assert.ok(!text.includes(keyLine), `Docs compact leaked split key: ${text}`);
      assert.ok(text.includes("[REDACTED_TOKEN]"));
      assert.ok(text.includes("[REDACTED_PRIVATE_KEY]"));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should list omitted item indexes in capped batch output", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const tmpRoot = join(process.cwd(), "tmp");
    mkdirSync(tmpRoot, { recursive: true });
    const dir = mkdtempSync(join(tmpRoot, "cap-idx-"));
    const client = new Client({ name: "cap-idx", version: "1.0.0" });
    try {
      const bin = join(dir, "gws");
      writeFileSync(
        bin,
        '#!/bin/sh\ncase "$*" in\n*big*) printf \'{"d":"%0950d"}\\n\' 1;;\n*f0*) printf \'{"ok":"f0"}\\n\';;\n*f3*) printf \'{"ok":"f3"}\\n\';;\n*f4*) printf \'{"ok":"f4"}\\n\';;\nesac\n',
      );
      chmodSync(bin, 0o755);
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [new URL("../index.js", import.meta.url).pathname],
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GWS_MAX_BUFFER_SIZE: "1000" },
      }));
      const res = await client.callTool({
        name: "gws_command",
        arguments: {
          service: "drive",
          resource: "files",
          method: "get",
          params: [{ fileId: "f0" }, { fileId: "big1" }, { fileId: "big2" }, { fileId: "f3" }, { fileId: "f4" }],
        },
      });
      const text = res.content[0].text;
      assert.ok(Buffer.byteLength(text, "utf8") <= 1000, `exceeded 1000 bytes: ${Buffer.byteLength(text, "utf8")}`);
      assert.ok(text.includes("items 1,2 omitted"), `expected omitted indexes 1,2 in: ${text}`);
      assert.ok(text.includes("f0") && text.includes("f3") && text.includes("f4"), `missing kept items: ${text}`);
    } finally {
      await client.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should name dropped keys dynamically, show requested Drive fields, join inline Gmail text, and preserve Docs elements", async () => {
    // 1) Drive list: show requested fields, name unrequested dropped keys
    const driveData = JSON.stringify({
      kind: "drive#fileList",
      files: Array.from({ length: 4 }, (_, i) => ({
        id: `d${i}`,
        name: `File ${i}`,
        mimeType: "text/plain",
        parents: [`parent-${i}`],
        md5Checksum: `md5-${i}`,
        trashed: false,
      })),
    });
    // 2) Calendar list: name actual dropped keys
    const calData = JSON.stringify({
      nextSyncToken: "sync-1",
      timeZone: "UTC",
      items: [
        {
          id: "e1",
          start: { dateTime: "2027-01-01T10:00:00Z" },
          end: { dateTime: "2027-01-01T11:00:00Z" },
          summary: "Standup",
          description: "Daily notes ".repeat(20),
          recurringEventId: "rec-1",
          attachments: [{ fileId: "att-1" }],
        },
      ],
    });
    // 3) +triage: name actual dropped keys
    const triageData = JSON.stringify({
      query: "in:inbox",
      resultSizeEstimate: 42,
      extraTop: "x".repeat(200),
      messages: [{ id: "t1", date: "2027-01-01", from: "a@example.com", subject: "Hi", snippet: "preview" }],
    });
    // 4) Gmail: join all inline text/plain parts, ignore attachment text/plain
    const p1 = Buffer.from("PART_ONE_TEXT", "utf8").toString("base64url");
    const p2 = Buffer.from("PART_TWO_TEXT", "utf8").toString("base64url");
    const attText = Buffer.from("ATTACHMENT_BODY_NOT_INLINE", "utf8").toString("base64url");
    const gmailData = JSON.stringify({
      id: "gm-multi",
      historyId: "12345",
      customField: "drop-me",
      payload: {
        mimeType: "multipart/mixed",
        headers: [{ name: "Subject", value: "Multi" }, { name: "X-Extra", value: "e".repeat(200) }],
        parts: [
          { mimeType: "text/plain", body: { data: p1 } },
          { mimeType: "text/plain", body: { data: p2 } },
          { filename: "notes.txt", mimeType: "text/plain", body: { data: attText, size: 26, attachmentId: "a1" } },
        ],
      },
    });
    // 5) Docs: person chip, rich link, inline image, footnote reference & footnotes
    const docsData = JSON.stringify({
      documentId: "doc-rich",
      title: "Rich Doc",
      revisionId: "r2",
      namedStyles: { pad: "s".repeat(300) },
      body: {
        content: [
          {
            paragraph: {
              elements: [
                { textRun: { content: "Owner: " } },
                { person: { personProperties: { name: "Dana", email: "dana@example.com" } } },
                { textRun: { content: " Link: " } },
                { richLink: { richLinkProperties: { title: "Spec", uri: "https://example.com/spec" } } },
                { textRun: { content: " Img: " } },
                { inlineObjectElement: { inlineObjectId: "kix.img1" } },
                { footnoteReference: { footnoteNumber: "1" } },
                { textRun: { content: "\n" } },
              ],
            },
          },
        ],
      },
      footnotes: {
        fn1: { content: [{ paragraph: { elements: [{ textRun: { content: "Footnote text here\n" } }] } }] },
      },
    });

    const cases = [
      { out: driveData, args: { service: "drive", resource: "files", method: "list", params: { fields: "files(id,name,md5Checksum)" } }, must: ["md5-0", "parents", "trashed"] },
      { out: calData, args: { service: "calendar", resource: "events", method: "list", params: { calendarId: "primary" } }, must: ["description", "recurringEventId", "attachments", "nextSyncToken", "timeZone"] },
      { out: triageData, args: { service: "gmail", method: "+triage", params: { query: "in:inbox" } }, must: ["extraTop", "snippet", "query", "resultSizeEstimate"] },
      { out: gmailData, args: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "gm-multi" } }, must: ["PART_ONE_TEXT", "PART_TWO_TEXT", "customField"], mustNot: ["ATTACHMENT_BODY_NOT_INLINE"] },
      { out: docsData, args: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc-rich" } }, must: ["Dana <dana@example.com>", "[Spec](https://example.com/spec)", "kix.img1", "[^1]", "Footnote text here", "namedStyles"] },
    ];

    const failures = [];
    for (const c of cases) {
      const server = createServer({ runner: async () => ({ stdout: c.out, stderr: "" }) });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const res = await client.callTool({ name: "gws_command", arguments: c.args });
        const text = res.content[0].text;
        for (const m of c.must) {
          if (!text.includes(m)) failures.push(`${c.args.service} ${c.args.method} missing ${m}: ${text}`);
        }
        for (const f of c.mustNot || []) {
          if (text.includes(f)) failures.push(`${c.args.service} ${c.args.method} unexpectedly included ${f}: ${text}`);
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
    assert.deepEqual(failures, []);
  });

  it("should withhold Gmail FULL text parts with invalid UTF-8 bytes", async () => {
    const rawWithUrlChars = Buffer.from([0xfb, 0xff, 0xfe, 0x42, 0x65, 0x61, 0x72, 0x65, 0x72, 0x20, 0x73, 0x65, 0x63, 0x31]);
    const paddedUrlData = `${rawWithUrlChars.toString("base64url")}==`;
    assert.ok(paddedUrlData.includes("-") || paddedUrlData.includes("_"));

    const msg = JSON.stringify({
      id: "m-b64url",
      payload: { mimeType: "text/plain", body: { data: paddedUrlData } },
    });
    const server = createServer({ runner: async () => ({ stdout: msg, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "gws_command",
        arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m-b64url" }, raw: true },
      });
      const body = JSON.parse(res.content[0].text).payload.body;
      assert.equal(body.data, undefined);
      assert.equal(body.withheld, true);
      assert.equal(body.reason, "unreadable or unsupported charset");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should compact gws_schema while preserving supported values", async () => {
    const rawSchema = JSON.stringify({
      httpMethod: "POST",
      description: "Creates a permission. More details follow.",
      parameters: {
        fileId: { type: "string", location: "path", required: true },
        sendNotificationEmail: { type: "boolean", location: "query", required: false },
      },
      requestBody: {
        schema: {
          properties: {
            role: {
              type: "string",
              description: "The role granted. Supported values include: * `owner` * `writer` * `commenter` * `reader`",
            },
          },
        },
      },
    });
    const server = createServer({ runner: async () => ({ stdout: rawSchema, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({ name: "gws_schema", arguments: { endpoint: "drive.permissions.create" } });
    const text = res.content[0].text;
    assert.ok(text.includes("commenter"));
    assert.ok(text.includes("writer"));
    assert.ok(text.includes("fileId"));

    await client.close();
    await server.close();
  });

  it("should not redact across table cell boundaries when a cell ends with Bearer", async () => {
    const cases = [
      {
        out: JSON.stringify({
          messages: [
            { id: "m1", date: "2027-01-01", from: "a@example.com", subject: "The Ring Bearer", extra: "x".repeat(200) },
            { id: "m2-next-id", date: "2027-01-02", from: "b@example.com", subject: "Follow-up" },
          ],
        }),
        args: { service: "gmail", method: "+triage", params: { query: "in:inbox" } },
        must: ["The Ring Bearer", "m2-next-id"],
      },
      {
        out: JSON.stringify({
          files: Array.from({ length: 3 }, (_, i) => ({
            id: `f${i}`,
            name: i === 0 ? "The Ring Bearer" : `Doc ${i}`,
            mimeType: "application/pdf",
            description: "pad".repeat(80),
          })),
        }),
        args: { service: "drive", resource: "files", method: "list", params: { q: "trashed=false" } },
        must: ["The Ring Bearer", "application/pdf"],
      },
      {
        out: JSON.stringify({
          items: [
            {
              id: "ev1",
              start: { dateTime: "2027-01-01T10:00:00Z" },
              end: { dateTime: "2027-01-01T11:00:00Z" },
              summary: "The Ring Bearer",
              location: "Room 42",
              description: "pad".repeat(80),
            },
          ],
        }),
        args: { service: "calendar", resource: "events", method: "list", params: { calendarId: "primary" } },
        must: ["The Ring Bearer", "Room 42"],
      },
      {
        out: JSON.stringify({
          range: "Sheet1!A1:B2",
          values: [
            ["The Ring Bearer", "CELL_AFTER_BEARER"],
            ["row2", "x".repeat(200)],
          ],
        }),
        args: { service: "sheets", resource: "spreadsheets", subResource: "values", method: "get", params: { spreadsheetId: "s1", range: "Sheet1!A1:B2" } },
        must: ["The Ring Bearer", "CELL_AFTER_BEARER"],
      },
    ];
    for (const c of cases) {
      const server = createServer({ runner: async () => ({ stdout: c.out, stderr: "" }) });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const res = await client.callTool({ name: "gws_command", arguments: c.args });
        const text = res.content[0].text;
        assert.ok(!text.includes("[REDACTED_TOKEN]"), `${c.args.service} falsely redacted cell boundary: ${text}`);
        for (const m of c.must) {
          assert.ok(text.includes(m), `${c.args.service} missing ${m}: ${text}`);
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  it("should redact split Docs token suffixes when the first run was already redacted", async () => {
    const doc = JSON.stringify({
      documentId: "doc-split-suffix",
      title: "Split Suffix",
      revisionId: "r1",
      documentStyle: { extra: "d".repeat(300) },
      body: {
        content: [
          {
            paragraph: {
              elements: [
                { textRun: { content: "Bearer abc" } },
                { textRun: { content: "SECRET3\n" } },
              ],
            },
          },
          {
            paragraph: {
              elements: [
                { textRun: { content: "ya29.c.abc" } },
                { textRun: { content: "SECRET4\n" } },
              ],
            },
          },
        ],
      },
    });
    const server = createServer({ runner: async () => ({ stdout: doc, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "gws_command",
        arguments: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc-split-suffix" } },
      });
      const text = res.content[0].text;
      assert.ok(!text.includes("SECRET3"), `Docs compact leaked SECRET3: ${text}`);
      assert.ok(!text.includes("SECRET4"), `Docs compact leaked SECRET4: ${text}`);
      assert.ok(text.includes("Bearer [REDACTED_TOKEN]"), `missing redacted bearer marker: ${text}`);
      assert.ok(text.includes("[REDACTED_OAUTH_TOKEN]"), `missing redacted oauth marker: ${text}`);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should redact unterminated BEGIN lines linearly and still redact following complete keys", () => {
    const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const end = ["-----END", "PRIVATE KEY-----"].join(" ");
    const line = `${begin}\n`;
    const big = line.repeat(Math.ceil((875 * 1024) / line.length));
    const start = Date.now();
    const out = redactSensitiveInfo(big);
    const elapsedMs = Date.now() - start;
    assert.ok(elapsedMs < 2000, `unterminated BEGIN scan took too long: ${elapsedMs}ms`);
    assert.equal(out.length, big.length);

    const mixed = `${line}not a real key\n${line}REAL_KEY_DATA\n${end}\n`;
    const redactedMixed = redactSensitiveInfo(mixed);
    assert.ok(!redactedMixed.includes("REAL_KEY_DATA"), `key after unterminated BEGIN leaked: ${redactedMixed}`);
    assert.ok(redactedMixed.includes("[REDACTED_PRIVATE_KEY]"));
  });

  it("should treat HTML as duplicate only inside multipart/alternative and name skipped MIME types", async () => {
    const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
    const pad = "x".repeat(200);
    const cases = [
      {
        name: "mixed keeps html alongside plain",
        msg: {
          id: "gm-mix",
          payload: {
            mimeType: "multipart/mixed",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("PLAIN_PART") } },
              { mimeType: "text/html", body: { data: b64("<p>HTML_SEPARATE_PART</p>") } },
            ],
          },
        },
        must: ["PLAIN_PART", "HTML_SEPARATE_PART"],
        mustNot: ["HTML duplicate"],
      },
      {
        name: "alternative drops html duplicate",
        msg: {
          id: "gm-alt",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("ALT_PLAIN") } },
              { mimeType: "text/html", body: { data: b64("<p>ALT_HTML_DUP</p>") } },
            ],
          },
        },
        must: ["ALT_PLAIN", "HTML duplicate"],
        mustNot: ["ALT_HTML_DUP"],
      },
      {
        name: "alternative with multipart/related drops nested html duplicate and keeps attachment",
        msg: {
          id: "gm-alt-rel",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("REL_PLAIN") } },
              {
                mimeType: "multipart/related",
                parts: [
                  { mimeType: "text/html", body: { data: b64("<p>REL_HTML_DUP</p>") } },
                  { filename: "logo.png", mimeType: "image/png", body: { size: 123, attachmentId: "img1" } },
                ],
              },
            ],
          },
        },
        must: ["REL_PLAIN", "HTML duplicate", "logo.png"],
        mustNot: ["REL_HTML_DUP"],
      },
      {
        name: "inline text/calendar is named in omission notice",
        msg: {
          id: "gm-cal",
          payload: {
            mimeType: "multipart/mixed",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("INVITE_TEXT") } },
              { mimeType: "text/calendar", body: { data: b64("BEGIN:VCALENDAR\r\nSUMMARY:Sync\r\nEND:VCALENDAR") } },
            ],
          },
        },
        must: ["INVITE_TEXT", "text/calendar"],
      },
      {
        name: "alternative with mixed child keeps independent html in selected branch",
        msg: {
          id: "gm-alt-mix",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              {
                mimeType: "multipart/mixed",
                parts: [
                  { mimeType: "text/plain", body: { data: b64("ALT_MIX_PLAIN") } },
                  { mimeType: "text/html", body: { data: b64("<p>ALT_MIX_INDEP_HTML</p>") } },
                ],
              },
              { mimeType: "text/html", body: { data: b64("<p>ALT_MIX_DUP_HTML</p>") } },
            ],
          },
        },
        must: ["ALT_MIX_PLAIN", "ALT_MIX_INDEP_HTML", "HTML duplicate"],
        mustNot: ["ALT_MIX_DUP_HTML"],
      },
      {
        name: "mixed with alternative child keeps outer html and drops inner html duplicate",
        msg: {
          id: "gm-mix-alt",
          payload: {
            mimeType: "multipart/mixed",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              {
                mimeType: "multipart/alternative",
                parts: [
                  { mimeType: "text/plain", body: { data: b64("MIX_ALT_PLAIN") } },
                  { mimeType: "text/html", body: { data: b64("<p>MIX_ALT_DUP_HTML</p>") } },
                ],
              },
              { mimeType: "text/html", body: { data: b64("<p>MIX_ALT_OUTER_HTML</p>") } },
            ],
          },
        },
        must: ["MIX_ALT_PLAIN", "MIX_ALT_OUTER_HTML", "HTML duplicate"],
        mustNot: ["MIX_ALT_DUP_HTML"],
      },
      {
        name: "three levels deep preserves independent html at each level and drops duplicates",
        msg: {
          id: "gm-deep3",
          payload: {
            mimeType: "multipart/mixed",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              {
                mimeType: "multipart/alternative",
                parts: [
                  {
                    mimeType: "multipart/mixed",
                    parts: [
                      { mimeType: "text/plain", body: { data: b64("DEEP_PLAIN_1") } },
                      {
                        mimeType: "multipart/alternative",
                        parts: [
                          { mimeType: "text/plain", body: { data: b64("DEEP_PLAIN_2") } },
                          { mimeType: "text/html", body: { data: b64("<p>DEEP_DUP_INNER</p>") } },
                        ],
                      },
                      { mimeType: "text/html", body: { data: b64("<p>DEEP_INDEP_INNER</p>") } },
                    ],
                  },
                  { mimeType: "text/html", body: { data: b64("<p>DEEP_DUP_ALT</p>") } },
                ],
              },
              { mimeType: "text/html", body: { data: b64("<p>DEEP_INDEP_OUTER</p>") } },
            ],
          },
        },
        must: ["DEEP_PLAIN_1", "DEEP_PLAIN_2", "DEEP_INDEP_INNER", "DEEP_INDEP_OUTER", "HTML duplicate"],
        mustNot: ["DEEP_DUP_INNER", "DEEP_DUP_ALT"],
      },
      {
        name: "empty plain part falls back to html without reporting HTML duplicate",
        msg: {
          id: "gm-empty-plain",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("   \n  ") } },
              { mimeType: "text/html", body: { data: b64("<p>FALLBACK_HTML_ONLY</p>") } },
            ],
          },
        },
        must: ["FALLBACK_HTML_ONLY"],
        mustNot: ["HTML duplicate"],
      },
      {
        name: "two plain branches name the discarded alternative text/plain body",
        msg: {
          id: "gm-two-plain",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("FIRST_PLAIN") } },
              { mimeType: "text/plain", body: { data: b64("SECOND_PLAIN_BODY") } },
            ],
          },
        },
        must: ["FIRST_PLAIN", "alternative body text/plain, 17 B"],
        mustNot: ["SECOND_PLAIN_BODY", "HTML duplicate"],
      },
      {
        name: "discarded multipart/mixed branch names its bodies instead of HTML duplicate",
        msg: {
          id: "gm-disc-mixed",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("WINNING_PLAIN") } },
              {
                mimeType: "multipart/mixed",
                parts: [
                  { mimeType: "text/html", body: { data: b64("<p>DISC_MIX_HTML</p>") } },
                  { mimeType: "text/html", body: { data: b64("<p>DISC_MIX_HTML_2</p>") } },
                ],
              },
            ],
          },
        },
        must: ["WINNING_PLAIN", "alternative body text/html,"],
        mustNot: ["DISC_MIX_HTML", "HTML duplicate"],
      },
      {
        name: "discarded second html branch with no plain text is not labeled HTML duplicate",
        msg: {
          id: "gm-two-html",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/html", body: { data: b64("<p>FIRST_HTML</p>") } },
              { mimeType: "text/html", body: { data: b64("<p>SECOND_HTML_ALT</p>") } },
            ],
          },
        },
        must: ["FIRST_HTML", "alternative body text/html,"],
        mustNot: ["SECOND_HTML_ALT", "HTML duplicate"],
      },
    ];
    for (const c of cases) {
      const server = createServer({ runner: async () => ({ stdout: JSON.stringify(c.msg), stderr: "" }) });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const res = await client.callTool({
          name: "gws_command",
          arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: c.msg.id } },
        });
        const text = res.content[0].text;
        for (const m of c.must) assert.ok(text.includes(m), `${c.name}: missing ${m} in ${text}`);
        for (const m of c.mustNot || []) assert.ok(!text.includes(m), `${c.name}: unexpectedly had ${m} in ${text}`);
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  it("should handle Drive field subpaths/slashes, name dropped owner and Calendar timeZone fields, and keep Docs date chips", async () => {
    const driveData = JSON.stringify({
      files: Array.from({ length: 3 }, (_, i) => ({
        id: `d${i}`,
        name: `File ${i}`,
        parents: [`parent-${i}`],
        capabilities: { canEdit: i === 0 },
        owners: [{ displayName: "Dana", emailAddress: "dana@example.com", permissionId: `perm-${i}` }],
        extra: "e".repeat(120),
      })),
    });
    const calData = JSON.stringify({
      items: [
        {
          id: "e1",
          start: { dateTime: "2027-01-01T10:00:00Z", timeZone: "Europe/Bucharest" },
          end: { dateTime: "2027-01-01T11:00:00Z", timeZone: "Europe/Bucharest" },
          summary: "Standup",
          description: "pad".repeat(80),
        },
      ],
    });
    const docsData = JSON.stringify({
      documentId: "doc-date",
      title: "Date Doc",
      revisionId: "r1",
      namedStyles: { pad: "s".repeat(250) },
      body: {
        content: [
          {
            paragraph: {
              elements: [
                { textRun: { content: "Due: " } },
                { dateElement: { dateElementProperties: { displayText: "Jan 15, 2027", timestamp: "2027-01-15T00:00:00Z" } } },
                { textRun: { content: "\n" } },
              ],
            },
          },
        ],
      },
    });
    const cases = [
      {
        out: driveData,
        args: { service: "drive", resource: "files", method: "list", params: { fields: "files(id,capabilities/canEdit)" } },
        must: ["capabilities", '{"canEdit":true}'],
      },
      {
        out: driveData,
        args: { service: "drive", resource: "files", method: "list", params: { fields: "files/id,files/parents" } },
        must: ["parents", "parent-0"],
      },
      {
        out: driveData,
        args: { service: "drive", resource: "files", method: "list", params: { fields: "files(id,owners(permissionId))" } },
        must: ["owners.permissionId"],
      },
      {
        out: calData,
        args: { service: "calendar", resource: "events", method: "list", params: { calendarId: "primary" } },
        must: ["start/end.timeZone"],
      },
      {
        out: docsData,
        args: { service: "docs", resource: "documents", method: "get", params: { documentId: "doc-date" } },
        must: ["Jan 15, 2027"],
      },
    ];
    for (const c of cases) {
      const server = createServer({ runner: async () => ({ stdout: c.out, stderr: "" }) });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const res = await client.callTool({ name: "gws_command", arguments: c.args });
        const text = res.content[0].text;
        for (const m of c.must) assert.ok(text.includes(m), `${c.args.service} missing ${m} in ${text}`);
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  it("should strip deeply nested and adjacent HTML links linearly and skip nested unselected alternative HTML", async () => {
    const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
    const nestedHtml = '<a href="https://example.com/a">'.repeat(8000) + "hi" + "</a>".repeat(8000);
    const url = "https://example.com/a";
    const adjHtml = `<a href="${url}">${url}</a>`.repeat(8000);
    const pad = "p".repeat(200);
    const cases = [
      {
        name: "unselected alternative branch",
        msg: {
          id: "gm-slow-alt",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("PLAIN_FAST") } },
              { mimeType: "text/html", body: { data: b64(nestedHtml) } },
            ],
          },
        },
        must: ["PLAIN_FAST", "HTML duplicate"],
        mustNot: ["https://example.com/a"],
        maxMs: 350,
      },
      {
        name: "outer alternative discards nested alternative without rendering HTML",
        msg: {
          id: "gm-slow-nested-alt",
          payload: {
            mimeType: "multipart/alternative",
            headers: [{ name: "X-Pad", value: pad }],
            parts: [
              { mimeType: "text/plain", body: { data: b64("OUTER_PLAIN_FAST") } },
              {
                mimeType: "multipart/alternative",
                parts: [
                  { mimeType: "text/plain", body: { data: b64("   ") } },
                  { mimeType: "text/html", body: { data: b64(adjHtml) } },
                ],
              },
            ],
          },
        },
        must: ["OUTER_PLAIN_FAST", "HTML duplicate"],
        mustNot: ["https://example.com/a"],
        maxMs: 120,
      },
      {
        name: "kept html-only branch (8000 nested links)",
        msg: {
          id: "gm-slow-html",
          payload: {
            mimeType: "text/html",
            headers: [{ name: "X-Pad", value: pad }],
            body: { data: b64(nestedHtml) },
          },
        },
        must: ["hi (https://example.com/a)"],
        mustNot: ["HTML duplicate"],
        maxMs: 350,
      },
      {
        name: "kept html-only branch (8000 adjacent same-length links)",
        msg: {
          id: "gm-slow-adj",
          payload: {
            mimeType: "text/html",
            headers: [{ name: "X-Pad", value: pad }],
            body: { data: b64(adjHtml) },
          },
        },
        must: [url],
        mustNot: [`${url} (${url})`, "HTML duplicate"],
        maxMs: 120,
      },
    ];
    for (const c of cases) {
      const server = createServer({ runner: async () => ({ stdout: JSON.stringify(c.msg), stderr: "" }) });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const t0 = performance.now();
        const res = await client.callTool({
          name: "gws_command",
          arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: c.msg.id } },
        });
        const elapsedMs = performance.now() - t0;
        const text = res.content[0].text;
        assert.ok(elapsedMs < c.maxMs, `${c.name} took too long: ${elapsedMs.toFixed(1)}ms (limit ${c.maxMs}ms)`);
        for (const m of c.must) assert.ok(text.includes(m), `${c.name}: missing ${m}`);
        for (const m of c.mustNot) assert.ok(!text.includes(m), `${c.name}: unexpectedly had ${m}`);
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  it("should accept only exact canonical REDACTED markers in sensitive fields", () => {
    assert.equal(
      redactSensitiveInfo(JSON.stringify({ password: "[REDACTED_SECRETL]" })),
      '{"password":"[REDACTED_SENSITIVE_VALUE]"}',
    );
    assert.equal(
      redactSensitiveInfo(JSON.stringify({ password: "[redacted_token]" })),
      '{"password":"[REDACTED_SENSITIVE_VALUE]"}',
    );
    assert.equal(
      redactSensitiveInfo(JSON.stringify({ authorization: "Bearer [REDACTED_TOKEN]", token: "[REDACTED_TOKEN]" })),
      '{"authorization":"Bearer [REDACTED_TOKEN]","token":"[REDACTED_TOKEN]"}',
    );
  });

  it("should report the version of package.json", async () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const server = createServer();
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      assert.equal(client.getServerVersion()?.version, version);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should return isError when a runner rejects with null", async () => {
    const server = createServer({ runner: async () => { throw null; } });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const single = await client.callTool({
        name: "gws_auth_status",
        arguments: {},
      });
      assert.equal(single.isError, true);
      assert.equal(single.content[0].text, "null");

      const batch = await client.callTool({
        name: "gws_command",
        arguments: {
          service: "gmail",
          resource: "users",
          subResource: "messages",
          method: "get",
          params: [{ id: "m1" }],
        },
      });
      assert.equal(batch.isError, true);
      assert.ok(batch.content[0].text.includes("[item 0] ERROR: null"));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("should withhold Gmail raw mail (clean, malformed, nested) in compact, raw, and gws_result", async () => {
    const callG = async (stdout, args) => {
      const server = createServer({ runner: async () => ({ stdout, stderr: "" }) });
      const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try { return (await client.callTool({ name: "gws_command", arguments: args })).content[0].text; }
      finally { await Promise.all([client.close(), server.close()]); }
    };
    const cleanRaw = Buffer.from("From: a@example.com\r\nSubject: Lunch\r\n\r\nSee you at noon.").toString("base64url");
    const malRaw = "!!!not-base64!!!";
    const getRaw = { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m1", format: "raw" } };
    const compact = await callG(JSON.stringify({ kind: "gmail#message", etag: "e".repeat(120), id: "m1", threadId: "t1", raw: cleanRaw }), getRaw);
    assert.ok(!compact.includes(cleanRaw) && compact.includes("withheld") && compact.includes('"threadId":"t1"'));
    const idMatch = /gws_result id="([^"]+)"/.exec(compact);
    assert.ok(idMatch, `expected gws_result id in ${compact}`);
    const server = createServer({ runner: async () => ({ stdout: JSON.stringify({ kind: "gmail#message", etag: "e".repeat(120), id: "m1", threadId: "t1", raw: cleanRaw }), stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = (await client.callTool({ name: "gws_command", arguments: getRaw })).content[0].text;
      const cid = /gws_result id="([^"]+)"/.exec(res)?.[1];
      assert.ok(cid);
      const cached = (await client.callTool({ name: "gws_result", arguments: { id: cid, limit: 4000 } })).content[0].text;
      assert.ok(!cached.includes(cleanRaw) && cached.includes('"withheld":true'));
    } finally { await Promise.all([client.close(), server.close()]); }

    const rawOut = JSON.parse(await callG(JSON.stringify({ id: "m1", threadId: "t1", raw: cleanRaw }), { ...getRaw, raw: true }));
    assert.equal(rawOut.raw, undefined);
    assert.equal(rawOut.withheld, true);
    assert.equal(rawOut.threadId, "t1");
    assert.ok(rawOut.notice.includes("withheld"));

    const malOut = JSON.parse(await callG(JSON.stringify({ id: "m-mal", raw: malRaw }), { ...getRaw, raw: true }));
    assert.equal(malOut.raw, undefined);
    assert.equal(malOut.withheld, true);

    const threadOut = JSON.parse(await callG(JSON.stringify({ id: "th1", messages: [{ id: "m2", raw: cleanRaw }] }), { service: "gmail", resource: "users", subResource: "threads", method: "get", params: { userId: "me", id: "th1" }, raw: true }));
    assert.equal(threadOut.messages[0].raw, undefined);
    assert.equal(threadOut.messages[0].withheld, true);
  });

  it("should inspect Gmail FULL parts, withhold bad/rfc822/unreadable parts, and keep alt notices separate", async () => {
    const s = "SYNTH_FULL_2";
    const jsonEnc = Buffer.from(JSON.stringify({ access_token: s })).toString("base64url");
    const rfcEnc = Buffer.from("From: a@example.com\r\n\r\nClean nested").toString("base64url");
    const beNoBom = Buffer.from(`Bearer ${s}`, "utf16le"); beNoBom.swap16();
    const badUtf8 = Buffer.from([0xc3, 0x28]).toString("base64url");
    const cleanPlain = Buffer.from("Plain clean body").toString("base64url");
    const secretHtml = Buffer.from(`<p>Bearer ${s}</p>`).toString("base64url");
    const cleanPdf = Buffer.from("%PDF-1.4").toString("base64url");
    const apiB64 = Buffer.from(Buffer.from(`Bearer ${s}`).toString("base64")).toString("base64url");
    const msg = JSON.stringify({
      id: "m-full",
      payload: {
        mimeType: "multipart/mixed",
        headers: [{ name: "Subject", value: "Our basic plan" }, { name: "Authorization", value: `Basic ${s}` }],
        parts: [
          {
            mimeType: "multipart/alternative",
            parts: [
              { mimeType: "text/plain", body: { data: cleanPlain, size: 16 } },
              { mimeType: "text/html", body: { data: secretHtml, size: 10 + s.length } },
            ],
          },
          { mimeType: "application/json", filename: "c.json", body: { data: jsonEnc, size: 20 } },
          { mimeType: "message/rfc822", body: { data: rfcEnc, size: 30 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset=UTF-16" }], body: { data: beNoBom.toString("base64url"), size: beNoBom.length } },
          { mimeType: "text/plain", body: { data: badUtf8, size: 2 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset=bogus-cs" }], body: { data: cleanPlain, size: 16 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: 'text/plain; name="note-charset=utf-8.txt"; charset=UTF-16LE' }], body: { data: Buffer.from(`Bearer ${s}`, "utf16le").toString("base64url"), size: 20 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: 'text/plain; name="a;charset=utf-8.txt"; charset="UTF-16LE"' }], body: { data: Buffer.from(`Bearer ${s}`, "utf16le").toString("base64url"), size: 20 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset=utf-8; charset=utf-16le" }], body: { data: cleanPlain, size: 16 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset" }], body: { data: cleanPlain, size: 16 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset; name=note.txt" }], body: { data: cleanPlain, size: 16 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset utf-16le" }], body: { data: cleanPlain, size: 16 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Type", value: `text/plain${";x".repeat(5000)}; format=flowed` }], body: { data: cleanPlain, size: 16 } },
          { mimeType: "text/plain", headers: [{ name: "Content-Transfer-Encoding", value: "base64" }], body: { data: apiB64, size: 20 } },
          { mimeType: "application/pdf", filename: "a.pdf", body: { data: cleanPdf, size: 8 } },
        ],
      },
    });
    const server = createServer({ runner: async () => ({ stdout: msg, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const compactText = (await client.callTool({ name: "gws_command", arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m-full" } } })).content[0].text;
      const compactJson = JSON.parse(compactText.slice(compactText.indexOf("\n") + 1));
      const raw = JSON.parse((await client.callTool({ name: "gws_command", arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m-full" }, raw: true } })).content[0].text);
      assert.ok(!compactText.includes(s));
      assert.equal(compactJson.body, `Plain clean body\n\nPlain clean body\n\n${Buffer.from(apiB64, "base64url").toString("utf8")}`);
      assert.ok(compactJson.withheldParts.length >= 10);
      assert.ok(compactJson.attachments.some((a) => a.filename === "c.json" && a.withheld === true));
      const cid = /gws_result id="([^"]+)"/.exec(compactText)?.[1];
      assert.ok(cid);
      const cached = (await client.callTool({ name: "gws_result", arguments: { id: cid, limit: 10000 } })).content[0].text;
      assert.ok(!cached.includes(s) && cached.includes("withheld"));
      assert.equal(raw.payload.headers[1].value, "[REDACTED_SENSITIVE_VALUE]");
      assert.equal(raw.payload.parts[0].parts[0].body.data, cleanPlain);
      assert.equal(raw.payload.parts[0].parts[1].body.withheld, true);
      for (const idx of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
        assert.equal(raw.payload.parts[idx].body.data, undefined);
        assert.equal(raw.payload.parts[idx].body.withheld, true);
        assert.equal(raw.payload.parts[idx].body.size, 0);
      }
      assert.equal(raw.payload.parts[12].body.data, cleanPlain);
      assert.equal(raw.payload.parts[13].body.data, apiB64);
      assert.equal(raw.payload.parts[14].body.data, cleanPdf);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("should redact HTML Bearer tokens (incl. >512-char href, İ, and short lowercase), Proxy-Authorization, and short Basic creds", async () => {
    const synth = "SYNTH_TOK_3";
    const longUrl = "https://example.com/" + "a".repeat(600);
    for (const sample of [
      `Bearer&nbsp;${synth}`,
      `Bearer&#160;${synth}`,
      `Bearer <b>${synth}</b>`,
      `Bearer<span title="2 > 1">${synth}</span>`,
      `Bearer<wbr/>${synth}`,
      `Bearer<a href="${longUrl}">${synth}</a>`,
      `İ Bearer ${synth}`,
      `<b>Bearer</b> <b>${synth}</b>`,
      `Bearer secret`,
      `Bearer abcdef`,
      `Bearer of`,
      `Bearer of.`,
      `Bearer of\nNext`,
      `Authorization: Bearer of news`,
      `Authorization: Bearer abc`,
      `Proxy-Authorization: Bearer mytoken`,
      `Proxy-Authorization: Basic Zm9v`,
      `Proxy-Authorization: Basic ${synth}`,
      `Error: Authorization: Basic ${synth}`,
      `Error: Authorization: Basic dXNlcjpwYXNz`,
      `Error: Authorization: Basic Zm9v`,
      `Error: Authorization: Basic secret`,
    ]) {
      const out = redactSensitiveInfo(sample);
      assert.ok(out.includes("[REDACTED_TOKEN]") && !out.includes(synth) && !out.includes("Zm9v") && !out.includes("secret") && !out.includes("abcdef") && !out.includes("mytoken"), `failed: ${sample.slice(0, 40)} -> ${out}`);
      assert.equal(redactSensitiveInfo(out), out);
    }
    assert.ok(!redactSensitiveInfo(JSON.stringify({ "proxy-authorization": "Basic Zm9v" })).includes("Zm9v"));
    const pMsg = JSON.stringify({ id: "m-px", payload: { headers: [{ name: "Proxy-Authorization", value: "Basic Zm9v" }], mimeType: "text/plain", body: { data: Buffer.from("clean").toString("base64url"), size: 5 } } });
    const server = createServer({ runner: async () => ({ stdout: pMsg, stderr: "" }) });
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const rawText = (await client.callTool({ name: "gws_command", arguments: { service: "gmail", resource: "users", subResource: "messages", method: "get", params: { userId: "me", id: "m-px" }, raw: true } })).content[0].text;
      assert.ok(!rawText.includes("Zm9v"), `Proxy-Authorization leaked: ${rawText}`);
      assert.equal(JSON.parse(rawText).payload.headers[0].value, "[REDACTED_SENSITIVE_VALUE]");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
    for (const clean of [
      "Upgrade to our basic plan or contact Basic auth support.",
      "Authorization: Basic Authentication.",
      "Authorization: Basic Authentication",
      "Proxy-Authorization: Basic Authentication.",
      "<b>bearer</b> of news",
      "bearer of news",
      "<p>The Ring Bearer</p><p>Next</p><td>End Bearer</td><td>Cell</td>",
      "bearer<a " + "/><a ".repeat(1000) + "!",
    ]) {
      assert.equal(redactSensitiveInfo(clean), clean);
    }
  });

  it("should redact embedded/escaped/truncated JSON, keep 65 logs/CSS intact, preserve CRLF, and hide capped stderr", async () => {
    const s = "SYNTH_JSON_4";
    const inner = JSON.stringify({ access_token: s });
    assert.ok(!redactSensitiveInfo(JSON.stringify({ body: inner, snippet: inner })).includes(s));
    assert.ok(!redactSensitiveInfo(`CLI error: payload=\"${inner.replaceAll('"', '\\"')}\"`).includes(s));
    assert.ok(!redactSensitiveInfo(`Error: "{\n  \"credentials\": {\n    \"nested\": \"${s}\"\n  }\n}"`).includes(s));
    assert.ok(!redactSensitiveInfo(`prefix [{"credentials":{"custom":"${s}"}}]`).includes(s));
    assert.ok(!redactSensitiveInfo(`.a{ "x":; }`.repeat(80) + ` {"credentials":{"nested":"${s}"}}`).includes(s));
    assert.ok(!redactSensitiveInfo(`Error: {"access_token":"${s}`).includes(s));
    assert.ok(!redactSensitiveInfo(`Error: {\"client_secret\":\"${s}`).includes(s));
    assert.equal(redactSensitiveInfo(`Error: client_secret=${s}&grant_type=refresh_token`), "Error: client_secret=[REDACTED_SENSITIVE_VALUE]&grant_type=refresh_token");
    assert.ok(!redactSensitiveInfo(`Error: client_secret=[REDACTED_SENSITIVE_VALUE]${s}`).includes(s));
    const css = ".a{ color:red }".repeat(80);
    assert.ok(!redactSensitiveInfo(`${css} {"credentials":{"nested":"${s}"}}`).includes(s));
    const logs = "[2026 Jul 10 12:00:00] ok\n".repeat(65) + "tail kept";
    assert.equal(redactSensitiveInfo(logs), logs);
    const attrs = '[type="text"] '.repeat(65) + "Hello world!";
    assert.equal(redactSensitiveInfo(attrs), attrs);
    assert.equal(redactSensitiveInfo('{"a":1}\r\n{"b":2}\r\n'), '{"a":1}\r\n{"b":2}\r\n');
    await assert.rejects(
      () => runCommand("node", ["-e", `process.stderr.write('{"credentials":{"nested":"${s}${"x".repeat(2000)}"}}'); process.exit(1)`], { maxBufferSize: 64 }),
      (err) => !err.message.includes(s) && err.message.includes("truncated"),
    );
  });
});

describe("runCommand", () => {
  it("should execute standard command and return stdout", async () => {
    const { stdout } = await runCommand("node", [
      "-e",
      "console.log('test-output')",
    ]);
    assert.equal(stdout.trim(), "test-output");
  });

  it("should reject on non-zero exit code with stderr", async () => {
    await assert.rejects(
      () =>
        runCommand("node", [
          "-e",
          "process.stderr.write('fatal failure'); process.exit(2)",
        ]),
      (err) =>
        err.message.includes("fatal failure") && err.message.includes("code 2"),
    );
  });

  it("should cap output while the child is running", async () => {
    const result = await runCommand("node", [
      "-e",
      "process.stdout.write('x'.repeat(100000))",
    ], { maxBufferSize: 1024 });
    assert.equal(result.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(result.stdout) < 2000);
  });

  it("should give helpful error when executable is missing in PATH (ENOENT)", async () => {
    await assert.rejects(
      () => runCommand("non_existent_binary_xyz_12345", []),
      (err) =>
        err.message.includes("was not found in PATH") &&
        err.message.includes("https://github.com/googleworkspace/cli"),
    );
  });

  it("should terminate and reject on timeout", async () => {
    await assert.rejects(
      () =>
        runCommand("node", ["-e", "setInterval(() => {}, 1000)"], {
          timeoutMs: 150,
        }),
      (err) => err.message.includes("timed out after 150ms"),
    );
  });

  it("should terminate descendants when the leader exits", async () => {
    if (process.platform === "win32") return;
    const { stdout } = await runCommand("node", [
      "-e",
      "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); child.unref(); process.stdout.write(String(child.pid));",
    ]);
    const pid = Number(stdout);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.throws(() => process.kill(pid, 0), (err) => err.code === "ESRCH");
  });

  it("reports failed process signaling and ignores groups that already exited", {
    skip: process.platform === "win32",
  }, () => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { runCommand } from ${JSON.stringify(new URL("../index.js", import.meta.url))};
      for (const code of ["ESRCH", "EPERM"]) {
        process.kill = () => { throw Object.assign(new Error(code), { code }); };
        await runCommand(process.execPath, ["-e", ""]);
      }
    `], { encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim(), "[gws-mcp] Failed to signal subprocess tree (SIGTERM).");
  });
});

it("reports transport close failures on stderr and still shuts down", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
    import { startServer } from ${JSON.stringify(new URL("../index.js", import.meta.url))};
    StdioServerTransport.prototype.close = async () => { throw new Error("close failed"); };
    await startServer();
    process.emit("SIGTERM");
  `], { encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "[gws-mcp] Failed to close the server transport during shutdown.");
});

describe("benchmark summary", () => {
  it("should check missing facts and unexpected errors across all runs, not only the first", () => {
    const baseRow = { name: "Task A", turns: 1, calls: 1, read: 10, written: 5, processes: 1 };
    const summary = summarizeSamples({
      after: [
        { toolTokens: 100, rows: [{ ...baseRow, ms: 10, missing: [], unexpectedErrors: [] }] },
        { toolTokens: 100, rows: [{ ...baseRow, ms: 20, missing: ["fact-2"], unexpectedErrors: ["step 0: boom"] }] },
        { toolTokens: 100, rows: [{ ...baseRow, ms: 15, missing: ["fact-3"], unexpectedErrors: [] }] },
      ],
    });
    const row = summary.after.rows[0];
    assert.equal(row.ms, 15);
    assert.deepEqual(row.missing, ["run 2: fact-2", "run 3: fact-3"]);
    assert.deepEqual(row.unexpectedErrors, ["run 2: step 0: boom"]);
  });
});
