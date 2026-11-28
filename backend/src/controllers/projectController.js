import fs from "fs/promises";
import jwt from "jsonwebtoken";
import pdfParse from "pdf-parse";
import Project from "../models/Project.js";
import ProjectRun from "../models/ProjectRun.js";
import { runAgency4 } from "../orchestrator/agency4Orchestrator.js";
import { isRunActive } from "../utils/projectRecovery.js";
import { subscribe, unsubscribe } from "../utils/logger.js";
import { buildWordReport } from "../agents/crmStructurerAgent.js";

const MAX_LEADS = 10;
// How many finished runs are kept per project (the current run is extra).
const MAX_RUNS_KEPT = 10;

/* ------------------------------------------------------------------ helpers */

// The form sends the structured choices (signals, size, city/state/country) as "spec".
// With a PDF upload (multipart) every field arrives as a string, so it may need JSON.parse.
function parseSpec(value) {
  if (!value) return undefined;
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function locationFromSpec(spec) {
  const g = spec?.geography || {};
  return [g.city, g.state, g.country].map((x) => String(x || "").trim()).filter(Boolean).join(", ");
}

function parseList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function canAccessProject(project, user) {
  return user.role === "admin" || String(project.userId) === String(user.id);
}

async function readUploadedPdf(file) {
  try {
    const buffer = await fs.readFile(file.path);
    const parsed = await pdfParse(buffer);
    return {
      originalName: file.originalname,
      storedPath: file.path,
      parsedTextExcerpt: parsed.text.slice(0, 6000),
    };
  } catch (e) {
    console.warn("[upload] PDF parse failed:", e.message);
    return { originalName: file.originalname, storedPath: file.path, parsedTextExcerpt: "" };
  }
}

/** Same key the orchestrator uses to recognise a company (its website host, or "name:<name>"). */
function leadKey(lead) {
  try {
    return new URL(lead.website).host.toLowerCase().replace(/^www\./, "");
  } catch {
    return `name:${String(lead?.companyName || "").toLowerCase()}`;
  }
}

function inputSnapshot(project) {
  return {
    title: project.title,
    goal: project.goal,
    clientCompanyName: project.clientCompanyName,
    industry: project.industry,
    targetAudience: project.targetAudience,
    geographicFocus: project.geographicFocus,
    researchFocus: project.researchFocus,
    targetCompanies: project.targetCompanies,
    clientServiceSummary: project.clientServiceSummary,
    maxLeads: project.maxLeads,
    spec: project.spec ?? null,
  };
}

/** The data of the run that currently lives on the project document. */
function currentRunData(project) {
  const p = typeof project.toObject === "function" ? project.toObject() : project;
  return {
    runNumber: p.runCount || 1,
    status: p.status,
    input: inputSnapshot(p),
    researchCriteria: p.researchCriteria ?? null,
    leads: p.leads || [],
    failedCompanies: p.failedCompanies || [],
    report: p.report ?? null,
    crmExport: p.crmExport ?? null,
    stats: p.stats ?? null,
    startedAt: p.stats?.startedAt ?? null,
    completedAt: p.stats?.completedAt ?? null,
    current: true,
  };
}

/** Saves the project's current results as a past run, so a rerun never loses them. Returns true if something was saved. */
async function archiveCurrentRun(project) {
  const p = project.toObject();
  const hasWork =
    (p.leads && p.leads.length > 0) ||
    (p.agentRuns && p.agentRuns.length > 0) ||
    (p.report && Object.keys(p.report).length > 0);
  if (!hasWork) return false;

  const data = currentRunData(project);
  const { runNumber } = data;
  delete data.current;
  delete data.runNumber;

  // upsert: pressing the button twice cannot create two copies of the same run
  await ProjectRun.findOneAndUpdate(
    { projectId: project._id, runNumber },
    { $set: data, $setOnInsert: { projectId: project._id, runNumber } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  const tooOld = await ProjectRun.find({ projectId: project._id })
    .sort({ runNumber: -1 })
    .skip(MAX_RUNS_KEPT)
    .select("_id")
    .lean();
  if (tooOld.length) await ProjectRun.deleteMany({ _id: { $in: tooOld.map((r) => r._id) } });

  return true;
}

/** Every company delivered in an earlier run (and the current one): a rerun does not repeat them. */
async function collectDeliveredKeys(project) {
  const keys = new Set();
  for (const lead of project.leads || []) keys.add(leadKey(lead));
  const past = await ProjectRun.find({ projectId: project._id }).select("leads").lean();
  for (const run of past) for (const lead of run.leads || []) keys.add(leadKey(lead));
  return [...keys].filter(Boolean);
}

/** All runs in order, each with its leads. The current run is always the highest number. */
async function collectAllRuns(project) {
  const current = currentRunData(project);
  const past = await ProjectRun.find({ projectId: project._id, runNumber: { $ne: current.runNumber } })
    .sort({ runNumber: 1 })
    .lean();
  return [...past.map((r) => ({ ...r, current: false })), current];
}

function runDate(run) {
  return run.completedAt || run.startedAt || run.createdAt || null;
}

function runSummary(run) {
  return {
    runNumber: run.runNumber,
    status: run.status,
    date: runDate(run),
    leadCount: (run.leads || []).length,
    current: Boolean(run.current),
  };
}

/** Leads of all runs in one list. A company found in two runs is kept once (the newest copy). */
function combineLeads(runs) {
  const seen = new Set();
  const byRun = new Map();

  for (const run of [...runs].sort((a, b) => b.runNumber - a.runNumber)) {
    const kept = [];
    for (const lead of run.leads || []) {
      const key = leadKey(lead);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push({ ...lead, runNumber: run.runNumber, runDate: runDate(run) });
    }
    byRun.set(run.runNumber, kept);
  }

  const leads = [];
  const summary = [];
  for (const run of [...runs].sort((a, b) => a.runNumber - b.runNumber)) {
    const kept = byRun.get(run.runNumber) || [];
    leads.push(...kept);
    summary.push({ runNumber: run.runNumber, date: runDate(run), leadCount: kept.length });
  }
  return { leads, runs: summary };
}

/* ------------------------------------------------------------------ create / rerun */

export async function createProject(req, res) {
  try {
    const {
      title,
      goal,
      clientCompanyName,
      industry,
      targetAudience,
      geographicFocus,
      researchFocus,
      targetCompanies,
      clientServiceSummary,
      maxLeads,
      agencySlug,
      spec,
    } = req.body;

    if (!title || !goal) {
      return res.status(400).json({ error: "title and goal are required" });
    }

    // Location is mandatory: take it from geographicFocus, or build it from the structured spec.
    const parsedSpec = parseSpec(spec);
    const location = String(geographicFocus || "").trim() || locationFromSpec(parsedSpec);
    if (!location) {
      return res.status(400).json({ error: "location is required (country and city)" });
    }

    const uploadedFiles = [];
    if (req.file) uploadedFiles.push(await readUploadedPdf(req.file));

    const project = await Project.create({
      userId: req.user.id,

      title,
      goal,
      agencySlug: agencySlug || "smart-lead-finder",
      clientCompanyName,
      industry,
      targetAudience,
      geographicFocus: location,
      researchFocus,
      clientServiceSummary,
      maxLeads: Number(maxLeads) || 10,
      targetCompanies: parseList(targetCompanies),
      spec: parsedSpec,
      uploadedFiles,
      status: "queued",
      runCount: 1,
    });

    res.status(202).json({ project });
    runAgency4(project._id).catch((err) => {
      console.error(`[createProject] orchestrator failed for ${project._id}:`, err);
    });
  } catch (err) {
    console.error("[createProject]", err);
    res.status(500).json({ error: err.message });
  }
}

const EDITABLE_FIELDS = [
  "title",
  "goal",
  "clientCompanyName",
  "industry",
  "targetAudience",
  "geographicFocus",
  "researchFocus",
  "targetCompanies",
  "clientServiceSummary",
  "maxLeads",
];

/**
 * Runs the SAME project again (no duplicate project).
 *  - Works for completed, failed and interrupted projects.
 *  - The old results are saved as a past run first, so the user can still open them.
 *  - Send no body to rerun with the same input. Send the form fields (multipart) to change the requirements first.
 *  - A rerun skips companies delivered in earlier runs unless skipPrevious is "false".
 */
export async function rerunProject(req, res) {
  try {
    const project = await Project.findById(req.params.id);

    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });

    if (project.status === "running" || isRunActive(project._id)) {
      return res.status(409).json({ error: "This project is already running. Wait for it to finish." });
    }
    if (!["failed", "completed", "queued"].includes(project.status)) {
      return res.status(400).json({ error: "Only completed, failed, interrupted or stuck-queued projects can be run again." });
    }

    const body = req.body || {};
    const skipPrevious = String(body.skipPrevious ?? "true") !== "false";
    const isEdit = EDITABLE_FIELDS.some((key) => body[key] !== undefined);

    // ----- optional change of requirements
    const updates = {};
    if (isEdit) {
      const v = (key) => String(body[key] ?? "").trim();
      const industry = v("industry");
      const geographicFocus = v("geographicFocus") || locationFromSpec(parseSpec(body.spec));
      const clientServiceSummary = v("clientServiceSummary");
      const leads = Number(body.maxLeads);

      if (!industry) return res.status(400).json({ error: "Say which industry to search." });
      if (!geographicFocus) return res.status(400).json({ error: "Say where to look (a country, state or city)." });
      if (!clientServiceSummary) return res.status(400).json({ error: "Describe what you offer, in a sentence or two." });
      if (!Number.isInteger(leads) || leads < 1 || leads > MAX_LEADS) {
        return res.status(400).json({ error: `maxLeads must be a whole number from 1 to ${MAX_LEADS}.` });
      }

      Object.assign(updates, {
        title: v("title") || project.title,
        goal: v("goal") || `Find ${industry} companies in ${geographicFocus}.`,
        clientCompanyName: v("clientCompanyName"),
        industry,
        targetAudience: v("targetAudience") || industry,
        geographicFocus,
        researchFocus: v("researchFocus"),
        targetCompanies: parseList(body.targetCompanies),
        clientServiceSummary,
        maxLeads: leads,
      });

      const newSpec = parseSpec(body.spec);
      if (newSpec) updates.spec = newSpec;
      if (req.file) updates.uploadedFiles = [await readUploadedPdf(req.file)];
    }

    // ----- keep the old results, then reset the project for the new run
    const archived = await archiveCurrentRun(project);
    const runNumber = project.runCount || 1;
    const excludeHosts = skipPrevious ? await collectDeliveredKeys(project) : [];

    const reset = await Project.findOneAndUpdate(
      { _id: project._id, status: { $in: ["failed", "completed", "queued"] } },
      {
        $set: {
          ...updates,
          status: "queued",
          currentAgent: "Starting rerun",
          runCount: archived ? runNumber + 1 : runNumber,
          excludeHosts,
          heartbeatAt: new Date(),

          leads: [],
          failedCompanies: [],
          agentRuns: [],
          agentLogs: [],

          researchCriteria: {},
          report: {},

          crmExport: { csv: "", json: [], files: {} },

          "stats.startedAt": null,
          "stats.completedAt": null,
          "stats.durationMs": 0,
          "stats.leadsFound": 0,
          "stats.searchQueriesRun": 0,
        },
      },
      { new: true },
    );

    if (!reset) return res.status(409).json({ error: "This project was started by someone else a moment ago." });

    res.status(202).json({ message: "Project rerun started.", project: reset });

    runAgency4(project._id).catch((err) => {
      console.error(`[rerunProject] orchestrator failed for ${project._id}:`, err);
    });
  } catch (err) {
    console.error("[rerunProject]", err);
    res.status(500).json({ error: err.message });
  }
}

/* ------------------------------------------------------------------ read */

export async function listProjects(req, res) {
  try {
    const filter = req.user.role === "admin" ? {} : { userId: req.user.id };

    const rows = await Project.find(filter)
      .select("_id title goal agencySlug status currentAgent createdAt updatedAt stats runCount leads.leadId")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const projects = rows.map(({ leads, ...p }) => ({
      ...p,
      runCount: p.runCount || 1,
      leadCount: Array.isArray(leads) ? leads.length : p.stats?.leadsFound ?? 0,
    }));

    res.json({ projects });
  } catch (err) {
    console.error("[listProjects]", err);
    res.status(500).json({ error: err.message });
  }
}

export async function getProject(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });
    res.json({ project });
  } catch (err) {
    console.error("[getProject]", err);
    res.status(500).json({ error: err.message });
  }
}

