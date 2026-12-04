import mongoose from "mongoose"

export const callOutcomeGroups = {
  "No Answer": ["Switched Off", "Unreachable", "Busy", "No Answer"],
  Interested: ["Interested", "Follow-up Needed", "Callback Requested"],
  "Not Interested": ["Not Interested"],
  "Convert to Lead": ["Convert to Lead"],
  "Do Not Call": ["Do Not Call"],
}

export const callOutcomes = [...Object.values(callOutcomeGroups).flat(), "Wrong Number"]
const statusesByOutcome = new Map(Object.entries(callOutcomeGroups)
  .flatMap(([status, outcomes]) => outcomes.map(outcome => [outcome, status])))
export const getCallStatus = outcome => statusesByOutcome.get(outcome) ?? outcome

const schema = new mongoose.Schema({
  customerId: { type: mongoose.Schema.Types.ObjectId, ref: "TallyCustomer", required: true },
  staffId: { type: mongoose.Schema.Types.ObjectId, ref: "Staff", required: true },
  outcome: { type: String, enum: callOutcomes, required: true },
  selectedOutcome: { type: String, enum: callOutcomes },
  followUpDate: { type: Date, default: null },
  primeAttention: Boolean,
  remarks: { type: String, trim: true, maxlength: 4000, default: "" },
  softwareTrade: { type: String, trim: true, maxlength: 150 },
  currentSoftware: { type: String, trim: true, maxlength: 200 },
  serialNumber: { type: String, trim: true, maxlength: 200 },
  rollup: Boolean,
  callCount: Number,
  dailyCounts: { type: Map, of: Number },
  lastCallAt: Date,
}, { timestamps: true, collection: "customercall" })

schema.index({ staffId: 1, outcome: 1, _id: -1 })
schema.index({ customerId: 1, _id: -1 })
schema.index({ staffId: 1, customerId: 1 }, { unique: true, partialFilterExpression: { rollup: true } })

export default mongoose.model("CustomerCall", schema)
