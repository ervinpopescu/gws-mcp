# Google Workspace MCP Server (`gws-mcp`)

[![CI](https://github.com/ervinpopescu/gws-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ervinpopescu/gws-mcp/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@ervinpopescu/gws-mcp.svg)](https://www.npmjs.com/package/@ervinpopescu/gws-mcp)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)

A lightweight, robust [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server wrapping the [Google Workspace CLI (`gws`)](https://github.com/googleworkspace/cli). It gives LLMs and AI agents (Claude Desktop, Cursor, Pi, VS Code, Goose) dynamic access to all Google Workspace APIs (Drive, Gmail, Docs, Sheets, Calendar, Admin, and more).

---

## Features

- ⚡ **Zero Context Bloat:** Dynamic API discovery via Discovery Documents avoids registering dozens of static tools in LLM context.
- 🔒 **Security & Isolation:** Strict argument validation prevents flag/command injection.
- ⏱️ **Process Safety:** Built-in process execution timeouts, signal escalation (`SIGTERM`/`SIGKILL`), multi-byte UTF-8 stream decoding, and memory buffer bounds.
- 🛡️ **Safety & Dry-Runs:** Full support for `--dry-run`, Google Cloud Model Armor `--sanitize`, and rate-limit `--page-delay-ms`.
- 🔑 **Preflight Auth Inspection:** Built-in `gws_auth_status` tool to check active OAuth tokens, identity, and granted scopes.

---

## Prerequisites

1. **Node.js**: v18.0.0 or higher.
2. **`gws` CLI**: The official Google Workspace CLI installed and authenticated.
   - Install `gws`: [https://github.com/googleworkspace/cli](https://github.com/googleworkspace/cli)
   - Authenticate: `gws auth login` or configure service account credentials.

---

## Quickstart (npx)

Run without cloning:

```bash
npx -y @ervinpopescu/gws-mcp
```

Or install globally:

```bash
npm install -g @ervinpopescu/gws-mcp
gws-mcp
```

---

## Client Configuration

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "npx",
      "args": ["-y", "@ervinpopescu/gws-mcp"],
      "env": {
        "PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "npx",
      "args": ["-y", "@ervinpopescu/gws-mcp"]
    }
  }
}
```

### Pi Coding Agent (`~/.pi/config.json`)

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "npx",
      "args": ["-y", "@ervinpopescu/gws-mcp"]
    }
  }
}
```

### VS Code (Cline / Roo Code)

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "npx",
      "args": ["-y", "@ervinpopescu/gws-mcp"]
    }
  }
}
```

### Goose (`~/.config/goose/config.yaml`)

```yaml
extensions:
  google-workspace:
    name: Google Workspace
    cmd: npx
    args:
      - -y
      - "@ervinpopescu/gws-mcp"
    enabled: true
