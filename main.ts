// Sandbox entrypoint for the predicted-crypto-week-02 desk (program/v1).
//
// Constraints honoured here: Node 22 standard library only, no network calls,
// no secret reads. Grading happens inside this sandbox; live trading runs
// outside it via starter/node/bot.mjs (or starter/python/main.py) on your own
// infrastructure.
//
// Job description, in one line: stage the published strategy file forward.
//   in  -> $MAKEFUN_BOT_DIR/PREDICTED.json     (default: /bot/PREDICTED.json)
//   out -> $MAKEFUN_OUTPUT_DIR/PREDICTED.json  (default: /output/PREDICTED.json)

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const STRATEGY_FILE = 'PREDICTED.json';
const DEFAULT_INBOUND_ROOT = '/bot';
const DEFAULT_OUTBOUND_ROOT = '/output';

function inboundRoot(): string {
  return process.env.MAKEFUN_BOT_DIR ?? DEFAULT_INBOUND_ROOT;
}

function outboundRoot(): string {
  return process.env.MAKEFUN_OUTPUT_DIR ?? DEFAULT_OUTBOUND_ROOT;
}

const sourcePath = join(inboundRoot(), STRATEGY_FILE);
const targetPath = join(outboundRoot(), STRATEGY_FILE);

// Make sure the output directory exists before the copy is attempted.
mkdirSync(outboundRoot(), { recursive: true });

try {
  copyFileSync(sourcePath, targetPath);
} catch (err) {
  console.error(
    `sandbox: unable to publish ${STRATEGY_FILE} (${sourcePath} -> ${targetPath}): ${(err as Error).message}`,
  );
  process.exit(1);
}
