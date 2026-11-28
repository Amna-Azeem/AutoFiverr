import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import DeliverablesDashboard from "./DeliverablesDashboard.jsx";
import { api } from "../api/client.js";

function fmt(date) {
  if (!date) return "";
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * The results page of a project with a run switcher.
 *  - Shows the latest run by default; the user can switch to Run 1, 2, 3 ...
 *  - Word/CSV downloads inside the page belong to the run that is shown.
 *  - "Run again" and "Edit requirements" work on the same project.
 *  - pastOnly: used on the failed screen, to show earlier (good) runs while the latest run failed.
 */
export default function ProjectRunsView({ project, setProject, pastOnly = false }) {
  const currentRun = project.runCount || 1;
  const [runs, setRuns] = useState([]);
  const [selected, setSelected] = useState(pastOnly ? currentRun - 1 : currentRun);
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // run list
  useEffect(() => {
    let active = true;
    api
      .listRuns(project._id)
      .then(({ runs: list }) => active && setRuns(list || []))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [project._id, currentRun, project.status]);

  // when a new run starts, jump to it
  useEffect(() => {
    setSelected(pastOnly ? currentRun - 1 : currentRun);
  }, [currentRun, pastOnly]);

  const showingCurrent = !pastOnly && selected === currentRun;

  // load an older run
  useEffect(() => {
    if (showingCurrent) {
      setSnapshot(null);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError("");
    api
      .getRun(project._id, selected)
      .then(({ run }) => active && setSnapshot(run))
      .catch((err) => active && setError(err.message))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [project._id, selected, showingCurrent]);

  const view = useMemo(() => {
    if (showingCurrent) return { ...project, _runNumber: undefined };
    if (!snapshot) return null;
    return {
      ...project,
      status: "completed",
      leads: snapshot.leads || [],
      failedCompanies: snapshot.failedCompanies || [],
      report: snapshot.report || {},
      crmExport: snapshot.crmExport || { csv: "", json: [], files: {} },
      researchCriteria: snapshot.researchCriteria || project.researchCriteria,
      stats: snapshot.stats || project.stats,
      agentRuns: [],
      agentLogs: [],
      _runNumber: snapshot.runNumber,
    };
  }, [showingCurrent, snapshot, project]);

  const options = runs
    .filter((r) => (pastOnly ? r.runNumber !== currentRun : true))
    .sort((a, b) => b.runNumber - a.runNumber);

  async function runAgain() {
    if (!window.confirm("Run this project again with the same requirements? Your current results are kept as a past run.")) return;
    try {
      setBusy(true);
      setError("");
      const { project: updated } = await api.rerunProject(project._id);
      if (updated && setProject) setProject(updated);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="mx-auto mb-2 flex max-w-7xl flex-wrap items-center justify-between gap-3 px-6">
        <div className="flex flex-wrap items-center gap-2">
          {options.length > 0 && (
            <>
              <label className="text-sm font-medium text-slate-600" htmlFor="run-switch">
                {pastOnly ? "Earlier run" : "Run"}
              </label>
              <select
                id="run-switch"
                value={selected}
                onChange={(e) => setSelected(Number(e.target.value))}
                className="h-10 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 outline-none focus:border-blue-500"
              >
                {options.map((r) => (
                  <option key={r.runNumber} value={r.runNumber}>
                    {`Run ${r.runNumber}${r.current ? " (latest)" : ""}${r.date ? ` - ${fmt(r.date)}` : ""} - ${r.leadCount} lead${r.leadCount === 1 ? "" : "s"}`}
                  </option>
                ))}
              </select>
            </>
          )}
          {!showingCurrent && !pastOnly && (
            <span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-medium text-amber-700">Viewing an earlier run</span>
          )}
        </div>

        {!pastOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={`/projects/${project._id}/edit`}
              className="rounded-full border border-slate-200 px-5 py-2.5 text-sm font-medium text-slate-700 transition hover:border-blue-600 hover:text-blue-600"
            >
              Edit requirements
            </Link>
            <button
              type="button"
              onClick={runAgain}
              disabled={busy}
              className="rounded-full bg-blue-600 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-60"
            >
              {busy ? "Starting..." : "Run again"}
            </button>
          </div>
        )}
      </div>

      {error && <p className="mx-auto mb-2 max-w-7xl px-6 text-sm text-red-600">{error}</p>}
      {loading && <p className="mx-auto max-w-7xl px-6 py-6 text-sm text-slate-500">Loading run {selected}...</p>}

      {view && <DeliverablesDashboard key={`run-${selected}-${showingCurrent ? project.status : "past"}`} project={view} />}
    </div>
  );
}