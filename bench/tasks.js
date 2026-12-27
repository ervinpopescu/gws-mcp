// 15 tasks. `before` is a good call sequence on the 1.0.0 server. `after` is the
// sequence that the current server makes possible. An inner array is one agent
// turn with parallel calls (1.0.0 refuses more than 4 at the same time).
// `facts` must be present in what the agent reads, in both sequences.
import * as f from "./fixtures.js";

const answers = [];
const words = (argv) => argv.flatMap((a) => (typeof a === "object" ? [JSON.stringify(a)] : a.split(" ")));
/** Registers the answer of one exact `gws` command line. `trips` = sequential API requests. */
const on = (argv, out, { code = 0, err = "", trips = 1 } = {}) => {
  answers.push({ argv: words(argv), out: typeof out === "string" ? out : f.pretty(out), err, code, trips });
};
const fail = (argv, code, message, reason, { exit = 1, trips = 1 } = {}) => {
  const label = { 1: "error[api]:", 3: "error[validation]:" }[exit];
  on(argv, { error: { code, message, reason } }, { code: exit, err: `${label} ${message}\n`, trips });
};
const schema = (endpoint) => on([`schema ${endpoint}`], f.schema(endpoint), { trips: 0 });
["calendar.events.insert", "docs.documents.batchUpdate", "docs.Request", "docs.ReplaceAllTextRequest", "drive.permissions.create", "sheets.spreadsheets.values.update"].forEach(schema);

const command = (service, path, method, rest = {}) => {
  const [resource, subResource] = path.split(" ");
  return ["gws_command", { service, resource, ...(subResource ? { subResource } : {}), method, ...rest }];
};
const describe = (endpoint) => ["gws_schema", { endpoint }];
const helper = (service, method, params) => ["gws_command", { service, method, params }];
const chunk = (list, size) => (list.length ? [list.slice(0, size), ...chunk(list.slice(size), size)] : []);

// Gmail
const q = "from:dana subject:invoice newer_than:30d";
const listParams = { userId: "me", q, maxResults: 10 };
on(["gmail users messages list --format json --params", listParams], { messages: f.inbox.map(({ id, threadId }) => ({ id, threadId })), resultSizeEstimate: 10 });
const metadata = (id) => ({ userId: "me", id, format: "metadata", metadataHeaders: ["From", "Subject", "Date"] });
f.inbox.forEach((m) => on(["gmail users messages get --format json --params", metadata(m.id)], f.metadataOnly(m)));
on(["gmail +triage --format json", ...[`--query=${q}`, "--max=10"].map((a) => [a])].flat().map((a) => a), { messages: f.inbox.map(f.triageRow), query: q, resultSizeEstimate: 10 }, { trips: 2 });
answers.at(-1).argv = ["gmail", "+triage", "--format", "json", `--query=${q}`, "--max=10"];
const full = (id) => ({ userId: "me", id });
f.inbox.forEach((m) => on(["gmail users messages get --format json --params", full(m.id)], m));
on(["gmail users threads get --format json --params", full(f.thread.id)], f.thread);
const archive = { removeLabelIds: ["INBOX", "UNREAD"] };
f.inbox.forEach((m) => on(["gmail users messages modify --format json --params", full(m.id), "--json", archive], { id: m.id, labelIds: ["IMPORTANT", "CATEGORY_PERSONAL"], threadId: m.threadId }));
const reply = "Hi Dana,\n\nThe amount on invoice 2026-0417 is correct. You can close the books on Friday.\n\nThank you,\nMe\n";
const raw = Buffer.from(`To: dana.marin@example.com\r\nSubject: Invoice 2026-0417\r\nContent-Type: text/plain; charset="UTF-8"\r\nMIME-Version: 1.0\r\n\r\n${reply}`).toString("base64url");
const sent = { id: f.hash("sent").slice(0, 16), labelIds: ["SENT"], threadId: f.hash("sent").slice(0, 16) };
on(["gmail users messages send --format json --params", { userId: "me" }, "--json", { raw }], sent);
on([""], sent);
answers.at(-1).argv = ["gmail", "+send", "--format", "json", "--to=dana.marin@example.com", "--subject=Invoice 2026-0417", `--body=${reply}`];

