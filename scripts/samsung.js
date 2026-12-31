#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// ==================================================
// UNIVERSAL CONFIGURATION
// ==================================================

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const BASE_DIR = path.resolve(
  process.env.EPG_BASE_DIR || path.join(SCRIPT_DIR, "..")
);

const TIMEZONE = process.env.EPG_TIMEZONE || "Asia/Kolkata";

process.env.TZ = TIMEZONE;
process.env.EPG_BASE_DIR = BASE_DIR;
process.env.EPG_TIMEZONE = TIMEZONE;

// ==================================================
// CONFIGURATION
// ==================================================

const SAMSUNG_PROJECT_URL =
  "https://github.com/matthuisman/samsung-tvplus-for-channels.git";

const SAMSUNG_REGION = "in";
const SAMSUNG_PORT = 8182;

const SAMSUNG_PLAYLIST_URL =
  `http://127.0.0.1:${SAMSUNG_PORT}/playlist.m3u8?regions=${SAMSUNG_REGION}`;

const ORIGINAL_PLAYLIST_FILE = path.join(
  BASE_DIR,
  "playlist",
  "samsung-tvplus-original.m3u8"
);

const OUTPUT_FILE = path.join(
  BASE_DIR,
  "playlist",
  "samsung.m3u"
);

const SERVER_START_TIMEOUT = 60000;

const EPG_URL =
  "https://i.mjh.nz/SamsungTVPlus/in.xml.gz";

const MAX_REDIRECTS = 10;

// Process one channel at a time to reduce rate limiting.
const CONCURRENCY = 1;

// Request and retry settings.
const REQUEST_TIMEOUT = 30000;
const MAX_RETRIES = 6;
const CHANNEL_DELAY = 3000;
const MAX_RETRY_DELAY = 60000;

// ==================================================
// USER AGENTS
// ==================================================

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const VLC_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const VLC_USER_AGENT_LINE =
  `#EXTVLCOPT:http-user-agent=${VLC_USER_AGENT}`;

const HEADERS = {
  "User-Agent": USER_AGENT,
  "Accept": "*/*"
};

// ==================================================
// WAIT / RETRY HELPERS
// ==================================================

function sleep(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function getRetryDelay(response, attempt) {
  const retryAfter = response?.headers?.get("retry-after");

  if (retryAfter) {
    // Retry-After may be a number of seconds or an HTTP date.
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(
        seconds * 1000,
        MAX_RETRY_DELAY
      );
    }

    const retryDate = Date.parse(retryAfter);

    if (Number.isFinite(retryDate)) {
      return Math.min(
        Math.max(0, retryDate - Date.now()),
        MAX_RETRY_DELAY
      );
    }
  }

  // Exponential backoff: 5, 10, 20, 40, then capped at 60 seconds.
  const exponentialDelay = Math.min(
    5000 * (2 ** (attempt - 1)),
    MAX_RETRY_DELAY
  );

  // Add a small random delay so repeated clients do not retry together.
  const jitter = Math.floor(Math.random() * 2000);

  return Math.min(
    exponentialDelay + jitter,
    MAX_RETRY_DELAY
  );
}

async function requestWithRetry(url, options = {}, label = "Request") {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT)
      });

      const retryableStatus =
        response.status === 429 ||
        [500, 502, 503, 504].includes(response.status);

      if (!retryableStatus) {
        return response;
      }

      if (attempt > MAX_RETRIES) {
        console.log(
          `    ${label}: HTTP ${response.status}; retry limit reached.`
        );

        return response;
      }

      const delay = getRetryDelay(response, attempt);

      console.log(
        `    ${label}: HTTP ${response.status}. ` +
        `Retry ${attempt}/${MAX_RETRIES} in ${(delay / 1000).toFixed(1)} seconds...`
      );

      // Release the response connection before retrying.
      try {
        await response.body?.cancel();
      } catch {
        // Ignore response-body cancellation errors.
      }

      await sleep(delay);

    } catch (error) {
      lastError = error;

      if (attempt > MAX_RETRIES) {
        console.log(
          `    ${label}: failed after ${MAX_RETRIES} retries.`
        );

        throw error;
      }

      const delay = Math.min(
        5000 * (2 ** (attempt - 1)) +
          Math.floor(Math.random() * 2000),
        MAX_RETRY_DELAY
      );

      console.log(
        `    ${label}: ${error.message}. ` +
        `Retry ${attempt}/${MAX_RETRIES} in ${(delay / 1000).toFixed(1)} seconds...`
      );

      await sleep(delay);
    }
  }

  throw lastError || new Error(`${label} failed.`);
}

