import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Local sandbox configuration from the gitignored local-data/ folder and the
 * Shiprocket credentials file outside every repository:
 *
 *   local-data/shipping-packaging.json    → SHIPPING_PACKAGING (plastic bags, measured)
 *   local-data/shiprocket-pickup.json     → SHIPROCKET_PICKUP_LOCATION, SHIPROCKET_PICKUP_PINCODE
 *   ~/.conroy/shiprocket.local.env        → SHIPROCKET_API_EMAIL, SHIPROCKET_API_PASSWORD
 *
 * Returned as environment overrides for test/helpers/env.ts, so they apply
 * only to the process that asks for them (the sandbox, the auth check) —
 * never to the test suite, and never to production.
 *
 * Credential VALUES are never printed, logged or put in an error message:
 * every message names keys and line numbers only.
 */
export interface LocalConfig {
  overrides: Record<string, string>;
  sources: string[];
  /** "live-readonly" when real Shiprocket credentials are loaded. */
  shiprocket: "mock" | "live-readonly";
}

const file = (name: string) => new URL(`../local-data/${name}`, import.meta.url);

/** Default location of the local credentials file — outside every repository. */
export const CREDENTIALS_PATH = process.env.CONROY_SHIPROCKET_CREDENTIALS ?? path.join(os.homedir(), ".conroy", "shiprocket.local.env");

const ALLOWED_KEYS = ["SHIPROCKET_API_EMAIL", "SHIPROCKET_API_PASSWORD"] as const;

export type CredentialResult =
  | { status: "missing"; path: string }
  | { status: "invalid"; path: string; problems: string[] }
  | { status: "ok"; path: string; values: Record<(typeof ALLOWED_KEYS)[number], string> };

/**
 * Parses the credentials file. Accepts only the two allowed keys, each once,
 * as KEY=VALUE lines (blank lines and # comments ignored, optional quotes
 * around the value). Anything else makes the file invalid — so a stray
 * production secret pasted into it is refused rather than loaded.
 */
export function parseCredentials(text: string): { values: Partial<Record<string, string>>; problems: string[] } {
  const values: Record<string, string> = {};
  const problems: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/^﻿/, "").trim();
    if (!line || line.startsWith("#")) return;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) {
      problems.push(`line ${i + 1} is not KEY=VALUE`);
      return;
    }
    const key = m[1];
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      problems.push(`line ${i + 1}: key "${key}" is not allowed (only ${ALLOWED_KEYS.join(", ")})`);
      return;
    }
    if (key in values) {
      problems.push(`line ${i + 1}: ${key} appears more than once`);
      return;
    }
    let value = m[2].trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  });
  for (const key of ALLOWED_KEYS) {
    if (!values[key]) problems.push(`${key} is missing or empty`);
  }
  if (values.SHIPROCKET_API_EMAIL && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.SHIPROCKET_API_EMAIL)) {
    problems.push("SHIPROCKET_API_EMAIL does not look like an email address");
  }
  return { values, problems };
}

export function loadShiprocketCredentials(filePath = CREDENTIALS_PATH): CredentialResult {
  if (!existsSync(filePath)) return { status: "missing", path: filePath };
  const { values, problems } = parseCredentials(readFileSync(filePath, "utf8"));
  if (problems.length) return { status: "invalid", path: filePath, problems };
  return {
    status: "ok",
    path: filePath,
    values: { SHIPROCKET_API_EMAIL: values.SHIPROCKET_API_EMAIL!, SHIPROCKET_API_PASSWORD: values.SHIPROCKET_API_PASSWORD! },
  };
}

/**
 * The live, read-only Shiprocket settings for the local sandbox: real login
 * and read-only GETs, with every booking write disabled.
 */
export const LIVE_READONLY_SETTINGS = {
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
  SHIPROCKET_PICKUP_ENABLED: "false",
  SHIPROCKET_API_URL: "https://apiv2.shiprocket.in",
} as const;

export function loadLocalConfig(opts: { credentialsPath?: string } = {}): LocalConfig {
  const overrides: Record<string, string> = {};
  const sources: string[] = [];

  // Plastic-bag packaging (SHIPPING_PACKAGING). Only real measurements belong
  // here; without the file, Shiprocket creation stops with "not configured".
  if (existsSync(file("shipping-packaging.json"))) {
    const cfg = JSON.parse(readFileSync(file("shipping-packaging.json"), "utf8")) as { SHIPPING_PACKAGING: unknown };
    overrides.SHIPPING_PACKAGING = JSON.stringify(cfg.SHIPPING_PACKAGING);
    sources.push("local-data/shipping-packaging.json");
  }

  if (existsSync(file("shiprocket-pickup.json"))) {
    const cfg = JSON.parse(readFileSync(file("shiprocket-pickup.json"), "utf8")) as Record<string, unknown>;
    for (const key of ["SHIPROCKET_PICKUP_LOCATION", "SHIPROCKET_PICKUP_PINCODE"]) {
      if (typeof cfg[key] === "string") overrides[key] = (cfg[key] as string).trim();
    }
    sources.push("local-data/shiprocket-pickup.json");
  }

  const creds = loadShiprocketCredentials(opts.credentialsPath);
  if (creds.status === "invalid") {
    // Names keys and lines only — never a value.
    throw new Error(`Shiprocket credentials file ${creds.path} is invalid: ${creds.problems.join("; ")}.`);
  }
  if (creds.status === "ok") {
    Object.assign(overrides, LIVE_READONLY_SETTINGS, creds.values);
    sources.push(`${creds.path} (Shiprocket API user — values not shown)`);
  }

  return { overrides, sources, shiprocket: creds.status === "ok" ? "live-readonly" : "mock" };
}
