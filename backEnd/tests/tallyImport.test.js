import { test, before, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { once } from "node:events"
import net from "node:net"
import express from "express"
import mongoose from "mongoose"
import jwt from "jsonwebtoken"
import tallyRoutes, { margRoutes } from "../routes/tallyRoutes.js"
import Branch from "../model/primaryUser/branchSchema.js"
import tallyReportRoutes from "../routes/tallyReportRoutes.js"
import assignedCustomerRoutes from "../routes/assignedCustomerRoutes.js"
import Customer from "../model/secondaryUser/tallyCustomerSchema.js"
import RegisteredCustomer from "../model/secondaryUser/customerSchema.js"
import AssignCustomer from "../model/secondaryUser/assignCustomerSchema.js"
import CustomerCall from "../model/secondaryUser/customerCallSchema.js"
import models from "../model/auth/authSchema.js"
import { TallyImport, TallyBatch, TallySequence } from "../model/tallyImportSchema.js"
import { ensureTallyIndexes } from "../services/tallyImportService.js"
import { processNextTallyImport } from "../services/tallyWorker.js"
import { normalizeTallyRecord, tallyUpsert } from "../services/tallyRecords.js"
import { createTallyJsonReader } from "../services/tallyJsonReader.js"

let mongo, directory, server, base, adminToken
let cametBranch, accuanetBranch
const key = "test-only-tally-key-more-than-32-characters"
const margKey = "test-only-marg-key-more-than-32-characters"
const environment = Object.fromEntries(["TALLY_API_KEY_SHA256", "MARG_API_KEY_SHA256", "JWT_SECRET_KEY"].map(name => [name, process.env[name]]))
const sha = body => createHash("sha256").update(body).digest("hex")
const record = (id, extra = {}) => ({ Customer: `Customer ${id}`, ContactNumber: "0012345", Mobilenumber: "+919876543210", Tallyserialno: id, ...extra })
const bodyFor = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n"
async function upload(rows, requestId = "test-import", overrides = {}) {
  const body = typeof rows === "string" ? rows : bodyFor(rows)
  const response = await fetch(`${base}/integration/imports`, { method: "POST", headers: {
    "Content-Type": "application/x-ndjson", "X-Tally-API-Key": key,
    "Idempotency-Key": requestId, "X-Content-SHA256": sha(body), ...overrides,
  }, body })
  return { status: response.status, data: await response.json() }
}

before(async () => {
  const probe = net.createServer()
  probe.listen(0, "127.0.0.1"); await once(probe, "listening")
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  directory = await mkdtemp(join(tmpdir(), "crm-tally-test-"))
  mongo = spawn(process.env.MONGOD_BINARY || "C:/Program Files/MongoDB/Server/6.0/bin/mongod.exe", ["--dbpath", directory, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  let diagnostic = "", connectionError = ""
  const capture = chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-3500) }
  mongo.stdout.on("data", capture)
  mongo.stderr.on("data", capture)
  let spawnError
  mongo.on("error", error => { spawnError = error })
  let connected = false
  for (let attempt = 0; attempt < 80; attempt++) {
    if (spawnError) throw spawnError
    try { await mongoose.connect(`mongodb://127.0.0.1:${port}/tally_test`, { serverSelectionTimeoutMS: 300 }); connected = true; break }
    catch (error) { connectionError = error.message; await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  assert.ok(connected, `Isolated MongoDB did not start: ${connectionError}\n${diagnostic}`)
  await Customer.collection.createIndex({ sourceCompanyId: 1, name: 1, Mobilenumber: 1 }, {
    unique: true, name: "tally_customer_name_mobile", partialFilterExpression: { name: { $gt: "" } },
  })
  await Customer.collection.createIndex({ sourceCompanyId: 1, Customer: 1, Tallyserialno: 1, Mobilenumber: 1 }, {
    unique: true, name: "tally_customer_match",
  })
  await ensureTallyIndexes()
  const indexNames = (await Customer.collection.indexes()).map(index => index.name)
  assert.ok(indexNames.includes("tally_customer_branch_identity"))
  assert.ok(!indexNames.includes("tally_customer_name_mobile") && !indexNames.includes("tally_customer_match"))
  process.env.TALLY_API_KEY_SHA256 = sha(key)
  process.env.MARG_API_KEY_SHA256 = sha(margKey)
  process.env.JWT_SECRET_KEY = "test-only-jwt-secret"
  const app = express()
  app.use("/integration", tallyRoutes) // deliberately no JSON parser
  app.use("/marg", margRoutes)
  app.use("/report", express.json(), tallyReportRoutes)
  app.use("/assigned", express.json(), assignedCustomerRoutes)
  server = app.listen(0, "127.0.0.1"); await once(server, "listening")
  base = `http://127.0.0.1:${server.address().port}`
  const id = new mongoose.Types.ObjectId()
  await models.Admin.collection.insertOne({ _id: id, role: "Admin" })
  adminToken = jwt.sign({ userId: String(id) }, process.env.JWT_SECRET_KEY)
  const companyName = new mongoose.Types.ObjectId()
  const [camet, accuanet] = await Branch.create([
    { branchName: "CAMET", companyName },
    { branchName: "Accuanet", companyName },
  ])
  cametBranch = camet
  accuanetBranch = accuanet
})
beforeEach(async () => {
  await Promise.all([Customer.deleteMany({}), TallyImport.deleteMany({}), TallyBatch.deleteMany({}), TallySequence.deleteMany({})])
})
after(async () => {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await mongoose.disconnect()
  if (mongo?.pid && mongo.exitCode === null) { const exited = once(mongo, "exit"); mongo.kill(); await exited }
  if (directory && resolve(directory).startsWith(resolve(tmpdir()) + "\\")) await rm(directory, { recursive: true, force: true })
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

test("report imports Excel rows and allocates the union of numeric range and checked customers", async () => {
  const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" }
  const post = (path, body) => fetch(`${base}/report/${path}`, { method: "POST", headers, body: JSON.stringify(body) })
  const { insertedId: staffId } = await models.Staff.collection.insertOne({
    name: "Allocation staff", role: "Staff", isVerified: true, email: "allocation@example.test", attendanceId: 102,
  })
  const { insertedId: inactiveStaffId } = await models.Staff.collection.insertOne({
    name: "Inactive staff", role: "Staff", isVerified: false, email: "inactive-allocation@example.test", attendanceId: 103,
  })
  const staff = await (await fetch(`${base}/report/staff`, { headers })).json()
  assert.ok(staff.data.some(member => member._id === String(staffId)))
  assert.ok(!staff.data.some(member => member._id === String(inactiveStaffId)))
  const imported = await post("imports", { data: ["2", "10", "11", "100", "3A"].map(serial =>
    record(serial, { Pincode: "001234", Company: "Example Company" })
  ) })
  assert.equal(imported.status, 200)
  assert.equal((await imported.json()).branch, "Marg")
  const rows = await Customer.find().lean()
  assert.equal(rows.length, 5)
  assert.equal(rows[0].Pincode, "001234")
  assert.equal(rows[0].Company, "Example Company")
  const checked = rows.filter(row => ["10", "100"].includes(row.Tallyserialno))
  const selection = { staffId, start: "2", end: "11", customerIds: checked.map(row => row._id) }
  assert.equal((await post("assign", { ...selection, staffId: inactiveStaffId })).status, 404)
  const rangePreview = await fetch(`${base}/report?start=2&end=11`, { headers })
  assert.equal(rangePreview.status, 200)
  assert.deepEqual((await rangePreview.json()).data.map(row => row.Tallyserialno).sort(), ["10", "11", "2"])
  const fullReport = await (await fetch(`${base}/report?branch=Marg`, { headers })).json()
  const firstRows = await (await fetch(`${base}/report?branch=Marg&rowStart=2&rowEnd=4&limit=2`, { headers })).json()
  assert.equal(firstRows.matchingTotal, 3)
  assert.deepEqual(firstRows.data.map(row => row._id), fullReport.data.slice(1, 3).map(row => row._id))
  const laterRows = await (await fetch(`${base}/report?branch=Marg&rowStart=2&rowEnd=4&limit=2&after=${firstRows.nextCursor}`, { headers })).json()
  assert.deepEqual(laterRows.data.map(row => row._id), [fullReport.data[3]._id])
  assert.equal(laterRows.nextCursor, null)
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post("assign", { ...selection, pendingOnly: attempt === 0 })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).assigned, 4)
  }
  const allocations = await AssignCustomer.find({ staffId }).lean()
  const remainingResponse = await fetch(`${base}/report?limit=1`, { headers })
  assert.equal(remainingResponse.status, 200)
  const remaining = await remainingResponse.json()
  assert.deepEqual(remaining.data.map(row => row.Tallyserialno), ["3A"])
  assert.equal(remaining.data[0].branch, "Marg")
  assert.equal(remaining.data[0].branchId, String(accuanetBranch._id))
  const margSearch = await fetch(`${base}/report?search=Marg`, { headers }).then(res => res.json())
  assert.deepEqual(margSearch.data.map(row => row.Tallyserialno), ["3A"])
  assert.equal(remaining.nextCursor, null)
  assert.equal(remaining.total, 1)
  assert.equal(remaining.matchingTotal, 1)
  const allCustomers = await (await fetch(`${base}/report?allocation=all&branch=Marg&gst=without&limit=10`, { headers })).json()
  assert.equal(allCustomers.total, 5)
  assert.equal(allCustomers.matchingTotal, 5)
  assert.equal(allCustomers.data.filter(row => row.isAllocated).length, 4)
  assert.equal(allCustomers.data.find(row => row.Tallyserialno === "3A").isAllocated, false)
  assert.equal((await post("assign", { ...selection, pendingOnly: true })).status, 404)
  const otherBranch = await (await fetch(`${base}/report?branch=Tally`, { headers })).json()
  assert.deepEqual(otherBranch.data, [])
  assert.equal(otherBranch.total, 1)
  assert.equal(otherBranch.matchingTotal, 0)
  const allocatedSearch = await fetch(`${base}/report?search=100`, { headers }).then(res => res.json())
  assert.deepEqual(allocatedSearch.data, [])
  const allocatedRange = await fetch(`${base}/report?start=2&end=11`, { headers }).then(res => res.json())
  assert.deepEqual(allocatedRange.data, [])
  assert.deepEqual(
    rows.filter(row => allocations.some(allocation => allocation._id.equals(row._id)))
      .map(row => row.Tallyserialno).sort(),
    ["10", "100", "11", "2"]
  )
  const staffToken = jwt.sign({ userId: String(staffId) }, process.env.JWT_SECRET_KEY)
  const staffHeaders = { Authorization: `Bearer ${staffToken}`, "Content-Type": "application/json" }
  const response = await fetch(`${base}/assigned`, { headers: staffHeaders })
  assert.equal(response.status, 200)
  const report = await response.json()
  assert.equal(report.total, 4)
  assert.deepEqual(report.data.map(row => row.Tallyserialno).sort(), ["10", "100", "11", "2"])
  const logCall = (id, draft) => fetch(`${base}/assigned/${id}/calls`, {
    method: "POST", headers: staffHeaders, body: JSON.stringify(draft),
  })
  assert.ok(report.outcomes.includes("Convert to Lead"))
  const draft = {
    outcome: "Convert to Lead", followUpDate: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    primeAttention: true, remarks: "Requested pricing.",
  }
  assert.equal((await logCall(rows.find(row => row.Tallyserialno === "3A")._id, draft)).status, 404)
  assert.equal((await logCall(report.data[0]._id, { ...draft, outcome: "Invalid" })).status, 400)
  const sameDay = await logCall(report.data[0]._id, { ...draft, followUpDate: new Date().toISOString() })
  assert.equal(sameDay.status, 400)
  assert.match((await sameDay.json()).message, /next calendar day/)
  const saved = await logCall(report.data[0]._id, draft)
  assert.equal(saved.status, 201)
  const savedResult = await saved.json()
  assert.equal(savedResult.tileOutcome, "Convert to Lead")
  const call = await CustomerCall.findById(savedResult.id).lean()
  assert.equal(String(call.staffId), String(staffId))
  assert.equal(String(call.customerId), report.data[0]._id)
  assert.equal(call.outcome, draft.outcome)
  assert.equal(call.followUpDate.toISOString(), draft.followUpDate)
  assert.equal(call.primeAttention, undefined)
  assert.equal(call.remarks, draft.remarks)
  await CustomerCall.create({ customerId: new mongoose.Types.ObjectId(), staffId: new mongoose.Types.ObjectId(), outcome: draft.outcome })
  const callsResponse = await fetch(`${base}/assigned/calls?outcome=Convert%20to%20Lead`, { headers: staffHeaders })
  assert.equal(callsResponse.status, 200)
  const history = await callsResponse.json()
  assert.equal(history.counts[draft.outcome], 1)
  assert.equal(history.data.length, 1)
  assert.equal(history.data[0].customerName, report.data[0].Customer)
  assert.equal(history.data[0].outcome, draft.outcome)
  assert.equal(history.data[0].createdAt, call.lastCallAt.toISOString())
  const convertedCustomers = await fetch(`${base}/assigned?outcome=Convert%20to%20Lead`, { headers: staffHeaders }).then(res => res.json())
  assert.ok(convertedCustomers.data.some(customer => customer._id === report.data[0]._id))
  const pending = await fetch(`${base}/assigned?outcome=Not%20Yet%20Called`, { headers: staffHeaders }).then(res => res.json())
  assert.equal(pending.total, 3)
  assert.ok(pending.data.every(customer => customer._id !== report.data[0]._id))
  assert.equal(history.data[0].followUpDate, draft.followUpDate)
  const { insertedId: idleStaffId } = await models.Staff.collection.insertOne({ name: "No calls", role: "Staff", isVerified: true, email: "idle@example.test", attendanceId: 101 })
  await CustomerCall.create({ customerId: call.customerId, staffId, outcome: "Wrong Number" })
  const summaryUrl = `${base}/report/call-summary`
  assert.equal((await fetch(summaryUrl, { headers: staffHeaders })).status, 403)
  const summaryResponse = await fetch(summaryUrl, { headers })
  assert.equal(summaryResponse.status, 200)
  const summary = await summaryResponse.json()
  assert.equal(summary.totals.total, 2)
  assert.equal(summary.totals.pending, 3)
  assert.equal(summary.totals.outcomes["Wrong Number"], 1)
  assert.equal(summary.totals.outcomes[draft.outcome], undefined)
  assert.equal(summary.staff.find(member => member._id === String(staffId)).total, 2)
  assert.equal(summary.staff.find(member => member._id === String(idleStaffId)).total, 0)
  assert.equal(summary.staff.find(member => member._id === String(staffId)).assignedCount, 4)
  assert.equal(summary.staff.find(member => member._id === String(staffId)).pendingCount, 3)
  assert.equal(summary.staff.find(member => member._id === String(idleStaffId)).assignedCount, 0)
  const dated = await (await fetch(`${summaryUrl}?period=date&date=1900-01-01`, { headers })).json()
  assert.equal(dated.staff.find(member => member._id === String(staffId)).assignedCount, 4)
  assert.equal(dated.totals.total, 0)
  assert.equal(dated.totals.pending, 3)
  assert.equal(dated.staff.find(member => member._id === String(staffId)).pendingCount, 3)
  const updatedCustomerId = report.data[1]._id
  const softwareDetails = { softwareTrade: "Retail Trading", currentSoftware: "Marg", serialNumber: "00042" }
  assert.equal((await logCall(updatedCustomerId, { ...draft, ...softwareDetails, outcome: "Interested" })).status, 201)
  const interestedHistory = await (await fetch(`${base}/assigned/calls?outcome=Interested`, { headers: staffHeaders })).json()
  const interestedSummary = await (await fetch(`${summaryUrl}/details?outcome=Interested`, { headers })).json()
  for (const [key, value] of Object.entries(softwareDetails)) {
    assert.equal(interestedHistory.data[0][key], value)
    assert.equal(interestedSummary.data[0][key], value)
  }
  const overwritten = await logCall(updatedCustomerId, { ...draft, ...softwareDetails, outcome: "Not Interested" })
  assert.equal(overwritten.status, 201)
  const overwrittenResult = await overwritten.json()
  assert.equal(overwrittenResult.id, interestedSummary.data[0]._id)
  assert.equal(overwrittenResult.tileOutcome, "Not Interested")
  assert.equal(await CustomerCall.countDocuments({ customerId: updatedCustomerId, staffId }), 1)
  const current = await CustomerCall.findById(interestedSummary.data[0]._id).lean()
  assert.equal(current.callCount, 2)
  const day = Object.keys(current.dailyCounts)[0]
  const previousDay = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10)
  await CustomerCall.updateOne({ _id: current._id }, { $inc: {
    [`dailyCounts.${day}`]: -1, [`dailyCounts.${previousDay}`]: 1,
  } })
  const today = await (await fetch(`${summaryUrl}?period=today`, { headers })).json()
  assert.equal(today.totals.total, 3)
  assert.equal(today.totals.outcomes["Not Interested"], 1)
  assert.equal(today.totals.outcomes.Interested, undefined)
  const previous = await (await fetch(`${summaryUrl}?period=date&date=${previousDay}`, { headers })).json()
  assert.equal(previous.totals.total, 1)
  assert.deepEqual(previous.totals.outcomes, {})
  await AssignCustomer.create({ _id: new mongoose.Types.ObjectId(), staffId, assignedBy: staffId })
  const updatedReport = await (await fetch(`${base}/assigned`, { headers: staffHeaders })).json()
  assert.equal(updatedReport.total, 4)
  assert.deepEqual(updatedReport.outcomeCounts, { "Wrong Number": 1, "Not Interested": 1, "Not Yet Called": 2 })
  const uncalled = await fetch(`${base}/assigned?outcome=Not%20Yet%20Called`, { headers: staffHeaders }).then(res => res.json())
  assert.equal(uncalled.total, 2)
  assert.ok(uncalled.data.every(customer => !customer.latestCall))
  const filteredReport = await (await fetch(`${base}/assigned?outcome=Not%20Interested`, { headers: staffHeaders })).json()
  assert.equal(filteredReport.total, 1)
  assert.deepEqual(filteredReport.data.map(row => row._id), [updatedCustomerId])
  const detailsUrl = `${summaryUrl}/details?outcome=Not%20Interested`
  const transferUrl = `${summaryUrl}/reassign`
  assert.equal((await fetch(detailsUrl, { headers: staffHeaders })).status, 403)
  const detailsResponse = await fetch(detailsUrl, { headers })
  assert.equal(detailsResponse.status, 200)
  const details = (await detailsResponse.json()).data
  assert.equal(details.length, 1)
  const [detail] = details
  assert.equal(detail.remarks, "")
  assert.equal(detail.followUpDate, null)
  assert.equal(detail.softwareTrade, undefined)
  assert.equal(detail.currentSoftware, undefined)
  assert.equal(detail.serialNumber, undefined)
  assert.ok(detail.createdAt)
  assert.equal(detail.staffId, String(staffId))
  assert.equal(detail.assignment.staffId, String(staffId))
  const transfer = (requestHeaders, branch = "Marg") => fetch(transferUrl, {
    method: "PATCH", headers: requestHeaders, body: JSON.stringify({
      fromStaffId: staffId, toStaffId: idleStaffId, outcome: "Not Interested", branch,
    }),
  })
  assert.equal((await transfer(staffHeaders)).status, 403)
  assert.equal((await (await transfer(headers, "Tally")).json()).reassigned, 0)
  const cametSummary = await (await fetch(`${summaryUrl}?branch=Tally`, { headers })).json()
  assert.equal(cametSummary.totals.total, 0)
  assert.equal(cametSummary.totals.pending, 0)
  const margSummary = await (await fetch(`${summaryUrl}?branch=Marg`, { headers })).json()
  assert.equal(margSummary.staff.find(member => member._id === String(staffId)).assignedCount, 4)
  assert.equal(margSummary.totals.outcomes["Not Interested"], 1)
  assert.deepEqual((await (await fetch(`${detailsUrl}&branch=Tally`, { headers })).json()).data, [])
  assert.equal((await (await fetch(`${detailsUrl}&branch=Marg`, { headers })).json()).data[0]._id, detail._id)
  const originalAssignment = await AssignCustomer.findById(updatedCustomerId).lean()
  const originalCall = await CustomerCall.findById(detail._id).lean()
  const assignmentCount = await AssignCustomer.countDocuments()
  const callCount = await CustomerCall.countDocuments()
  const moved = await transfer(headers)
  assert.equal(moved.status, 200)
  assert.equal((await moved.json()).reassigned, 1)
  assert.equal((await (await transfer(headers)).json()).reassigned, 0)
  const assignment = await AssignCustomer.findById(updatedCustomerId).lean()
  assert.equal(String(assignment.staffId), String(idleStaffId))
  assert.deepEqual(assignment._id, originalAssignment._id)
  assert.deepEqual(assignment.assignedBy, originalAssignment.assignedBy)
  assert.equal(String(assignment.carriedCallId), detail._id)
  assert.deepEqual(await CustomerCall.findById(detail._id).lean(), originalCall)
  assert.equal(await AssignCustomer.countDocuments(), assignmentCount)
  assert.equal(await CustomerCall.countDocuments(), callCount)
  assert.equal(assignment.transfers, undefined)
  const afterTransfer = await (await fetch(summaryUrl, { headers })).json()
  assert.equal(afterTransfer.totals.pending, 2)
  const source = afterTransfer.staff.find(member => member._id === String(staffId))
  const destination = afterTransfer.staff.find(member => member._id === String(idleStaffId))
  assert.equal(source.assignedCount, 3)
  assert.equal(destination.assignedCount, 1)
  assert.equal(source.pendingCount, 2)
  assert.equal(destination.pendingCount, 0)
  assert.equal(source.outcomes["Not Interested"], undefined)
  assert.equal(source.outcomes.Interested, undefined)
  assert.equal(source.total, 4)
  assert.equal(destination.total, 0)
  assert.equal(destination.outcomes["Not Interested"], 1)
  assert.equal((await fetch(`${base}/assigned`, { headers: staffHeaders }).then(res => res.json())).total, 3)
  const historyUrl = `${base}/assigned/calls?outcome=Not%20Interested`
  assert.deepEqual((await fetch(historyUrl, { headers: staffHeaders }).then(res => res.json())).data, [])
  assert.equal((await logCall(updatedCustomerId, draft)).status, 404)
  const recipientHeaders = { Authorization: `Bearer ${jwt.sign({ userId: String(idleStaffId) }, process.env.JWT_SECRET_KEY)}` }
  const received = await fetch(`${base}/assigned?outcome=Not%20Interested`, { headers: recipientHeaders }).then(res => res.json())
  assert.equal(received.total, 1)
  assert.equal(received.data[0]._id, updatedCustomerId)
  assert.equal(received.data[0].latestCall.remarks, "")
  assert.equal(received.data[0].latestCall.followUpDate, null)
  const receivedHistory = await fetch(historyUrl, { headers: recipientHeaders }).then(res => res.json())
  assert.equal(receivedHistory.data[0]._id, detail._id)
  assert.equal(String((await CustomerCall.findById(detail._id).lean()).staffId), String(staffId))
  let recipientCallId
  let submissions = 0
  for (const [outcome, tile] of [
    ["Switched Off", "No Answer"], ["Unreachable", "No Answer"], ["Busy", "No Answer"], ["No Answer", "No Answer"],
    ["Interested", "Interested"], ["Follow-up Needed", "Interested"], ["Callback Requested", "Interested"],
    ["Do Not Call", "Do Not Call"],
  ]) {
    const savedOutcome = await fetch(`${base}/assigned/${updatedCustomerId}/calls`, {
      method: "POST",
      headers: { ...recipientHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ outcome, ...softwareDetails }),
    })
    assert.equal(savedOutcome.status, 201)
    const saved = await savedOutcome.json()
    recipientCallId ??= saved.id
    assert.equal(saved.id, recipientCallId)
    assert.notEqual(saved.id, detail._id)
    assert.equal(saved.tileOutcome, tile)
    const stored = await CustomerCall.findById(saved.id).lean()
    assert.equal(stored.outcome, tile)
    assert.equal(stored.callCount, ++submissions)
    assert.equal(stored.selectedOutcome, tile === outcome ? undefined : outcome)
    const filter = encodeURIComponent(tile)
    const filtered = await (await fetch(`${base}/assigned?outcome=${filter}`, { headers: recipientHeaders })).json()
    assert.equal(filtered.outcomeCounts[tile], 1)
    assert.equal(filtered.data[0]._id, updatedCustomerId)
    const tileHistory = await (await fetch(`${base}/assigned/calls?outcome=${filter}`, { headers: recipientHeaders })).json()
    const historyRow = tileHistory.data.find(row => row._id === saved.id)
    assert.equal(historyRow.outcome, outcome)
    assert.equal(historyRow.status, tile)
    for (const [key, value] of Object.entries(softwareDetails)) {
      assert.equal(historyRow[key], tile === "Interested" ? value : undefined)
    }
  }
  const groupedSummary = await (await fetch(summaryUrl, { headers })).json()
  const recipientSummary = groupedSummary.staff.find(member => member._id === String(idleStaffId))
  assert.equal(recipientSummary.total, 8)
  assert.deepEqual(recipientSummary.outcomes, { "Do Not Call": 1 })
  assert.equal(await CustomerCall.countDocuments({ customerId: updatedCustomerId }), 2)
  const transferSelection = body => fetch(transferUrl, {
    method: "PATCH", headers, body: JSON.stringify(body),
  })
  const keepStatus = await transferSelection({
    fromStaffId: idleStaffId, toStaffId: staffId, outcome: "Do Not Call", callIds: [recipientCallId], mode: "same",
  })
  assert.equal((await keepStatus.json()).reassigned, 1)
  const returnedQueue = await (await fetch(`${base}/assigned?outcome=Do%20Not%20Call`, { headers: staffHeaders })).json()
  assert.equal(returnedQueue.data[0].latestCall.outcome, "Do Not Call")
  const inactiveTarget = await transferSelection({ toStaffId: inactiveStaffId, outcome: "Wrong Number", mode: "fresh" })
  assert.equal(inactiveTarget.status, 404)
  const fresh = await transferSelection({ toStaffId: idleStaffId, outcome: "Wrong Number", mode: "fresh" })
  assert.equal((await fresh.json()).reassigned, 1)
  assert.equal(String((await CustomerCall.findById(call._id).lean()).staffId), String(staffId))
  const pendingUrl = `${base}/assigned?outcome=Not%20Yet%20Called`
  const freshQueue = await (await fetch(pendingUrl, { headers: recipientHeaders })).json()
  assert.deepEqual(freshQueue.data.map(row => row._id), [report.data[0]._id])
  const pendingSummary = await (await fetch(summaryUrl, { headers })).json()
  assert.equal(pendingSummary.staff.find(row => row._id === String(idleStaffId)).pendingCount, 1)
  const freshCall = await fetch(`${base}/assigned/${report.data[0]._id}/calls`, {
    method: "POST", headers: { ...recipientHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ outcome: "No Answer" }),
  })
  assert.equal(freshCall.status, 201)
  assert.equal((await (await fetch(pendingUrl, { headers: recipientHeaders })).json()).total, 0)
  const unassignedId = rows.find(row => row.Tallyserialno === "3A")._id
  const unassignedCall = await CustomerCall.create({ customerId: unassignedId, staffId, outcome: "Not Interested" })
  assert.equal((await (await transfer(headers)).json()).reassigned, 0)
  assert.equal(await AssignCustomer.findById(unassignedId), null)
  assert.equal(String((await CustomerCall.findById(unassignedCall._id)).staffId), String(staffId))
  const { insertedId: bulkStaffId } = await models.Staff.collection.insertOne({
    name: "Bulk recipient", role: "Staff", isVerified: true, email: "bulk-allocation@example.test", attendanceId: 104,
  })
  const extraCall = await logCall(report.data[2]._id, { outcome: "No Answer" })
  assert.equal(extraCall.status, 201)
  const allStaffTransfer = await transferSelection({ toStaffId: bulkStaffId, outcome: "No Answer", mode: "same" })
  assert.equal(allStaffTransfer.status, 200)
  assert.equal((await allStaffTransfer.json()).reassigned, 2)
  const bulkHeaders = { Authorization: `Bearer ${jwt.sign({ userId: String(bulkStaffId) }, process.env.JWT_SECRET_KEY)}` }
  const bulkQueue = await (await fetch(`${base}/assigned?outcome=No%20Answer`, { headers: bulkHeaders })).json()
  assert.deepEqual(new Set(bulkQueue.data.map(row => row._id)), new Set([report.data[0]._id, report.data[2]._id]))
  const scheduledCustomerIds = Array.from({ length: 52 }, () => new mongoose.Types.ObjectId())
  await Customer.collection.insertMany(scheduledCustomerIds.map((_id, index) => ({
    _id, name: `Scheduled ${index}`, sourceCompanyId: rows[0].sourceCompanyId,
  })))
  await AssignCustomer.insertMany(scheduledCustomerIds.map(_id => ({ _id, staffId: idleStaffId, assignedBy: staffId })))
  const scheduled = await CustomerCall.insertMany(Array.from({ length: 52 }, (_, index) => ({
    customerId: scheduledCustomerIds[index], staffId: idleStaffId, outcome: "Busy",
    followUpDate: new Date(Date.UTC(2070, 0, 1 + (index * 7) % 13)),
  })))
  const historyByDate = `${base}/assigned/calls?outcome=No%20Answer`
  const firstCalls = await (await fetch(historyByDate, { headers: recipientHeaders })).json()
  assert.equal(firstCalls.data.length, 50)
  assert.ok(firstCalls.nextCursor)
  const nextCalls = await (await fetch(`${historyByDate}&before=${encodeURIComponent(firstCalls.nextCursor)}`, { headers: recipientHeaders })).json()
  const orderedCalls = [...firstCalls.data, ...nextCalls.data]
  const expectedOrder = scheduled.sort((a, b) =>
    a.followUpDate - b.followUpDate || String(b._id).localeCompare(String(a._id)))
  assert.deepEqual(orderedCalls.slice(0, 52).map(call => call._id), expectedOrder.map(call => String(call._id)))
  assert.ok(orderedCalls.slice(52).every(call => !call.followUpDate))
  assert.equal(nextCalls.nextCursor, null)
})

