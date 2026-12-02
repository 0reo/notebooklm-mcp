import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";
import { AuthManager } from "../dist/auth/auth-manager.js";
import { CONFIG } from "../dist/config.js";
import { SessionManager } from "../dist/session/session-manager.js";
import { SharedContextManager } from "../dist/session/shared-context-manager.js";
import { ToolHandlers } from "../dist/tools/handlers.js";
import { log } from "../dist/utils/logger.js";

async function check(name, { channel, preferred, executable, fileChannel }, run) {
  const root = mkdtempSync(join(tmpdir(), "nlm-browser-channel-"));
  const originalConfig = { ...CONFIG };
  const env = {
    BROWSER_CHANNEL: channel,
    NOTEBOOKLM_BROWSER_CHANNEL: preferred,
    NOTEBOOKLM_BRAVE_EXECUTABLE_PATH: executable,
  };
  const originalEnv = Object.keys(env).map((key) => [key, process.env[key]]);
  const restoreMethods = [];
  function stub(target, name, implementation) {
    const original = target[name];
    const calls = [];
    target[name] = (...args) => {
      calls.push(args);
      return implementation(...args);
    };
    restoreMethods.push(() => {
      target[name] = original;
    });
    return calls;
  }
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    Object.assign(CONFIG, {
      browserChannel: fileChannel,
      headless: true,
      chromeProfileDir: join(root, "chrome_profile"),
      browserStateDir: join(root, "browser_state"),
      profileStrategy: "single",
      cleanupInstancesOnStartup: false,
      cleanupInstancesOnShutdown: false,
    });
    mkdirSync(CONFIG.browserStateDir);
    await run({
      root,
      auth: new AuthManager(),
      statePath: join(CONFIG.browserStateDir, "state.json"),
      stub,
    });
    console.log(`✓ ${name}`);
  } finally {
    for (const restore of restoreMethods.reverse()) restore();
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    Object.assign(CONFIG, originalConfig);
    rmSync(root, { recursive: true, force: true });
  }
}

await check(
  "Brave selection reaches both interactive setup and runtime",
  {
    // The Node executable stands in for an installed Brave binary. Patchright's
    // launch boundary is mocked so the test needs no browser or Google account.
    channel: "chromium",
    preferred: " BrAvE ",
    executable: process.execPath,
  },
  async ({ auth, statePath, stub }) => {
    const page = {};
    const context = { pages: () => [page], on() {}, async close() {} };
    const launch = stub(chromium, "launchPersistentContext", async () => context);
    stub(auth, "performLogin", async (actualPage) => {
      assert.equal(actualPage, page);
      return true;
    });
    stub(auth, "saveBrowserState", async () => writeFileSync(statePath, "{}"));
    stub(auth, "validateCookiesExpiry", async () => true);

    assert.equal(await auth.performSetup(), true);
    const manager = new SharedContextManager(auth);
    assert.equal(await manager.getOrCreateContext(), context);
    await manager.closeContext();

    const launches = launch.map(([profile, options]) => [
      profile,
      options.channel,
      options.executablePath,
      options.headless,
      options.storageState,
    ]);
    assert.deepEqual(launches, [
      [CONFIG.chromeProfileDir, undefined, process.execPath, false, undefined],
      [CONFIG.chromeProfileDir, undefined, process.execPath, true, statePath],
    ]);
  }
);

