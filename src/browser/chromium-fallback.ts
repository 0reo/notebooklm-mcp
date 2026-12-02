import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "patchright";
import { CONFIG } from "../config.js";
import { log } from "../utils/logger.js";

type BrowserChannel = "chrome" | "chromium" | "brave";
type PersistentLaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

/**
 * Errors from a failed `chromium.launchPersistentContext` that hint at a
 * channel/binary problem we can recover from by switching to bundled
 * Chromium.
 */
const CHANNEL_FAILURE_PATTERNS: readonly RegExp[] = [
  /Failed to launch.*chrome/i,
  /chrome.*not found/i,
  /chrome.*exited immediately/i,
  /executable doesn't exist/i,
  /executable.*missing/i,
  /code 21/i,
  /code -?6/i,
];

function getPreferredChannel(): BrowserChannel {
  const env = process.env.NOTEBOOKLM_BROWSER_CHANNEL || process.env.BROWSER_CHANNEL;
  const channel = env || CONFIG.browserChannel;
  const raw = typeof channel === "string" ? channel.trim().toLowerCase() : undefined;
  if (raw === "chrome" || raw === "chromium" || raw === "brave") return raw;
  if (!env && channel !== undefined) {
    throw new Error(
      'Invalid BROWSER_CHANNEL in settings.json. Use "chrome", "chromium", or "brave".'
    );
  }
  return "chrome";
}

function isChannelFailure(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return CHANNEL_FAILURE_PATTERNS.some((re) => re.test(msg));
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function braveCandidates(): string[] {
  switch (process.platform) {
    case "win32":
      return [
        process.env.ProgramW6432,
        process.env.ProgramFiles,
        process.env["ProgramFiles(x86)"],
        process.env.LOCALAPPDATA,
      ]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => path.join(dir, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
    case "darwin": {
      const app = "Brave Browser.app/Contents/MacOS/Brave Browser";
      return [path.join("/Applications", app), path.join(os.homedir(), "Applications", app)];
    }
    case "linux":
      return (process.env.PATH ?? "")
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((dir) =>
          ["brave-browser", "brave-browser-stable", "brave"].map((name) => path.resolve(dir, name))
        );
    default:
      return [];
  }
}

function findBraveExecutable(): string {
  const override = process.env.NOTEBOOKLM_BRAVE_EXECUTABLE_PATH?.trim();
  if (override) {
    const executable = path.resolve(override);
    if (isExecutableFile(executable)) return executable;
    throw new Error(`NOTEBOOKLM_BRAVE_EXECUTABLE_PATH is not an executable file: ${executable}`);
  }

  const executable = braveCandidates().find(isExecutableFile);
  if (executable) return executable;
  throw new Error(
    "Brave executable not found. Install Brave or set NOTEBOOKLM_BRAVE_EXECUTABLE_PATH to its executable."
  );
}

/** Resolve the executable before setup clears any saved authentication data. */
export function resolveBrowserLauncher() {
  const channel = getPreferredChannel();
  // Patchright supports Chrome as a named channel and Brave as a custom executable.
  const browserOptions =
    channel === "brave"
      ? { executablePath: findBraveExecutable() }
      : channel === "chrome"
        ? { channel }
        : {};

  return async (
    userDataDir: string,
    options: Omit<PersistentLaunchOptions, "channel" | "executablePath">
  ) => {
    try {
      return await chromium.launchPersistentContext(userDataDir, { ...options, ...browserOptions });
    } catch (error) {
      if (channel !== "chrome" || !isChannelFailure(error)) throw error;
      log.warning("⚠️  System Chrome failed to launch — falling back to bundled Chromium.");
      return chromium.launchPersistentContext(userDataDir, options);
    }
  };
}

/**
 * Extra Chrome flags for environments where its sandbox cannot start
 * (upstream issue #105: WSL2 + WSLg exits immediately; also Linux as root,
 * e.g. in containers). Elsewhere the sandbox stays on.
 * `NOTEBOOKLM_NO_SANDBOX=true|false` forces it either way.
 */
export function sandboxArgs(): string[] {
  const forced = process.env.NOTEBOOKLM_NO_SANDBOX?.trim().toLowerCase();
  if (forced === "true") return ["--no-sandbox"];
  if (forced === "false") return [];
  if (process.platform !== "linux") return [];
  const isWsl = /microsoft/i.test(os.release()) || Boolean(process.env.WSL_DISTRO_NAME);
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  return isWsl || isRoot ? ["--no-sandbox"] : [];
}