test("row-range allocation assigns report rows directly with the active filters", async () => {
  const staffId = new mongoose.Types.ObjectId()
  await models.Staff.collection.insertOne({
    _id: staffId, name: "Range allocation staff", role: "Staff", isVerified: true,
    email: "range-allocation@example.test", attendanceId: 91003,
  })
  const customers = await Customer.insertMany(Array.from({ length: 4 }, (_, index) => ({
    name: `Direct range customer ${index + 1}`, Customer: `Direct range customer ${index + 1}`,
    sourceCompanyId: "camet-tally", branch: "Tally",
  })))
  const ordered = customers.sort((first, second) => first._id.toString().localeCompare(second._id.toString()))
  const response = await fetch(`${base}/report/assign`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      staffId, rowStart: "2", rowEnd: "3", allocation: "pending", pendingOnly: true,
      branch: "Tally", search: "Direct range customer",
    }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).assigned, 2)
  const allocations = await AssignCustomer.find({ staffId }).sort({ _id: 1 }).lean()
  assert.deepEqual(allocations.map(allocation => String(allocation._id)), ordered.slice(1, 3).map(customer => String(customer._id)))
})

test("Tally push accepts the new customer fields without a serial or mobile", async () => {
  const row = { name: "Example shop", address1: "Main Road", address2: "Floor 2", address3: "Market", pin: "001234", email: "shop@example.com", contact: "Asha", phone1: "0123456", phone2: "0098765", mobile: "", tin: "00123", state: "Kerala", country: "India", location: "Kochi" }
  assert.equal((await upload([row])).status, 202)
  await processNextTallyImport()
  const saved = await Customer.findOne({ name: row.name }).lean()
  assert.equal(saved.branch, "Tally")
  assert.equal(String(saved.branchId), String(cametBranch._id))
  assert.equal(saved.Pincode, row.pin)
  assert.equal(saved.Phone2, row.phone2)
  assert.equal(saved.address2, row.address2)
  assert.equal(saved.address3, row.address3)
  assert.equal(saved.location, row.location)
  assert.equal(saved.tin, row.tin)
  assert.equal(Object.hasOwn(saved, "Tallyserialno"), false)
  assert.equal((await upload([{ ...row, location: "Updated location" }], "repeat-no-serial")).status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments({ name: row.name }), 1)
  assert.equal((await Customer.findById(saved._id).lean()).location, row.location)
  assert.equal((await upload([{ ...row, Tallyserialno: "000123" }], "push-with-serial")).status, 202)
  await processNextTallyImport()
  assert.ok(await Customer.exists({ Customer: row.name, Tallyserialno: "000123" }))
  const excelUpload = await fetch(`${base}/report/imports`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ data: [
      { ...row, name: "Excel customer", Tallyserialno: "000124", pin: "110001", state: "", country: "", location: "" },
      { name: "Blank tax and PIN", Tallyserialno: "000125", phone1: "101" },
      { name: "Explicit location", Tallyserialno: "000126", phone1: "102", pin: "110001", location: "Existing location" },
      { name: "Unknown PIN", Tallyserialno: "000127", phone1: "103", pin: "999999" },
      { name: "TIN lookup", Tallyserialno: "000128", phone1: "104", tin: "29123456789" },
      { name: "GSTIN lookup", Tallyserialno: "000129", Gstno: "33ABCDE1234F1Z5" },
      { name: "Explicit state and country", Tallyserialno: "000130", phone1: "105", state: "Ontario", country: "Canada" },
    ] }),
  })
  assert.equal(excelUpload.status, 200)
  assert.equal((await Customer.findOne({ Tallyserialno: "000124" }).lean()).location, "Central Delhi")
  assert.equal((await Customer.findOne({ Tallyserialno: "000124" }).lean()).Phone2, row.phone2)
  assert.equal((await Customer.findOne({ Tallyserialno: "000125" }).lean()).Country, "India")
  assert.equal((await Customer.findOne({ Tallyserialno: "000126" }).lean()).location, "Central Delhi")
  assert.equal((await Customer.findOne({ Tallyserialno: "000127" }).lean()).location, "")
  assert.equal((await Customer.findOne({ Tallyserialno: "000125" }).lean()).location, "Kerala")
  for (const [serial, state, country] of [
    ["000124", "Delhi", "India"],
    ["000125", "Kerala", "India"],
    ["000127", "", ""],
    ["000128", "Karnataka", "India"],
    ["000129", "Tamil Nadu", "India"],
    ["000130", "Ontario", "Canada"],
  ]) {
    const customer = await Customer.findOne({ Tallyserialno: serial }).lean()
    assert.equal(customer.State, state)
    assert.equal(customer.Country, country)
  }
  assert.equal((await upload([{ name: "Tally push without country", phone1: "101" }], "push-without-country")).status, 202)
  await processNextTallyImport()
  assert.equal((await Customer.findOne({ name: "Tally push without country" }).lean()).Country, "")
})

