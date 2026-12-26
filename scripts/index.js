#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// ============================================================
// UNIVERSAL CONFIGURATION
// ============================================================

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const BASE_DIR = path.resolve(
  process.env.EPG_BASE_DIR || path.join(SCRIPT_DIR, "..")
);

const TIMEZONE = process.env.EPG_TIMEZONE || "Asia/Kolkata";

process.env.TZ = TIMEZONE;
process.env.EPG_BASE_DIR = BASE_DIR;
process.env.EPG_TIMEZONE = TIMEZONE;

// ============================================================
// GLOBAL SETTINGS
// ============================================================

const CONFIG = {
  NODE_COMMAND: process.execPath,

  CONTINUE_ON_ERROR: true,

  VERBOSE: true,

  DEFAULT_TIMEOUT_MS: 10 * 60 * 1000,
};

// ============================================================
// SCRIPT REGISTRY
// ============================================================

const TASKS = [
  
  {
    name: "Airtel EPG",
    file: "airtel.js",
    intervalHours: 6,
    enabled: true,
    timeoutMs: 20 * 60 * 1000,
  },

    {
    name: "JioTV EPG",
    file: "jiotv-download.js",
    intervalHours: 6,
    enabled: false,
    timeoutMs: 10 * 60 * 1000,
  },

  {
    name: "RunnTV EPG",
    file: "runntv.js",
    intervalHours: 12,
    enabled: true,
    timeoutMs: 10 * 60 * 1000,
  },

  {
    name: "Samsung EPG",
    file: "samsung.js",
    intervalHours: 24,
    enabled: true,
    timeoutMs: 10 * 60 * 1000,
  },
];

// ============================================================
// TIME UTILITIES
// ============================================================

function getCurrentTime() {
  return new Date();
}

function getISTParts(date = getCurrentTime()) {
  const formatter = new Intl.DateTimeFormat("en-IN", {
    timeZone: TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);

  return Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)])
  );
}

function getFormattedTime(date = getCurrentTime()) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIMEZONE,
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

function getISTHour() {
  return getISTParts().hour;
}

// ============================================================
// EXECUTION MODE
// ============================================================

function isManualExecution() {
  return process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
}

// ============================================================
// GLOBAL RUN CONTROL
// ============================================================

function shouldRunAllEnabled() {
  return process.env.RUN_ALL_ENABLED === "true";
}

// ============================================================
// TASK VALIDATION
// ============================================================

function validateTasks() {
  const registeredFiles = new Set();

  for (const task of TASKS) {
    if (!task.name || !task.file) {
      throw new Error("Every task must have a name and file.");
    }

    if (
      !Number.isInteger(task.intervalHours) ||
      task.intervalHours < 1 ||
      task.intervalHours > 24
    ) {
      throw new Error(
        `Invalid interval for "${task.name}". ` +
        "intervalHours must be an integer between 1 and 24."
      );
    }

    if (registeredFiles.has(task.file)) {
      throw new Error(
        `Duplicate script registration: ${task.file}`
      );
    }

    registeredFiles.add(task.file);

    const resolvedPath = path.resolve(SCRIPT_DIR, task.file);

    if (!resolvedPath.startsWith(SCRIPT_DIR + path.sep)) {
      throw new Error(
        `Invalid script path for "${task.name}": ${task.file}`
      );
    }
  }
}

// ============================================================
// TASK SCHEDULER
// ============================================================

function isTaskDue(task, runAllEnabled, currentHour) {
  // Disabled scripts must never execute.
  if (!task.enabled) {
    return false;
  }

  // TRUE: Ignore individual intervals.
  if (runAllEnabled) {
    return true;
  }

  // FALSE: Respect individual intervals.
  return currentHour % task.intervalHours === 0;
}

// ============================================================
// LOGGING
// ============================================================

function log(message = "") {
  console.log(message);
}

function logSection(title) {
  log("");
  log("============================================================");
  log(` ${title}`);
  log("============================================================");
}

function logTask(task, message) {
  log(`[${task.name}] ${message}`);
}

// ============================================================
// SCRIPT EXECUTION
// ============================================================

function executeTask(task) {
  const scriptPath = path.resolve(SCRIPT_DIR, task.file);

  const timeoutMs =
    task.timeoutMs || CONFIG.DEFAULT_TIMEOUT_MS;

  logTask(task, "Starting...");
  logTask(task, `Script: ${task.file}`);
  logTask(task, `Timeout: ${timeoutMs / 1000} seconds`);

  const startTime = Date.now();

  const result = spawnSync(
    CONFIG.NODE_COMMAND,
    [scriptPath],
    {
      cwd: BASE_DIR,
      env: {
        ...process.env,
        TZ: TIMEZONE,
        EPG_BASE_DIR: BASE_DIR,
        EPG_TIMEZONE: TIMEZONE,
        EPG_TASK_NAME: task.name,
      },
      encoding: "utf8",
      stdio: "inherit",
      timeout: timeoutMs,
      windowsHide: true,
    }
  );

  const duration = ((Date.now() - startTime) / 1000).toFixed(2);

  if (result.error) {
    logTask(task, `Execution error: ${result.error.message}`);

    return {
      name: task.name,
      status: "FAILED",
      duration,
      error: result.error.message,
    };
  }

  if (result.status !== 0 || result.signal) {
    const errorMessage = result.signal
      ? `Process terminated by signal ${result.signal}`
      : `Process exited with code ${result.status}`;

    logTask(task, errorMessage);

    return {
      name: task.name,
      status: "FAILED",
      duration,
      error: errorMessage,
    };
  }

  logTask(task, `Completed successfully in ${duration}s`);

  return {
    name: task.name,
    status: "SUCCESS",
    duration,
  };
}

