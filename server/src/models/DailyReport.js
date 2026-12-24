import mongoose from 'mongoose'

/**
 * A saved copy of one day's reconciliation report (_id = the Vietnamese day, "2026-10-02").
 * Only past days are saved, and only when building them live was slow (or an admin asked to recalculate):
 * a past day rarely changes, so the saved copy is served until it is recalculated.
 */
const dailyReportSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    data: { type: mongoose.Schema.Types.Mixed, required: true },
    computeMs: Number,
    generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  { timestamps: true },
)

export default mongoose.model('DailyReport', dailyReportSchema)