test("stream upload creates bounded durable batches, worker upserts and repeated sync updates", async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => record(`id-${i}`, { Gstno: "32ABCDE1234F1Z5" }))
  const result = await upload(rows)
  assert.equal(result.status, 202)
  assert.equal(result.data.batchCount, 3)
  assert.deepEqual((await TallyBatch.find({}).sort({ sequence: 1 }).lean()).map(batch => batch.records.length), [500, 500, 1])
  assert.equal(await Customer.countDocuments(), 0)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 1001)
  const first = await Customer.findOne({ Tallyserialno: "id-0" }).lean()
  assert.equal(first.ContactNumber, "0012345")
  assert.equal(first.Gstno, "32ABCDE1234F1Z5")
  const replay = await upload(rows)
  assert.equal(replay.status, 200)
  assert.equal(replay.data.replay, true)
  assert.equal(await TallyImport.countDocuments(), 1)
  assert.equal((await upload([record("id-0", { Address: "Updated address", Gstno: "32ABCDE1234F1Z6" })], "second-import")).status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 1001)
  assert.equal((await Customer.findById(first._id).lean()).Address, "Updated address")
  assert.equal((await Customer.findById(first._id).lean()).Gstno, "32ABCDE1234F1Z5")
  const completed = await TallyImport.findById(result.data.id).lean()
  assert.equal(completed.status, "completed")
  assert.equal(completed.processed, 1001)
})