await check(
  "a missing Brave override is reported before saved auth is cleared",
  { channel: "brave" },
  async ({ root, auth, statePath, stub }) => {
    const executable = join(root, "missing Brave");
    process.env.NOTEBOOKLM_BRAVE_EXECUTABLE_PATH = executable;
    writeFileSync(statePath, "saved state");
    const launch = stub(chromium, "launchPersistentContext", async () => {
      assert.fail("A missing Brave executable must stop before launch");
    });
    const errors = stub(log, "error", () => {});
    const sessionManager = { async closeAllSessions() {} };
    const closes = stub(sessionManager, "closeAllSessions", async () => {});
    const handlers = new ToolHandlers(sessionManager, auth, {});
    const error = `NOTEBOOKLM_BRAVE_EXECUTABLE_PATH is not an executable file: ${executable}`;

    for (const tool of ["handleSetupAuth", "handleReAuth"]) {
      assert.deepEqual(await handlers[tool]({}), { success: false, error });
      assert.equal(readFileSync(statePath, "utf8"), "saved state");
    }
    assert.equal(launch.length, 0);
    assert.equal(closes.length, 0);
    assert.equal(errors.length, 2);
    assert.match(errors[0][0], /\[TOOL\] setup_auth failed: /);
    assert.match(errors[1][0], /\[TOOL\] re_auth failed: /);
    assert.ok(errors.every(([message]) => message.includes(error)));
  }
);

await check(
  "a Brave launch failure restores the previous profile and keeps saved auth",
  { channel: "brave", executable: process.execPath },
  async ({ auth, statePath, stub }) => {
    const profile = CONFIG.chromeProfileDir;
    const oldProfileFile = join(profile, "old-profile");
    const partialProfileFile = join(profile, "partial-profile");
    mkdirSync(profile);
    writeFileSync(oldProfileFile, "saved profile");
    writeFileSync(statePath, "saved state");

    const error = "Brave failed to launch because its executable doesn't exist";
    const launches = stub(chromium, "launchPersistentContext", async (userDataDir) => {
      assert.equal(userDataDir, profile);
      mkdirSync(profile);
      writeFileSync(partialProfileFile, "partial profile");
      throw new Error(error);
    });
    const errors = stub(log, "error", () => {});
    const handlers = new ToolHandlers({ async closeAllSessions() {} }, auth, {});
    for (const tool of ["handleSetupAuth", "handleReAuth"]) {
      assert.deepEqual(await handlers[tool]({}), { success: false, error });
      assert.equal(readFileSync(oldProfileFile, "utf8"), "saved profile");
      assert.equal(readFileSync(statePath, "utf8"), "saved state");
      assert.throws(() => readFileSync(partialProfileFile), { code: "ENOENT" });
    }
    assert.equal(launches.length, 2);
    assert.equal(errors.length, 2);
    assert.ok(errors.every(([message]) => message.includes(error)));
  }
);

await check(
  "a close error does not hide the original setup error",
  { channel: "brave", executable: process.execPath },
  async ({ auth, stub }) => {
    const error = "Cannot open setup page";
    const closeError = "Cannot close setup context";
    const context = {
      pages: () => [],
      async newPage() {
        throw new Error(error);
      },
      async close() {
        throw new Error(closeError);
      },
    };
    stub(chromium, "launchPersistentContext", async () => context);
    const warnings = stub(log, "warning", () => {});
    const handlers = new ToolHandlers({ async closeAllSessions() {} }, auth, {});
    assert.deepEqual(await handlers.handleSetupAuth({}), { success: false, error });
    assert.ok(
      warnings.some(
        ([message]) => message === `Could not close setup browser: Error: ${closeError}`
      )
    );
  }
);

await check(
  "runtime waits for a failed setup to restore its profile",
  { channel: "brave", executable: process.execPath },
  async ({ auth, stub }) => {
    const profile = CONFIG.chromeProfileDir;
    const marker = join(profile, "old-profile");
    mkdirSync(profile);
    writeFileSync(marker, "saved profile");

    let setupStarted;
    const started = new Promise((resolve) => {
      setupStarted = resolve;
    });
    let finishSetup;
    const blocked = new Promise((resolve) => {
      finishSetup = resolve;
    });
    const error = "Cannot launch setup browser";
    const context = { on() {}, async close() {} };
    const launches = stub(chromium, "launchPersistentContext", async (_profile, options) => {
      if (!options.headless) {
        setupStarted();
        await blocked;
        throw new Error(error);
      }
      assert.equal(readFileSync(marker, "utf8"), "saved profile");
      return context;
    });
    const manager = new SharedContextManager(auth);
    const handlers = new ToolHandlers({ closeAllSessions: () => manager.closeContext() }, auth, {});
    const setup = handlers.handleSetupAuth({});
    await started;
    const runtime = Promise.allSettled([manager.getOrCreateContext()]);
    await new Promise(setImmediate);
    const issuedWhileSetupWasRunning = launches.length;
    finishSetup();
    assert.deepEqual(await setup, { success: false, error });
    assert.equal(issuedWhileSetupWasRunning, 1);
    assert.deepEqual(await runtime, [{ status: "fulfilled", value: context }]);
    await manager.closeContext();
  }
);

