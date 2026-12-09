import express from "express"
import mongoose from "mongoose"
import authMiddleware from "../middleware/authMiddleware.js"
import models from "../model/auth/authSchema.js"
import AssignCustomer, { callQueueScope, latestQueueCall } from "../model/secondaryUser/assignCustomerSchema.js"
import Customer from "../model/secondaryUser/tallyCustomerSchema.js"
import CustomerCall, { callOutcomeGroups, callOutcomes, getCallStatus } from "../model/secondaryUser/customerCallSchema.js"
import { INDIA_UTC_OFFSET_MS, TALLY_COMPANY } from "../config/tally.js"

const router = express.Router()
const isId = value => typeof value === "string" && /^[a-f0-9]{24}$/i.test(value)
const pageSize = 50
const noCallsOutcome = "Not Yet Called"
const noFollowUpDate = new Date(8_640_000_000_000_000)
const callCursorPattern = /^(-?\d{1,16}):([a-f0-9]{24})$/i
const customerFields = "_id Customer Company Contactperson Mobilenumber ContactNumber Phone2 Gstno gstNo Emailid Address address2 address3 location State Pincode Tallyserialno"

router.use(authMiddleware, async (req, res, next) => {
  try {
    if (!isId(req.owner?.userId) || !await models.Staff.exists({ _id: req.owner.userId })) {
      return res.status(403).json({ message: "A staff account is required." })
    }
    next()
  } catch {
    res.status(503).json({ message: "Unable to verify your staff account." })
  }
})

router.get("/", async (req, res) => {
  const { after, outcome } = req.query
  if (after !== undefined && !isId(after)) return res.status(400).json({ message: "Invalid customer cursor." })
  if (outcome !== undefined && outcome !== noCallsOutcome && !callOutcomes.includes(outcome)) {
    return res.status(400).json({ message: "Invalid customer outcome." })
  }
  const matchingOutcomes = callOutcomeGroups[outcome] ?? [outcome]
  try {
    const staffId = new mongoose.Types.ObjectId(req.owner.userId)
    const [{ page, counts }] = await AssignCustomer.aggregate([
      { $match: { staffId } },
      { $lookup: {
        from: Customer.collection.name, localField: "_id", foreignField: "_id",
        pipeline: [
          { $match: { sourceCompanyId: TALLY_COMPANY } },
          { $project: Object.fromEntries([...customerFields.split(" "), "name"].map(field => [field, 1])) },
        ],
        as: "customer",
      } },
      { $unwind: "$customer" },
      { $lookup: {
        from: CustomerCall.collection.name, localField: "_id", foreignField: "customerId",
        ...callQueueScope,
        pipeline: [
          ...latestQueueCall,
          { $project: { outcome: 1, selectedOutcome: 1, remarks: 1, followUpDate: 1 } },
        ],
        as: "latestCall",
      } },
      { $set: { outcome: { $ifNull: [{ $first: "$latestCall.selectedOutcome" }, { $first: "$latestCall.outcome" }, noCallsOutcome] } } },
      { $facet: {
        counts: [{ $group: { _id: "$outcome", count: { $sum: 1 } } }],
        page: [
          { $match: {
            ...(outcome ? { outcome: { $in: matchingOutcomes } } : {}),
            ...(after ? { _id: { $gt: new mongoose.Types.ObjectId(after) } } : {}),
          } },
          { $sort: { _id: 1 } },
          { $limit: pageSize + 1 },
          { $replaceWith: { $mergeObjects: ["$customer", { latestCall: { $first: "$latestCall" } }] } },
        ],
      } },
    ])
    const customers = page.slice(0, pageSize)
    for (const customer of customers) customer.Customer = customer.name || customer.Customer
    const outcomeCounts = {}
    let total = 0
    for (const { _id, count } of counts) {
      const tile = getCallStatus(_id)
      outcomeCounts[tile] = (outcomeCounts[tile] ?? 0) + count
      if (!outcome || matchingOutcomes.includes(_id)) total += count
    }
    res.json({
      data: customers, total, outcomeCounts, outcomes: callOutcomes, outcomeGroups: callOutcomeGroups,
      nextCursor: page.length > pageSize ? customers.at(-1)._id : null,
    })
  } catch {
    res.status(503).json({ message: "Unable to load your assigned customers." })
  }
})