test("normal JSON objects and arrays stream into batches and reject malformed arrays", async () => {
  for (const payload of [record("normal-one", { Gstno: "32ABCDE1234F1Z5" }), Array.from({ length: 501 }, (_, i) => record(`json-${i}`))]) {
    const response = await fetch(`${base}/integration/imports`, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Tally-API-Key": key,
    }, body: JSON.stringify(payload, null, 2) })
    assert.equal(response.status, 202)
    await processNextTallyImport()
  }
  assert.equal(await Customer.countDocuments(), 502)
  assert.equal((await Customer.findOne({ Tallyserialno: "normal-one" }).lean()).Gstno, "32ABCDE1234F1Z5")
  for (const invalid of ['[{"Customer":"x"},]', '[', '{}{}', '[null]', '{bad}', '[] trailing']) {
    const reader = createTallyJsonReader(async () => {})
    await assert.rejects(async () => { await reader.write(Buffer.from(invalid)); await reader.end() })
  }
  const received = []
  const reader = createTallyJsonReader(async value => received.push(value))
  const unicode = { Customer: 'കസ്റ്റമർ "quoted" \\ text {[]}' }
  const encoded = Buffer.from(JSON.stringify([unicode]))
  for (const byte of encoded) await reader.write(Buffer.from([byte]))
  await reader.end()
  assert.deepEqual(received, [unicode])
})

