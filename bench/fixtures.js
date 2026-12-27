// Deterministic, full-size answers in the shape that the Google APIs return
// and that `gws --format json` prints: two-space JSON with sorted keys.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const hash = (seed, encoding = "hex") => createHash("sha256").update(String(seed)).digest(encoding);
const id = (seed, length = 33) => (hash(seed, "base64url") + hash(`${seed}+`, "base64url")).slice(0, length);
const b64 = (text) => Buffer.from(text).toString("base64url");
const pad = (n) => String(n).padStart(2, "0");

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
};
export const pretty = (value) => `${JSON.stringify(sortKeys(value), null, 2)}\n`;
export const line = (value) => `${JSON.stringify(sortKeys(value))}\n`;
export const schema = (endpoint) =>
  pretty(JSON.parse(readFileSync(new URL(`./schemas/${endpoint}.json`, import.meta.url), "utf8")));

const PEOPLE = ["Dana Marin", "Radu Pop", "Ioana Stan", "Mihai Dobre", "Elena Rusu", "Andrei Luca", "Sara Kovacs", "Tom Baker"];
const mail = (name) => `${name.toLowerCase().replace(" ", ".")}@example.com`;

// ---------------------------------------------------------------- Gmail

const messageHeaders = ({ from, subject, date, seed }) => {
  const signature = () => id(`${seed}${Math.PI}`, 80) + id(`${seed}b`, 80) + id(`${seed}c`, 80) + id(`${seed}d`, 80);
  const received = (n) => `by 2002:a05:6402:${n}f12:b0:5d0:ab1c:77${n} with SMTP id ${id(seed + n, 24)}; ${date}`;
  return [
    ["Delivered-To", "me@example.com"],
    ["Received", received(1)],
    ["X-Google-Smtp-Source", id(`${seed}s`, 60)],
    ["X-Received", received(2)],
    ["ARC-Seal", `i=1; a=rsa-sha256; t=1766400000; cv=none; d=google.com; s=arc-20240605; b=${signature()}`],
    ["ARC-Message-Signature", `i=1; a=rsa-sha256; c=relaxed/relaxed; d=google.com; s=arc-20240605; h=to:subject:message-id:date:from:mime-version:dkim-signature; bh=${id(`${seed}h`, 43)}=; b=${signature()}`],
    ["ARC-Authentication-Results", `i=1; mx.google.com; dkim=pass header.i=@example.com header.s=google; spf=pass (google.com: domain of ${mail(from)} designates 209.85.220.41 as permitted sender); dmarc=pass (p=QUARANTINE sp=QUARANTINE dis=NONE) header.from=example.com`],
    ["Return-Path", `<${mail(from)}>`],
    ["Received", `from mail-sor-f41.google.com (mail-sor-f41.google.com. [209.85.220.41]) by mx.google.com with SMTPS id ${id(`${seed}r`, 36)} for <me@example.com>; ${date}`],
    ["Received-SPF", `pass (google.com: domain of ${mail(from)} designates 209.85.220.41 as permitted sender) client-ip=209.85.220.41;`],
    ["Authentication-Results", `mx.google.com; dkim=pass header.i=@example.com header.s=google; spf=pass smtp.mailfrom=${mail(from)}; dmarc=pass header.from=example.com`],
    ["DKIM-Signature", `v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=google; t=1766400000; x=1767004800; darn=example.com; h=to:subject:message-id:date:from:mime-version:from:to:cc:subject:date; bh=${id(`${seed}h`, 43)}=; b=${signature()}`],
    ["X-Gm-Message-State", id(`${seed}m`, 80)],
    ["X-Gm-Gg", id(`${seed}g`, 80) + id(`${seed}gg`, 60)],
    ["X-Google-DKIM-Signature", `v=1; a=rsa-sha256; c=relaxed/relaxed; d=1e100.net; s=20230601; bh=${id(`${seed}h`, 43)}=; b=${signature()}`],
    ["MIME-Version", "1.0"],
    ["From", `${from} <${mail(from)}>`],
    ["Date", date],
    ["Message-ID", `<CA${id(`${seed}i`, 60)}@mail.gmail.com>`],
    ["Subject", subject],
    ["To", "Me <me@example.com>"],
    ["Cc", `Finance <finance@example.com>`],
    ["Content-Type", `multipart/mixed; boundary="${id(`${seed}x`, 28)}"`],
  ].map(([name, value]) => ({ name, value }));
};

