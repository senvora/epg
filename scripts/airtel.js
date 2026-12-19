#!/usr/bin/env node

/**
 * ============================================================
 * AIRTEL XSTREAM EPG GENERATOR
 * ============================================================
 *
 * Features:
 * 1. Uses the universal project base directory.
 * 2. Uses the universal timezone configuration.
 * 3. Clones or updates the iptv-org/epg repository.
 * 4. Installs dependencies when required.
 * 5. Loads EPG API data.
 * 6. Fetches Airtel Xstream EPG.
 * 7. Generates compressed XML output.
 * 8. Validates the generated output.
 * 9. Stops execution if any operation fails.
 *
 */

// ============================================================
// IMPORTS
// ============================================================

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ============================================================
// UNIVERSAL CONFIGURATION
// ============================================================

const SCRIPT_DIR = path.dirname(
  fileURLToPath(import.meta.url)
);

const BASE_DIR = path.resolve(
  process.env.EPG_BASE_DIR || path.join(SCRIPT_DIR, "..")
);

const TIMEZONE =
  process.env.EPG_TIMEZONE || "Asia/Kolkata";

process.env.TZ = TIMEZONE;

// ============================================================
// REPOSITORY CONFIGURATION
// ============================================================

const EPG_REPOSITORY =
  "https://github.com/iptv-org/epg.git";

const EPG_BRANCH = "master";

const EPG_SOURCE_DIR = path.join(
  BASE_DIR,
  ".epg-source"
);

// ============================================================
// FILE CONFIGURATION
// ============================================================

const CHANNELS_FILE = path.join(
  BASE_DIR,
  "sites",
  "airtelxstream.in",
  "airtel.xml"
);

const OUTPUT_FILE = path.join(
  BASE_DIR,
  "epg",
  "airtel.xml"
);

const COMPRESSED_OUTPUT = `${OUTPUT_FILE}.gz`;

// ============================================================
// EXECUTION CONFIGURATION
// ============================================================

const CONFIG = {
  COMMAND_TIMEOUT_MS: 20 * 60 * 1000,

  GIT_TIMEOUT_MS: 5 * 60 * 1000,

  NPM_TIMEOUT_MS: 15 * 60 * 1000,

  MAX_CONNECTIONS: 10,

  DAYS: 2,

  INSTALL_FLAGS: [
    "--ignore-scripts",
  ],
};

// ============================================================
// LOGGING
// ============================================================

function log(message = "") {
  console.log(`[Airtel EPG] ${message}`);
}

function logSection(title) {
  log("");
  log("============================================================");
  log(` ${title}`);
  log("============================================================");
}

// ============================================================
// TIME UTILITIES
// ============================================================

function getFormattedTime() {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIMEZONE,
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(new Date());
}

// ============================================================
// PATH UTILITIES
// ============================================================

function relativePath(file) {
  return path.relative(BASE_DIR, file);
}

// ============================================================
// COMMAND EXECUTOR
// ============================================================

function execute(command, args, options = {}) {
  const cwd = options.cwd || BASE_DIR;

  const timeout =
    options.timeout || CONFIG.COMMAND_TIMEOUT_MS;

  log("");
  log(`Command: ${command} ${args.join(" ")}`);
  log(`Working directory: ${cwd}`);

  const startTime = Date.now();

  const result = spawnSync(
    command,
    args,
    {
      cwd,

      stdio: "inherit",

      env: {
        ...process.env,
        TZ: TIMEZONE,
        EPG_BASE_DIR: BASE_DIR,
        EPG_TIMEZONE: TIMEZONE,
      },

      encoding: "utf8",

      timeout,

      shell: false,

      windowsHide: true,
    }
  );

  const duration = (
    (Date.now() - startTime) / 1000
  ).toFixed(2);

  if (result.error) {
    throw new Error(
      `${command} execution failed: ${result.error.message}`
    );
  }

  if (result.status !== 0) {
    const reason = result.signal
      ? `terminated by signal ${result.signal}`
      : `exited with code ${result.status}`;

    throw new Error(
      `${command} ${reason}`
    );
  }

  log(`Completed in ${duration}s`);

  return result;
}