test("data wrappers accept single and bulk customers without buffering the whole array", async () => {
  const payloads = [
    { data: record("wrapped-one", { State: " Kerala ", Country: " India " }) },
    { data: Array.from({ length: 1001 }, (_, i) => record(`wrapped-${i}`)) },
  ]
  for (const payload of payloads) {
    const response = await fetch(`${base}/integration/imports`, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Tally-API-Key": key,
    }, body: JSON.stringify(payload, null, 2) })
    assert.equal(response.status, 202)
    const job = await response.json()
    assert.equal(job.total, Array.isArray(payload.data) ? 1001 : 1)
    if (Array.isArray(payload.data)) assert.equal(job.batchCount, 3)
    await processNextTallyImport()
  }
  assert.equal(await Customer.countDocuments(), 1002)
  const located = await Customer.findOne({ Tallyserialno: "wrapped-one" }).lean()
  assert.equal(located.State, "Kerala")
  assert.equal(located.Country, "India")
  const repeat = await fetch(`${base}/integration/imports`, { method: "POST", headers: {
    "Content-Type": "application/json", "X-Tally-API-Key": key,
  }, body: JSON.stringify({ data: { ...record("wrapped-one"), Address: "Updated through wrapper", State: "Tamil Nadu", Country: "India" } }) })
  assert.equal(repeat.status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 1002)
  assert.equal((await Customer.findOne({ Tallyserialno: "wrapped-one" }).lean()).Address, "Updated through wrapper")
  assert.equal((await Customer.findById(located._id).lean()).State, "Kerala")
  const received = []
  const reader = createTallyJsonReader(async value => received.push(value))
  for (const byte of Buffer.from(JSON.stringify({ data: [record("split")] }))) await reader.write(Buffer.from([byte]))
  await reader.end()
  assert.deepEqual(received, [record("split")])
  for (const invalid of ['{"data":null}', '{"data":123}', '{"data":[{},]}', '{"data":[{}]', '{"data":{},"extra":1}', '{"data":{},"data":{}}']) {
    const malformed = createTallyJsonReader(async () => {})
    await assert.rejects(async () => { await malformed.write(Buffer.from(invalid)); await malformed.end() })
  }
})

