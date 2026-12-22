import { ensurePinnedBun } from "../../scripts/pinned-bun.mjs";

/**
 * The Bun that `.bun-version` pins, never whatever `bun` happens to be on PATH. A test that needs it
 * fails when it cannot be had, unless downloading was turned off on purpose.
 */
export async function pinnedBun(skip: (note?: string) => never): Promise<string> {
  try {
    return await ensurePinnedBun();
  } catch (error) {
    if (process.env.WILDBOTS_BUN_DOWNLOAD === "0") skip(String(error));
    throw error;
  }
}