// ============================================================
// VALIDATE PROJECT FILES
// ============================================================

function validateChannelsFile() {
  log("Validating Airtel channel configuration");

  if (!fs.existsSync(CHANNELS_FILE)) {
    throw new Error(
      `Airtel channel file not found: ${relativePath(CHANNELS_FILE)}`
    );
  }

  const stats = fs.statSync(CHANNELS_FILE);

  if (!stats.isFile() || stats.size === 0) {
    throw new Error(
      "Airtel channel configuration is empty or invalid."
    );
  }

  log(`Channels file: ${relativePath(CHANNELS_FILE)}`);
}

// ============================================================
// VALIDATE REPOSITORY
// ============================================================

function isGitRepository(directory) {
  return (
    fs.existsSync(directory) &&
    fs.existsSync(path.join(directory, ".git"))
  );
}

// ============================================================
// CLONE OR UPDATE REPOSITORY
// ============================================================

function prepareRepository() {
  logSection("PREPARING EPG REPOSITORY");

  if (isGitRepository(EPG_SOURCE_DIR)) {
    log("Existing EPG repository detected");

    log("Updating repository");

    execute(
      "git",
      [
        "fetch",
        "--depth=1",
        "origin",
        EPG_BRANCH,
      ],
      {
        cwd: EPG_SOURCE_DIR,
        timeout: CONFIG.GIT_TIMEOUT_MS,
      }
    );

    execute(
      "git",
      [
        "checkout",
        "-B",
        EPG_BRANCH,
        `origin/${EPG_BRANCH}`,
      ],
      {
        cwd: EPG_SOURCE_DIR,
        timeout: CONFIG.GIT_TIMEOUT_MS,
      }
    );

    log("Repository updated successfully");

    return;
  }

  // Remove an incomplete or invalid repository directory.
  if (fs.existsSync(EPG_SOURCE_DIR)) {
    log("Removing invalid EPG repository directory");

    fs.rmSync(
      EPG_SOURCE_DIR,
      {
        recursive: true,
        force: true,
      }
    );
  }

  log("Cloning EPG repository");

  execute(
    "git",
    [
      "clone",
      "--depth",
      "1",
      "-b",
      EPG_BRANCH,
      EPG_REPOSITORY,
      EPG_SOURCE_DIR,
    ],
    {
      timeout: CONFIG.GIT_TIMEOUT_MS,
    }
  );

  if (!isGitRepository(EPG_SOURCE_DIR)) {
    throw new Error(
      "EPG repository clone could not be validated."
    );
  }

  log("Repository cloned successfully");
}

// ============================================================
// INSTALL DEPENDENCIES
// ============================================================

function installDependencies() {
  logSection("INSTALLING DEPENDENCIES");

  const packageFile = path.join(
    EPG_SOURCE_DIR,
    "package.json"
  );

  const lockFile = path.join(
    EPG_SOURCE_DIR,
    "package-lock.json"
  );

  const nodeModules = path.join(
    EPG_SOURCE_DIR,
    "node_modules"
  );

  if (!fs.existsSync(packageFile)) {
    throw new Error(
      "EPG repository package.json not found."
    );
  }

  if (!fs.existsSync(lockFile)) {
    throw new Error(
      "EPG repository package-lock.json not found."
    );
  }

  // Install only when dependencies are missing.
  if (
    fs.existsSync(nodeModules) &&
    fs.existsSync(
      path.join(nodeModules, ".package-lock.json")
    )
  ) {
    log("Dependencies already installed");

    return;
  }

  log("Installing npm dependencies");

  execute(
    "npm",
    [
      "ci",
      ...CONFIG.INSTALL_FLAGS,
    ],
    {
      cwd: EPG_SOURCE_DIR,
      timeout: CONFIG.NPM_TIMEOUT_MS,
    }
  );

  log("Dependencies installed successfully");
}

// ============================================================
// LOAD API DATA
// ============================================================