```

---

## Available Tools

### 1. `gws_command`

Executes an arbitrary command against Google Workspace APIs.

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `service` *(required)* | `string` | Google Workspace service (e.g. `"drive"`, `"sheets"`, `"gmail"`, `"calendar"`, `"docs"`). |
| `resource` | `string` | Target resource (e.g. `"files"`, `"spreadsheets"`, `"users"`, `"events"`). Omit for `+helper` methods. |
| `method` *(required)* | `string` | API method (e.g. `"list"`, `"get"`, `"create"`, `"update"`, `"delete"`) or `+helper` (e.g. `"+triage"`, `"+send"`). |
| `subResource` | `string` | Optional sub-resource (e.g. `"messages"`). |
| `params` | `object` / `array` / `string` | Query/path params object, JSON string, or array of objects to batch concurrently (bounded by `GWS_MAX_CONCURRENT_PROCESSES`). |
| `body` | `object` / `string` | Request body object or JSON string (for POST/PATCH/PUT). |
| `pageAll` | `boolean` | Set to `true` to auto-paginate all pages (`--page-all`). |
| `pageLimit` | `number` | Maximum number of pages to fetch with `pageAll`. |
| `pageDelayMs` | `number` | Delay in milliseconds between page fetches (`--page-delay`). |
| `apiVersion` | `string` | API version override (e.g. `"v2"`, `"v3"`). |
| `dryRun` | `boolean` | Preview the HTTP request without executing mutating changes. Rejected for helpers that do not honor `--dry-run` in `gws` 0.22.5 (such as `workflow +*`). |
| `sanitize` | `boolean` / `string` | Model Armor template (`projects/PROJECT/locations/LOCATION/templates/TEMPLATE`), or `true` to use `GWS_SANITIZE_TEMPLATE` / `GOOGLE_WORKSPACE_CLI_SANITIZE_TEMPLATE`. Scans API **responses** (not outgoing messages); rejected for helpers other than `gmail +watch` because `gws` 0.22.5 ignores `--sanitize` on other helpers. |
| `upload` | `string` | Local file path to upload. |
| `download` | `string` | Local destination path for output (`--output`). |
| `raw` | `boolean` | Skip output compaction and return the raw JSON response. |

> **Security note:** Helper commands such as `gmail +send` can send mail directly when invoked. Keep your MCP client approval rules in force; `dryRun: true` is supported only on helpers verified to honor it in `gws` 0.22.5, and `sanitize` scans responses (not outgoing mail) and is rejected for helpers other than `gmail +watch`.

### Redaction limits

Built-in token redaction is **best effort** and is **not a security boundary**. Gmail `raw` messages and `message/rfc822` parts are **withheld by default** (no bypass): raw bytes are dropped before reaching the agent or `gws_result` cache and replaced with a readable notice (use Gmail FULL format for inspected content). Gmail FULL `text/*`, `application/json`, and `+json` parts (including attachments returned inline with MIME metadata) are decoded with `TextDecoder` (`fatal: true`; bare `utf-16` defaults to big-endian without BOM; conflicting or malformed `charset` parameters withhold the part) and withheld as a whole if a credential is found or the charset/bytes are unreadable; clean parts stay byte-exact. Standalone `users.messages.attachments.get` responses return `MessagePartBody` without `mimeType` and are handled only by generic text/JSON redaction. Known limits:

- Opaque binary attachments (for example PDF or images) are not scanned.
- HTML obfuscation that splits the token value itself across tags (for example `Bearer SE<b>CR</b>ET`) or uses entities other than `&nbsp;`, `&#160;`, and `&#xA0;`.
- JSON nested deeper than 4 string-encoding layers, double-escaped CLI errors, or truncated JSON with arbitrary nested keys under a sensitive parent object (for example `{"credentials":{"custom":"SECRET`).
- After more than 64 malformed JSON-like brace/bracket candidates (or excessive failed-scan bytes), prefixed output fails closed and replaces the remainder with `[REDACTED_UNPARSED_CONTENT]`.
- Docs secrets split across separate `textRun` elements or paragraphs: compact mode redacts the joined text, while `raw: true` and `gws_result` still return the separate unjoined JSON pieces.
- Docs tokens in a linked run, such as `Bearer [SECRET](url)`, still leak in compact mode because markdown link characters break the token match.

### 2. `gws_schema`

Queries the API schema for a specific endpoint. Returns a compact summary by default; pass `raw: true` (or use `gws_result`) for the full schema.

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `endpoint` *(required)* | `string` | Endpoint name (e.g. `"drive.files.list"`, `"gmail.users.messages.send"`). |
| `resolveRefs` | `boolean` | Inline `$ref` JSON schema references. |
| `raw` | `boolean` | Return the full uncompacted schema. |

### 3. `gws_result`

Reads the full redacted raw output (or a slice/JSON pointer) stored by a previous compacted `gws_command` or `gws_schema` call. Stored in memory (max 50 entries, 10 MB, 15 min TTL).

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `id` *(required)* | `string` | Result ID from a compacted response notice (e.g. `"r_1"`). |
| `offset` | `number` | Character offset (default `0`). |
| `limit` | `number` | Maximum characters to return (default `8000`). |
| `pointer` | `string` | Slash-separated JSON path (e.g. `"messages/0"`). |

### 4. `gws_auth_status`

Inspects active authentication status, user email, token validity, and granted OAuth scopes.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GWS_TIMEOUT_MS` | `60000` (60s) | Child process timeout before sending `SIGTERM` / `SIGKILL`. |
| `GWS_MAX_BUFFER_SIZE` | `10485760` (10MB) | Maximum stdout/stderr buffer allocation before truncation. |
| `GWS_MAX_REQUEST_SIZE` | `1048576` (1MB) | Maximum serialized command argument size before spawning a child. |
| `GWS_MAX_CONCURRENT_PROCESSES` | `4` | Maximum concurrent `gws` child processes. |

---

## Troubleshooting

### `gws CLI executable was not found in PATH`

GUI applications on macOS (Claude Desktop, Cursor) do not inherit shell profile `$PATH` definitions (`.zshrc`/`.bashrc`). Pass the explicit `PATH` containing `gws` in your `env` configuration:

```json
"env": {
  "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
}
```

---

## Development & Testing

```bash
# Clone the repository
git clone https://github.com/ervinpopescu/gws-mcp.git
cd gws-mcp

# Install dependencies
npm install

# Run automated tests
npm test
```

### Nix

With Nix flakes enabled:

```bash
# Build gws-mcp (wraps the gws CLI on PATH as a fallback)
nix build

# Enter a development shell with Node.js, Python, gws, and nixfmt
nix develop
```

---

## Releasing

Release Please uses Conventional Commits to open a version and changelog PR.
It does not create tags, publish GitHub releases, or publish to npm.

To activate it, enable **Allow GitHub Actions to create and approve pull
requests** under repository **Settings > Actions > General**, then set the
repository Actions variable `RELEASE_PLEASE_ENABLED` to `true`. Run the
**Release Please** workflow on `main` or wait for the next push to `main`.
If GitHub requires approval to run checks on the generated PR, approve the
workflow runs and wait for checks to pass before merging.

After merging the release PR, manually publish a GitHub release. Create a tag
`v<version>` (for example, `v1.1.0`) at the merged release commit and verify it
matches `package.json`. Publishing the GitHub release starts the existing
**Publish to npm** workflow, which runs the tests before publishing.

The workflow uses npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers), so no npm token
is stored. In the package settings on npmjs.com, the trusted publisher must be
GitHub Actions with the repository `ervinpopescu/gws-mcp`, the workflow
`publish.yml`, and permission to run `npm publish`.

---

## License

[GNU General Public License v3.0](LICENSE) © 2026 Ervin Popescu