// ==================================================
// DOMAIN HELPERS
// ==================================================

function isSamsungDomain(hostname) {
  return hostname === "sis-global.prod.samsungtv.plus";
}

function isJmp2Domain(hostname) {
  const normalized = hostname.toLowerCase();

  return (
    normalized === "jmp2.uk" ||
    normalized.endsWith(".jmp2.uk")
  );
}

function isJmp2Url(url) {
  try {
    return isJmp2Domain(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isCloudFront(hostname) {
  return (
    hostname === "cloudfront.net" ||
    hostname.endsWith(".cloudfront.net")
  );
}

function isAkamai(hostname) {
  return (
    hostname === "akamaized.net" ||
    hostname.endsWith(".akamaized.net")
  );
}

function isAmagi(hostname) {
  return (
    hostname === "amagi.tv" ||
    hostname.endsWith(".amagi.tv")
  );
}

// ==================================================
// NORMALIZE FINAL CDN URL
// ==================================================

function normalizeFinalUrl(url) {
  const parsed = new URL(url);
  const hostname = parsed.hostname.toLowerCase();

  // --------------------------------------------------
  // SAMSUNG INTERMEDIATE URL
  // REMOVE ALL QUERY PARAMETERS
  // --------------------------------------------------

  if (isSamsungDomain(hostname)) {
    parsed.search = "";
    return parsed.href;
  }

  // --------------------------------------------------
  // AMAGI
  // REMOVE ALL QUERY PARAMETERS
  // --------------------------------------------------

  if (isAmagi(hostname)) {
    parsed.search = "";
    return parsed.href;
  }

  // --------------------------------------------------
  // AKAMAI
  // REMOVE ALL QUERY PARAMETERS
  // --------------------------------------------------

  if (isAkamai(hostname)) {
    parsed.search = "";
    return parsed.href;
  }

  // --------------------------------------------------
  // CLOUDFRONT
  // --------------------------------------------------

  if (isCloudFront(hostname)) {
    const queryParts = parsed.search
      .slice(1)
      .split("&")
      .filter(Boolean);

    // ------------------------------------------------
    // XUMO CLOUDFRONT
    // KEEP ONLY TESTED PARAMETERS
    // ------------------------------------------------

    const xumoParameters = new Set([
      "includeAssetTags",
      "ads.xumo_channelId",
      "ads.xumo_streamId",
      "ads.channelId",
      "ads.caid"
    ]);

    const hasXumoParameters = queryParts.some(
      (part) => {
        const key = part.split("=")[0];

        try {
          return xumoParameters.has(
            decodeURIComponent(key)
          );
        } catch {
          return xumoParameters.has(key);
        }
      }
    );

    if (hasXumoParameters) {
      const filtered = queryParts.filter(
        (part) => {
          const key = part.split("=")[0];

          try {
            return xumoParameters.has(
              decodeURIComponent(key)
            );
          } catch {
            return xumoParameters.has(key);
          }
        }
      );

      parsed.search = filtered.length
        ? `?${filtered.join("&")}`
        : "";

      return parsed.href;
    }

    // ------------------------------------------------
    // DIVYA CLOUDFRONT
    // KEEP QUERY UP TO REQUIRED MARKER
    // ------------------------------------------------

    const markerStart = "ads.ads_cdn=cf";
    const markerEnd = "ads.cdn=cf";

    const startIndex = queryParts.findIndex(
      (part) => part === markerStart
    );

    if (startIndex !== -1) {
      const endIndex = queryParts.findIndex(
        (part, index) =>
          index > startIndex &&
          part === markerEnd
      );

      if (endIndex !== -1) {
        parsed.search =
          "?" +
          queryParts.slice(0, endIndex + 1).join("&");

        return parsed.href;
      }
    }

    // ------------------------------------------------
    // OTHER CLOUDFRONT
    // PRESERVE COMPLETE QUERY
    // ------------------------------------------------

    return parsed.href;
  }

  // --------------------------------------------------
  // ALL OTHER DOMAINS
  // PRESERVE COMPLETE QUERY
  // --------------------------------------------------

  return parsed.href;
}

// ==================================================
// RUN EXTERNAL COMMAND
// ==================================================

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    console.log(`\n$ ${command} ${args.join(" ")}`);

    const child = spawn(command, args, {
      cwd: options.cwd || BASE_DIR,
      env: options.env || process.env,
      stdio: "inherit",
      shell: false
    });

    child.on("error", (error) => {
      reject(new Error(`Unable to start ${command}: ${error.message}`));
    });

    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(
          `${command} failed (exit code: ${code}, signal: ${signal || "none"})`
        ));
      }
    });
  });
}

