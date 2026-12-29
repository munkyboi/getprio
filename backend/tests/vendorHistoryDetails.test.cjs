const test = require("node:test");
const assert = require("node:assert/strict");
const PDFDocument = require("pdfkit");
const { historyServiceDetails, parseHistoryExportColumns, buildHistoryCsv, writeHistoryPdf } = require("../src/services/vendorHistoryDetails");

const join = "2026-12-28T03:00:00.000Z";
const start = "2026-12-28T04:24:00.000Z";
const end = "2026-12-28T04:48:00.000Z";
const timed = {
  status: "served", history_joined_at: join, service_started_at: start, service_ended_at: end,
  served_at: end, service_outcome: "completed", started_by_name: "Start Staff", completed_by_name: "Finish Staff"
};
const oneStep = {
  status: "served", history_joined_at: join, served_at: end, completed_by_name: "One-step actor"
};

test("History reports independently recorded timing, zero, and genuine staff provenance", () => {
  assert.deepEqual(historyServiceDetails(timed), {
    joinedAt: join, serviceStartedAt: start, servedAt: end, queueWaitSeconds: 5040, serviceDurationSeconds: 1440,
    assignedStaffNames: [], startedByName: "Start Staff", completedByName: "Finish Staff"
  });
  assert.deepEqual(historyServiceDetails(oneStep), {
    joinedAt: join, serviceStartedAt: null, servedAt: end, queueWaitSeconds: null, serviceDurationSeconds: null,
    assignedStaffNames: [], startedByName: null, completedByName: "One-step actor"
  });
  assert.equal(historyServiceDetails({ ...timed, history_joined_at: start }).queueWaitSeconds, 0);
  assert.equal(historyServiceDetails({ ...timed, history_multi_station: true }).serviceDurationSeconds, null);
  assert.equal(historyServiceDetails({ ...timed, history_joined_at: null }).queueWaitSeconds, null);
  assert.equal(historyServiceDetails({ ...timed, history_joined_at: end }).queueWaitSeconds, null);
  assert.equal(historyServiceDetails({ ...timed, service_ended_at: "2026-12-28T04:00:00Z" }).serviceDurationSeconds, null);
  assert.equal(historyServiceDetails({ ...timed, service_started_at: "invalid" }).startedByName, null);
});

test("History leaves legacy gaps blank and never claims an interrupted or unserved ticket was served", () => {
  for (const status of ["cancelled", "skipped", "unserved", "expired"]) {
    assert.equal(historyServiceDetails({ ...oneStep, status }).servedAt, null);
    assert.equal(historyServiceDetails({ ...oneStep, status }).completedByName, null);
  }
  const interrupted = historyServiceDetails({ ...timed, status: "unserved", service_outcome: "interrupted" });
  assert.equal(interrupted.serviceDurationSeconds, 1440);
  assert.equal(interrupted.servedAt, null);
  assert.equal(interrupted.completedByName, null);
  assert.equal(historyServiceDetails({ ...timed, served_at: null }).servedAt, end);
  assert.equal(historyServiceDetails({ ...timed, served_at: null, service_outcome: "interrupted" }).servedAt, null);
});

const tickets = [
  { ticketNumber: "FIX001", customerName: 'A "quoted" fixture', status: "served", updatedAt: end, ...historyServiceDetails(timed) },
  { ticketNumber: "FIX002", customerName: "Other fixture", status: "served", updatedAt: end, ...historyServiceDetails(oneStep) },
  { ticketNumber: "FIX003", customerName: "=literal name", status: "cancelled", updatedAt: end, ...historyServiceDetails({}) }
];

test("CSV preserves the existing column prefix and appends machine-readable measurements and blank missing fields", () => {
  const all = parseHistoryExportColumns(Object.keys(require("../../shared/vendorHistoryExportColumns.json")).join(","));
  const [header, measured, oneStepRow, missing] = buildHistoryCsv(tickets, all).split("\n");
  assert.equal(header, '"Ticket","Customer","Status","Updated","Joined","Service started","Served","Total wait (seconds)","Service duration (seconds)","Assigned staff","Started by","Completed by"');
  assert.equal(measured, `"FIX001","A ""quoted"" fixture","served","${end}","${join}","${start}","${end}","5040","1440","","Start Staff","Finish Staff"`);
  assert.match(oneStepRow, /,"","","","One-step actor"$/);
  assert.equal(missing, `"FIX003","'=literal name","cancelled","${end}","","","","","","","",""`);
});

test("PDF writes readable labels and paginates the service blocks", async () => {
  const doc = new PDFDocument({ margin: 48, compress: false });
  const chunks = [];
  const output = new Promise((resolve, reject) => {
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const text = [];
  const write = doc.text.bind(doc);
  doc.text = (line, ...args) => {
    text.push(line);
    return write(line, ...args);
  };
  writeHistoryPdf(doc, { tenantName: "Example business", range: "today", timezone: "Legacy/Invalid", tickets: Array(12).fill(tickets).flat(),
    columns: parseHistoryExportColumns("ticket,serviceStarted,queueWait,serviceDuration,completedBy") });
  doc.end();
  const pdf = await output;
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok((pdf.toString("latin1").match(/\/Type \/Page\b/g) || []).length > 1);
  assert.ok(text.some(line => line.includes("Total wait: 1h 24m 0s\nService duration: 24m 0s") && line.includes("Completed by: Finish Staff")));
  assert.ok(text.some(line => line.includes("Service started: Not recorded") && line.includes("Completed by: One-step actor")));
  assert.ok(text.some(line => line.includes("Time zone: Asia/Manila")));
});


test("explicit export columns are canonical and only selected values are serialized in either format", () => {
  for (const invalid of ["", "hidden", "ticket, ticket", "ticket,ticket", "ticket,unknown", ["ticket", "status"], "x".repeat(1024)]) {
    assert.throws(() => parseHistoryExportColumns(invalid), { statusCode: 400 });
  }
  assert.deepEqual(parseHistoryExportColumns(undefined), ["ticket", "customer", "status", "updated"]);
  const columns = parseHistoryExportColumns("completedBy,serviceDuration");
  assert.deepEqual(columns, ["serviceDuration", "completedBy"]);
  assert.equal(buildHistoryCsv([tickets[0]], columns), '"Service duration (seconds)","Completed by"\n"1440","Finish Staff"');
  assert.equal(buildHistoryCsv([tickets[0]]).split("\n")[0], '"Ticket","Customer","Status","Updated"');

  const doc = new PDFDocument({ margin: 48 });
  const text = [];
  const write = doc.text.bind(doc);
  doc.text = (line, ...args) => { text.push(line); return write(line, ...args); };
  writeHistoryPdf(doc, { tenantName: "Fixture business", range: "today", tickets: [tickets[0]], columns });
  doc.end();
  assert.equal(text.at(-1), "Service duration: 24m 0s\nCompleted by: Finish Staff");
  assert.doesNotMatch(text.join("\n"), /FIX001|quoted|served|Ticket:|Customer:|Status:|Joined:|Total wait:/i);
});
