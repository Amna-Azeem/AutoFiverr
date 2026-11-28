import mongoose from "mongoose";

/**
 * One finished (or failed / interrupted) run of a project. The project itself always holds the CURRENT run;
 * when the user runs it again, the old results are saved here first, so nothing is lost.
 */
const ProjectRunSchema = new mongoose.Schema(
  {
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", required: true, index: true },
    runNumber: { type: Number, required: true },
    status: { type: String, default: "completed" },
    // The requirements this run used (so the user can see what produced which result).
    input: { type: mongoose.Schema.Types.Mixed, default: null },
    researchCriteria: { type: mongoose.Schema.Types.Mixed, default: null },
    leads: { type: [mongoose.Schema.Types.Mixed], default: [] },
    failedCompanies: { type: [mongoose.Schema.Types.Mixed], default: [] },
    report: { type: mongoose.Schema.Types.Mixed, default: null },
    crmExport: { type: mongoose.Schema.Types.Mixed, default: null },
    stats: { type: mongoose.Schema.Types.Mixed, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ProjectRunSchema.index({ projectId: 1, runNumber: 1 }, { unique: true });

export default mongoose.model("ProjectRun", ProjectRunSchema);