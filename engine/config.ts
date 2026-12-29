import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS, isLocalModelId, type AppSettings } from "../shared/types.js";

/** Takes only known keys with the right type. */
function merge(base: AppSettings, patch: unknown): AppSettings {
  const out = { ...base };
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof AppSettings>) {
    const value = (patch as Partial<Record<string, unknown>> | null | undefined)?.[key];
    if (typeof value === typeof DEFAULT_SETTINGS[key]) Object.assign(out, { [key]: value });
  }
  out.brainModel = out.brainModel === "auto" || isLocalModelId(out.brainModel) ? out.brainModel : "auto";
  out.quickModel = "";
  return out;
}

export class ConfigStore {
  private settings: AppSettings;

  constructor(private readonly filePath: string) {
    let saved: unknown;
    try {
      saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      // A missing or broken file means the defaults.
    }
    this.settings = merge(DEFAULT_SETTINGS, saved);
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  update(patch: unknown): AppSettings {
    this.settings = merge(this.settings, patch);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    // Write then rename, so a crash cannot leave half a file.
    const temp = `${this.filePath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.filePath);
    return this.getSettings();
  }
}
