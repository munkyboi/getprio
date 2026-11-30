require("tsx/cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const esbuild = require("esbuild");
const { ScrollArea } = require("../src/vendor/components/ui/scroll-area.tsx");

test("booking table viewport has Base UI content measurement and keyboard access", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      ScrollArea,
      { horizontal: true, viewportProps: { role: "region", "aria-label": "Booking requests table", tabIndex: 0 } },
      React.createElement("table", { "aria-label": "Booking requests" }),
    ),
  );
  assert.match(html, /data-slot="scroll-area-viewport"[^>]*role="region" aria-label="Booking requests table"/);
  assert.match(html, /tabindex="0"/);
  assert.match(html, /style="overflow:scroll" data-slot="scroll-area-viewport"/);
  assert.match(html, /data-slot="scroll-area-content"[^>]*><table aria-label="Booking requests"/);
  assert.match(html, /<table aria-label="Booking requests"/);
});

const chromePath = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function checkWithCleanup(check, cleanup) {
  let checkFailed = false;
  let checkError;
  try {
    await check();
  } catch (error) {
    checkFailed = true;
    checkError = error;
  }
  let cleanupFailed = false;
  let cleanupError;
  try {
    await cleanup();
  } catch (error) {
    cleanupFailed = true;
    cleanupError = error;
  }
  if (checkFailed) {
    if (cleanupFailed && checkError instanceof Error) {
      checkError.cause = checkError.cause === undefined
        ? cleanupError
        : new AggregateError([checkError.cause, cleanupError], "Additional cleanup errors");
    } else if (cleanupFailed) {
      throw new AggregateError([checkError, cleanupError], "Scroll check and cleanup both failed", { cause: checkError });
    }
    throw checkError;
  }
  if (cleanupFailed) throw cleanupError;
}

test("scroll assertion stays primary if Chrome cleanup also fails", async () => {
  const checkError = new assert.AssertionError({ message: "scroll did not move", actual: 0, expected: 1 });
  const cleanupError = new Error("Chrome profile could not be removed");
  await assert.rejects(
    checkWithCleanup(async () => { throw checkError; }, async () => { throw cleanupError; }),
    (error) => error === checkError && error.cause === cleanupError,
  );
  await assert.rejects(
    checkWithCleanup(async () => {}, async () => { throw cleanupError; }),
    (error) => error === cleanupError,
  );
});

async function removeChromeTestDirectory(directory) {
  const deadline = Date.now() + 15000;
  let attempts = 0;
  while (true) {
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
      return;
    } catch (error) {
      if (!["ENOTEMPTY", "EBUSY", "EPERM"].includes(error.code) || Date.now() >= deadline) throw error;
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100 * attempts, 500)));
    }
  }
}

async function stopChromeProcess(chrome, chromeClosed) {
  function signalChrome(signal) {
    if (process.platform !== "win32" && chrome.pid) {
      try {
        process.kill(-chrome.pid, signal);
        return;
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill(signal);
  }
  signalChrome("SIGTERM");
  let closeTimer;
  const closed = await Promise.race([
    chromeClosed.then(() => true),
    new Promise((resolve) => { closeTimer = setTimeout(() => resolve(false), 5000); }),
  ]);
  clearTimeout(closeTimer);
  if (!closed) {
    signalChrome("SIGKILL");
    await chromeClosed;
  }
}

async function startChromePage(directory) {
  const failures = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const profile = path.join(directory, `chrome-profile-${attempt}`);
    const chrome = spawn(chromePath, [
      "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-extensions", "--no-first-run",
      "--disable-dev-shm-usage", "--remote-debugging-port=0", "--remote-allow-origins=*",
      `--user-data-dir=${profile}`, `file://${path.join(directory, "index.html")}`,
    ], { stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
    const chromeClosed = new Promise((resolve) => chrome.once("close", resolve));
    let launchError = "";
    let stderr = "";
    chrome.on("error", (error) => { launchError = error.message; });
    chrome.stderr?.on("data", (data) => { stderr = `${stderr}${data}`.slice(-2000); });
    const deadline = Date.now() + 15000;
    let page;
    let lastProbeError = "";
    while (Date.now() < deadline && chrome.exitCode === null && chrome.signalCode === null && !launchError) {
      const portFile = path.join(profile, "DevToolsActivePort");
      if (fs.existsSync(portFile)) {
        const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
        if (port) {
          try {
            const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
            page = targets.find((target) => target.type === "page" && target.url?.endsWith("/index.html"));
          } catch (error) {
            lastProbeError = error.message;
          }
        }
      }
      if (page) return { chrome, chromeClosed, page };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const failure = `attempt ${attempt}: exit=${chrome.exitCode ?? "running"}, signal=${chrome.signalCode ?? "none"}, error=${launchError || lastProbeError || "CDP unavailable"}, stderr=${stderr.trim() || "none"}`;
    failures.push(failure);
    try {
      await stopChromeProcess(chrome, chromeClosed);
    } catch (cleanupError) {
      throw new AggregateError([new Error(failure), cleanupError], "Chrome launch and cleanup both failed");
    }
  }
  assert.fail(`headless Chrome started after two attempts: ${failures.join("; ")}`);
}

function createChromeDevToolsClient(socket) {
  let nextId = 0;
  const pending = new Map();

  const rejectPending = (error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };

  socket.addEventListener("message", (event) => {
    let response;
    try {
      response = JSON.parse(event.data);
    } catch (error) {
      rejectPending(new Error("Chrome DevTools returned an invalid JSON response", { cause: error }));
      return;
    }
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.error) {
      const error = new Error(response.error.message || "Chrome DevTools command failed");
      error.code = response.error.code;
      request.reject(error);
    } else {
      request.resolve(response.result || {});
    }
  });
  socket.addEventListener("close", () => rejectPending(new Error("Chrome DevTools socket closed before a command completed")));
  socket.addEventListener("error", () => rejectPending(new Error("Chrome DevTools socket failed before a command completed")));

  return {
    send(method, params = {}, timeoutMs = 5000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = globalThis.setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Chrome DevTools ${method} command timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (result) => { globalThis.clearTimeout(timer); resolve(result); },
          reject: (error) => { globalThis.clearTimeout(timer); reject(error); },
        });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          pending.delete(id);
          globalThis.clearTimeout(timer);
          reject(error);
        }
      });
    },
  };
}