router.get("/calls", async (req, res) => {
  const { outcome, before } = req.query
  const cursor = typeof before === "string" ? callCursorPattern.exec(before) : null
  if ((outcome !== undefined && !callOutcomes.includes(outcome)) ||
      (before !== undefined && (!outcome || (!cursor && !isId(before))))) {
    return res.status(400).json({ message: "Invalid call history filter." })
  }
  try {
    let afterCursor = []
    if (before) {
      const legacyCall = cursor ? null : await CustomerCall.findById(before).select("followUpDate").lean()
      const date = cursor ? new Date(Number(cursor[1])) : legacyCall?.followUpDate ?? noFollowUpDate
      if ((!cursor && !legacyCall) || !Number.isFinite(date.getTime())) {
        return res.status(400).json({ message: "Invalid call history cursor." })
      }
      const id = new mongoose.Types.ObjectId(cursor?.[2] ?? before)
      afterCursor = [{ $match: { $or: [
        { followUpSort: { $gt: date } },
        { followUpSort: date, "calls._id": { $lt: id } },
      ] } }]
    }
    const staffId = new mongoose.Types.ObjectId(req.owner.userId)
    const [{ counts, calls }] = await AssignCustomer.aggregate([
      { $match: { staffId } },
      { $lookup: {
        from: Customer.collection.name, localField: "_id", foreignField: "_id",
        pipeline: [{ $match: { sourceCompanyId: TALLY_COMPANY } }, { $project: { name: 1, Customer: 1, Contactperson: 1 } }],
        as: "customer",
      } },
      { $unwind: "$customer" },
      { $lookup: {
        from: CustomerCall.collection.name, localField: "_id", foreignField: "customerId",
        ...callQueueScope,
        pipeline: [...latestQueueCall, { $project: { outcome: { $ifNull: ["$selectedOutcome", "$outcome"] }, createdAt: "$latestAt", followUpDate: 1, remarks: 1, softwareTrade: 1, currentSoftware: 1, serialNumber: 1 } }],
        as: "calls",
      } },
      { $unwind: "$calls" },
      { $facet: {
        counts: [{ $group: { _id: "$calls.outcome", count: { $sum: 1 } } }],
        calls: [
          { $match: {
            "calls.outcome": outcome ? { $in: callOutcomeGroups[outcome] ?? [outcome] } : null,
          } },
          { $set: { followUpSort: { $ifNull: ["$calls.followUpDate", noFollowUpDate] } } },
          ...afterCursor,
          { $sort: { followUpSort: 1, "calls._id": -1 } },
          { $limit: pageSize + 1 },
          { $project: {
            _id: "$calls._id", customerId: "$_id", outcome: "$calls.outcome",
            createdAt: "$calls.createdAt", followUpDate: "$calls.followUpDate", remarks: "$calls.remarks",
            softwareTrade: "$calls.softwareTrade", currentSoftware: "$calls.currentSoftware", serialNumber: "$calls.serialNumber",
            customerName: { $ifNull: ["$customer.name", "$customer.Customer", "$customer.Contactperson", "Customer unavailable"] },
          } },
        ],
      } },
    ])
    const page = calls.slice(0, pageSize)
    const last = page.at(-1)
    res.json({
      counts: Object.fromEntries(counts.map(row => [row._id, row.count])),
      data: page.map(call => ({ ...call, status: getCallStatus(call.outcome) })),
      nextCursor: calls.length > pageSize ? `${(last.followUpDate ?? noFollowUpDate).getTime()}:${last._id}` : null,
    })
  } catch {
    res.status(503).json({ message: "Unable to load your call history." })
  }
})

router.post("/:customerId/calls", async (req, res) => {
  const { customerId } = req.params
  const { outcome } = req.body || {}
  const status = getCallStatus(outcome)
  const interested = status === "Interested"
  const { followUpDate = null, remarks = "" } = outcome === "Not Interested" ? {} : req.body || {}
  if (!isId(customerId) || !callOutcomes.includes(outcome) ||
      typeof remarks !== "string" || remarks.trim().length > 4000 ||
      (followUpDate !== null && (typeof followUpDate !== "string" || !Number.isFinite(Date.parse(followUpDate))))) {
    return res.status(400).json({ message: "Enter a valid call outcome, follow-up date and remarks." })
  }
  const { softwareTrade = "", currentSoftware = "", serialNumber = "" } = interested ? req.body : {}
  if (interested && [[softwareTrade, 150], [currentSoftware, 200], [serialNumber, 200]]
    .some(([value, limit]) => typeof value !== "string" || value.trim().length > limit)) {
    return res.status(400).json({ message: "Enter valid trade, current software and serial number details." })
  }
  const staffId = req.owner.userId
  try {
    const [assignment, customer] = await Promise.all([
      AssignCustomer.exists({ _id: customerId, staffId }),
      Customer.exists({ _id: customerId, sourceCompanyId: TALLY_COMPANY }),
    ])
    if (!assignment || !customer) return res.status(404).json({ message: "This customer is no longer assigned to you." })
    const createdAt = new Date()
    const nextDay = new Date(createdAt.getTime() + INDIA_UTC_OFFSET_MS)
    nextDay.setUTCHours(24, 0, 0, 0)
    if (followUpDate && Date.parse(followUpDate) < nextDay.getTime() - INDIA_UTC_OFFSET_MS) {
      return res.status(400).json({ message: "Choose a follow-up date from the next calendar day onward (IST)." })
    }
    const day = new Date(createdAt.getTime() + INDIA_UTC_OFFSET_MS).toISOString().slice(0, 10)
    const filter = { customerId, staffId, rollup: true }
    const update = {
      $inc: { callCount: 1, [`dailyCounts.${day}`]: 1 },
      $set: { outcome: status, followUpDate, remarks, lastCallAt: createdAt, ...(interested ? { softwareTrade, currentSoftware, serialNumber } : {}) },
      $unset: {},
    }
    if (status !== outcome) update.$set.selectedOutcome = outcome
    else update.$unset.selectedOutcome = 1
    if (!interested) Object.assign(update.$unset, { softwareTrade: 1, currentSoftware: 1, serialNumber: 1 })
    await CustomerCall.init()
    let call
    try {
      call = await CustomerCall.findOneAndUpdate(filter, update, { upsert: true, new: true, runValidators: true })
    } catch (error) {
      if (error.code !== 11000) throw error
      call = await CustomerCall.findOneAndUpdate(filter, update, { new: true, runValidators: true })
    }
    const savedOutcome = call.selectedOutcome ?? call.outcome
    res.status(201).json({ id: call._id, tileOutcome: getCallStatus(savedOutcome) })
  } catch {
    res.status(503).json({ message: "Unable to save call details." })
  }
})

export default router
