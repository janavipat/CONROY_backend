import { applyTestEnv } from "./env.js";

/**
 * TEMPORARY TEST CONFIGURATION — the sample packaging supplied for local
 * Shiprocket testing (also in the gitignored local-data/shipping-packages.json
 * the sandbox reads). Not CONROY's real packaging.
 */
export const TEMP_TEST_PACKAGES = [
  { code: "TEMP-TEST-2", maxUnits: 2, lengthCm: 35, breadthCm: 25, heightCm: 8, boxWeightG: 100 },
];

applyTestEnv({ SHIPPING_PACKAGES: JSON.stringify(TEMP_TEST_PACKAGES) });