test("API matches by name, fills blanks, and preserves populated fields", async () => {
  const original = record("shared-installation", { Customer: "ABC Traders", Contactperson: "Priya", Address: "Old address", Emailid: "old@example.com" })
  assert.equal((await upload([original], "original")).status, 202)
  await processNextTallyImport()
  const first = await Customer.findOne({ Customer: "ABC Traders" }).lean()
  const updated = { ...original, Tallyserialno: "another-serial", Address: "New address", Emailid: "new@example.com", ContactNumber: "0019999", Gstno: "32ABCDE1234F1Z5" }
  assert.equal((await upload([updated], "details-update")).status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 1)
  const saved = await Customer.findById(first._id).lean()
  assert.equal(saved.Tallyserialno, original.Tallyserialno)
  for (const field of ["Address", "Emailid", "Contactperson", "ContactNumber"]) assert.equal(saved[field], original[field])
  assert.equal(saved.Gstno, updated.Gstno)
  const variants = [
    { ...updated, Customer: "Different customer" },
    { ...updated, Mobilenumber: "+919876543211" },
    { ...updated, Contactperson: "Arun" },
  ]
  assert.equal((await upload(variants, "new-matches")).status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 2)
  assert.equal(await Customer.countDocuments({ name: "ABC Traders" }), 1)
  assert.equal((await upload([updated, ...variants], "repeat-all")).status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 2)
  assert.throws(() => normalizeTallyRecord({ ...original, Customer: "  " }, 1), /Customer is required/)
  await assert.rejects(Customer.collection.insertOne({ ...saved, _id: new mongoose.Types.ObjectId() }), error => error.code === 11000)
})

test("API key is the only required custom header; repeat uploads still upsert", async () => {
  const body = bodyFor([record("key-only")])
  for (let i = 0; i < 2; i++) {
    const response = await fetch(`${base}/integration/imports`, { method: "POST", headers: {
      "Content-Type": "application/x-ndjson", "X-Tally-API-Key": key,
    }, body })
    assert.equal(response.status, 202)
    const result = await response.json()
    const stored = await TallyImport.findById(result.id).lean()
    assert.equal(stored.checksum, sha(body))
    await processNextTallyImport()
  }
  assert.equal(await Customer.countDocuments(), 1)
})

test("duplicates within and across batches preserve the first populated value", async () => {
  const rows = Array.from({ length: 501 }, (_, i) => record(`id-${i}`))
  rows[1] = record("id-0", { Address: "Within batch" })
  rows[500] = record("id-0", { Address: "Last occurrence" })
  assert.equal((await upload(rows)).status, 202)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 499)
  assert.equal((await Customer.findOne({ Tallyserialno: "id-0" }).lean()).Address, "Within batch")
})

test("Excel imports valid rows and reports skipped rows using their original sheet numbers", async () => {
  const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" }
  const url = `${base}/report/imports`
  const exportColumns = [{ key: "name", label: "Name" }, { key: "email", label: "Email" }]
  const post = (data, rowNumbers) => fetch(url, {
    method: "POST", headers, body: JSON.stringify({ data, rowNumbers, exportColumns }),
  })
  const response = await post([
    { name: "Correctable customer", email: "invalid address@example.com", State: 123 },
    { name: "Valid customer", email: "not an address", phone1: "office ext. 42", mobile: 12345 },
    { name: "" },
    { name: "GSTIN only", Gstno: "33ABCDE1234F1Z5" },
    { name: "No phone or GSTIN", phone1: " ", phone2: "", mobile: "", Gstno: " ", tin: "29123456789" },
  ], [4, 7, 11, 12, 13])
  assert.equal(response.status, 200)
  const job = await response.json()
  assert.equal(job.total, 2)
  assert.equal(job.skipped, 3)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(await TallyBatch.countDocuments({ jobId: job.id }), 0)
  assert.equal(await Customer.countDocuments(), 2)
  assert.ok(await Customer.exists({ name: "GSTIN only", Gstno: "33ABCDE1234F1Z5" }))
  assert.equal(await Customer.exists({ name: "No phone or GSTIN" }), null)
  assert.ok(await Customer.exists({
    name: "Valid customer", Emailid: "not an address", ContactNumber: "office ext. 42", Mobilenumber: "12345",
  }))
  const download = job.skippedExport
  assert.deepEqual(download, {
    headers: ["Name", "Email"],
    rows: [
      { row: 4, customer: "Correctable customer", reason: "State must be a string", values: ["Correctable customer", "invalid address@example.com"] },
      { row: 11, customer: "", reason: "Customer is required for matching existing customers", values: ["", ""] },
      { row: 13, customer: "No phone or GSTIN", reason: "No phone number or GSTIN provided", values: ["No phone or GSTIN", ""], duplicate: false },
    ],
  })
  const stored = await TallyImport.collection.findOne({ _id: new mongoose.Types.ObjectId(job.id) })
  assert.equal(stored.skippedRows, undefined)
  assert.equal(stored.skippedExport, undefined)
  assert.equal((await mongoose.connection.db.listCollections({ name: "tallyrejectedrows" }).toArray()).length, 0)
  const { data: jobs } = await (await fetch(url, { headers })).json()
  assert.equal(jobs[0].processed, 2)
  assert.equal(jobs[0].skipped, 3)
  assert.equal(jobs[0].skippedRows, undefined)
  const invalid = await post([{ name: "", email: "no email" }], [8])
  assert.equal(invalid.status, 200)
  const failed = await invalid.json()
  assert.equal(failed.status, "failed")
  assert.equal(failed.skipped, 1)
  assert.equal(failed.total, 0)
  assert.equal((await TallyImport.findById(failed.id)).active, false)
  assert.equal(failed.skippedExport.rows[0].row, 8)
  const corrected = await post([{ name: download.rows[0].values[0], phone2: "42", email: "" }], [2])
  assert.equal(corrected.status, 200)
  assert.equal((await corrected.json()).skipped, 0)
  assert.ok(await Customer.exists({ name: "Correctable customer" }))
})

test("Excel matches Tally customers by name within a branch and fills only blank fields", async () => {
  const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" }
  const url = `${base}/report/imports`
  const post = async (email, extra = {}, branchId) => {
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({
        data: [{ name: "Repeat customer", phone1: "100", phone2: "200", mobile: "123", Gstno: "32GST1", contact: "Priya", email, ...extra }], rowNumbers: [4], branchId,
        exportColumns: [{ key: "name", label: "Name" }, { key: "email", label: "Email" }],
      }),
    })
    assert.equal(response.status, 200)
    const job = await response.json()
    return job
  }
  await post("original@example.com")
  const original = await Customer.findOne().lean()
  await Customer.updateOne({ _id: original._id }, { $unset: { importMatchKey: 1 } })
  const duplicate = await post("changed@example.com")
  const { data: jobs } = await (await fetch(url, { headers })).json()
  const result = jobs.find(job => job.id === duplicate.id)
  assert.equal(result.status, "completed")
  assert.equal(result.processed, 0)
  assert.equal(result.skipped, 1)
  assert.equal(result.duplicateSkipped, 1)
  assert.equal(duplicate.skippedExport.rows[0].row, 4)
  assert.deepEqual(duplicate.skippedExport.rows[0].values, ["Repeat customer", "changed@example.com"])
  assert.match(duplicate.skippedExport.rows[0].reason, /Duplicate data/)
  const backfilled = await post("changed@example.com", {
    phone1: "101", phone2: "201", mobile: "124", Gstno: "32GST2", address1: "New address",
  })
  assert.equal(backfilled.processed, 1)
  assert.equal(await Customer.countDocuments(), 1)
  const updated = await Customer.findById(original._id).lean()
  assert.equal(updated.Emailid, "original@example.com")
  assert.deepEqual([updated.ContactNumber, updated.Phone2, updated.Mobilenumber], ["100", "200", "123"])
  assert.equal(updated.Gstno, "32GST1")
  assert.equal(updated.Address, "New address")
  const withoutIdentifiers = await post("", { phone1: "", phone2: "", mobile: "", Gstno: "", address2: "Suite 5" })
  assert.equal(withoutIdentifiers.processed, 1)
  assert.equal((await Customer.findById(original._id).lean()).address2, "Suite 5")
  await post("other@example.com", {}, cametBranch._id)
  assert.equal(await Customer.countDocuments(), 2)

  await Customer.collection.insertOne({ name: original.name, sourceCompanyId: original.sourceCompanyId,
    branch: original.branch, branchId: original.branchId })
  const ambiguous = await post("other@example.com", { address3: "Unassigned address" })
  assert.match(ambiguous.skippedExport.rows[0].reason, /Multiple customers have this name/)
  assert.equal(await Customer.countDocuments(), 3)
  assert.equal(await Customer.exists({ address3: "Unassigned address" }), null)
})

