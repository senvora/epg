#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

import {
    gzipSync,
    constants as zlibConstants
} from "node:zlib";

import {
    Agent as HttpAgent
} from "node:http";

import {
    Agent as HttpsAgent
} from "node:https";

import axios from "axios";

import {
    HttpsProxyAgent
} from "https-proxy-agent";

// ============================================================
// CONFIG
// ============================================================

const OUTPUT_DIRECTORY = "epg";

const CHANNELS_FILE = path.join(
    OUTPUT_DIRECTORY,
    "channels.json"
);

const OUTPUT_GZ_FILE = path.join(
    OUTPUT_DIRECTORY,
    "jiotv.xml.gz"
);

// ============================================================
// API CONFIGURATION
// ============================================================

const EPG_API_URL = process.env.JIOTV_EPG_API;

const HPROXY_URL = process.env.HPROXY_API_URL;

const CHANNELS_API_URL =
    "https://jiotv.data.cdn.jio.com/apis/v3.0/getMobileChannelList/get/?os=android&devicetype=phone&usertype=tvYR7NSNn7rymo3F&version=285";

if (!EPG_API_URL || !HPROXY_URL) {
    throw new Error(
        "Missing required environment variables:\n" +
        "JIOTV_EPG_API\n" +
        "HPROXY_API_URL"
    );
}

// ============================================================
// PROXY TEST
// ============================================================

const PROXY_TEST_CHANNEL = 2934;

const PROXY_TEST_OFFSET = 0;

// ============================================================
// BATCH SETTINGS
// ============================================================

const BATCH_SIZE = 50;

// ============================================================
// RETRY SETTINGS
// ============================================================

const MAX_RETRIES = 4;

const REQUEST_TIMEOUT = 30000;

const PROXY_TEST_TIMEOUT = 10000;

// ============================================================
// PROXY WORKERS
// ============================================================

const MAX_PROXY_WORKERS = 10;

// ============================================================
// OFFSETS
// 0 = TODAY
// 1 = TOMORROW
// 2 = DAY 3
// ============================================================

const OFFSETS = [0, 1, 2];

// ============================================================
// TIMEZONE
// ============================================================

const IST_OFFSET_MINUTES = 330;

const IST_OFFSET_MS =
    IST_OFFSET_MINUTES * 60 * 1000;

// Fixed date range for the entire execution.
let RUN_IST_DATES = [];

// ============================================================
// EPG IMAGE BASE URL
// ============================================================

const EPG_IMAGE_URL =
    "https://jiotvimages.cdn.jio.com/";

// ============================================================
// HEADERS
// ============================================================

const HEADERS = {

    "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0",

    "Accept":
        "application/json, text/plain, */*",

    "Accept-Language":
        "en-US,en;q=0.5",

    "Referer":
        "https://www.jiotv.com/",

    "Origin":
        "https://www.jiotv.com",

    "Cache-Control":
        "no-cache"

};

// ============================================================
// GLOBAL STATE
// ============================================================

let WORKING_PROXY = null;

let HTTP_AGENT = null;

let HTTPS_AGENT = null;

// ============================================================
// HELPERS
// ============================================================

function sleep(ms) {

    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });

}

function randomFloat(min, max) {

    return Math.random() * (max - min) + min;

}

function formatSeconds(ms) {

    return (ms / 1000).toFixed(1);

}

function normalizeId(value) {

    return String(value ?? "").trim();

}

// ============================================================
// IST DATE
// ============================================================

function getISTDate(offsetDays = 0) {

    const istTimestamp =
        Date.now() +
        IST_OFFSET_MS +
        (offsetDays * 86400000);

    const date = new Date(istTimestamp);

    const pad = value =>
        String(value).padStart(2, "0");

    return (
        `${date.getUTCFullYear()}-` +
        `${pad(date.getUTCMonth() + 1)}-` +
        `${pad(date.getUTCDate())}`
    );

}

// ============================================================
// DISPLAY IST DATE RANGE
// ============================================================

function displayISTDateRange() {

    const today = RUN_IST_DATES[0];

    const tomorrow = RUN_IST_DATES[1];

    console.log();

    console.log(
        `Today (IST): ${today}`
    );

    console.log(
        `Tomorrow (IST): ${tomorrow}`
    );

}

// ============================================================
// API URL BUILDER
// ============================================================

function buildEpgUrl(channelId, offset) {

    const url = new URL(EPG_API_URL);

    url.searchParams.set(
        "channel_id",
        String(channelId)
    );

    url.searchParams.set(
        "offset",
        String(offset)
    );

    return url.toString();

}

// ============================================================
// RESPONSE JSON PARSER
// ============================================================

function parseJsonResponse(data) {

    if (typeof data === "string") {

        try {
            return JSON.parse(data);
        } catch {
            return null;
        }

    }

    return data;

}

// ============================================================
// XML CHARACTER CLEANUP
// ============================================================

