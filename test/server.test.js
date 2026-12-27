import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  buildCommandArgs,
  createServer,
  runCommand,
  redactSensitiveInfo,
} from "../index.js";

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
});