// ==================================================
// CLONE SAMSUNG TV PLUS PROJECT
// ==================================================

async function prepareSamsungProject() {
  const projectDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "samsung-tvplus-")
  );

  console.log("\n================================");
  console.log("PREPARING SAMSUNG TV PLUS SOURCE");
  console.log("================================");

  await runCommand("git", [
    "clone", "--depth", "1",
    SAMSUNG_PROJECT_URL,
    projectDirectory
  ]);

  const requirementsFile = path.join(
    projectDirectory,
    "requirements.txt"
  );

  if (!fs.existsSync(requirementsFile)) {
    throw new Error(
      `Samsung requirements.txt not found: ${requirementsFile}`
    );
  }

  console.log("\nInstalling Samsung TV Plus Python dependencies...");

  await runCommand("python", [
    "-m", "pip", "install", "--upgrade", "pip"
  ]);

  await runCommand("python", [
    "-m", "pip", "install", "--no-cache-dir",
    "-r", requirementsFile
  ]);

  console.log("\nSamsung TV Plus source is ready.");
  return projectDirectory;
}

// ==================================================
// START SAMSUNG TV PLUS SERVER
// ==================================================

function startSamsungServer(projectDirectory) {
  const serverLogFile = path.join(
    os.tmpdir(),
    `samsung-tvplus-${process.pid}.log`
  );

  // Open a real file descriptor for server logs.
  const logFd = fs.openSync(serverLogFile, "a");

  console.log("\nStarting Samsung TV Plus server...");

  let server;

  try {
    server = spawn(
      "python",
      ["-u", "app.py", "--PORT", String(SAMSUNG_PORT)],
      {
        cwd: projectDirectory,
        env: {
          ...process.env,
          REGIONS: SAMSUNG_REGION,
          TZ: TIMEZONE
        },
        stdio: ["ignore", logFd, logFd]
      }
    );
  } catch (error) {
    fs.closeSync(logFd);
    throw error;
  }

  server.on("error", (error) => {
    console.error(
      `Samsung server process error: ${error.message}`
    );
  });

  console.log(`Server PID: ${server.pid}`);
  console.log(`Server log: ${serverLogFile}`);

  return {
    process: server,
    logFd,
    logFile: serverLogFile
  };
}

// ==================================================
// WAIT FOR SAMSUNG SERVER
// ==================================================

async function waitForSamsungServer(serverInfo) {
  const startedAt = Date.now();
  const serverUrl = `http://127.0.0.1:${SAMSUNG_PORT}/`;

  console.log("\nWaiting for Samsung TV Plus server...");

  while (Date.now() - startedAt < SERVER_START_TIMEOUT) {
    if (serverInfo.process.exitCode !== null) {
      const log = fs.existsSync(serverInfo.logFile)
        ? fs.readFileSync(serverInfo.logFile, "utf8")
        : "";

      throw new Error(`Samsung server stopped unexpectedly.\n${log}`);
    }

    try {
      const response = await fetch(serverUrl, {
        signal: AbortSignal.timeout(5000)
      });

      await response.body?.cancel();

      if (response.ok) {
        console.log("Samsung TV Plus server is ready.");
        return;
      }
    } catch {
      // Server is not ready yet. Continue polling.
    }

    await sleep(2000);
  }

  const log = fs.existsSync(serverInfo.logFile)
    ? fs.readFileSync(serverInfo.logFile, "utf8")
    : "";

  throw new Error(
    `Samsung server did not become ready within ${SERVER_START_TIMEOUT / 1000} seconds.\n${log}`
  );
}