// ============================================================
// MAIN SCHEDULER
// ============================================================

function main() {
  validateTasks();

  const manualExecution = isManualExecution();
  const runAllEnabled = shouldRunAllEnabled();

  const currentTime = getCurrentTime();
  const currentHour = getISTHour();

  logSection("UNIVERSAL EPG SCHEDULER");

  log(`Base directory  : ${BASE_DIR}`);
  log(`Timezone        : ${TIMEZONE}`);
  log(`Current time    : ${getFormattedTime(currentTime)}`);
  log(`Current IST hour: ${currentHour}`);

  log(`Execution mode  : ${
    manualExecution ? "MANUAL" : "SCHEDULED / DIRECT"
  }`);

  log(`Run all enabled : ${runAllEnabled ? "YES" : "NO"}`);

  logSection("TASK SCHEDULE");

  for (const task of TASKS) {
    const status = task.enabled
      ? `Every ${task.intervalHours} hour(s)`
      : "DISABLED";

    log(`${task.name.padEnd(20)} : ${status}`);
  }

  const enabledTasks = TASKS.filter(
    (task) => task.enabled
  );

  // Calculate execution plan only once.
  const dueTasks = enabledTasks.filter((task) =>
    isTaskDue(task, runAllEnabled, currentHour)
  );

  const skippedTasks = enabledTasks.filter(
    (task) => !dueTasks.includes(task)
  );

  logSection("EXECUTION PLAN");

  if (runAllEnabled) {
    log("RUN ALL OVERRIDE: Running all enabled scripts.");
  } else {
    log("INTERVAL MODE: Respecting individual script intervals.");
  }

  if (dueTasks.length === 0) {
    log("No tasks are scheduled for this execution.");
  } else {
    log(`Tasks to execute: ${dueTasks.length}`);

    for (const task of dueTasks) {
      log(`  -> ${task.name}`);
    }
  }

  for (const task of skippedTasks) {
    logTask(task, "Skipped - interval not reached.");
  }

  const results = [];

  // ==========================================================
  // RUN TASKS SEQUENTIALLY
  // ==========================================================

  for (const task of dueTasks) {
    logSection(`RUNNING: ${task.name}`);

    const result = executeTask(task);

    results.push(result);

    if (
      result.status === "FAILED" &&
      !CONFIG.CONTINUE_ON_ERROR
    ) {
      log("Stopping execution because a task failed.");
      break;
    }
  }

  // ==========================================================
  // EXECUTION SUMMARY
  // ==========================================================

  logSection("EXECUTION SUMMARY");

  const successful = results.filter(
    (result) => result.status === "SUCCESS"
  );

  const failed = results.filter(
    (result) => result.status === "FAILED"
  );

  log(`Total enabled tasks : ${enabledTasks.length}`);
  log(`Executed tasks      : ${results.length}`);
  log(`Skipped tasks       : ${skippedTasks.length}`);
  log(`Successful tasks    : ${successful.length}`);
  log(`Failed tasks        : ${failed.length}`);

  for (const result of results) {
    log(
      `${result.status.padEnd(8)} | ${result.name} | ${result.duration}s`
    );

    if (result.error) {
      log(`         Error: ${result.error}`);
    }
  }

  log("");
  log(`Finished at: ${getFormattedTime()}`);

  // ==========================================================
  // FINAL EXECUTION STATUS
  // ==========================================================

  if (failed.length > 0 && successful.length === 0) {
    throw new Error(
      `All ${failed.length} executed EPG task(s) failed.`
    );
  }

  if (failed.length > 0) {
    logSection("PARTIAL SUCCESS");

    log(`${successful.length} task(s) completed successfully.`);
    log(`${failed.length} task(s) failed.`);

    log(
      "Continuing workflow so successful EPG files can be committed."
    );

    return;
  }

  logSection("GENERATION COMPLETED");

  log("All executed EPG tasks completed successfully.");
}

// ============================================================
// APPLICATION ENTRY POINT
// ============================================================

try {
  main();
} catch (error) {
  console.error("");
  console.error("============================================================");
  console.error(" EPG SCHEDULER ERROR");
  console.error("============================================================");
  console.error(error.stack || error);

  process.exitCode = 1;
}