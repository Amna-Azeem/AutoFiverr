import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import ProjectForm from "../components/ProjectForm.jsx";
import { api } from "../api/client.js";

/**
 * "Edit requirements": the same form as a new project, already filled with the project's saved input.
 * Sending it runs the SAME project again (a new run). Earlier results stay available as past runs.
 */
export default function EditProject() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    api
      .getProject(id)
      .then(({ project: p }) => active && setProject(p))
      .catch((err) => active && setError(err.message))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [id]);

  async function handleSubmit(formData) {
    setSubmitting(true);
    setError(null);
    try {
      await api.rerunProject(id, formData);
      navigate(`/projects/${id}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) return <div className="px-6 py-10 text-slate-500">Loading project...</div>;

  if (!project) {
    return (
      <div className="px-6 py-10">
        <p className="text-red-500">{error || "Project not found."}</p>
        <Link to="/projects" className="mt-3 inline-block text-sm text-blue-600">← Back to projects</Link>
      </div>
    );
  }

  const busy = project.status === "running" || project.status === "queued";
  const nextRun = (project.runCount || 1) + 1;

  return (
    <div className="mx-auto max-w-5xl px-6 py-3">
      <div className="mx-auto max-w-3xl">
        <Link to={`/projects/${id}`} className="mb-4 inline-block text-sm text-slate-500 hover:text-blue-600">
          ← Back to project
        </Link>
        <h1 className="mb-1 font-display text-2xl text-slate-900">Edit requirements</h1>
        <p className="mb-8 text-sm text-slate-600">
          Change anything you like, then run the project again. This starts <strong>Run {nextRun}</strong> of the same
          project. Your earlier results are kept and you can open them any time.
        </p>

        {busy && (
          <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            This project is running right now. Wait for it to finish before running it again.
          </p>
        )}

        {error && (
          <p className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">{error}</p>
        )}

        <ProjectForm
          onSubmit={handleSubmit}
          submitting={submitting || busy}
          initialValues={project}
          submitLabel={`Save and run again (Run ${nextRun})`}
          submittingLabel="Starting..."
          showSkipPrevious
        />
      </div>
    </div>
  );
}