test("Excel skips registered customer name matches regardless of mobile and exports their original values", async t => {
  const registered = await RegisteredCustomer.create({ customerName: "Registered customer", mobile: "00123" })
  t.after(() => RegisteredCustomer.deleteOne({ _id: registered._id }))
  const response = await fetch(`${base}/report/imports`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      data: [
        { name: "Registered customer", mobile: "00123" },
        { name: "Registered customer", mobile: "00456" },
        { name: "Registered customer", mobile: "" },
        { name: "Different customer", mobile: "00123" },
      ],
      rowNumbers: [4, 5, 6, 7],
      exportColumns: [{ key: "name", label: "Name" }, { key: "mobile", label: "Mobile number" }],
    }),
  })
  assert.equal(response.status, 200)
  const job = await response.json()
  assert.equal(job.duplicateSkipped, 3)
  assert.deepEqual(job.skippedExport.rows, ["00123", "00456", ""].map((mobile, index) => ({
    row: index + 4, customer: "Registered customer", reason: "Already exists in Customers",
    values: ["Registered customer", mobile], duplicate: true,
  })))
  assert.equal(await Customer.countDocuments(), 1)
  assert.ok(await Customer.exists({ name: "Different customer", Mobilenumber: "00123" }))
})

test("Excel worker skips a database-rejected row and saves the other rows in the batch", async () => {
  const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" }
  const url = `${base}/report/imports`
  const branchesResponse = await fetch(`${base}/report/import-branches`, { headers })
  assert.equal(branchesResponse.status, 200)
  const { data: branches } = await branchesResponse.json()
  assert.deepEqual(new Set(branches.map(branch => branch._id)), new Set([String(cametBranch._id), String(accuanetBranch._id)]))
  const invalidBranch = await fetch(url, {
    method: "POST", headers, body: JSON.stringify({ data: [{ name: "Customer" }], branchId: new mongoose.Types.ObjectId() }),
  })
  assert.equal(invalidBranch.status, 400)
  const index = await Customer.collection.createIndex({ Emailid: 1 }, {
    unique: true, partialFilterExpression: { Emailid: { $gt: "" } },
  })
  try {
    await Customer.collection.insertOne({
      name: "Existing customer", Emailid: "shared@example.com", sourceCompanyId: "camet-tally", branch: "Marg",
    })
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({
        data: [
          { name: "Valid customer one", phone1: "101", email: "one@example.com" },
          { name: "Conflicting customer", phone1: "102", email: "shared@example.com" },
          { name: "", email: "invalid address@example.com" },
          { name: "Valid customer two", phone1: "103", email: "two@example.com" },
        ],
        rowNumbers: [3, 7, 9, 15],
        branchId: cametBranch._id,
        exportColumns: [{ key: "name", label: "Name" }, { key: "email", label: "Email" }],
      }),
    })
    assert.equal(response.status, 200)
    const job = await response.json()
    assert.equal(job.skipped, 2)
    assert.equal(job.branch, "Tally")
    assert.equal(job.branchId, String(cametBranch._id))
    const completed = await TallyImport.findById(job.id).lean()
    assert.equal(completed.status, "completed")
    assert.equal(completed.processed, 2)
    assert.equal(completed.total, 2)
    assert.equal(completed.skipped, 2)
    assert.equal(await Customer.countDocuments({ branch: "Tally", branchId: cametBranch._id }), 2)
    const camet = await (await fetch(`${base}/report?search=Camet`, { headers })).json()
    assert.equal(camet.data.length, 2)
    const firstPage = await (await fetch(`${base}/report?branch=Tally&limit=1`, { headers })).json()
    assert.equal(firstPage.data.length, 1)
    assert.equal(firstPage.matchingTotal, 2)
    assert.equal(firstPage.total, 3)
    const nextPage = await (await fetch(`${base}/report?branch=Tally&limit=1&after=${firstPage.nextCursor}`, { headers })).json()
    assert.equal(nextPage.data.length, 1)
    assert.equal(nextPage.matchingTotal, 2)
    assert.equal(nextPage.nextCursor, null)
    const download = job.skippedExport
    assert.deepEqual(download.rows.map(row => row.row), [7, 9])
    assert.match(download.rows[0].reason, /uniqueness rule/)
    assert.deepEqual(download.rows[0].values, ["Conflicting customer", "shared@example.com"])
  } finally {
    await Customer.collection.dropIndex(index)
  }
})

test("invalid records and checksum failures never become eligible for processing", async () => {
  const invalid = await upload([...Array.from({ length: 500 }, (_, i) => record(`id-${i}`)), record("bad", { State: 123 })])
  assert.equal(invalid.status, 422)
  assert.match(invalid.data.message, /Line 501/)
  assert.equal(await processNextTallyImport(), false)
  assert.equal(await Customer.countDocuments(), 0)
  const mismatch = await upload([record("valid")], "bad-hash", { "X-Content-SHA256": "0".repeat(64) })
  assert.equal(mismatch.status, 422)
  assert.equal(await processNextTallyImport(), false)
  assert.throws(() => normalizeTallyRecord(record("x", { sourceCompanyId: "spoof" }), 1), /unsupported field/)
  assert.equal(normalizeTallyRecord(record(""), 1).Tallyserialno, "")
  assert.throws(() => normalizeTallyRecord(record("bad-gst", { Gstno: 123 }), 1), /Gstno must be a string/)
  assert.throws(() => normalizeTallyRecord(record("bad-state", { State: 123 }), 1), /State must be a string/)
  assert.throws(() => normalizeTallyRecord(record("bad-country", { Country: "x".repeat(151) }), 1), /Country exceeds 150/)
  const contact = normalizeTallyRecord(record("optional-phone", { Mobilenumber: null, ContactNumber: 123, Emailid: "invalid address" }), 1)
  assert.equal(contact.Mobilenumber, "")
  assert.equal(contact.ContactNumber, "123")
  assert.equal(contact.Emailid, "invalid address")
})

test("Marg API saves the Accuanet branch ID and keeps its import credentials separate", async () => {
  const tally = await upload([record("same-request-tally")])
  assert.equal(tally.status, 202)
  await processNextTallyImport()
  const body = JSON.stringify({ name: "Marg API customer", Gstno: "32GST1" })
  const send = apiKey => fetch(`${base}/marg/imports`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "X-Marg-API-Key": apiKey,
      "Idempotency-Key": "test-import", "X-Content-SHA256": sha(body),
    },
    body,
  })
  assert.equal((await send(key)).status, 401)
  const response = await send(margKey)
  assert.equal(response.status, 202)
  const job = await response.json()
  assert.equal(job.branch, "Marg")
  assert.equal(job.branchId, String(accuanetBranch._id))
  await processNextTallyImport()
  const saved = await Customer.findOne({ name: "Marg API customer" }).lean()
  assert.equal(saved.branch, "Marg")
  assert.equal(String(saved.branchId), String(accuanetBranch._id))
  assert.equal((await send(margKey)).status, 200)
  assert.equal((await fetch(`${base}/integration/imports/${job.id}`, { headers: { "X-Tally-API-Key": key } })).status, 404)
})