// Calendar
const week = { calendarId: "primary", timeMin: "2026-12-14T00:00:00+02:00", timeMax: "2026-12-21T00:00:00+02:00", singleEvents: true, orderBy: "startTime", maxResults: 100 };
on(["calendar events list --format json --params", week], f.eventList);
const busyBody = { timeMin: "2026-12-28T06:00:00Z", timeMax: "2026-12-28T18:00:00Z", items: Object.keys(f.freeBusy.calendars).map((id) => ({ id })) };
on(["calendar freebusy query --format json --json", busyBody], f.freeBusy);
const newEvent = { summary: "Office move kickoff", start: { dateTime: "2027-01-11T10:00:00+02:00" }, end: { dateTime: "2027-01-11T10:30:00+02:00" }, attendees: [{ email: "dana.marin@example.com" }, { email: "radu.pop@example.com" }] };
const insertParams = { calendarId: "primary", sendUpdates: "all" };
on(["calendar events insert --format json --params", insertParams, "--json", newEvent], { ...f.events[0], ...newEvent });

// Docs
on(["docs documents get --format json --params", { documentId: f.document.documentId }], f.document);
const replaceBody = { requests: [{ replaceAllText: { containsText: { text: "2150 EUR", matchCase: true }, replaceText: "2300 EUR" } }] };
on(["docs documents batchUpdate --format json --params", { documentId: f.document.documentId }, "--json", replaceBody], { documentId: f.document.documentId, replies: [{ replaceAllText: { occurrencesChanged: 1 } }], writeControl: { requiredRevisionId: f.document.revisionId } });

// Sheets
const range = { spreadsheetId: f.spreadsheetId, range: "Expenses!A1:G201" };
on(["sheets spreadsheets values get --format json --params", range], f.sheet);
const cells = { spreadsheetId: f.spreadsheetId, range: "Expenses!G2:G4" };
const cellBody = { values: [["paid"], ["paid"], ["open"]] };
fail(["sheets spreadsheets values update --format json --params", cells, "--json", cellBody], 400, "'valueInputOption' is required but not specified", "badRequest");
on(["sheets spreadsheets values update --format json --params", { ...cells, valueInputOption: "USER_ENTERED" }, "--json", cellBody], { spreadsheetId: f.spreadsheetId, updatedCells: 3, updatedColumns: 1, updatedRange: "Expenses!G2:G4", updatedRows: 3 });

// Drive
const listFiles = { q: "'0Bfolder' in parents and trashed=false", pageSize: 50, fields: "nextPageToken,files(id,name,mimeType,modifiedTime,owners(displayName,emailAddress),webViewLink)" };
on(["drive files list --format json --params", listFiles], { files: f.files.map((x) => ({ ...x, owners: x.owners.map(({ displayName, emailAddress }) => ({ displayName, emailAddress })) })) });
const findFile = { q: "name contains 'Budget 2027' and trashed=false" };
on(["drive files list --format json --params", findFile], { files: f.files.slice(1, 4).map(({ id, mimeType }, n) => ({ id, kind: "drive#file", mimeType, name: `Budget 2027${["", " (old)", " (copy)"][n]}` })), incompleteSearch: false, kind: "drive#fileList" });
const target = f.files[1].id;
const permission = { type: "user", role: "writer", emailAddress: "radu.pop@example.com" };
on(["drive permissions create --format json --params", { fileId: target }, "--json", permission], { id: "18273645546372819283", kind: "drive#permission", role: "writer", type: "user" });
const old = f.files[2].id;
on(["drive files delete --format json --params", { fileId: old }], "");
fail(["drive files get --format json --params", { fileId: old }], 404, `File not found: ${old}.`, "notFound");