const htmlOf = (text) =>
  `<div dir="ltr">${text.split("\n").map((l) => (l
    ? `<div style="font-family:arial,sans-serif;font-size:14px;color:rgb(34,34,34)">${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</div>`
    : "<div><br></div>")).join("")}</div>`;

const signatureText = (from) => `\n--\n${from}\nFinance Operations | Example SRL\n+40 21 555 0100 | https://www.example.com\n`;

const message = ({ n, from, subject, text, date, labels, attachment, thread }) => {
  const seed = `msg${n}`;
  const body = text + signatureText(from);
  const html = htmlOf(body);
  const part = (partId, mimeType, content) => ({
    body: { data: b64(content), size: Buffer.byteLength(content) },
    filename: "",
    headers: [
      { name: "Content-Type", value: `${mimeType}; charset="UTF-8"` },
      { name: "Content-Transfer-Encoding", value: "quoted-printable" },
    ],
    mimeType,
    partId,
  });
  return {
    historyId: String(8812000 + n),
    id: hash(seed).slice(0, 16),
    internalDate: String(Date.parse(date)),
    labelIds: labels ?? ["IMPORTANT", "CATEGORY_PERSONAL", "INBOX"],
    payload: {
      body: { size: 0 },
      filename: "",
      headers: messageHeaders({ from, subject, date, seed }),
      mimeType: "multipart/mixed",
      partId: "",
      parts: [
        {
          body: { size: 0 },
          filename: "",
          headers: [{ name: "Content-Type", value: `multipart/alternative; boundary="${id(`${seed}y`, 28)}"` }],
          mimeType: "multipart/alternative",
          partId: "0",
          parts: [part("0.0", "text/plain", body), part("0.1", "text/html", html)],
        },
        ...(attachment ? [{
          body: { attachmentId: `ANGjdJ${id(seed, 80)}${id(`${seed}1`, 80)}${id(`${seed}2`, 80)}${id(`${seed}3`, 80)}`, size: 184213 },
          filename: attachment,
          headers: [
            { name: "Content-Type", value: `application/pdf; name="${attachment}"` },
            { name: "Content-Disposition", value: `attachment; filename="${attachment}"` },
            { name: "Content-Transfer-Encoding", value: "base64" },
            { name: "X-Attachment-Id", value: `f_${id(`${seed}z`, 11)}` },
          ],
          mimeType: "application/pdf",
          partId: "1",
        }] : []),
      ],
    },
    sizeEstimate: 254000 + n,
    snippet: text.replace(/\s+/g, " ").slice(0, 190),
    threadId: hash(thread ?? seed).slice(0, 16),
  };
};

const day = (n) => new Date(Date.UTC(2026, 11, 24 - n, 8 + (n % 9), (n * 7) % 60)).toUTCString().replace("GMT", "+0000");
export const inbox = Array.from({ length: 10 }, (_, n) => message({
  n,
  from: PEOPLE[n % 3 === 0 ? 0 : n % PEOPLE.length],
  subject: ["Invoice 2026-0417 for the Q4 audit", "Re: Invoice approval flow", "Invoice reminder: hosting", "Updated invoice template", "Invoice 2026-0398 paid", "Fwd: Invoice question from supplier", "Invoice numbering for 2027", "Missing PO on invoice 2026-0377", "Invoice totals, November", "Invoice 2026-0365"][n],
  date: day(n),
  attachment: n % 2 ? undefined : `invoice-${n}.pdf`,
  text: `Hi,\n\nPlease find the details for item ${n} below. The total is ${1200 + n * 85}.40 EUR and the due date is 2027-01-${pad(10 + n)}. The purchase order is PO-88${n}1, and the cost center did not change since the last quarter.\n\nPlease confirm that the amount is correct before we close the books on Friday. If something is not right, reply to this mail and I will send a corrected version.\n\nThank you,`,
}));
export const metadataOnly = (full) => ({
  ...full,
  payload: {
    headers: full.payload.headers.filter(({ name }) => ["From", "Subject", "Date"].includes(name)),
    mimeType: full.payload.mimeType,
  },
});
export const triageRow = (full) => {
  const header = (name) => full.payload.headers.find((h) => h.name === name).value;
  return { date: header("Date"), from: header("From"), id: full.id, subject: header("Subject") };
};

const threadTexts = [
  "Can we move the office on February 14? The landlord asks for a decision this week.",
  "February 14 works for me. We need the movers and the network team on the same day.",
  "The network provider can only do February 16. Should we split the move in two days?",
  "Two days is fine: desks on February 14, network and servers on February 16.",
  "The movers confirmed 14 February at 08:00. The price is 2,150 EUR and includes packing.",
  "Decision: we split the move. Mihai signs the movers contract, Ioana books the network team.",
];
export const thread = {
  historyId: "8815520",
  id: hash("office").slice(0, 16),
  messages: threadTexts.map((text, n) => {
    const quoted = threadTexts.slice(0, n).reverse().map((q, i) =>
      `On ${day(20 - (n - i - 1))}, ${PEOPLE[n - i - 1]} <${mail(PEOPLE[n - i - 1])}> wrote:\n${">".repeat(i + 1)} ${q}`).join("\n");
    return message({
      n: 100 + n, from: PEOPLE[n], subject: `${n ? "Re: " : ""}Office move`, date: day(20 - n), thread: "office",
      text: `${text}\n${quoted ? `\n${quoted}\n` : ""}`,
    });
  }),
};

// ------------------------------------------------------------- Calendar

const MEETINGS = ["Daily standup", "Design review", "1:1 with Radu", "Budget planning", "Customer call: Northwind", "Release go/no-go", "Interview: backend engineer", "Lunch with the team", "Security training", "Sprint retrospective"];
export const events = Array.from({ length: 35 }, (_, n) => {
  const date = `2026-12-${pad(14 + Math.floor(n / 7))}`;
  const hour = 8 + (n % 7) + (n % 2 ? 1 : 0);
  const eventId = id(`event${n}`, 26).toLowerCase().replace(/[-_]/g, "0");
  const code = `${id(`a${n}`, 3)}-${id(`b${n}`, 4)}-${id(`c${n}`, 3)}`.toLowerCase().replace(/_/g, "x");
  const organizer = PEOPLE[n % PEOPLE.length];
  return {
    attendees: [
      { email: "me@example.com", responseStatus: n % 5 ? "accepted" : "needsAction", self: true },
      ...PEOPLE.slice(0, 2 + (n % 5)).map((name) => ({
        displayName: name, email: mail(name), responseStatus: name === organizer ? "accepted" : ["accepted", "tentative", "declined"][n % 3],
        ...(name === organizer ? { organizer: true } : {}),
      })),
    ],
    conferenceData: {
      conferenceId: code,
      conferenceSolution: {
        iconUri: "https://fonts.gstatic.com/s/i/productlogos/meet_2020q4/v6/web-512dp/logo_meet_2020q4_color_2x_web_512dp.png",
        key: { type: "hangoutsMeet" },
        name: "Google Meet",
      },
      entryPoints: [
        { entryPointType: "video", label: `meet.google.com/${code}`, uri: `https://meet.google.com/${code}` },
        { entryPointType: "more", pin: `31415926${n}`, uri: `https://tel.meet/${code}?pin=31415926${n}` },
        { entryPointType: "phone", label: "+40 31 555 0199", pin: `27182818${n}`, regionCode: "RO", uri: "tel:+40-31-555-0199" },
      ],
    },
    created: "2026-10-02T09:12:44.000Z",
    creator: { email: mail(organizer) },
    ...(n % 4 === 0 ? { description: `Agenda for ${MEETINGS[n % 10]}:\n1. Open actions from last time\n2. Risks and blockers\n3. Next steps and owners\n\nNotes: https://docs.google.com/document/d/${id(`notes${n}`, 44)}/edit` } : {}),
    end: { dateTime: `${date}T${pad(hour)}:45:00+02:00`, timeZone: "Europe/Bucharest" },
    etag: `"35${2000000000 + n}"`,
    eventType: "default",
    hangoutLink: `https://meet.google.com/${code}`,
    htmlLink: `https://www.google.com/calendar/event?eid=${id(`link${n}`, 60)}`,
    iCalUID: `${eventId}@google.com`,
    id: eventId,
    kind: "calendar#event",
    ...(n % 3 === 0 ? { location: `Room ${n % 6}.0${n % 4}, Example Tower` } : {}),
    organizer: { email: mail(organizer) },
    reminders: { useDefault: true },
    sequence: n % 3,
    start: { dateTime: `${date}T${pad(hour)}:00:00+02:00`, timeZone: "Europe/Bucharest" },
    status: "confirmed",
    summary: `${MEETINGS[n % 10]}${n > 9 ? ` (${n})` : ""}`,
    updated: "2026-12-01T10:00:00.000Z",
  };
});
export const eventList = {
  accessRole: "owner",
  defaultReminders: [{ method: "popup", minutes: 10 }],
  description: "",
  etag: "\"p33k9d0o1c2n8a0o\"",
  items: events,
  kind: "calendar#events",
  nextSyncToken: id("sync", 40),
  summary: "me@example.com",
  timeZone: "Europe/Bucharest",
  updated: "2026-12-24T09:00:00.000Z",
};
export const freeBusy = {
  calendars: Object.fromEntries(["me@example.com", mail(PEOPLE[0]), mail(PEOPLE[1])].map((calendar, c) => [calendar, {
    busy: Array.from({ length: 4 }, (_, n) => ({ end: `2026-12-28T${pad(8 + n * 2 + c)}:00:00Z`, start: `2026-12-28T${pad(7 + n * 2 + c)}:00:00Z` })),
  }])),
  kind: "calendar#freeBusy",
  timeMax: "2026-12-28T18:00:00.000Z",
  timeMin: "2026-12-28T06:00:00.000Z",
};

// ----------------------------------------------------------------- Docs

const SECTIONS = ["Summary", "Goals", "Timeline", "Budget", "Risks", "Communication", "Open questions", "Next steps"];
const sentences = (section, n) => [
  `The ${section.toLowerCase()} part of the plan has marker ${section.slice(0, 3).toUpperCase()}-${n}.`,
  "The team agreed on this in the last review, and the owner checks it each week.",
  "When a date or an amount changes, the owner updates this document and tells the project channel.",
  `The current estimate is ${10 + n * 3} days of work for two people.`,
].join(" ");
const style = (name) => ({ direction: "LEFT_TO_RIGHT", namedStyleType: name });
const pt = (magnitude) => (magnitude ? { magnitude, unit: "PT" } : { unit: "PT" });
const rgb = (red, green, blue) => ({ color: { rgbColor: { blue, green, red } } });

function buildDocument() {
  const content = [{ endIndex: 1, sectionBreak: { sectionStyle: { columnSeparatorStyle: "NONE", contentDirection: "LEFT_TO_RIGHT", sectionType: "CONTINUOUS" } } }];
  let index = 1;
  const paragraph = (runs, paragraphStyle, bullet) => {
    const startIndex = index;
    const elements = runs.map(([text, textStyle = {}]) => {
      const element = { endIndex: index + text.length, startIndex: index, textRun: { content: text, textStyle } };
      index += text.length;
      return element;
    });
    return { endIndex: index, paragraph: { ...(bullet ? { bullet } : {}), elements, paragraphStyle }, startIndex };
  };
  const listId = "kix.list0actions";
  content.push(paragraph([["Office move plan\n"]], { ...style("TITLE"), headingId: "h.title00" }));
  SECTIONS.forEach((section, s) => {
    content.push(paragraph([[`${section}\n`]], { ...style("HEADING_1"), headingId: `h.${id(section, 12)}` }));
    for (let n = 0; n < 3; n++) {
      content.push(paragraph([
        ["Note: ", { bold: true }],
        [`${sentences(section, n)} See the `],
        ["project page", { foregroundColor: rgb(0.06, 0.33, 0.8), link: { url: `https://intranet.example.com/move/${s}/${n}` }, underline: true }],
        [".\n"],
      ], { ...style("NORMAL_TEXT"), alignment: "START", avoidWidowAndOrphan: true, lineSpacing: 115, spaceAbove: pt(0), spaceBelow: pt(8), spacingMode: "NEVER_COLLAPSE" }));
    }
    for (let n = 0; n < 3; n++) {
      content.push(paragraph([[`Action ${s}.${n}: ${PEOPLE[(s + n) % 8]} reports on ${section.toLowerCase()}\n`]],
        { ...style("NORMAL_TEXT"), indentFirstLine: pt(18), indentStart: pt(36) },
        { listId, textStyle: { underline: false } }));
    }
  });
  const tableStart = index++;
  const cellStyle = { backgroundColor: {}, columnSpan: 1, contentAlignment: "TOP", paddingBottom: pt(5), paddingLeft: pt(5), paddingRight: pt(5), paddingTop: pt(5), rowSpan: 1 };
  const tableRows = [["Item", "Owner", "Cost"], ["Movers", "Mihai", "2150 EUR"], ["Network", "Ioana", "900 EUR"], ["Cleaning", "Elena", "340 EUR"]].map((row) => {
    const rowStart = index++;
    const tableCells = row.map((text) => {
      const startIndex = index++;
      const cell = paragraph([[`${text}\n`]], style("NORMAL_TEXT"));
      return { content: [cell], endIndex: index, startIndex, tableCellStyle: cellStyle };
    });
    return { endIndex: index, startIndex: rowStart, tableCells, tableRowStyle: { minRowHeight: pt(0) } };
  });
  content.push({ endIndex: index, startIndex: tableStart, table: { columns: 3, rows: 4, tableRows, tableStyle: { tableColumnProperties: Array.from({ length: 3 }, () => ({ widthType: "EVENLY_DISTRIBUTED" })) } } });
  content.push(paragraph([["\n"]], style("NORMAL_TEXT")));
  const namedStyles = ["NORMAL_TEXT", "HEADING_1", "HEADING_2", "HEADING_3", "HEADING_4", "HEADING_5", "HEADING_6", "TITLE", "SUBTITLE"].map((namedStyleType, n) => ({
    namedStyleType,
    paragraphStyle: { alignment: "START", avoidWidowAndOrphan: true, borderBetween: { color: {}, dashStyle: "SOLID", padding: pt(0), width: pt(0) }, borderBottom: { color: {}, dashStyle: "SOLID", padding: pt(0), width: pt(0) }, borderLeft: { color: {}, dashStyle: "SOLID", padding: pt(0), width: pt(0) }, borderRight: { color: {}, dashStyle: "SOLID", padding: pt(0), width: pt(0) }, borderTop: { color: {}, dashStyle: "SOLID", padding: pt(0), width: pt(0) }, direction: "LEFT_TO_RIGHT", indentEnd: pt(0), indentFirstLine: pt(0), indentStart: pt(0), keepLinesTogether: n > 0, keepWithNext: n > 0, lineSpacing: 115, namedStyleType, pageBreakBefore: false, shading: { backgroundColor: {} }, spaceAbove: pt(n * 2), spaceBelow: pt(n * 2), spacingMode: "COLLAPSE_LISTS" },
    textStyle: { backgroundColor: {}, baselineOffset: "NONE", bold: false, fontSize: pt(11 + n), foregroundColor: rgb(0, 0, 0), italic: false, smallCaps: false, strikethrough: false, underline: false, weightedFontFamily: { fontFamily: "Arial", weight: 400 } },
  }));
  return {
    body: { content },
    documentId: id("document", 44),
    documentStyle: { background: { color: {} }, documentFormat: { documentMode: "PAGES" }, marginBottom: pt(72), marginFooter: pt(36), marginHeader: pt(36), marginLeft: pt(72), marginRight: pt(72), marginTop: pt(72), pageNumberStart: 1, pageSize: { height: pt(841.9), width: pt(595.3) } },
    lists: { [listId]: { listProperties: { nestingLevels: Array.from({ length: 9 }, (_, n) => ({ bulletAlignment: "START", glyphFormat: `%${n}`, glyphSymbol: ["●", "○", "■"][n % 3], indentFirstLine: pt(18 + n * 36), indentStart: pt(36 + n * 36), startNumber: 1, textStyle: { underline: false } })) } } },
    namedStyles: { styles: namedStyles },
    revisionId: id("revision", 80),
    suggestionsViewMode: "SUGGESTIONS_INLINE",
    title: "Office move plan",
  };
}
export const document = buildDocument();
export const documentFacts = SECTIONS.flatMap((section, s) => [
  ...[0, 1, 2].map((n) => sentences(section, n)),
  ...[0, 1, 2].map((n) => `Action ${s}.${n}: ${PEOPLE[(s + n) % 8]} reports on ${section.toLowerCase()}`),
  ...[0, 1, 2].map((n) => `https://intranet.example.com/move/${s}/${n}`),
]).concat("2150 EUR", "Cleaning");

// --------------------------------------------------------------- Sheets

export const spreadsheetId = id("sheet", 44);
export const sheet = {
  majorDimension: "ROWS",
  range: "Expenses!A1:G201",
  values: [
    ["Date", "Vendor", "Category", "Owner", "Net", "VAT", "Status"],
    ...Array.from({ length: 200 }, (_, n) => [
      `2026-${pad(1 + (n % 12))}-${pad(1 + (n % 28))}`, `Vendor ${n % 23}`, ["Travel", "Software", "Office", "Training"][n % 4],
      PEOPLE[n % 8], (45 + n * 3.35).toFixed(2), ((45 + n * 3.35) * 0.19).toFixed(2), n % 9 ? "paid" : "open",
    ]),
  ],
};

// ---------------------------------------------------------------- Drive

export const files = Array.from({ length: 50 }, (_, n) => ({
  id: id(`file${n}`, 33),
  mimeType: ["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet", "application/pdf"][n % 3],
  modifiedTime: `2026-12-${pad(1 + (n % 24))}T10:${pad(n)}:00.000Z`,
  name: `${["Report", "Budget", "Contract"][n % 3]} ${n + 1}`,
  owners: [{ displayName: PEOPLE[n % 8], emailAddress: mail(PEOPLE[n % 8]), kind: "drive#user", me: false, permissionId: `1${hash(n).replace(/\D/g, "").slice(0, 19)}`, photoLink: `https://lh3.googleusercontent.com/a/${id(`photo${n}`, 60)}=s64` }],
  webViewLink: `https://docs.google.com/document/d/${id(`file${n}`, 33)}/edit?usp=drivesdk`,
}));
export { hash, id, mail, PEOPLE };