export async function deleteProject(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });
    await ProjectRun.deleteMany({ projectId: project._id });
    await project.deleteOne();

    res.json({ message: "Project deleted successfully" });
  } catch (err) {
    console.error("[deleteProject]", err);
    res.status(500).json({ error: err.message });
  }
}

/* ------------------------------------------------------------------ runs */

/** GET /:id/runs : the list of runs (newest last) for the run switcher. */
export async function listProjectRuns(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });

    const runs = (await collectAllRuns(project)).map(runSummary);
    res.json({ currentRun: project.runCount || 1, runs });
  } catch (err) {
    console.error("[listProjectRuns]", err);
    res.status(500).json({ error: err.message });
  }
}

/** GET /:id/runs/:run : everything the results page needs for one run. */
export async function getProjectRun(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });

    const number = Number(req.params.run);
    if (!Number.isInteger(number) || number < 1) return res.status(400).json({ error: "Invalid run number" });

    if (number === (project.runCount || 1)) return res.json({ run: currentRunData(project) });

    const run = await ProjectRun.findOne({ projectId: project._id, runNumber: number }).lean();
    if (!run) return res.status(404).json({ error: `Run ${number} was not found (only the last ${MAX_RUNS_KEPT} runs are kept).` });
    res.json({ run: { ...run, current: false } });
  } catch (err) {
    console.error("[getProjectRun]", err);
    res.status(500).json({ error: err.message });
  }
}

