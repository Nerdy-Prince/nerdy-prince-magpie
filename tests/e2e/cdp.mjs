// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client.
//
// Node 22 ships a global WebSocket, so the whole thing is a few dozen lines:
// connect to the browser's devtools endpoint, create a page target, and send
// flat-session commands over it. Used to load the real unpacked extension in a
// real browser and drive it.
// ---------------------------------------------------------------------------

import fs from "node:fs";

export async function fetchJson(url, tries = 60, delayMs = 250) {
  for (let i = 0; i < tries; i++) {
    try {
      // Every attempt needs its own deadline. Without one, a request to a port
      // the browser has stopped listening on can hang instead of failing, which
      // turns "the target is gone" into "the test suite never returns".
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return await res.json();
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`devtools endpoint never came up: ${url}`);
}

/**
 * Is something already answering the devtools endpoint on `port`?
 *
 * A browser left over from an earlier run keeps answering here, and the fetch in
 * `launchWithExtension` cannot tell it apart from the instance it is about to
 * start: the run would silently drive the *old* browser — an old build of the
 * extension, old tabs, old jobs — and report the result as this run's.
 */
export async function debugPortAnswers(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Wait (bounded) for a spawned browser to really leave, so its profile can be
 * deleted. Resolves true when the process exited in time, false on timeout —
 * a slow exit is a cleanup detail, never a test failure.
 */
export async function waitForExit(proc, timeoutMs = 4000) {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer);
      proc.off("exit", onExit);
      resolve(value);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    proc.once("exit", onExit);
  });
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.sessionId = null;

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data ?? "")})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
        for (const fn of this.listeners.get("*") || []) fn(msg);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`could not open ${wsUrl}`)), { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}, sessionId = this.sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 120000);
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  waitFor(method, predicate = () => true, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), timeoutMs);
      const handler = (params, sessionId) => {
        if (!predicate(params)) return;
        clearTimeout(timer);
        const arr = this.listeners.get(method);
        arr.splice(arr.indexOf(handler), 1);
        resolve({ params, sessionId });
      };
      this.on(method, handler);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Pick a browser that actually honours `--load-extension`.
 *
 * Branded Google Chrome 135+ ignores `--load-extension` and
 * `--disable-extensions-except` from the command line
 * (extension_service.cc: "--disable-extensions-except is not allowed in
 * Google Chrome, ignoring"), so an unpacked extension silently never loads and
 * every browser test fails for a reason that has nothing to do with the code
 * under test. Chrome for Testing and Chromium still allow it, so branded Chrome
 * is deliberately absent from this list: a run against it would report
 * "extension not detected" for reasons that have nothing to do with the code.
 *
 * Order: $E2E_BROWSER, $CHROME_PATH, the pinned Chrome for Testing build, Edge.
 */
export function resolveBrowser() {
  const candidates = [
    process.env.E2E_BROWSER,
    process.env.CHROME_PATH,
    "D:/Mahdi/chrome-for-testing/chrome-win64/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    `${process.env.HOME || ""}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
    // Branded Google Chrome 135+ ignores --load-extension/--disable-extensions-except
    // (Chrome for Testing and Chromium still allow it), so it is the last resort
    // only when no compatible build is available.
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) {
    throw new Error(
      "no browser found; set E2E_BROWSER to a Chrome for Testing / Chromium binary"
    );
  }
  return found;
}

/**
 * Launch a browser with the unpacked extension loaded and return a client
 * bound to a page target.
 *
 * An isolated `--user-data-dir` plus `--no-first-run` is what makes the run
 * reproducible (and keeps the user's own browser profile out of it).
 */
export async function launchWithExtension({
  browserPath,
  extensionDir,
  port,
  extraArgs = [],
  headless = false,
  userDataDir = null,
  allowProfileReuse = false,
}) {
  const { spawn } = await import("node:child_process");
  const os = await import("node:os");
  const path = await import("node:path");

  if (await debugPortAnswers(port)) {
    // An instance that is on its way out releases the port within a second or
    // two; give it that, then refuse rather than attach to the wrong browser.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await debugPortAnswers(port))) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (await debugPortAnswers(port)) {
      throw new Error(
        allowProfileReuse
          ? `the devtools port ${port} is still held by the instance this one is replacing`
          : `the devtools port ${port} is already answering: a browser from an earlier run is ` +
            `still alive, and driving it would test that browser instead of this one. ` +
            `Wait for it to exit (or close it) and run again.`
      );
    }
  }

  const exe = browserPath || resolveBrowser();
  const profile = userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), "np-vg-e2e-"));
  const downloads = fs.mkdtempSync(path.join(os.tmpdir(), "np-vg-downloads-"));
  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Ubuntu 23.10+ disables unprivileged user namespaces via AppArmor, so the
    // Chromium sandbox refuses to start ("No usable sandbox!") and the browser
    // dies before serving the devtools port. This is a throwaway test profile on
    // an isolated data dir, never the user's browser, so the sandbox is dropped.
    "--no-sandbox",
    "--disable-search-engine-choice-screen",
    "--disable-background-networking",
    "--disable-features=DisableLoadExtensionCommandLineSwitch,MediaRouter,CalculateNativeWinOcclusion",
    // The panel is judged by geometry that transitions land on, and a Chrome
    // window that ends up behind another one is treated as hidden: its frames
    // stop, its transitions freeze half-way, and a measurement taken there is
    // nonsense. Occlusion detection off keeps the run independent of whatever
    // else is on the desktop.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--autoplay-policy=no-user-gesture-required",
    "about:blank",
  ];
  if (headless) args.unshift("--headless=new");
  args.push(...extraArgs);

  const proc = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += String(d);
  });

  const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
  if (proc.exitCode !== null) {
    // Our own browser died before it served the endpoint, so whatever just
    // answered on the port belongs to somebody else.
    throw new Error(
      `the browser exited (code ${proc.exitCode}) before serving the devtools port: ` +
        stderr.trim().split("\n").slice(-3).join(" | ")
    );
  }
  const cdp = await CDP.connect(version.webSocketDebuggerUrl);

  // Point downloads at a real directory. Without this a fresh profile has no
  // download location, and chrome.downloads.download() sits in `in_progress`
  // with an empty filename forever — for a data: URL as much as for a 700 KB
  // fixture. That failure looks exactly like a bug in the extension.
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });

  return {
    proc,
    profile,
    // A relaunched instance must not delete a profile it did not create — the
    // caller that owns it cleans it up when the run ends.
    ownsProfile: !allowProfileReuse,
    downloads,
    cdp,
    browser: version.Browser,
    exe,
    stderr: () => stderr,
    async newPage(url = "about:blank") {
      const { targetId } = await cdp.send("Target.createTarget", { url });
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const page = new Page(cdp, sessionId);
      await page.enable();
      page.targetId = targetId;
      return page;
    },
    /**
     * Stop the browser. `keepProfile` leaves the profile directory on disk so a
     * caller can relaunch on it (a restart test) and carry storage across.
     */
    async close({ keepProfile = false } = {}) {
      try {
        await cdp.send("Browser.close");
      } catch {
        /* ignore */
      }
      cdp.close();
      proc.kill();
      // A killed Chrome keeps its profile files open for a moment on Windows,
      // and deleting through that window leaves a full profile behind in temp.
      // Waiting for the process (bounded) makes the delete work, and EBUSY
      // retries cover the rest; cleanup still can never fail the run.
      const gone = await waitForExit(proc, 4000);
      try {
        if (this.ownsProfile && !keepProfile) {
          fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
        }
        fs.rmSync(downloads, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      } catch {
        /* profile may be locked on Windows; leaving it is harmless */
      }
      return gone;
    },
  };
}

