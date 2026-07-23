import { spawn } from "node:child_process";
import fs from "node:fs";

export function spawnDetachedProcess(command, args, options) {
  const logFd = fs.openSync(options.logFile, "a");
  let child;
  try {
    child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true
    });
  } finally {
    fs.closeSync(logFd);
  }

  if (options.onError) {
    child.once("error", options.onError);
  }
  child.unref();
  return child;
}