function safeXml(value) {

    if (value === null || value === undefined) {
        return "";
    }

    return String(value)

        .replace(
            /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g,
            ""
        )

        .replace(/&/g, "&amp;")

        .replace(/</g, "&lt;")

        .replace(/>/g, "&gt;")

        .replace(/"/g, "&quot;")

        .replace(/'/g, "&apos;");

}

// ============================================================
// XMLTV DATETIME FORMAT
// ============================================================

function formatXmltvDatetime(dateString) {

    if (!dateString) {
        return "";
    }

    const match = String(dateString).match(
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/
    );

    // API programme times are treated as IST.
    if (match) {

        return (
            match[1] +
            match[2] +
            match[3] +
            match[4] +
            match[5] +
            match[6] +
            " +0530"
        );

    }

    // Convert timezone-aware date strings to IST.
    const parsed = new Date(dateString);

    if (Number.isNaN(parsed.getTime())) {
        return "";
    }

    const ist = new Date(
        parsed.getTime() + IST_OFFSET_MS
    );

    const pad = value =>
        String(value).padStart(2, "0");

    return (

        ist.getUTCFullYear() +

        pad(ist.getUTCMonth() + 1) +

        pad(ist.getUTCDate()) +

        pad(ist.getUTCHours()) +

        pad(ist.getUTCMinutes()) +

        pad(ist.getUTCSeconds()) +

        " +0530"

    );

}

// ============================================================
// EXTRACT EPG
// ============================================================

function extractEpg(data) {

    data = parseJsonResponse(data);

    if (!data || typeof data !== "object") {
        return [];
    }

    if (Array.isArray(data.epg)) {
        return data.epg;
    }

    if (Array.isArray(data.result)) {
        return data.result;
    }

    if (Array.isArray(data.data)) {
        return data.data;
    }

    const result = data.result;

    if (result && typeof result === "object") {

        if (Array.isArray(result.epg)) {
            return result.epg;
        }

        if (Array.isArray(result.data)) {
            return result.data;
        }

    }

    return [];

}

// ============================================================
// CREATE HTTP CLIENT
// ============================================================

function createHttpClient(
    proxy = null,
    timeout = REQUEST_TIMEOUT
) {

    let agent = null;

    if (proxy) {

        const proxyUrl = `http://${proxy}`;

        agent = new HttpsProxyAgent(
            proxyUrl,
            {
                keepAlive: true
            }
        );

    }

    return axios.create({

        timeout,

        headers: HEADERS,

        httpsAgent: agent || undefined,

        proxy: false,

        validateStatus: () => true

    });

}

// ============================================================
// GET PROXIES FROM HPROXY API
// ============================================================

async function getHproxyProxies() {

    console.log();

    console.log("=".repeat(70));

    console.log(
        "FETCHING INDIA PROXIES FROM HPROXY API"
    );

    console.log("=".repeat(70));

    try {

        const response = await axios.get(
            HPROXY_URL,
            {
                headers: HEADERS,
                timeout: 30000,
                validateStatus: () => true
            }
        );

        if (response.status !== 200) {

            console.error(
                `HProxy HTTP ERROR: ${response.status}`
            );

            return [];

        }

        const data = parseJsonResponse(
            response.data
        );

        if (!Array.isArray(data)) {

            console.error(
                "HProxy API returned unexpected data."
            );

            return [];

        }

        const unique = new Map();

        for (const item of data) {

            if (!item || typeof item !== "object") {
                continue;
            }

            const ip = item.ip;

            const port = item.port;

            const protocols = Array.isArray(item.protocols)

                ? item.protocols.map(p =>
                    String(p).toLowerCase()
                )

                : [];

            if (!ip || !port) {
                continue;
            }

            if (item.status !== "alive") {
                continue;
            }

            if (
                !protocols.includes("http") &&
                !protocols.includes("https")
            ) {
                continue;
            }

            const proxy = `${ip}:${port}`;

            unique.set(proxy, {

                proxy,

                protocols,

                latency_ms:
                    Number(item.latency_ms) || 999999,

                uptime_24h: item.uptime_24h,

                uptime_7d: item.uptime_7d,

                uptime_pct: item.uptime_pct,

                reliability: item.reliability,

                verification_count:
                    item.verification_count

            });

        }

        const proxies = [...unique.values()];

        proxies.sort((a, b) =>
            a.latency_ms - b.latency_ms
        );

        console.log(
            `Found ${proxies.length} alive HTTP/HTTPS proxies.`
        );

        console.log();

        for (const item of proxies) {

            console.log(

                `${item.proxy} | ` +

                `protocols=${item.protocols.join(",")} | ` +

                `latency=${item.latency_ms}ms | ` +

                `uptime24h=${item.uptime_24h ?? "N/A"}% | ` +

                `reliability=${item.reliability ?? "N/A"}`

            );

        }

        return proxies;

    } catch (error) {

        console.error(
            "ERROR fetching HProxy API:",
            error.message
        );

        return [];

    }

}

// ============================================================
// EXTRACT CHANNEL LIST
// ============================================================

function extractChannelList(data) {

    data = parseJsonResponse(data);

    if (!data || typeof data !== "object") {
        return [];
    }

    if (Array.isArray(data.result)) {
        return data.result;
    }

    if (Array.isArray(data.data)) {
        return data.data;
    }

    if (Array.isArray(data.channels)) {
        return data.channels;
    }

    return [];

}

// ============================================================
// TEST ONE PROXY AGAINST BOTH JIOTV APIS
// ============================================================

async function testProxy(proxyInfo) {

    const proxy = proxyInfo.proxy;

    const epgTestUrl = buildEpgUrl(
        PROXY_TEST_CHANNEL,
        PROXY_TEST_OFFSET
    );

    console.log(`Testing proxy: ${proxy}`);

    const client = createHttpClient(
        proxy,
        PROXY_TEST_TIMEOUT
    );

    try {

        // Test 1: EPG API.
        const epgResponse = await client.get(epgTestUrl);

        console.log(
            `  ${proxy} -> EPG HTTP ${epgResponse.status}`
        );

        if (epgResponse.status !== 200) {
            console.log(`  [EPG TEST FAILED] ${proxy}`);
            return null;
        }

        const epg = extractEpg(epgResponse.data);

        if (!epg.length) {
            console.log(`  [EPG TEST FAILED] No EPG data from ${proxy}`);
            return null;
        }

        // Test 2: Channel-list API.
        // A proxy is accepted only if this endpoint also
        // responds successfully with a non-empty valid array.
        const channelResponse = await client.get(
            CHANNELS_API_URL
        );

        console.log(
            `  ${proxy} -> Channel-list HTTP ${channelResponse.status}`
        );

        if (channelResponse.status !== 200) {
            console.log(`  [CHANNEL TEST FAILED] ${proxy}`);
            return null;
        }

        const channelList = extractChannelList(
            channelResponse.data
        );

        if (!channelList.length) {
            console.log(
                `  [CHANNEL TEST FAILED] Empty/invalid channel list from ${proxy}`
            );
            return null;
        }

        console.log(
            `  [BOTH JIOTV APIS PASSED] ${proxy} (${channelList.length} channels)`
        );

        return proxy;

    } catch (error) {

        if (
            error.code === "ECONNABORTED" ||
            error.code === "ETIMEDOUT"
        ) {
            console.log(
                `  [TIMEOUT] ${proxy} - ${error.message}`
            );
        } else {
            console.log(
                `  [CONNECTION ERROR] ${proxy} - ${error.message}`
            );
        }

        return null;

    } finally {

        const agent = client.defaults.httpsAgent;

        if (agent && typeof agent.destroy === "function") {
            agent.destroy();
        }

    }

}

// ============================================================
// CHECK DIRECT CONNECTION AGAINST BOTH JIOTV APIS
// ============================================================

async function checkDirectConnection() {

    const client = axios.create({
        timeout: PROXY_TEST_TIMEOUT,
        headers: HEADERS,
        proxy: false,
        validateStatus: () => true
    });

    try {

        const epgUrl = buildEpgUrl(
            PROXY_TEST_CHANNEL,
            PROXY_TEST_OFFSET
        );

        const epgResponse = await client.get(epgUrl);

        if (epgResponse.status !== 200) {
            console.log(
                `Direct EPG test failed: HTTP ${epgResponse.status}`
            );
            return false;
        }

        if (!extractEpg(epgResponse.data).length) {
            console.log(
                "Direct EPG test returned no EPG data."
            );
            return false;
        }

        const channelResponse = await client.get(
            CHANNELS_API_URL
        );

        if (channelResponse.status !== 200) {
            console.log(
                `Direct channel-list test failed: HTTP ${channelResponse.status}`
            );
            return false;
        }

        const channels = extractChannelList(
            channelResponse.data
        );

        if (!channels.length) {
            console.log(
                "Direct channel-list test returned an empty/invalid list."
            );
            return false;
        }

        WORKING_PROXY = null;

        console.log(
            `Direct connection passed both API tests (${channels.length} channels).`
        );

        return true;

    } catch (error) {

        console.log(
            `Direct connection test failed: ${error.message}`
        );

        return false;

    }

}

// ============================================================
// FIND WORKING PROXY
// ============================================================

async function findWorkingProxy(
    excludedProxies = new Set()
) {

    const allProxies = await getHproxyProxies();

    const proxyList = allProxies.filter(
        item => !excludedProxies.has(item.proxy)
    );

    if (!proxyList.length) {
        console.log(
            "No unused HProxy candidates found."
        );
        return null;
    }

    console.log();
    console.log("=".repeat(70));
    console.log("TESTING PROXIES AGAINST BOTH JIOTV APIS");
    console.log(`Candidates to test: ${proxyList.length}`);
    console.log("Required: EPG API + Channel-list API");
    console.log("=".repeat(70));

    let nextIndex = 0;

    let foundProxy = null;

    let stopTesting = false;

    const workerCount = Math.min(
        MAX_PROXY_WORKERS,
        proxyList.length
    );

    async function worker() {

        while (!stopTesting) {

            const index = nextIndex++;

            if (index >= proxyList.length) {
                return;
            }

            const proxyInfo = proxyList[index];

            const result = await testProxy(proxyInfo);

            if (result && !foundProxy) {

                foundProxy = result;

                stopTesting = true;

                return;

            }

        }

    }

    await Promise.all(
        Array.from(
            { length: workerCount },
            () => worker()
        )
    );

    if (foundProxy) {

        WORKING_PROXY = foundProxy;

        console.log();
        console.log("=".repeat(70));
        console.log("WORKING PROXY FOUND");
        console.log(`Proxy: ${WORKING_PROXY}`);
        console.log("Validated: EPG API + Channel-list API");
        console.log("=".repeat(70));

        return WORKING_PROXY;

    }

    console.log();
    console.log("=".repeat(70));
    console.log("NO PROXY PASSED BOTH JIOTV API TESTS");
    console.log("=".repeat(70));

    return null;

}

// ============================================================
// CLEANUP CONNECTIONS
// ============================================================

function cleanupAgents() {

    if (
        HTTPS_AGENT &&
        typeof HTTPS_AGENT.destroy === "function"
    ) {
        HTTPS_AGENT.destroy();
    }

    if (
        HTTP_AGENT &&
        HTTP_AGENT !== HTTPS_AGENT &&
        typeof HTTP_AGENT.destroy === "function"
    ) {
        HTTP_AGENT.destroy();
    }

    HTTPS_AGENT = null;

    HTTP_AGENT = null;

}

// ============================================================
// INITIALIZE CONNECTION AGENTS
// ============================================================

function initializeHttpClient() {

    cleanupAgents();

    if (WORKING_PROXY) {

        const proxyUrl =
            `http://${WORKING_PROXY}`;

        HTTPS_AGENT = new HttpsProxyAgent(
            proxyUrl,
            {
                keepAlive: true,
                maxSockets: BATCH_SIZE
            }
        );

        HTTP_AGENT = null;

    } else {

        HTTPS_AGENT = new HttpsAgent({

            keepAlive: true,

            maxSockets: BATCH_SIZE

        });

        HTTP_AGENT = new HttpAgent({

            keepAlive: true,

            maxSockets: BATCH_SIZE

        });

    }

}

// ============================================================
// CREATE REQUEST SESSION
// ============================================================

function createSession() {

    return axios.create({

        timeout: REQUEST_TIMEOUT,

        headers: HEADERS,

        httpAgent: HTTP_AGENT || undefined,

        httpsAgent: HTTPS_AGENT || undefined,

        proxy: false,

        validateStatus: () => true

    });

}

// ============================================================
// FETCH AND UPDATE CHANNELS.JSON
// RETRY AND ROTATE PROXY WHEN THE CHANNEL API FAILS
// ============================================================

async function updateChannels() {

    console.log();
    console.log("=".repeat(70));
    console.log("FETCHING LATEST JIOTV CHANNEL LIST");
    console.log("=".repeat(70));

    const excludedProxies = new Set();

    let lastError = null;

    for (
        let attempt = 1;
        attempt <= MAX_RETRIES;
        attempt++
    ) {

        const session = createSession();

        console.log();
        console.log(
            `Channel-list attempt ${attempt}/${MAX_RETRIES}`
        );

        console.log(
            `Connection: ${WORKING_PROXY || "Direct (No Proxy)"}`
        );

        try {

            const response = await session.get(
                CHANNELS_API_URL
            );

            if (response.status !== 200) {
                throw new Error(
                    `Channel API HTTP error: ${response.status}`
                );
            }

            const channelList = extractChannelList(
                response.data
            );

            if (!channelList.length) {
                throw new Error(
                    "Channel API returned an empty or invalid channel list."
                );
            }

            const channels = [];

            const seenIds = new Set();

            for (const channel of channelList) {

                if (!channel || typeof channel !== "object") {
                    continue;
                }

                const channelId =
                    channel.channel_id ??
                    channel.channelId ??
                    channel.id;

                const channelName =
                    channel.channel_name ??
                    channel.channelName ??
                    channel.name;

                if (
                    channelId === null ||
                    channelId === undefined ||
                    !channelName
                ) {
                    continue;
                }

                const normalizedId = normalizeId(
                    channelId
                );

                if (seenIds.has(normalizedId)) {
                    continue;
                }

                seenIds.add(normalizedId);

                channels.push({

                    channel_id: channelId,

                    channel_name: String(channelName),

                    category:
                        channel.category ??
                        channel.channelCategory ??
                        null,

                    logo_url:
                        channel.logoUrl ??
                        channel.logo_url ??
                        channel.logo ??
                        null

                });

            }

            if (!channels.length) {
                throw new Error(
                    "No valid channels found in API response."
                );
            }

            fs.mkdirSync(
                OUTPUT_DIRECTORY,
                { recursive: true }
            );

            const temporaryFile =
                `${CHANNELS_FILE}.tmp`;

            fs.writeFileSync(
                temporaryFile,
                JSON.stringify(channels, null, 2),
                "utf8"
            );

            fs.renameSync(
                temporaryFile,
                CHANNELS_FILE
            );

            console.log();
            console.log(
                `Total channels received: ${channelList.length}`
            );

            console.log(
                `Valid unique channels: ${channels.length}`
            );

            console.log(
                `Saved channel list: ${CHANNELS_FILE}`
            );

            console.log(
                `Connection: ${WORKING_PROXY || "Direct (No Proxy)"}`
            );

            console.log();

            return channels;

        } catch (error) {

            lastError = error;

            console.error(
                `Channel-list attempt ${attempt} failed: ${error.message}`
            );

            if (attempt >= MAX_RETRIES) {
                break;
            }

            // If the current proxy failed, never select it again
            // during this execution.
            if (WORKING_PROXY) {

                excludedProxies.add(WORKING_PROXY);

                console.log(
                    `Rejecting failed proxy: ${WORKING_PROXY}`
                );

            }

            cleanupAgents();

            console.log(
                "Searching for another proxy that passes BOTH API tests..."
            );

            const nextProxy = await findWorkingProxy(
                excludedProxies
            );

            if (!nextProxy) {

                lastError = new Error(
                    `No alternative proxy passed both JioTV API tests. Last error: ${error.message}`
                );

                break;

            }

            initializeHttpClient();

            const waitTime = 1000 * attempt;

            console.log(
                `Switching to ${nextProxy}; waiting ${formatSeconds(waitTime)}s before retry.`
            );

            await sleep(waitTime);

        }

    }

    throw new Error(
        `Failed to update channel list after ${MAX_RETRIES} attempts: ${lastError?.message || "Unknown error"}`
    );

}

// ============================================================
// THUMBNAIL URL
// ============================================================

function getThumbnailUrl(imagePath) {

    if (!imagePath) {
        return null;
    }

    const value = String(imagePath).trim();

    if (!value) {
        return null;
    }

    if (/^https?:\/\//i.test(value)) {
        return value;
    }

    return (

        EPG_IMAGE_URL +

        value.replace(/^\/+/, "")

    );

}

// ============================================================
// SERVER DATE
// ============================================================

function getServerDate(serverDate) {

    if (!serverDate) {
        return null;
    }

    const value = String(serverDate);

    const match = value.match(
        /^(\d{4}-\d{2}-\d{2})/
    );

    return match ? match[1] : null;

}

// ============================================================
// CREATE DATETIME
// ============================================================

function createDatetime(
    serverDate,
    timeString
) {

    if (!serverDate || !timeString) {
        return null;
    }

    const match = String(timeString).match(
        /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/
    );

    if (!match) {
        return null;
    }

    const hours = Number(match[1]);

    const minutes = Number(match[2]);

    const seconds = Number(match[3] || 0);

    if (
        hours > 23 ||
        minutes > 59 ||
        seconds > 59
    ) {
        return null;
    }

    return (

        `${serverDate}T` +

        `${String(hours).padStart(2, "0")}:` +

        `${String(minutes).padStart(2, "0")}:` +

        `${String(seconds).padStart(2, "0")}`

    );

}

// ============================================================
// ADD ONE DAY
// ============================================================

function addOneDay(dateString) {

    const match = dateString.match(
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/
    );

    if (!match) {
        return dateString;
    }

    const date = new Date(

        Date.UTC(

            Number(match[1]),

            Number(match[2]) - 1,

            Number(match[3]) + 1,

            Number(match[4]),

            Number(match[5]),

            Number(match[6])

        )

    );

    const pad = value =>
        String(value).padStart(2, "0");

    return (

        `${date.getUTCFullYear()}-` +

        `${pad(date.getUTCMonth() + 1)}-` +

        `${pad(date.getUTCDate())}T` +

        `${pad(date.getUTCHours())}:` +

        `${pad(date.getUTCMinutes())}:` +

        `${pad(date.getUTCSeconds())}`

    );

}

// ============================================================
// PROCESS PROGRAM
// ============================================================

function processProgram(
    program,
    serverDate
) {

    const showtime = program.showtime;

    const endtime = program.endtime;

    const startDate = createDatetime(
        serverDate,
        showtime
    );

    let endDate = createDatetime(
        serverDate,
        endtime
    );

    // Handle programmes crossing midnight.
    if (
        startDate &&
        endDate &&
        endDate < startDate
    ) {

        endDate = addOneDay(endDate);

    }

    const thumbnail =

        program.episodeThumbnail ||

        program.episodePoster ||

        program.thumbnail ||

        program.thumbnailUrl;

    const thumbnailUrl = getThumbnailUrl(
        thumbnail
    );

    return {

        serverDate,

        showName:
            program.showname ?? null,

        description:
            program.description ?? null,

        startDate,

        endDate,

        showTime:
            showtime ?? null,

        endTime:
            endtime ?? null,

        showCategory:
            program.showCategory ?? null,

        thumbnailUrl

    };

}

// ============================================================
// GET EPG WITH RETRIES
// ============================================================

async function getEpg(
    session,
    channelId,
    offset
) {

    const url = buildEpgUrl(
        channelId,
        offset
    );

    for (
        let attempt = 1;
        attempt <= MAX_RETRIES;
        attempt++
    ) {

        try {

            const response = await session.get(url);

            const status = response.status;

            // =================================================
            // HTTP 450
            // =================================================

            if (status === 450) {

                const waitTime =

                    3000 * Math.pow(
                        2,
                        attempt - 1
                    ) +

                    randomFloat(500, 2500);

                if (attempt < MAX_RETRIES) {

                    console.log(

                        `      Channel ${channelId} ` +

                        `Offset ${offset}: HTTP 450 - ` +

                        `retrying in ${formatSeconds(waitTime)}s`

                    );

                    await sleep(waitTime);

                    continue;

                }

                console.log(

                    `      Channel ${channelId} ` +

                    `Offset ${offset}: HTTP 450 after ` +

                    `${MAX_RETRIES} attempts`

                );

                return [];

            }

            // =================================================
            // HTTP 429
            // =================================================

            if (status === 429) {

                const retryAfter =
                    response.headers["retry-after"];

                let waitTime;

                if (retryAfter) {

                    const seconds = Number(
                        retryAfter
                    );

                    if (Number.isFinite(seconds)) {

                        waitTime = seconds * 1000;

                    } else {

                        const retryDate = Date.parse(
                            retryAfter
                        );

                        waitTime = Number.isNaN(retryDate)

                            ? 10000

                            : Math.max(
                                0,
                                retryDate - Date.now()
                            );

                    }

                } else {

                    waitTime =

                        5000 * Math.pow(
                            2,
                            attempt - 1
                        ) +

                        randomFloat(1000, 3000);

                }

                if (attempt < MAX_RETRIES) {

                    console.log(

                        `      Channel ${channelId} ` +

                        `Offset ${offset}: HTTP 429 - ` +

                        `waiting ${formatSeconds(waitTime)}s`

                    );

                    await sleep(waitTime);

                    continue;

                }

                console.log(

                    `      Channel ${channelId} ` +

                    `Offset ${offset}: HTTP 429 after ` +

                    `${MAX_RETRIES} attempts`

                );

                return [];

            }

            // =================================================
            // OTHER HTTP ERRORS
            // =================================================

            if (status < 200 || status >= 300) {

                console.log(

                    `      Channel ${channelId} ` +

                    `Offset ${offset}: HTTP ${status}`

                );

                return [];

            }

            // =================================================
            // JSON RESPONSE
            // =================================================

            return extractEpg(
                response.data
            );

        } catch (error) {

            const connectionError = [

                "ECONNABORTED",

                "ETIMEDOUT",

                "ECONNRESET",

                "ECONNREFUSED",

                "EHOSTUNREACH",

                "ENETUNREACH",

                "EPIPE"

            ].includes(error.code);

            // =================================================
            // CONNECTION / TIMEOUT
            // =================================================

            if (connectionError) {

                if (attempt < MAX_RETRIES) {

                    const waitTime =

                        Math.pow(
                            2,
                            attempt
                        ) * 1000 +

                        randomFloat(500, 2000);

                    console.log(

                        `      Channel ${channelId} ` +

                        `Offset ${offset}: connection error - ` +

                        `retrying in ${formatSeconds(waitTime)}s`

                    );

                    await sleep(waitTime);

                    continue;

                }

                console.log(

                    `      Channel ${channelId} ` +

                    `Offset ${offset} ERROR: ${error.message}`

                );

                return [];

            }

            // =================================================
            // INVALID JSON
            // =================================================

            if (
                error instanceof SyntaxError ||
                error.code === "ERR_BAD_RESPONSE"
            ) {

                console.log(

                    `      Channel ${channelId} ` +

                    `Offset ${offset}: Invalid JSON`

                );

                return [];

            }

            // =================================================
            // OTHER ERRORS
            // =================================================

            console.log(

                `      Channel ${channelId} ` +

                `Offset ${offset} ERROR: ${error.message}`

            );

            return [];

        }

    }

    return [];

}

// ============================================================
// PROCESS ONE CHANNEL
// ============================================================

async function processChannel(channel) {

    const channelId = channel.channel_id;

    const channelName =
        channel.channel_name || "Unknown";

    const category =
        channel.category ?? null;

    const logoUrl =

        channel.logo_url ||

        channel.logoUrl ||

        null;

    if (
        channelId === null ||
        channelId === undefined
    ) {

        return {

            success: false,

            channelId: null,

            result: "Missing channel_id",

            channelData: null

        };

    }

    const session = createSession();

    const allPrograms = [];

    // ========================================================
    // PROCESS ONLY TODAY AND TOMORROW (IST)
    // ========================================================

    for (const offset of OFFSETS) {

        const expectedISTDate =
            RUN_IST_DATES[offset];

        const epgData = await getEpg(
            session,
            channelId,
            offset
        );

        if (!epgData.length) {

            console.log(

                `Channel ${channelId} | ` +

                `Offset ${offset} | ` +

                `Date ${expectedISTDate} | ` +

                "No EPG data"

            );

            continue;

        }

        let acceptedPrograms = 0;

        // Process only programmes matching the expected IST date.
        for (const program of epgData) {

            const programServerDate = getServerDate(
                program.serverDate
            );

            // Exclude records outside the expected IST date.
            if (programServerDate !== expectedISTDate) {
                continue;
            }

            const programChannelId =
                program.channel_id;

            // Ignore records belonging to another channel.
            if (

                programChannelId !== null &&

                programChannelId !== undefined &&

                normalizeId(programChannelId) !==
                normalizeId(channelId)

            ) {

                continue;

            }

            allPrograms.push(

                processProgram(
                    program,
                    expectedISTDate
                )

            );

            acceptedPrograms++;

        }

        console.log(

            `Channel ${channelId} | ` +

            `Offset ${offset} | ` +

            `IST Date ${expectedISTDate} | ` +

            `Received ${epgData.length} | ` +

            `Accepted ${acceptedPrograms}`

        );

    }

    // ========================================================
    // REMOVE DUPLICATES
    // ========================================================

    const uniquePrograms = new Map();

    for (const program of allPrograms) {

        const key = JSON.stringify([

            program.serverDate,

            program.showTime,

            program.endTime,

            program.showName

        ]);

        uniquePrograms.set(
            key,
            program
        );

    }

    const finalPrograms = [
        ...uniquePrograms.values()
    ];

    // ========================================================
    // SORT PROGRAMMES
    // ========================================================

    finalPrograms.sort((a, b) => {

        return (

            (a.startDate || "").localeCompare(
                b.startDate || ""
            )

        );

    });

    // ========================================================
    // FINAL CHANNEL DATA
    // ========================================================

    const channelOutput = {

        channel_id: channelId,

        channel_name: channelName,

        category,

        logo_url: logoUrl,

        programs: finalPrograms

    };

    return {

        success: true,

        channelId,

        result: finalPrograms.length,

        channelData: channelOutput

    };

}

// ============================================================
// PROCESS CONCURRENT TASKS
// ============================================================

async function runConcurrent(
    items,
    concurrency,
    handler
) {

    let nextIndex = 0;

    const results = new Array(
        items.length
    );

    async function worker() {

        while (true) {

            const index = nextIndex++;

            if (index >= items.length) {
                return;
            }

            try {

                results[index] = await handler(
                    items[index],
                    index
                );

            } catch (error) {

                results[index] = {
                    error
                };

            }

        }

    }

    const workers = Array.from(

        {
            length: Math.min(
                concurrency,
                items.length
            )
        },

        () => worker()

    );

    await Promise.all(workers);

    return results;

}

// ============================================================
// PROCESS BATCH
// ============================================================

async function processBatch(
    batch,
    batchNumber,
    totalBatches
) {

    console.log();

    console.log("=".repeat(70));

    console.log(
        `BATCH ${batchNumber}/${totalBatches}`
    );

    console.log(
        `Channels: ${batch.length}`
    );

    console.log(
        `Proxy: ${WORKING_PROXY || "Direct (No Proxy)"}`
    );

    console.log("=".repeat(70));

    let completed = 0;

    let failed = 0;

    const batchChannels = [];

    await runConcurrent(

        batch,

        BATCH_SIZE,

        async channel => {

            const channelId = channel.channel_id;

            const channelName =
                channel.channel_name || "Unknown";

            try {

                const result = await processChannel(
                    channel
                );

                if (result.success) {

                    completed++;

                    if (result.channelData) {

                        batchChannels.push(
                            result.channelData
                        );

                    }

                    console.log(

                        `[OK] ${result.channelId} - ` +

                        `${channelName} - ` +

                        `${result.result} programs`

                    );

                } else {

                    failed++;

                    console.log(

                        `[FAILED] ${channelId} - ` +

                        `${channelName} - ` +

                        `${result.result}`

                    );

                }

            } catch (error) {

                failed++;

                console.log(

                    `[FAILED] ${channelId} - ` +

                    `${channelName} - ` +

                    `${error.message}`

                );

            }

        }

    );

    console.log();

    console.log(
        `Batch ${batchNumber} completed`
    );

    console.log(
        `Successful: ${completed}`
    );

    console.log(
        `Failed: ${failed}`
    );

    return batchChannels;

}

// ============================================================
// CONSOLIDATE CHANNEL DATA
// ============================================================

function loadAllChannelData(
    channelsMeta,
    inMemoryChannels = []
) {

    const channelsMap = new Map();

    for (const channel of inMemoryChannels) {

        const id = normalizeId(
            channel.channel_id
        );

        channelsMap.set(
            id,
            channel
        );

    }

    const finalChannels = [];

    for (const channel of channelsMeta) {

        const id = normalizeId(
            channel.channel_id
        );

        if (channelsMap.has(id)) {

            finalChannels.push(
                channelsMap.get(id)
            );

        } else {

            finalChannels.push({

                channel_id: channel.channel_id,

                channel_name: channel.channel_name,

                category: channel.category ?? null,

                logo_url:

                    channel.logo_url ||

                    channel.logoUrl ||

                    null,

                programs: []

            });

        }

    }

    return finalChannels;

}

// ============================================================
// GENERATE XMLTV IN MEMORY
// ============================================================

function generateXmltv(channelsData) {

    console.log();

    console.log("=".repeat(70));

    console.log(
        "GENERATING XMLTV EPG"
    );

    console.log("=".repeat(70));

    let totalPrograms = 0;

    const chunks = [];

    chunks.push(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
    );

    chunks.push(

        '<tv generator-info-name="jiotv-epg" ' +

        'source-info-name="JioTV">\n'

    );

    // ========================================================
    // 1. CHANNEL ENTRIES
    // ========================================================

    for (const channel of channelsData) {

        const channelId = safeXml(
            channel.channel_id
        );

        const channelName = safeXml(
            channel.channel_name
        );

        const logo = safeXml(
            channel.logo_url ||
            channel.logoUrl
        );

        chunks.push(
            `  <channel id="${channelId}">\n`
        );

        chunks.push(

            `    <display-name lang="en">${channelName}</display-name>\n`

        );

        if (logo) {

            chunks.push(
                `    <icon src="${logo}" />\n`
            );

        }

        chunks.push(
            "  </channel>\n"
        );

    }

    // ========================================================
    // 2. PROGRAMME ENTRIES
    // ========================================================

    for (const channel of channelsData) {

        const channelId = safeXml(
            channel.channel_id
        );

        const programs = channel.programs || [];

        for (const program of programs) {

            const start = formatXmltvDatetime(
                program.startDate
            );

            const stop = formatXmltvDatetime(
                program.endDate
            );

            if (!start || !stop) {
                continue;
            }

            const title = safeXml(

                program.showName ||

                channel.channel_name ||

                "No Information"

            );

            const description = safeXml(
                program.description
            );

            const category = safeXml(

                program.showCategory ||

                channel.category

            );

            const thumbnail = safeXml(
                program.thumbnailUrl
            );

            chunks.push(

                `  <programme start="${start}" ` +

                `stop="${stop}" ` +

                `channel="${channelId}">\n`

            );

            chunks.push(
                `    <title lang="en">${title}</title>\n`
            );

            if (description) {

                chunks.push(

                    `    <desc lang="en">${description}</desc>\n`

                );

            }

            if (category) {

                chunks.push(

                    `    <category lang="en">${category}</category>\n`

                );

            }

            if (thumbnail) {

                chunks.push(
                    `    <icon src="${thumbnail}" />\n`
                );

            }

            chunks.push(
                "  </programme>\n"
            );

            totalPrograms++;

        }

    }

    chunks.push(
        "</tv>\n"
    );

    return {

        xmlContent: chunks.join(""),

        totalPrograms

    };

}

// ============================================================
// GENERATE GZIP OUTPUT
// ============================================================

function generateGzipOutput(channelsData) {

    console.log();

    console.log("=".repeat(70));

    console.log(
        "GENERATING COMPRESSED XMLTV OUTPUT"
    );

    console.log("=".repeat(70));

    const {
        xmlContent,
        totalPrograms
    } = generateXmltv(channelsData);

    const gzBuffer = gzipSync(

        Buffer.from(
            xmlContent,
            "utf8"
        ),

        {
            level: zlibConstants.Z_BEST_COMPRESSION
        }

    );

    fs.mkdirSync(
        OUTPUT_DIRECTORY,
        {
            recursive: true
        }
    );

    fs.writeFileSync(
        OUTPUT_GZ_FILE,
        gzBuffer
    );

    const gzSizeMB =
        fs.statSync(OUTPUT_GZ_FILE).size /
        (1024 * 1024);

    console.log();

    console.log(
        `Channels written: ${channelsData.length}`
    );

    console.log(
        `Programmes written: ${totalPrograms}`
    );

    console.log(
        `Compressed output: ${OUTPUT_GZ_FILE}`
    );

    console.log(
        `GZIP size: ${gzSizeMB.toFixed(2)} MB`
    );

    console.log();

    console.log(
        "XML is generated in memory and compressed directly."
    );

    console.log(
        "No standalone XML output is created."
    );

}

// ============================================================
// MAIN
// ============================================================

async function main() {

    const startTime = Date.now();

    console.log();

    console.log("=".repeat(70));

    console.log(
        "JIO TV EPG CHANNEL GENERATOR"
    );

    console.log("=".repeat(70));

    try {

        // ====================================================
        // STEP 1
        // FIX IST DATE RANGE FOR THIS RUN
        // ====================================================

        RUN_IST_DATES = OFFSETS.map(
            offset => getISTDate(offset)
        );

        displayISTDateRange();

        // ====================================================
        // STEP 2
        // CHECK DIRECT CONNECTION
        // ====================================================

        console.log();

        console.log(
            "Checking direct connection to JioTV API..."
        );

        if (await checkDirectConnection()) {

            console.log(
                "Direct connection successful. No proxy needed."
            );

            WORKING_PROXY = null;

        } else {

            console.log(
                "Direct connection unavailable."
            );

            console.log(
                "Searching for working India proxy..."
            );

            const workingProxy =
                await findWorkingProxy();

            if (!workingProxy) {

                throw new Error(
                    "No proxy passed both JioTV EPG and channel-list API tests."
                );

            }

        }

        // ====================================================
        // STEP 3
        // DISPLAY CONFIGURATION
        // ====================================================

        console.log();

        console.log(
            `Channels per batch: ${BATCH_SIZE}`
        );

        console.log(
            `Offsets: ${OFFSETS.join(", ")}`
        );

        console.log(
            "EPG dates: Today and Tomorrow (IST)"
        );

        console.log(
            `Working proxy: ${WORKING_PROXY || "Direct (No Proxy)"}`
        );

        console.log(
            `Output: ${OUTPUT_GZ_FILE}`
        );

        console.log(
            `Channel list: ${CHANNELS_FILE}`
        );

        // ====================================================
        // STEP 4
        // INITIALIZE CONNECTION AGENTS
        // ====================================================

        initializeHttpClient();

        // ====================================================
        // STEP 5
        // FETCH AND UPDATE CHANNEL LIST
        // ====================================================

        const channels = await updateChannels();

        console.log();

        console.log(
            `Total channels loaded: ${channels.length}`
        );

        // ====================================================
        // STEP 6
        // SPLIT CHANNELS INTO BATCHES
        // ====================================================

        const batches = [];

        for (
            let i = 0;
            i < channels.length;
            i += BATCH_SIZE
        ) {

            batches.push(

                channels.slice(
                    i,
                    i + BATCH_SIZE
                )

            );

        }

        const totalBatches = batches.length;

        console.log();

        console.log(
            `Total batches: ${totalBatches}`
        );

        // ====================================================
        // STEP 7
        // PROCESS BATCHES
        // ====================================================

        const allCollectedChannels = [];

        for (
            let index = 0;
            index < batches.length;
            index++
        ) {

            const batchChannels = await processBatch(

                batches[index],

                index + 1,

                totalBatches

            );

            allCollectedChannels.push(
                ...batchChannels
            );

        }

        // ====================================================
        // STEP 8
        // CONSOLIDATE CHANNEL DATA
        // ====================================================

        const allChannelsData = loadAllChannelData(

            channels,

            allCollectedChannels

        );

        // ====================================================
        // STEP 9
        // GENERATE GZIP OUTPUT
        // ====================================================

        generateGzipOutput(
            allChannelsData
        );

        // ====================================================
        // DONE
        // ====================================================

        const elapsedSeconds = (

            (Date.now() - startTime) / 1000

        ).toFixed(2);

        console.log();

        console.log("=".repeat(70));

        console.log(
            "ALL CHANNELS COMPLETED"
        );

        console.log(
            `Proxy used: ${WORKING_PROXY || "Direct (No Proxy)"}`
        );

        console.log(
            `Channel list: ${CHANNELS_FILE}`
        );

        console.log(
            `Output file: ${OUTPUT_GZ_FILE}`
        );

        console.log(
            `Total execution time: ${elapsedSeconds}s`
        );

        console.log("=".repeat(70));

    } finally {

        cleanupAgents();

    }

}

// ============================================================
// START
// ============================================================

main().catch(error => {

    console.error();

    console.error(
        "FATAL ERROR:",
        error.message
    );

    process.exitCode = 1;

});