// ==================================================
// DOWNLOAD INDIA PLAYLIST
// ==================================================

async function downloadIndiaPlaylist() {
  console.log("\n================================");
  console.log("DOWNLOADING SAMSUNG INDIA PLAYLIST");
  console.log("================================");

  const response = await requestWithRetry(
    SAMSUNG_PLAYLIST_URL,
    {
      method: "GET",
      headers: HEADERS
    },
    "Samsung India playlist download"
  );

  if (!response.ok) {
    throw new Error(
      `Samsung India playlist download failed: HTTP ${response.status}`
    );
  }

  const content = await response.text();

  if (!content.trim().startsWith("#EXTM3U")) {
    throw new Error(
      "Downloaded Samsung India playlist is invalid: missing #EXTM3U header."
    );
  }

  const channelCount = (
    content.match(/^#EXTINF:/gm) || []
  ).length;

  if (channelCount === 0) {
    throw new Error(
      "Downloaded Samsung India playlist contains no channels."
    );
  }

  fs.mkdirSync(path.dirname(ORIGINAL_PLAYLIST_FILE), {
    recursive: true
  });

  fs.writeFileSync(
    ORIGINAL_PLAYLIST_FILE,
    content,
    "utf8"
  );

  console.log("\nSamsung India playlist downloaded successfully.");
  console.log(`Region          : ${SAMSUNG_REGION}`);
  console.log(`Total channels  : ${channelCount}`);
  console.log(
    `Original file   : ${path.relative(BASE_DIR, ORIGINAL_PLAYLIST_FILE)}`
  );

  return content;
}

// ==================================================
// STOP SAMSUNG TV PLUS SERVER
// ==================================================

async function stopSamsungServer(serverInfo) {
  if (!serverInfo?.process) return;

  const server = serverInfo.process;

  console.log("\nStopping Samsung TV Plus server...");

  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");

    await Promise.race([
      new Promise((resolve) => {
        server.once("exit", resolve);
      }),

      sleep(5000).then(() => {
        if (
          server.exitCode === null &&
          server.signalCode === null
        ) {
          console.log("Server did not stop. Sending SIGKILL...");
          server.kill("SIGKILL");
        }
      })
    ]);
  }

  // Close the server log file descriptor.
  if (serverInfo.logFd !== undefined) {
    try {
      fs.closeSync(serverInfo.logFd);
    } catch {
      // Ignore already-closed descriptor.
    }

    serverInfo.logFd = undefined;
  }

  console.log("Samsung TV Plus server stopped.");
}

// ==================================================
// READ DOWNLOADED PLAYLIST
// ==================================================

async function fetchPlaylist() {
  console.log("\nReading downloaded Samsung India playlist...");

  if (!fs.existsSync(ORIGINAL_PLAYLIST_FILE)) {
    throw new Error(
      `Downloaded playlist not found: ${ORIGINAL_PLAYLIST_FILE}`
    );
  }

  const content = fs.readFileSync(
    ORIGINAL_PLAYLIST_FILE,
    "utf8"
  );

  if (!content.trim().startsWith("#EXTM3U")) {
    throw new Error("Invalid downloaded Samsung India playlist.");
  }

  console.log("Downloaded playlist loaded successfully.");
  return content;
}

// ==================================================
// CHECK CDN DESTINATION
// ==================================================

async function checkDestination(url) {
  console.log(
    `    Checking destination: ${url}`
  );

  const response = await requestWithRetry(
    url,
    {
      method: "GET",
      redirect: "manual",
      headers: HEADERS
    },
    "Destination check"
  );

  const status = response.status;

  await response.body?.cancel();

  if (!response.ok) {
    throw new Error(
      `Destination failed: HTTP ${status}`
    );
  }

  console.log(
    `    Destination responded: HTTP ${status}`
  );

  return true;
}

// ==================================================
// REDIRECT RESOLVER
// ==================================================

