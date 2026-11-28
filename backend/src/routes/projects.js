import { Router } from "express";

import {
  createProject,
  listProjects,
  getProject,
  deleteProject,
  rerunProject,
  listProjectRuns,
  getProjectRun,
  getAllRunsLeads,
  getAllRunsDocx,
  streamProjectLogs,
  createProjectStreamToken,
  getCrmExportCsv,
  getCrmExportDocx,
} from "../controllers/projectController.js";

import { uploadPdf } from "../middleware/upload.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

router.get("/", requireAuth, listProjects);

router.post(
  "/",
  requireAuth,
  uploadPdf.single("file"),
  createProject
);

// No body = run again with the same input. Form fields (multipart) = change the requirements first.
router.post("/:id/rerun", requireAuth, uploadPdf.single("file"), rerunProject);

router.get("/:id", requireAuth, getProject);

router.delete("/:id", requireAuth, deleteProject);

router.get("/:id/runs", requireAuth, listProjectRuns);

router.get("/:id/runs/:run", requireAuth, getProjectRun);

router.get("/:id/all-leads", requireAuth, getAllRunsLeads);

router.get("/:id/export-all.docx", requireAuth, getAllRunsDocx);

router.get("/:id/stream-token", requireAuth, createProjectStreamToken);

router.get("/:id/stream", streamProjectLogs);

router.get("/:id/export.csv", requireAuth, getCrmExportCsv);

router.get("/:id/export.docx", requireAuth, getCrmExportDocx);

export default router;