/** GET /:id/all-leads : the leads of every run in one list (used by the overview download). */
export async function getAllRunsLeads(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });

    res.json(combineLeads(await collectAllRuns(project)));
  } catch (err) {
    console.error("[getAllRunsLeads]", err);
    res.status(500).json({ error: err.message });
  }
}

/** GET /:id/export-all.docx : one Word report with the results of every run. */
export async function getAllRunsDocx(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });

    const { leads, runs } = combineLeads(await collectAllRuns(project));
    if (!leads.length) return res.status(404).json({ error: "No leads in any run yet" });

    const report = await buildWordReport(leads, {
      projectName: `${project.title} - all runs`,
      profile: { ...inputSnapshot(project), ...(project.researchCriteria || {}) },
      runs,
    });

    const filename = `${String(project.title || "lead-report").replace(/[^a-z0-9_-]+/gi, "-")}-all-runs.docx`;
    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "Content-Disposition": `attachment; filename="${filename}"`,
    });
    res.send(report);
  } catch (err) {
    console.error("[all runs Word export]", err);
    res.status(500).json({ error: err.message });
  }
}

/* ------------------------------------------------------------------ live log stream */

// Server-Sent Events stream of live agent logs for a running project.
export async function streamProjectLogs(req, res) {
  const { id } = req.params;
  let project;
  let claims;

  try {
    claims = jwt.verify(req.query.token, process.env.JWT_SECRET);

    if (claims.scope !== "project-stream" || claims.projectId !== id) {
      return res.status(401).json({ error: "Invalid stream token" });
    }
  } catch (err) {
    console.error("[project stream auth]", err.message);
    return res.status(401).json({ error: "Invalid or expired stream token" });
  }

  try {
    project = await Project.findById(id);

    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }

    if (!canAccessProject(project, claims)) {
      return res.status(403).json({ error: "Forbidden" });
    }
  } catch (err) {
    console.error("[project stream lookup]", err);
    return res.status(500).json({ error: "Could not load project stream" });
  }

  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  res.flushHeaders();

  // IMPORTANT: subscribe BEFORE replaying stored logs, so a new log is not lost
  // between loading the project and subscribing.
  subscribe(id, res);

  res.write(
    `data: ${JSON.stringify({
      agent: "System",
      message: "Connected to log stream.",
      level: "info",
      timestamp: new Date().toISOString(),
    })}\n\n`
  );

  // Replay logs produced before the browser connected, so the dashboard catches up.
  for (const entry of project.agentLogs || []) {
    try {
      res.write(`data: ${JSON.stringify(entry)}\n\n`);
    } catch {
      unsubscribe(id, res);
      return;
    }
  }

  // Clean up the subscriber when the browser closes/navigates away from the stream.
  req.on("close", () => {
    unsubscribe(id, res);
  });
}

