"use strict";

const dgram = require("node:dgram");
const http = require("node:http");
const https = require("node:https");

const DIAL_ST = "urn:dial-multiscreen-org:service:dial:1";

function usage() {
    console.log(`Usage: node dialConformance.js [options]

Options:
    --friendly-name <name>      Select a device by advertised friendly name
  --app <name>                Application name (default: YouTube)
  --payload <text>            Launch payload, e.g. "v=<YouTube-video-id>"
  --run-lifecycle             Run launch, hide, and stop tests (mutates DUT state)
    --client-dial-ver <version> Client version in status query (default: 2.2)
    --expected-dial-ver <version> Expected server dialVer (default: 2.2)
  --discovery-ms <ms>         SSDP discovery window (default: 4000)
  --timeout-ms <ms>           HTTP and state-poll timeout (default: 8000)
  --interface <ipv4>          Local interface for SSDP multicast
  --help                      Show this help

Node.js 18 or newer is required. Lifecycle tests leave the app stopped.`);
}

function parseArgs(args) {
    const options = {
        app: "YouTube",
        payload: "",
        clientDialVer: "2.2",
        expectedDialVer: "2.2",
        discoveryMs: 4000,
        timeoutMs: 8000,
        runLifecycle: false
    };
    const valueOptions = {
        "--friendly-name": "friendlyName",
        "--app": "app",
        "--payload": "payload",
        "--client-dial-ver": "clientDialVer",
        "--expected-dial-ver": "expectedDialVer",
        "--discovery-ms": "discoveryMs",
        "--timeout-ms": "timeoutMs",
        "--interface": "interface"
    };

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === "--help" || argument === "-h") {
            options.help = true;
        } else if (argument === "--run-lifecycle") {
            options.runLifecycle = true;
        } else if (valueOptions[argument]) {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("--")) {
                throw new Error(`Missing value for ${argument}`);
            }
            const key = valueOptions[argument];
            options[key] = ["discoveryMs", "timeoutMs"].includes(key) ? Number(value) : value;
            index += 1;
        } else {
            throw new Error(`Unknown option: ${argument}`);
        }
    }

    if (!Number.isInteger(options.discoveryMs) || options.discoveryMs < 1 ||
        !Number.isInteger(options.timeoutMs) || options.timeoutMs < 1) {
        throw new Error("Timeout values must be positive integers");
    }
    return options;
}

function parseHeaders(message) {
    const headers = {};
    const lines = message.toString("utf8").split(/\r?\n/);
    for (const line of lines.slice(1)) {
        const separator = line.indexOf(":");
        if (separator > 0) {
            headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
        }
    }
    return headers;
}

function discover(options) {
    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
        const devices = new Map();
        let finished = false;
        const timer = setTimeout(() => finish(), options.discoveryMs);

        function finish(error) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            try {
                socket.close(() => {});
            } catch (_) {
                // The socket may fail before bind completes.
            }
            if (error) reject(error);
            else resolve(Array.from(devices.values()));
        }

        socket.on("error", finish);
        socket.on("message", (message) => {
            const headers = parseHeaders(message);
            if (!headers.location || !headers.usn || headers.st !== DIAL_ST) return;
            try {
                const location = new URL(headers.location);
                devices.set(headers.usn, {
                    host: location.hostname,
                    location: location.href,
                    usn: headers.usn
                });
            } catch (_) {
                // Ignore malformed SSDP responses from unrelated devices.
            }
        });

        socket.bind(0, () => {
            try {
                if (options.interface) socket.setMulticastInterface(options.interface);
                socket.setMulticastTTL(2);
                const search = Buffer.from(
                    "M-SEARCH * HTTP/1.1\r\n" +
                    "HOST: 239.255.255.250:1900\r\n" +
                    'MAN: "ssdp:discover"\r\n' +
                    "MX: 2\r\n" +
                    `ST: ${DIAL_ST}\r\n\r\n`
                );
                socket.send(search, 1900, "239.255.255.250", (error) => {
                    if (error) finish(error);
                });
            } catch (error) {
                finish(error);
            }
        });
    });
}

function request(url, method, headers, body, timeoutMs) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const transport = target.protocol === "https:" ? https : http;
        const requestOptions = {
            method,
            headers: headers || {},
            timeout: timeoutMs
        };
        const outgoing = transport.request(target, requestOptions, (incoming) => {
            const chunks = [];
            incoming.on("data", (chunk) => chunks.push(chunk));
            incoming.on("end", () => resolve({
                statusCode: incoming.statusCode,
                headers: incoming.headers,
                body: Buffer.concat(chunks).toString("utf8")
            }));
        });
        outgoing.on("timeout", () => outgoing.destroy(new Error(`Request timed out: ${method} ${target.href}`)));
        outgoing.on("error", reject);
        if (body !== undefined && body !== null) outgoing.write(body);
        outgoing.end();
    });
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function xmlText(xml, name) {
    const tag = new RegExp(`<(?:(?:[\\w.-]+):)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${name}\\s*>`, "i");
    const match = xml.match(tag);
    if (!match) return null;
    return match[1]
        .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&")
        .trim();
}