export class Page {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.consoleErrors = [];
    this.failedRequests = [];
  }

  send(method, params = {}) {
    return this.cdp.send(method, params, this.sessionId);
  }

  async enable() {
    await this.send("Runtime.enable");
    await this.send("Page.enable");
    await this.send("Log.enable").catch(() => {});
    this.cdp.on("Runtime.consoleAPICalled", (params, sid) => {
      if (sid !== this.sessionId) return;
      if (params.type !== "error" && params.type !== "warning") return;
      const text = (params.args || [])
        .map((a) => a.value ?? a.description ?? a.unserializableValue ?? "")
        .join(" ");
      this.consoleErrors.push({ type: params.type, text });
    });
    this.cdp.on("Runtime.exceptionThrown", (params, sid) => {
      if (sid !== this.sessionId) return;
      const d = params.exceptionDetails || {};
      this.consoleErrors.push({ type: "exception", text: d.text + " " + (d.exception?.description || "") });
    });
  }

  async goto(url, { waitUntil = "load", timeoutMs = 30000 } = {}) {
    const loaded = waitUntil === "none" ? Promise.resolve() : this.cdp.waitFor("Page.loadEventFired", (_p, sid) => sid === this.sessionId, timeoutMs);
    await this.send("Page.navigate", { url });
    await loaded.catch(() => {});
    return this;
  }

  /** Evaluate an expression in the page and return its JSON value. */
  async evaluate(expression, { awaitPromise = true, timeoutMs = 30000 } = {}) {
    const res = await this.send("Runtime.evaluate", {
      expression: `(async () => { ${expression} })()`,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`page error: ${d.text} ${d.exception?.description || ""}`.trim());
    }
    return res.result ? res.result.value : undefined;
  }

  /** Evaluate a plain expression (no async wrapper) synchronously. */
  async evalSync(expression) {
    const res = await this.send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`page error: ${d.text} ${d.exception?.description || ""}`.trim());
    }
    return res.result ? res.result.value : undefined;
  }

  async waitFor(expression, { timeoutMs = 30000, intervalMs = 150, label = expression } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.evalSync(expression);
        if (last) return last;
      } catch (e) {
        last = String(e);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`timed out waiting for: ${label}\nlast value: ${JSON.stringify(last)}`);
  }
}