async function extractFinalUrl(originalUrl) {
  let currentUrl = originalUrl;

  // Samsung URL is retained only as a fallback.
  let samsungFallbackUrl = null;

  // Last non-Samsung 302 destination.
  let fallback302Url = null;

  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const requestUrl = new URL(currentUrl);

    // --------------------------------------------------
    // SAMSUNG INTERMEDIATE URL
    // REMOVE QUERY BEFORE REQUEST
    // --------------------------------------------------

    if (isSamsungDomain(requestUrl.hostname)) {
      requestUrl.search = "";
    }

    console.log(
      `    Request ${i + 1}: ${requestUrl.href}`
    );

    let response;

    try {
      response = await requestWithRetry(
        requestUrl.href,
        {
          method: "GET",
          redirect: "manual",
          headers: HEADERS
        },
        `Redirect request ${i + 1}`
      );
    } catch (error) {
      console.log(
        `    Request error: ${error.message}`
      );

      // Try the last known non-Samsung 302 destination.
      if (fallback302Url) {
        try {
          await checkDestination(fallback302Url);

          return normalizeFinalUrl(fallback302Url);
        } catch {
          console.log(
            "    Saved 302 destination unavailable."
          );
        }
      }

      // Samsung fallback is used only if no other CDN works.
      if (samsungFallbackUrl) {
        return samsungFallbackUrl;
      }

      throw error;
    }

    const status = response.status;
    const location = response.headers.get("location");

    await response.body?.cancel();

    // ==================================================
    // HTTP 302 / 307
    // ==================================================

    if (status === 302 || status === 307) {
      if (!location) {
        console.log(
          `    HTTP ${status}: Location header missing`
        );

        break;
      }

      const redirectUrl = new URL(
        location,
        requestUrl.href
      );

      const redirectHost =
        redirectUrl.hostname.toLowerCase();

      console.log(
        `    HTTP ${status}: ${redirectUrl.href}`
      );

      // --------------------------------------------------
      // SAMSUNG REDIRECT
      // SAVE AS FALLBACK, BUT CONTINUE RESOLVING
      // --------------------------------------------------

      if (isSamsungDomain(redirectHost)) {
        redirectUrl.search = "";

        samsungFallbackUrl = redirectUrl.href;

        console.log(
          "    Samsung URL saved as fallback."
        );

        console.log(
          `    Samsung fallback: ${samsungFallbackUrl}`
        );
      } else {
        // --------------------------------------------------
        // NON-SAMSUNG REDIRECT
        // --------------------------------------------------

        if (status === 302) {
          fallback302Url = redirectUrl.href;
        }

        console.log(
          `    Following HTTP ${status}: ${redirectUrl.href}`
        );
      }

      currentUrl = redirectUrl.href;

      continue;
    }

    // ==================================================
    // SUCCESSFUL RESPONSE
    // ==================================================

    if (response.ok) {
      // --------------------------------------------------
      // SAMSUNG SUCCESS
      // KEEP ONLY AS FALLBACK
      // --------------------------------------------------

      if (isSamsungDomain(requestUrl.hostname)) {
        samsungFallbackUrl = normalizeFinalUrl(
          requestUrl.href
        );

        console.log(
          "    Samsung endpoint reached. Keeping as fallback."
        );

        break;
      }

      // --------------------------------------------------
      // ACTUAL CDN FOUND
      // --------------------------------------------------

      const finalUrl = normalizeFinalUrl(
        requestUrl.href
      );

      console.log(
        `    Final CDN URL: ${finalUrl}`
      );

      return finalUrl;
    }

    // ==================================================
    // FAILED RESPONSE
    // ==================================================

    console.log(
      `    HTTP ${status}`
    );

    break;
  }

  // ==================================================
  // MAXIMUM REDIRECTS / FAILED RESOLUTION
  // ==================================================

  // Try last non-Samsung 302 URL first.
  if (fallback302Url) {
    try {
      await checkDestination(fallback302Url);

      const finalUrl = normalizeFinalUrl(
        fallback302Url
      );

      if (!isSamsungDomain(new URL(finalUrl).hostname)) {
        console.log(
          `    Using saved 302 CDN fallback: ${finalUrl}`
        );

        return finalUrl;
      }
    } catch (error) {
      console.log(
        `    Saved 302 fallback failed: ${error.message}`
      );
    }
  }

  // Samsung is allowed only when no other CDN is available.
  if (samsungFallbackUrl) {
    console.log(
      `    Using Samsung fallback: ${samsungFallbackUrl}`
    );

    return samsungFallbackUrl;
  }

  throw new Error(
    "Unable to resolve a valid CDN URL"
  );
}

// ==================================================
// EXTRACT CHANNELS
// ==================================================