function xmlAttribute(attributes, name) {
    const attribute = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`, "i");
    const match = attributes.match(attribute);
    return match ? match[2] : null;
}

function parseStatus(xml, appName, expectedDialVer) {
    const service = xml.match(/<(?:[\w.-]+:)?service\b([^>]*)>/i);
    const options = xml.match(/<(?:[\w.-]+:)?options\b([^>]*)\/?\s*>/i);
    const link = xml.match(/<(?:[\w.-]+:)?link\b([^>]*)\/?\s*>/i);
    assert(service, "Status XML has no service element");
    assert(xmlAttribute(service[1], "xmlns") === "urn:dial-multiscreen-org:schemas:dial",
        "Status XML has an unexpected DIAL namespace");
    const dialVer = xmlAttribute(service[1], "dialVer");
    assert(dialVer === expectedDialVer,
        `Server dialVer mismatch: expected ${expectedDialVer}, received ${dialVer || "missing"}`);

    const name = xmlText(xml, "name");
    const state = xmlText(xml, "state");
    assert(name === appName, `Status app name mismatch: expected ${appName}, received ${name}`);
    assert(["stopped", "running", "hidden"].includes(state), `Unexpected app state: ${state}`);
    assert(options, "Status XML has no options element");
    const allowStop = xmlAttribute(options[1], "allowStop");
    assert(allowStop === "true" || allowStop === "false", "Status XML has no valid allowStop option");

    const result = { name, state, allowStop, dialVer };
    if (link && xmlAttribute(link[1], "rel") === "run") {
        result.runHref = xmlAttribute(link[1], "href");
        assert(result.runHref, "Status run link has no href");
    }
    return result;
}

function reportPass(message) {
    console.log(`PASS  ${message}`);
}

function runUrlFromStatus(status, appUrl) {
    return status.runHref ? new URL(status.runHref, appUrl).href : null;
}

async function getStatus(appUrl, appName, clientDialVer, expectedDialVer, timeoutMs) {
    const statusUrl = new URL(appUrl);
    statusUrl.searchParams.set("clientDialVer", clientDialVer);
    const response = await request(statusUrl, "GET", { Accept: "text/xml" }, null, timeoutMs);
    assert(response.statusCode === 200, `Status GET returned HTTP ${response.statusCode}`);
    const contentType = String(response.headers["content-type"] || "").toLowerCase();
    assert(contentType.includes("xml"), `Status GET returned non-XML Content-Type: ${contentType || "missing"}`);
    return parseStatus(response.body, appName, expectedDialVer);
}

async function waitForState(appUrl, appName, clientDialVer, expectedDialVer, expected, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastState = "unknown";
    while (Date.now() < deadline) {
        const status = await getStatus(appUrl, appName, clientDialVer, expectedDialVer, timeoutMs);
        lastState = status.state;
        if (lastState === expected) return status;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Timed out waiting for ${expected}; last state was ${lastState}`);
}

async function launch(appUrl, payload, timeoutMs) {
    const body = Buffer.from(payload, "utf8");
    const response = await request(appUrl, "POST", {
        "Content-Type": 'text/plain;charset="utf-8"',
        "Content-Length": body.length
    }, body, timeoutMs);
    assert(response.statusCode === 201, `Launch POST returned HTTP ${response.statusCode}, expected 201`);
    assert(response.headers.location, "Launch response has no Location header");
    return new URL(response.headers.location, appUrl).href;
}

function hideUrl(instanceUrl) {
    const target = new URL(instanceUrl);
    target.pathname = `${target.pathname.replace(/\/+$/, "")}/hide`;
    return target.href;
}

async function stop(instanceUrl, timeoutMs) {
    return request(instanceUrl, "DELETE", {}, null, timeoutMs);
}