export { answers };
export const tasks = [
  {
    name: "Find a mail (10 candidates)",
    before: [command("gmail", "users messages", "list", { params: listParams }), ...chunk(f.inbox.map((m) => command("gmail", "users messages", "get", { params: metadata(m.id) })), 4)],
    after: [helper("gmail", "+triage", { query: q, max: 10 })],
    facts: f.inbox.flatMap((m) => [m.id, f.triageRow(m).subject, f.triageRow(m).from, f.triageRow(m).date]),
  },
  {
    name: "Read one mail",
    before: [command("gmail", "users messages", "get", { params: full(f.inbox[0].id) })],
    facts: ["dana.marin@example.com", "Invoice 2026-0417 for the Q4 audit", "1200.40 EUR", "2027-01-10", "PO-8801", "before we close the books on Friday", "invoice-0.pdf"],
  },
  {
    name: "Read a mail thread (6 mails)",
    before: [command("gmail", "users threads", "get", { params: full(f.thread.id) })],
    facts: ["landlord asks for a decision", "movers and the network team", "can only do February 16", "desks on February 14", "2,150 EUR", "Ioana books the network team", "tom.baker@example.com".replace("tom.baker", "andrei.luca")],
  },
  {
    name: "Read 5 mails in full",
    before: chunk(f.inbox.slice(0, 5).map((m) => command("gmail", "users messages", "get", { params: full(m.id) })), 4),
    after: [command("gmail", "users messages", "get", { params: f.inbox.slice(0, 5).map((m) => full(m.id)) })],
    facts: f.inbox.slice(0, 5).flatMap((m, n) => [m.id, `${1200 + n * 85}.40 EUR`, `PO-88${n}1`]),
  },
  {
    name: "Archive 10 mails",
    before: chunk(f.inbox.map((m) => command("gmail", "users messages", "modify", { params: full(m.id), body: archive })), 4),
    after: [command("gmail", "users messages", "modify", { params: f.inbox.map((m) => full(m.id)), body: archive })],
    facts: f.inbox.map((m) => m.id),
  },
  {
    name: "Send a mail",
    before: [command("gmail", "users messages", "send", { params: { userId: "me" }, body: { raw } })],
    after: [helper("gmail", "+send", { to: "dana.marin@example.com", subject: "Invoice 2026-0417", body: reply })],
    facts: [sent.id, "SENT"],
  },
  {
    name: "List the events of a week (35)",
    before: [command("calendar", "events", "list", { params: week })],
    facts: f.events.flatMap((e) => [e.id, e.summary, e.start.dateTime, e.end.dateTime, e.hangoutLink, ...(e.location ? [e.location] : []), ...e.attendees.map((a) => a.email)]),
  },
  {
    name: "Find free time for 3 people",
    before: [command("calendar", "freebusy", "query", { body: busyBody })],
    facts: Object.values(f.freeBusy.calendars).flatMap((c) => c.busy.flatMap((b) => [b.start, b.end])),
  },
  {
    name: "Create an event (schema lookup)",
    before: [describe("calendar.events.insert"), command("calendar", "events", "insert", { params: insertParams, body: newEvent })],
    facts: [f.events[0].id, "Office move kickoff", "2027-01-11T10:00:00+02:00"],
  },
  {
    name: "Read a document (3 pages)",
    before: [command("docs", "documents", "get", { params: { documentId: f.document.documentId } })],
    facts: f.documentFacts,
  },
  {
    name: "Replace text in a document (3 schema lookups)",
    before: [describe("docs.documents.batchUpdate"), describe("docs.Request"), describe("docs.ReplaceAllTextRequest"), command("docs", "documents", "batchUpdate", { params: { documentId: f.document.documentId }, body: replaceBody })],
    facts: ["replaceAllText", "containsText", "replaceText", "occurrencesChanged"],
  },
  {
    name: "Read 200 sheet rows",
    before: [command("sheets", "spreadsheets values", "get", { params: range })],
    facts: f.sheet.values.flat(),
  },
  {
    name: "Update sheet cells (with one mistake)",
    before: [command("sheets", "spreadsheets values", "update", { params: cells, body: cellBody }), describe("sheets.spreadsheets.values.update"), command("sheets", "spreadsheets values", "update", { params: { ...cells, valueInputOption: "USER_ENTERED" }, body: cellBody })],
    after: [command("sheets", "spreadsheets values", "update", { params: cells, body: cellBody }), command("sheets", "spreadsheets values", "update", { params: { ...cells, valueInputOption: "USER_ENTERED" }, body: cellBody })],
    expectErrorSteps: [0],
    facts: ["valueInputOption", "USER_ENTERED", "updatedCells"],
  },
  {
    name: "List a folder (50 files)",
    before: [command("drive", "files", "list", { params: listFiles })],
    facts: f.files.flatMap((x) => [x.id, x.name, x.mimeType, x.modifiedTime, x.owners[0].emailAddress, x.owners[0].displayName, x.webViewLink]),
  },
  {
    name: "Find a file and share it (schema lookup)",
    before: [command("drive", "files", "list", { params: findFile }), describe("drive.permissions.create"), command("drive", "permissions", "create", { params: { fileId: target }, body: permission })],
    facts: [target, "Budget 2027", "writer", "emailAddress", "commenter"],
  },
  {
    name: "Delete a file",
    before: [command("drive", "files", "delete", { params: { fileId: old } }), command("drive", "files", "get", { params: { fileId: old } })],
    after: [command("drive", "files", "delete", { params: { fileId: old } })],
    expectErrorStepsBaseline: [0, 1],
    expectErrorStepsBefore: [1],
    facts: ["File not found", old],
    factsBefore: ["File not found", old, '"ok":true'],
    factsAfter: ['"ok":true'],
  },
];