function isInitialDocumentTransition(error) {
  return error.code === -32000 && [
    "Execution context was destroyed.",
    "Cannot find context with specified id",
  ].includes(error.message);
}

test("only initial navigation context transitions may be retried", () => {
  assert.equal(isInitialDocumentTransition({ code: -32000, message: "Execution context was destroyed." }), true);
  assert.equal(isInitialDocumentTransition({ code: -32000, message: "Cannot find context with specified id" }), true);
  assert.equal(isInitialDocumentTransition({ code: -32000, message: "Target closed" }), false);
  assert.equal(isInitialDocumentTransition({ code: -32001, message: "Execution context was destroyed." }), false);
});

async function waitForInitialDocument(cdp) {
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const deadline = Date.now() + 5000;
  let lastTransition;
  while (Date.now() < deadline) {
    try {
      const response = await cdp.send("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      }, 1000);
      if (response.result?.value === "complete") return;
    } catch (error) {
      if (!isInitialDocumentTransition(error)) throw error;
      lastTransition = error;
    }
    await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
  }
  throw new Error("Chrome page did not reach a stable, complete document before the scroll assertion", {
    cause: lastTransition,
  });
}

test("horizontal track and thumb appear when booking rows load later", { skip: !fs.existsSync(chromePath) }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "getprio-bookings-scroll-"));
  const entry = `
    import React, { useEffect, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { ScrollArea } from "./src/vendor/components/ui/scroll-area.tsx";
    function Bookings() {
      const [loaded, setLoaded] = useState(false);
      useEffect(() => { if (!loaded) window.__sawLoading = true; }, [loaded]);
      useEffect(() => { const timer = setTimeout(() => setLoaded(true), 200); return () => clearTimeout(timer); }, []);
      return React.createElement(ScrollArea, {
        horizontal: true,
        viewportProps: { role: "region", "aria-label": "Booking requests table", tabIndex: 0 },
      }, loaded ? React.createElement("table", null,
        React.createElement("tbody", null, ...Array.from({ length: 12 }, (_, index) =>
          React.createElement("tr", { key: index },
            React.createElement("td", null, "Booking " + index),
            React.createElement("td", null, "Actions"),
          ),
        ))) : React.createElement("p", null, "Loading bookings"));
    }
    createRoot(document.getElementById("app")).render(React.createElement(Bookings));
  `;
  esbuild.buildSync({
    stdin: { contents: entry, resolveDir: path.join(__dirname, ".."), loader: "tsx" },
    bundle: true, format: "iife", platform: "browser", outfile: path.join(directory, "app.js"),
  });
  fs.writeFileSync(path.join(directory, "index.html"), `
    <style>
      #app, [data-slot="scroll-area"] { width: 400px; }
      [data-slot="scroll-area-viewport"] { width: 400px; height: 160px; }
      table { min-width: 1000px; }
      [data-slot="scroll-area-scrollbar"] { height: 12px; }
    </style>
    <div id="app"></div><script src="app.js"></script>
  `);
  let browser;
  await checkWithCleanup(async () => {
    browser = await startChromePage(directory);
    const socket = new WebSocket(browser.page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    try {
      const cdp = createChromeDevToolsClient(socket);
      await waitForInitialDocument(cdp);
      const response = await cdp.send("Runtime.evaluate", {
        expression: `new Promise(resolve => {
            const deadline = Date.now() + 5000;
            const inspect = () => {
              const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
              const scrollbar = document.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]');
              if ((!viewport || document.querySelectorAll("tbody tr").length !== 12 || !scrollbar?.querySelector('[data-slot="scroll-area-thumb"]')) && Date.now() < deadline) {
                setTimeout(inspect, 50);
                return;
              }
              if (!viewport) { resolve({ sawLoading: window.__sawLoading === true, rows: 0 }); return; }
              viewport.scrollLeft = viewport.scrollWidth - viewport.clientWidth;
              resolve({ sawLoading: window.__sawLoading === true, rows: document.querySelectorAll("tbody tr").length,
                scrollWidth: viewport.scrollWidth, clientWidth: viewport.clientWidth,
                scrollbar: !!scrollbar, thumb: !!scrollbar?.querySelector('[data-slot="scroll-area-thumb"]'),
                scrollLeft: viewport.scrollLeft });
            };
            inspect();
          })`,
        awaitPromise: true,
        returnByValue: true,
      });
      const result = response.result?.value;
      assert.equal(result.sawLoading, true);
      assert.equal(result.rows, 12);
      assert.ok(result.scrollWidth > result.clientWidth);
      assert.equal(result.scrollbar, true);
      assert.equal(result.thumb, true);
      assert.ok(result.scrollLeft > 0);
    } finally {
      socket.close();
    }
  }, async () => {
    await checkWithCleanup(
      async () => { if (browser) await stopChromeProcess(browser.chrome, browser.chromeClosed); },
      async () => removeChromeTestDirectory(directory),
    );
  });
});