function extractChannels(content) {
  const lines = content.split(/\r?\n/);
  const channels = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (!line.startsWith("#EXTINF:")) {
      continue;
    }

    let urlIndex = i + 1;

    while (
      urlIndex < lines.length &&
      (
        !lines[urlIndex].trim() ||
        lines[urlIndex].trim().startsWith("#")
      )
    ) {
      urlIndex++;
    }

    if (urlIndex >= lines.length) {
      continue;
    }

    const url = lines[urlIndex].trim();

    if (!/^https?:\/\//i.test(url)) {
      continue;
    }

    channels.push({
      extinfIndex: i,
      urlIndex,
      originalUrl: url,
      name: line.split(",").pop()?.trim() || "Unknown",
      remove: false
    });
  }

  return {
    lines,
    channels
  };
}

// ==================================================
// PROCESS CHANNELS
// ==================================================

async function processChannels(lines, channels) {
  let completed = 0;
  let successful = 0;
  let failed = 0;
  let removed = 0;

  console.log(
    `Total channels found: ${channels.length}`
  );

  console.log(
    "Starting URL resolution...\n"
  );

  for (
    let i = 0;
    i < channels.length;
    i += CONCURRENCY
  ) {
    const batch = channels.slice(
      i,
      i + CONCURRENCY
    );

    await Promise.all(
      batch.map(async (channel) => {
        try {
          // Resolve the original jmp2.uk URL.
          const finalUrl = await extractFinalUrl(
            channel.originalUrl
          );

          // Store the processed URL.
          lines[channel.urlIndex] = finalUrl;

          successful++;

          // --------------------------------------------------
          // EXCLUDE ONLY IF FINAL URL IS STILL JMP2.UK
          // --------------------------------------------------

          if (isJmp2Url(finalUrl)) {
            channel.remove = true;
            removed++;

            console.log(
              `[REMOVED] ${channel.name}`
            );

            console.log(
              `  Final URL still uses jmp2.uk: ${finalUrl}`
            );

            return;
          }

          console.log(
            `[SUCCESS] ${channel.name}`
          );

          console.log(
            `  ${finalUrl}`
          );

        } catch (error) {
          failed++;

          // --------------------------------------------------
          // FAILED RESOLUTION
          // CHECK THE URL THAT WOULD OTHERWISE BE RETAINED
          // --------------------------------------------------

          const retainedUrl =
            lines[channel.urlIndex] || channel.originalUrl;

          if (isJmp2Url(retainedUrl)) {
            channel.remove = true;
            removed++;

            console.log(
              `[REMOVED] ${channel.name}`
            );

            console.log(
              `  Resolution failed and URL remains jmp2.uk`
            );

            console.log(
              `  ${retainedUrl}`
            );
          } else {
            // Preserve original behavior for other failed URLs.
            console.log(
              `[FAILED] ${channel.name}`
            );

            console.log(
              `  ${error.message}`
            );
          }
        } finally {
          completed++;

          console.log(
            `[${completed}/${channels.length}] Completed`
          );
        }
      })
    );

    // Pause between channels to avoid sending requests too quickly.
    if (i + CONCURRENCY < channels.length) {
      const delay =
        CHANNEL_DELAY + Math.floor(Math.random() * 1500);

      console.log(
        `\nWaiting ${(delay / 1000).toFixed(1)} seconds before next channel...\n`
      );

      await sleep(delay);
    }
  }

  return {
    total: channels.length,
    successful,
    failed,
    removed
  };
}

// ==================================================
// FORMAT OUTPUT PLAYLIST
// ==================================================

