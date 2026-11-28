/**
 * Keeps project status honest.
 *
 * A run lives inside one Node process. If that process stops (crash, restart, deploy) the run dies, but MongoDB
 * still says "running". This module fixes that WITHOUT marking healthy runs as dead:
 *
 *   HEARTBEAT   While a run is alive, its process writes `heartbeatAt` every 20 seconds.
 *   1. recoverInterruptedProjects()  at startup: marks "running" projects whose heartbeat has stopped.
 *   2. installShutdownHandlers()     on SIGINT / SIGTERM / nodemon's SIGUSR2: marks the runs THIS process owns
 *                                    as interrupted immediately, before it exits.
 *   3. startStaleWatchdog()          every minute: marks "running" projects that nobody owns AND whose heartbeat
 *                                    has stopped.
 *
 * WHY THE HEARTBEAT: the old version marked every "running" project that THIS process did not own. When two
 * server processes share one database (a local server plus the deployed one, or the old and new instance during
 * a deploy), each one killed the other's healthy runs with "no active worker was found". Now a run is only
 * called interrupted when its own heartbeat has stopped, whichever process is looking.
 *
 * Interrupted projects get status "failed" plus report.failure { interrupted: true, reason, agent },
 * a "System" error line in agentLogs, and keep every agent step already saved.
 */

import os from "node:os";
import Project from "../models/Project.js";

const activeRuns = new Set();
const heartbeats = new Map();

const INSTANCE_ID = `${process.env.RENDER_INSTANCE_ID || os.hostname()}-${process.pid}`;
const HEARTBEAT_INTERVAL_MS = 20 * 1000;
// A run that has not written a heartbeat for this long is dead (4 missed beats).
const STALE_AFTER_MS = 90 * 1000;
const WATCHDOG_INTERVAL_MS = 60 * 1000;

async function beat(projectId) {
  try {
    await Project.updateOne(
      { _id: projectId, status: { $in: ["queued", "running"] } },
      { $set: { heartbeatAt: new Date() } },
    );
  } catch {
    // A database hiccup must never stop a run; the next beat will try again.
  }
}

export function registerRun(projectId) {
  const id = String(projectId);
  activeRuns.add(id);
  if (heartbeats.has(id)) clearInterval(heartbeats.get(id));
  beat(id);
  const timer = setInterval(() => beat(id), HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  heartbeats.set(id, timer);
}

export function unregisterRun(projectId) {
  const id = String(projectId);
  activeRuns.delete(id);
  clearInterval(heartbeats.get(id));
  heartbeats.delete(id);
}

/** True when a run for this project is executing in THIS process. */
export function isRunActive(projectId) {
  return activeRuns.has(String(projectId));
}

/** Projects whose heartbeat stopped. Without a heartbeat (older projects) the last update time decides. */
function staleCondition() {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS);
  return {
    $or: [
      { heartbeatAt: { $lt: cutoff } },
      { heartbeatAt: null, updatedAt: { $lt: cutoff } },
    ],
  };
}

async function markInterrupted(condition, reason) {
  const filter = { $and: [condition, { status: "running" }] };
  const projects = await Project.find(filter).select("_id report currentAgent").lean();
  let marked = 0;

  for (const project of projects) {
    const now = new Date();

    const failure = {
      agent: project.currentAgent ?? null,
      company: null,
      reason,
      interrupted: true,
      at: now.toISOString(),
    };

    const entry = {
      agent: "System",
      message: `Run interrupted${project.currentAgent ? ` while "${project.currentAgent}" was running` : ""}: ${reason}`,
      level: "error",
      timestamp: now.toISOString(),
    };

    // The condition is checked again inside the update, so a run that just came back to life is left alone.
    const res = await Project.updateOne(
      { $and: [{ _id: project._id }, condition, { status: "running" }] },
      {
        status: "failed",
        currentAgent: null,
        report: {
          ...(project.report && typeof project.report === "object" ? project.report : {}),
          status: "failed",
          failure,
          updatedAt: now.toISOString(),
        },
        $push: { agentLogs: entry },
      },
    );

    if (res.modifiedCount) {
      marked += 1;
      console.warn(`[recovery] (${INSTANCE_ID}) project ${project._id} marked as interrupted: ${reason}`);
    }
  }

  return marked;
}

/** Call once after the database connects, before the server starts accepting requests. */
export async function recoverInterruptedProjects() {
  try {
    const count = await markInterrupted(
      staleCondition(),
      "the server stopped while this project was running (no sign of life from the run).",
    );

    if (count) console.warn(`[recovery] ${count} interrupted project(s) were marked as failed.`);

    return count;
  } catch (error) {
    console.error("[recovery] could not check for interrupted projects:", error?.message || error);
    return 0;
  }
}

/** Marks the runs this process owns as interrupted when the process is told to stop. */
export function installShutdownHandlers() {
  let shuttingDown = false;

  const markOwnRuns = async () => {
    if (!activeRuns.size) return;

    try {
      await markInterrupted(
        { _id: { $in: [...activeRuns] } },
        "the server was stopped or restarted while this project was running.",
      );
    } catch (error) {
      console.error("[recovery] shutdown cleanup failed:", error?.message || error);
    }
  };

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      if (shuttingDown) return;

      shuttingDown = true;

      await markOwnRuns();

      process.exit(0);
    });
  }

  // nodemon restarts the app by sending SIGUSR2 and expects the process to re-send it when ready.
  process.once("SIGUSR2", async () => {
    await markOwnRuns();

    process.kill(process.pid, "SIGUSR2");
  });
}

/** Safety net for runs that vanished without the handlers above firing. */
export function startStaleWatchdog() {
  const timer = setInterval(async () => {
    try {
      await markInterrupted(
        {
          $and: [{ _id: { $nin: [...activeRuns] } }, staleCondition()],
        },
        "the run stopped sending signs of life, so it was probably interrupted (server restart or crash).",
      );
    } catch (error) {
      console.error("[recovery] watchdog check failed:", error?.message || error);
    }
  }, WATCHDOG_INTERVAL_MS);

  timer.unref?.();

  return timer;
}