await check(
  "setup preserves the profile if the running browser cannot close",
  { channel: "brave", executable: process.execPath },
  async ({ auth, statePath, stub }) => {
    const marker = join(CONFIG.chromeProfileDir, "live-profile");
    mkdirSync(CONFIG.chromeProfileDir);
    writeFileSync(marker, "live profile");
    const sessions = new SessionManager(auth);
    const error = "Cannot close runtime browser";
    const context = {
      on() {},
      async close() {
        throw new Error(error);
      },
    };
    const launches = stub(chromium, "launchPersistentContext", async () => context);
    await sessions.sharedContextManager.getOrCreateContext();
    writeFileSync(statePath, "saved state");
    const errors = stub(log, "error", () => {});
    const handlers = new ToolHandlers(sessions, auth, {});
    try {
      assert.deepEqual(await handlers.handleSetupAuth({}), { success: false, error });
      assert.equal(readFileSync(marker, "utf8"), "live profile");
      assert.equal(readFileSync(statePath, "utf8"), "saved state");
      assert.equal(launches.length, 1);
      assert.ok(errors.some(([message]) => message.includes(`[TOOL] setup_auth failed: ${error}`)));
    } finally {
      await sessions.closeAllSessions({ shutdown: true });
    }
  }
);

await check(
  "an invalid JSON browser channel reports an error before launch",
  { fileChannel: "brave-browser" },
  async ({ auth, statePath, stub }) => {
    const launches = stub(chromium, "launchPersistentContext", async () =>
      assert.fail("Unexpected browser launch")
    );
    const errors = stub(log, "error", () => {});
    const sessions = { async closeAllSessions() {} };
    const closes = stub(sessions, "closeAllSessions", async () => {});
    const handlers = new ToolHandlers(sessions, auth, {});
    const error = 'Invalid BROWSER_CHANNEL in settings.json. Use "chrome", "chromium", or "brave".';
    writeFileSync(statePath, "saved state");
    assert.deepEqual(await handlers.handleSetupAuth({}), { success: false, error });
    assert.deepEqual(await handlers.handleReAuth({}), { success: false, error });
    assert.equal(readFileSync(statePath, "utf8"), "saved state");
    assert.equal(closes.length, 0);
    assert.equal(launches.length, 0);
    assert.equal(errors.length, 2);
    assert.ok(errors[0][0].includes(`[TOOL] setup_auth failed: ${error}`));
    assert.ok(errors[1][0].includes(`[TOOL] re_auth failed: ${error}`));
  }
);

for (const channel of [undefined, "chromium"]) {
  await check(
    `${channel ?? "default Chrome"} keeps its existing launch behavior`,
    { channel, executable: "ignored outside Brave", fileChannel: channel ? "brave" : undefined },
    async ({ auth, stub }) => {
      const context = { on() {}, async close() {} };
      const launch = stub(chromium, "launchPersistentContext", async (_dir, options) => {
        if (options.channel === "chrome") throw new Error("executable doesn't exist");
        return context;
      });
      const warning = stub(log, "warning", () => {});
      const manager = new SharedContextManager(auth);
      assert.equal(await manager.getOrCreateContext(), context);
      await manager.closeContext();

      const options = launch.map(([, options]) => options);
      assert.deepEqual(
        options.map((option) => option.channel),
        channel ? [undefined] : ["chrome", undefined]
      );
      assert.ok(options.every((option) => option.executablePath === undefined));
      assert.equal(
        warning.some(([message]) => message.includes("falling back to bundled Chromium")),
        channel === undefined
      );
    }
  );
}