function formatPlaylist(lines, channels) {
  const output = [
    `#EXTM3U x-tvg-url="${EPG_URL}"`,
    ""
  ];

  for (const channel of channels) {

    // --------------------------------------------------
    // SAFETY CHECK
    // NEVER WRITE JMP2.UK CHANNELS
    // --------------------------------------------------

    const finalUrl = lines[channel.urlIndex];

    if (
      channel.remove ||
      isJmp2Url(finalUrl)
    ) {
      continue;
    }

    let extinf = lines[channel.extinfIndex];

    // --------------------------------------------------
    // REMOVE TVG-CHNO ATTRIBUTE
    // --------------------------------------------------

    extinf = extinf.replace(
      /\s+tvg-chno="[^"]*"/gi,
      ""
    );

    // --------------------------------------------------
    // REMOVE CHANNEL NUMBER FROM DISPLAY NAME
    // --------------------------------------------------

    const commaIndex = extinf.lastIndexOf(",");

    if (commaIndex !== -1) {
      const attributes = extinf.slice(
        0,
        commaIndex
      );

      let channelName = extinf
        .slice(commaIndex + 1)
        .trim();

      channelName = channelName.replace(
        /^\d+\.\s*/,
        ""
      );

      extinf =
        `${attributes},${channelName}`;
    }

    // --------------------------------------------------
    // ADD CHANNEL INFORMATION
    // --------------------------------------------------

    output.push(extinf);

    // VLC User-Agent
    output.push(VLC_USER_AGENT_LINE);

    // Resolved channel URL
    output.push(finalUrl);

    // Blank line between channels
    output.push("");
  }

  return output.join("\n").trimEnd() + "\n";
}

// ==================================================
// SAVE PLAYLIST
// ==================================================

function savePlaylist(content) {
  fs.mkdirSync(path.dirname(OUTPUT_FILE), {
    recursive: true
  });

  fs.writeFileSync(
    OUTPUT_FILE,
    content,
    "utf8"
  );

  console.log(
    `\nPlaylist saved: ${path.relative(BASE_DIR, OUTPUT_FILE)}`
  );
}

// ==================================================
// MAIN
// ==================================================

async function main() {
  const startTime = Date.now();
  let serverInfo = null;

  console.log("================================");
  console.log("SAMSUNG TV PLUS INDIA GENERATOR");
  console.log("================================");

  console.log(`Base directory : ${BASE_DIR}`);
  console.log(`Timezone       : ${TIMEZONE}`);
  console.log(`Region         : ${SAMSUNG_REGION}`);
  console.log(`Original file  : ${path.relative(BASE_DIR, ORIGINAL_PLAYLIST_FILE)}`);
  console.log(`Output         : ${path.relative(BASE_DIR, OUTPUT_FILE)}`);

  try {
    // 1. Clone the Samsung TV Plus Python project and install dependencies.
    const projectDirectory = await prepareSamsungProject();

    // 2. Start the temporary local server.
    serverInfo = startSamsungServer(projectDirectory);

    // 3. Wait until the server is ready.
    await waitForSamsungServer(serverInfo);

    // 4. Download and validate the India playlist.
    await downloadIndiaPlaylist();

    // 5. Stop the temporary server before URL resolution.
    await stopSamsungServer(serverInfo);
    serverInfo = null;

    // 6. Read the downloaded playlist.
    const playlist = await fetchPlaylist();

    const { lines, channels } = extractChannels(playlist);

    if (channels.length === 0) {
      throw new Error("No channels found in downloaded playlist.");
    }

    // 7. Resolve channel URLs.
    const summary = await processChannels(lines, channels);

    // 8. Format and save the final playlist.
    const outputContent = formatPlaylist(lines, channels);
    savePlaylist(outputContent);

    // 9. Display summary.
    const duration = (
      (Date.now() - startTime) / 1000
    ).toFixed(2);

    console.log("\n================================");
    console.log("SAMSUNG TV PLUS INDIA SUMMARY");
    console.log("================================");

    console.log(`Total channels        : ${summary.total}`);
    console.log(`Successful resolutions: ${summary.successful}`);
    console.log(`Failed resolutions    : ${summary.failed}`);
    console.log(`Removed channels      : ${summary.removed}`);
    console.log(`Kept channels         : ${summary.total - summary.removed}`);
    console.log(
      `Original playlist     : ${path.relative(BASE_DIR, ORIGINAL_PLAYLIST_FILE)}`
    );
    console.log(
      `Final playlist        : ${path.relative(BASE_DIR, OUTPUT_FILE)}`
    );
    console.log(`Duration              : ${duration}s`);

    console.log("================================");

  } catch (error) {
    console.error(
      "\nFATAL ERROR:",
      error.stack || error.message
    );

    process.exitCode = 1;

  } finally {
    // Always stop the temporary server, including on errors.
    if (serverInfo) {
      await stopSamsungServer(serverInfo);
    }
  }
}

// ==================================================
// APPLICATION ENTRY POINT
// ==================================================

main();