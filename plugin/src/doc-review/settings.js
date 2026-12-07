// Settings are kept on disk because the review window loads inline HTML,
// where browser storage is not a reliable way to persist across reviews.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const THEMES = ["system", "light", "dark"];

const settingsPath = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "doc-review", "settings.json");

export function readSettings() {
  try {
    const { theme } = JSON.parse(readFileSync(settingsPath, "utf8"));
    return { theme: THEMES.includes(theme) ? theme : "system" };
  } catch {
    return { theme: "system" };
  }
}

export function writeSettings({ theme }) {
  if (!THEMES.includes(theme)) return;
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ theme }, null, 2) + "\n", "utf8");
}