export async function createProjectStreamToken(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });
    const token = jwt.sign(
      { id: String(req.user.id), role: req.user.role, scope: "project-stream", projectId: String(project._id) },
      process.env.JWT_SECRET,
      { expiresIn: "60s" }
    );
    res.json({ token });
  } catch (err) {
    console.error("[project stream token]", err);
    res.status(500).json({ error: err.message });
  }
}

/* ------------------------------------------------------------------ per-run exports */

export async function getCrmExportCsv(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });
    if (!project.crmExport?.csv) return res.status(404).json({ error: "No CRM export available yet" });
    res.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="autofiverr-leads-${project._id}.csv"`,
    });
    res.send(project.crmExport.csv);
  } catch (err) {
    console.error("[CRM CSV export]", err);
    res.status(500).json({ error: err.message });
  }
}

/** GET /:id/export.docx[?run=N] : the Word report of ONE run (the current run when no run is given). */
export async function getCrmExportDocx(req, res) {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!canAccessProject(project, req.user)) return res.status(403).json({ error: "Forbidden" });

    const currentNumber = project.runCount || 1;
    const wanted = Number(req.query.run);
    const wantsPastRun = Number.isInteger(wanted) && wanted > 0 && wanted !== currentNumber;

    let report;
    let suffix = "";

    if (wantsPastRun) {
      const run = await ProjectRun.findOne({ projectId: project._id, runNumber: wanted }).lean();
      if (!run) return res.status(404).json({ error: `Run ${wanted} was not found` });
      report = await buildWordReport(run.leads || [], {
        projectName: `${project.title} - Run ${wanted}`,
        profile: run.researchCriteria || run.input || {},
      });
      suffix = `-run-${wanted}`;
    } else {
      // The saved file belongs to the latest run (file names carry no run number), so only use it for that run.
      const docxPath = project.crmExport?.files?.docx;
      if (docxPath) {
        try {
          report = await fs.readFile(docxPath);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
      if (!report) {
        report = await buildWordReport(project.leads || [], {
          projectName: project.title,
          profile: project.researchCriteria || {},
        });
      }
    }

    const filename = `${String(project.title || "lead-report").replace(/[^a-z0-9_-]+/gi, "-")}${suffix}.docx`;
    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "Content-Disposition": `attachment; filename="${filename}"`,
    });
    res.send(report);
  } catch (err) {
    console.error("[CRM Word export]", err);
    res.status(500).json({ error: err.message });
  }
}