async function runLifecycle(options, appUrl, initialStatus) {
    assert(initialStatus.allowStop === "true", "Full lifecycle requires the app to report allowStop=true");
    let instanceUrl = runUrlFromStatus(initialStatus, appUrl);

    if (initialStatus.state !== "stopped") {
        assert(instanceUrl, "Cannot establish stopped baseline: status has no run link");
        const response = await stop(instanceUrl, options.timeoutMs);
        assert(response.statusCode === 200, `Baseline stop returned HTTP ${response.statusCode}, expected 200`);
        await waitForState(appUrl, options.app, options.clientDialVer, options.expectedDialVer, "stopped", options.timeoutMs);
        reportPass("stop existing app to establish a clean baseline");
    }

    try {
        instanceUrl = await launch(appUrl, options.payload, options.timeoutMs);
        reportPass(`launch ${options.app} (payload bytes: ${Buffer.byteLength(options.payload, "utf8")})`);
        await waitForState(appUrl, options.app, options.clientDialVer, options.expectedDialVer, "running", options.timeoutMs);
        reportPass("status transitions to running");

        const hideResponse = await request(hideUrl(instanceUrl), "POST", {}, null, options.timeoutMs);
        if (hideResponse.statusCode === 501) {
            console.log("SKIP  hide is not implemented by this app/server (HTTP 501)");
        } else {
            assert(hideResponse.statusCode === 200, `Hide POST returned HTTP ${hideResponse.statusCode}, expected 200 or 501`);
            await waitForState(appUrl, options.app, options.clientDialVer, options.expectedDialVer, "hidden", options.timeoutMs);
            reportPass("hide app and observe hidden status");

            instanceUrl = await launch(appUrl, options.payload, options.timeoutMs);
            await waitForState(appUrl, options.app, options.clientDialVer, options.expectedDialVer, "running", options.timeoutMs);
            reportPass("launch from hidden state and observe running status");
        }
    } finally {
        if (instanceUrl) {
            const response = await stop(instanceUrl, options.timeoutMs);
            assert(response.statusCode === 200 || response.statusCode === 404,
                `Final stop returned unexpected HTTP ${response.statusCode}`);
            await waitForState(appUrl, options.app, options.clientDialVer, options.expectedDialVer, "stopped", options.timeoutMs);
            reportPass("stop app and observe stopped status");
        }
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        usage();
        return;
    }

    console.log("Discovering DIAL devices over SSDP...");
    const devices = await discover(options);
    assert(devices.length > 0, "No DIAL devices found; check network, multicast, and firewall settings");

    const describedDevices = await Promise.all(devices.map(async (device) => {
        try {
            const description = await request(device.location, "GET", { Accept: "text/xml" }, null, options.timeoutMs);
            assert(description.statusCode === 200,
                `Device description GET returned HTTP ${description.statusCode}`);
            const friendlyName = xmlText(description.body, "friendlyName");
            assert(friendlyName, "Device description has no friendlyName");
            return { device, description, friendlyName };
        } catch (error) {
            return { device, error };
        }
    }));

    const namedDevices = describedDevices.filter((entry) => entry.friendlyName);
    const desiredName = options.friendlyName && options.friendlyName.trim().toLowerCase();
    const matches = desiredName
        ? namedDevices.filter((entry) => entry.friendlyName.trim().toLowerCase() === desiredName)
        : namedDevices;
    const availableNames = namedDevices.map((entry) => `${entry.friendlyName} (${entry.device.host})`);
    assert(matches.length > 0, desiredName
        ? `No DIAL device advertises friendly name "${options.friendlyName}". Found: ${availableNames.join(", ") || "no readable device names"}`
        : "No discovered DIAL device returned a readable friendlyName");
    assert(matches.length === 1, desiredName
        ? `Friendly name "${options.friendlyName}" matches multiple devices: ${matches.map((entry) => entry.device.host).join(", ")}`
        : `Found multiple DIAL devices; select one with --friendly-name (found: ${availableNames.join(", ")})`);

    const selected = matches[0];
    const device = selected.device;
    const description = selected.description;
    reportPass(`discovered ${selected.friendlyName} at ${device.host} (${device.usn})`);

    const applicationHeader = description.headers["application-url"];
    assert(applicationHeader, "Device description response has no Application-URL header");
    const appsUrl = new URL(applicationHeader, device.location);
    if (!appsUrl.pathname.endsWith("/")) appsUrl.pathname += "/";
    reportPass(`retrieved device description and Application-URL ${appsUrl.href}`);

    const appUrl = new URL(encodeURIComponent(options.app), appsUrl).href;
    const initialStatus = await getStatus(appUrl, options.app, options.clientDialVer,
        options.expectedDialVer, options.timeoutMs);
    reportPass(`GET ${options.app} status: ${initialStatus.state}, dialVer=${initialStatus.dialVer}, allowStop=${initialStatus.allowStop}`);

    if (options.runLifecycle) {
        await runLifecycle(options, appUrl, initialStatus);
    } else {
        console.log("SKIP  lifecycle mutations; pass --run-lifecycle to test launch, hide, and stop");
    }
}

main().catch((error) => {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
});