test("Tally and Marg skip CRM names and reject new rows without a phone or GSTIN", async t => {
  const registered = await RegisteredCustomer.create({ customerName: "Registered API customer", mobile: "100" })
  t.after(() => RegisteredCustomer.deleteOne({ _id: registered._id }))
  for (const [path, header, apiKey, branch] of [
    ["integration", "X-Tally-API-Key", key, "Tally"],
    ["marg", "X-Marg-API-Key", margKey, "Marg"],
  ]) {
    const response = await fetch(`${base}/${path}/imports`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [header]: apiKey },
      body: JSON.stringify([
        { name: "Registered API customer", mobile: "200" },
        { name: "No identifiers", email: "customer@example.com" },
        { name: "GST-only API customer", Gstno: "32GST1" },
        { name: "GST-only API customer", address1: "Main Road" },
      ]),
    })
    assert.equal(response.status, 202)
    const job = await response.json()
    await processNextTallyImport()
    const stored = await TallyImport.findById(job.id).lean()
    assert.equal(stored.processed, 2)
    assert.equal(stored.skipped, 2)
    assert.equal(stored.duplicateSkipped, 1)
    assert.equal(await Customer.countDocuments({ branch }), 1)
    assert.ok(await Customer.exists({ name: "GST-only API customer", branch, Address: "Main Road", Gstno: "32GST1" }))
  }
})

test("authentication, idempotency conflicts and source-level backpressure", async () => {
  assert.equal((await upload([record("one")], "unauthorized", { "X-Tally-API-Key": "incorrect" })).status, 401)
  assert.equal((await upload([record("one")])).status, 202)
  assert.equal((await upload([record("different")])).status, 409)
  assert.equal((await upload([record("two")], "overlapping")).status, 409)
  assert.equal(await TallyImport.countDocuments(), 1)
})

test("worker resumes an expired lease and replay of partially applied writes stays idempotent", async () => {
  const result = await upload([record("one"), record("two")])
  await TallyImport.updateOne({ _id: result.data.id }, { $set: { status: "processing", leaseUntil: new Date(0), leaseToken: "crashed" } })
  const bulk = Customer.bulkWrite
  Customer.bulkWrite = async function (ops, options) {
    await bulk.call(this, ops.slice(0, 1), options)
    throw new Error("simulated disconnect after partial commit")
  }
  try { await processNextTallyImport() } finally { Customer.bulkWrite = bulk }
  assert.equal((await TallyImport.findById(result.data.id).lean()).processed, 0)
  assert.equal(await Customer.countDocuments(), 1)
  await processNextTallyImport()
  assert.equal(await Customer.countDocuments(), 2)
  assert.equal((await TallyImport.findById(result.data.id).lean()).processed, 2)
})

test("stale generations and batches cannot overwrite newer writes; dollar values remain literal", async () => {
  const _id = new mongoose.Types.ObjectId()
  const job = { _id, sourceCompanyId: "camet-tally", generation: 2, nextBatch: 1 }
  const newer = record("one", { Address: "$literal-address" })
  const write = (row, importJob) => Customer.bulkWrite([tallyUpsert(normalizeTallyRecord(row, 1), importJob)], { strict: false })
  await write(newer, job)
  await write(record("one", { Address: "Old batch" }), { ...job, nextBatch: 0 })
  await write(record("one", { Address: "Old import" }), { ...job, generation: 1, nextBatch: 100 })
  assert.equal((await Customer.findOne({ Tallyserialno: "one" }).lean()).Address, "$literal-address")
})

test("admin report uses scoped cursors, serial filter and denies ordinary users", async () => {
  await upload([record("one", { Tallyserialno: "shared", Gstno: "32ABCDE1234F1Z5", State: "Kerala", Country: "India" }), record("two", { Customer: "Different customer", Tallyserialno: "shared", Gstno: "32ABCDE1234F1Z5", State: "Kerala", Country: "India" }), record("three")])
  await processNextTallyImport()
  const headers = { Authorization: `Bearer ${adminToken}` }
  assert.equal((await fetch(`${base}/report`)).status, 401)
  const staffToken = jwt.sign({ userId: String(new mongoose.Types.ObjectId()) }, process.env.JWT_SECRET_KEY)
  assert.equal((await fetch(`${base}/report`, { headers: { Authorization: `Bearer ${staffToken}` } })).status, 403)
  const staffAdminId = new mongoose.Types.ObjectId()
  const ordinaryStaffId = new mongoose.Types.ObjectId()
  await models.Staff.collection.insertMany([
    { _id: staffAdminId, email: "admin-in-staff@example.test", role: "Admin", attendanceId: 90001 },
    { _id: ordinaryStaffId, email: "ordinary-staff@example.test", role: "Staff", activeRole: "Admin", attendanceId: 90002 },
  ])
  const staffAdminToken = jwt.sign({ userId: String(staffAdminId) }, process.env.JWT_SECRET_KEY)
  const ordinaryStaffToken = jwt.sign({ userId: String(ordinaryStaffId) }, process.env.JWT_SECRET_KEY)
  assert.equal((await fetch(`${base}/report`, { headers: { Authorization: `Bearer ${staffAdminToken}` } })).status, 200)
  assert.equal((await fetch(`${base}/report/imports`, { headers: { Authorization: `Bearer ${staffAdminToken}` } })).status, 200)
  assert.equal((await fetch(`${base}/report`, { headers: { Authorization: `Bearer ${ordinaryStaffToken}` } })).status, 403)
  let response = await fetch(`${base}/report?serial=shared&limit=1`, { headers })
  assert.equal(response.status, 200)
  const first = await response.json()
  assert.equal(first.data.length, 1)
  assert.equal(first.data[0].Gstno, "32ABCDE1234F1Z5")
  assert.equal(first.data[0].State, "Kerala")
  assert.equal(first.data[0].Country, "India")
  assert.ok(first.nextCursor)
  response = await fetch(`${base}/report?serial=shared&limit=1&after=${first.nextCursor}`, { headers })
  const second = await response.json()
  assert.equal(second.data.length, 1)
  assert.notEqual(second.data[0]._id, first.data[0]._id)
  assert.equal(second.nextCursor, null)
  assert.equal((await fetch(`${base}/report?after=invalid`, { headers })).status, 400)
  const jobs = await (await fetch(`${base}/report/imports`, { headers })).json()
  assert.equal(jobs.data[0].status, "completed")
  const recentJobs = await TallyImport.insertMany(Array.from({ length: 6 }, (_, index) => ({
    sourceCompanyId: "camet-tally", requestId: `activity-${index}`, checksum: "0".repeat(64),
    generation: 1, status: "completed", active: false, createdAt: new Date(Date.now() + 1000 + index),
  })))
  const recentActivity = await (await fetch(`${base}/report/imports`, { headers })).json()
  assert.deepEqual(recentActivity.data.map(job => job.id), recentJobs.slice(1).reverse().map(job => String(job._id)))
  const foreign = await TallyImport.create({ sourceCompanyId: "other-company", requestId: "foreign", checksum: "0".repeat(64), generation: 1, status: "completed", active: false })
  assert.equal((await fetch(`${base}/integration/imports/${foreign._id}`, { headers: { "X-Tally-API-Key": key } })).status, 404)
  assert.equal((await (await fetch(`${base}/report`, { headers })).json()).data.length, 3)
  await Customer.collection.insertMany([
    { sourceCompanyId: "camet-tally", name: "Legacy GST", branch: "Tally", gstNo: "32ABCDE1234F1Z5" },
    { sourceCompanyId: "camet-tally", name: "GST in TIN", branch: "Tally", tin: "32ABCDE1234F1Z5" },
    { sourceCompanyId: "camet-tally", name: "TIN only", branch: "Tally", tin: "32123456789", Gstno: " " },
  ])
  const withGst = await (await fetch(`${base}/report?gst=with&branch=Tally&limit=1`, { headers })).json()
  assert.equal(withGst.total, 6)
  assert.equal(withGst.matchingTotal, 4)
  assert.ok(withGst.nextCursor)
  const withoutGst = await (await fetch(`${base}/report?gst=without&branch=Tally`, { headers })).json()
  assert.equal(withoutGst.matchingTotal, 2)
  assert.deepEqual(withoutGst.data.map(row => row.Customer).sort(), ["Customer three", "TIN only"])
  assert.equal((await fetch(`${base}/report?gst=unknown`, { headers })).status, 400)
})
