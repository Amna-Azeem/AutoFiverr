const BASE = "http://localhost:5000/api";
//const BASE = "https://autofiverr-backend.onrender.com/api";
function authHeaders() {
  const token = localStorage.getItem("autofiverrToken");

  return token
    ? {
        Authorization: `Bearer ${token}`,
      }
    : {};
}

async function handle(res) {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed with ${res.status}`);
  }
  return res.json();
}

async function handleBlob(res) {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed with ${res.status}`);
  }
  return res.blob();
}

const json = { "Content-Type": "application/json" };

export const api = {
  signup: (data) =>
    fetch(`${BASE}/auth/signup`, { method: "POST", headers: json, body: JSON.stringify(data) }).then(handle),

  login: (data) =>
    fetch(`${BASE}/auth/login`, { method: "POST", headers: json, body: JSON.stringify(data) }).then(handle),

  verifyEmail: (token) =>
    fetch(`${BASE}/auth/verify-email/${encodeURIComponent(token)}`, { method: "POST", headers: json }).then(handle),

  resendVerification: (data) =>
    fetch(`${BASE}/auth/resend-verification`, { method: "POST", headers: json, body: JSON.stringify(data) }).then(handle),

  forgotPassword: (data) =>
    fetch(`${BASE}/auth/forgot-password`, { method: "POST", headers: json, body: JSON.stringify(data) }).then(handle),

  resetPassword: (token, data) =>
    fetch(`${BASE}/auth/reset-password/${token}`, { method: "POST", headers: json, body: JSON.stringify(data) }).then(handle),

  changePassword: (data) =>
    fetch(`${BASE}/auth/password`, { method: "PUT", headers: json, body: JSON.stringify(data) }).then(handle),

  deleteProject: (id) =>
    fetch(`${BASE}/projects/${id}`, { method: "DELETE", headers: authHeaders() }).then(handle),

  // Run the SAME project again. No formData = same requirements.
  // With formData (from the form) the requirements are updated first. Old results are kept as a past run.
  rerunProject: (id, formData) =>
    fetch(`${BASE}/projects/${id}/rerun`, {
      method: "POST",
      headers: authHeaders(),
      ...(formData ? { body: formData } : {}),
    }).then(handle),

  // Run history
  listRuns: (id) => fetch(`${BASE}/projects/${id}/runs`, { headers: authHeaders() }).then(handle),
  getRun: (id, runNumber) => fetch(`${BASE}/projects/${id}/runs/${runNumber}`, { headers: authHeaders() }).then(handle),
  getAllLeads: (id) => fetch(`${BASE}/projects/${id}/all-leads`, { headers: authHeaders() }).then(handle),

  listAgencies: () => fetch(`${BASE}/agencies`).then(handle),

  getAgency: (slug) => fetch(`${BASE}/agencies/${slug}`).then(handle),

  listProjects: () => fetch(`${BASE}/projects`, { headers: authHeaders() }).then(handle),

  getProject: (id) => fetch(`${BASE}/projects/${id}`, { headers: authHeaders() }).then(handle),

  createProject: (formData) =>
    fetch(`${BASE}/projects`, { method: "POST", headers: authHeaders(), body: formData }).then(handle),

  streamProjectLogs: async (id, onMessage) => {
    const { token } = await fetch(`${BASE}/projects/${id}/stream-token`, {
      headers: authHeaders(),
    }).then(handle);

    const es = new EventSource(`${BASE}/projects/${id}/stream?token=${encodeURIComponent(token)}`);

    es.onopen = () => {
      console.log("SSE CONNECTED");
    };

    es.onerror = (err) => {
      console.log("SSE ERROR", err);
    };

    es.onmessage = (evt) => {
      console.log("RAW EVENT:", evt.data);

      try {
        onMessage(JSON.parse(evt.data));
      } catch (e) {
        console.log("PARSE ERROR", e);
      }
    };

    return () => es.close();
  },

  getSystemStats: () => fetch(`${BASE}/admin/stats`).then(handle),

  crmExportCsvUrl: (id) => `${BASE}/projects/${id}/export.csv`,

  downloadCrmExportCsv: (id) =>
    fetch(`${BASE}/projects/${id}/export.csv`, { headers: authHeaders() }).then(handleBlob),

  // Word report of ONE run. Leave runNumber empty for the latest run.
  downloadCrmExportDocx: (id, runNumber) =>
    fetch(`${BASE}/projects/${id}/export.docx${runNumber ? `?run=${runNumber}` : ""}`, {
      headers: authHeaders(),
    }).then(handleBlob),

  // Word report with ALL runs in one document.
  downloadAllRunsDocx: (id) =>
    fetch(`${BASE}/projects/${id}/export-all.docx`, { headers: authHeaders() }).then(handleBlob),
};