function loadApiData() {
  logSection("LOADING EPG API DATA");

  log("Running npm run api:load");

  execute(
    "npm",
    [
      "run",
      "api:load",
    ],
    {
      cwd: EPG_SOURCE_DIR,
      timeout: CONFIG.NPM_TIMEOUT_MS,
    }
  );

  log("EPG API data loaded successfully");
}

// ============================================================
// GENERATE AIRTEL EPG
// ============================================================

function generateAirtelEPG() {
  logSection("GENERATING AIRTEL XSTREAM EPG");

  fs.mkdirSync(
    path.dirname(OUTPUT_FILE),
    {
      recursive: true,
    }
  );

  log("Fetching Airtel Xstream EPG");

  execute(
    "npm",
    [
      "run",
      "grab",
      "--",
      `--channels=${CHANNELS_FILE}`,
      `--maxConnections=${CONFIG.MAX_CONNECTIONS}`,
      `--days=${CONFIG.DAYS}`,
      "--gzip",
      `--output=${OUTPUT_FILE}`,
    ],
    {
      cwd: EPG_SOURCE_DIR,
      timeout: CONFIG.COMMAND_TIMEOUT_MS,
    }
  );

  log("Airtel EPG grab completed");
}

// ============================================================
// VALIDATE GENERATED OUTPUT
// ============================================================

function validateOutput() {
  logSection("VALIDATING OUTPUT");

  if (!fs.existsSync(COMPRESSED_OUTPUT)) {
    throw new Error(
      `Compressed Airtel EPG was not generated: ${relativePath(COMPRESSED_OUTPUT)}`
    );
  }

  const stats = fs.statSync(COMPRESSED_OUTPUT);

  if (stats.size === 0) {
    throw new Error(
      "Compressed Airtel EPG output is empty."
    );
  }

  log(`Output file: ${relativePath(COMPRESSED_OUTPUT)}`);

  log(`Output size: ${(stats.size / 1024).toFixed(2)} KB`);

  log("Airtel EPG output validated successfully");
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  const startTime = Date.now();

  logSection("AIRTEL XSTREAM EPG GENERATOR");

  log(`Base directory: ${BASE_DIR}`);

  log(`Timezone: ${TIMEZONE}`);

  log(`Current time: ${getFormattedTime()}`);

  log(`Channels: ${relativePath(CHANNELS_FILE)}`);

  log(`Output: ${relativePath(COMPRESSED_OUTPUT)}`);

  // ----------------------------------------------------------
  // STEP 1: VALIDATE CHANNEL FILE
  // ----------------------------------------------------------

  validateChannelsFile();

  // ----------------------------------------------------------
  // STEP 2: PREPARE REPOSITORY
  // ----------------------------------------------------------

  prepareRepository();

  // ----------------------------------------------------------
  // STEP 3: INSTALL DEPENDENCIES
  // ----------------------------------------------------------

  installDependencies();

  // ----------------------------------------------------------
  // STEP 4: LOAD API DATA
  // ----------------------------------------------------------

  loadApiData();

  // ----------------------------------------------------------
  // STEP 5: GENERATE EPG
  // ----------------------------------------------------------

  generateAirtelEPG();

  // ----------------------------------------------------------
  // STEP 6: VALIDATE OUTPUT
  // ----------------------------------------------------------

  validateOutput();

  // ----------------------------------------------------------
  // SUMMARY
  // ----------------------------------------------------------

  const duration = (
    (Date.now() - startTime) / 1000
  ).toFixed(2);

  logSection("GENERATION COMPLETED");

  log("Provider: Airtel Xstream");

  log(`Output: ${relativePath(COMPRESSED_OUTPUT)}`);

  log(`Execution time: ${duration}s`);

  log(`Finished at: ${getFormattedTime()}`);

  log("Airtel Xstream EPG generated successfully.");
}

// ============================================================
// APPLICATION ENTRY POINT
// ============================================================

main().catch((error) => {
  logSection("GENERATION FAILED");

  console.error(error.stack || error);

  process.exitCode = 1;
});