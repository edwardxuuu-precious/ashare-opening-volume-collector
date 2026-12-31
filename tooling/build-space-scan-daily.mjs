import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  SPACE_SCAN_RULE_VERSION,
  SPACE_SCAN_SCHEMA,
  evaluateSpaceScanStock,
  parseSpaceScanDocument,
} from '../src/lib/space-scan.ts';
import { verifyExtendedStock } from '../src/lib/video-space.ts';

function readJsonFile(filePath) {
  return readFile(filePath).then((buf) => {
    const raw =
      buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
        ? gunzipSync(buf)
        : buf;
    return JSON.parse(raw.toString('utf8'));
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith('--')) {
      const name = key.slice(2);
      const val = argv[i + 1];
      if (!val || val.startsWith('--'))
        throw Error(`Missing value for --${name}`);
      out[name] = val;
      i++;
    }
  }
  return out;
}

export async function buildSpaceScan({
  framesDir,
  manifestPath,
  screeningPath,
  outPath,
  generatedAt = new Date().toISOString(),
}) {
  const started = Date.now();
  const manifestRaw = await readJsonFile(manifestPath);
  const screeningRaw = await readJsonFile(screeningPath);

  const datasetId = String(manifestRaw.dataset_id || '');
  const asOf = String(manifestRaw.as_of || '');
  if (!/^[a-f0-9]{16}$/.test(datasetId))
    throw Error(`Invalid dataset_id: ${datasetId}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw Error(`Invalid as_of: ${asOf}`);

  const screeningRows = Array.isArray(screeningRaw.rows)
    ? screeningRaw.rows
    : [];
  if (!screeningRows.length) throw Error('Screening rows empty.');

  const videoManifest = {
    dataset: datasetId,
    sourceDataset: String(manifestRaw.source_dataset_id || datasetId),
    asOf,
  };

  let evaluatedCount = 0;
  let activeRulerCount = 0;
  let noRulerCount = 0;
  let suspendedCount = 0;
  let limitDownExcludedCount = 0;
  const bucketCounts = {
    FLOOR_SHRINK: 0,
    LINE_SURGE: 0,
    FLOOR_NEAR: 0,
  };
  const rows = [];

  for (const item of screeningRows) {
    const code = String(item?.security_id || '');
    const name = String(item?.name || code);
    if (!/^\d{6}$/.test(code)) continue;
    evaluatedCount++;
    const frameFile = path.join(framesDir, `${code}.json`);
    let latestInput;
    try {
      latestInput = await readJsonFile(frameFile);
    } catch {
      suspendedCount++;
      continue;
    }
    let stock;
    try {
      stock = verifyExtendedStock({
        code,
        name,
        latestInput,
        manifest: videoManifest,
      });
    } catch {
      suspendedCount++;
      continue;
    }
    const result = evaluateSpaceScanStock(stock, asOf, name);
    if (result.status === 'SUSPENDED') {
      suspendedCount++;
      continue;
    }
    if (result.status === 'NO_RULER') {
      noRulerCount++;
      continue;
    }
    activeRulerCount++;
    if (result.limitDownSealed) {
      limitDownExcludedCount++;
      continue;
    }
    if (result.row) {
      rows.push(result.row);
      for (const b of result.row.buckets) bucketCounts[b]++;
    }
  }

  rows.sort((a, b) => a.code.localeCompare(b.code));

  const document = {
    schema: SPACE_SCAN_SCHEMA,
    rule_version: SPACE_SCAN_RULE_VERSION,
    dataset_id: datasetId,
    as_of: asOf,
    generated_at: generatedAt,
    counts: {
      universe_total: screeningRows.length,
      evaluated_count: evaluatedCount,
      active_ruler_count: activeRulerCount,
      no_ruler_count: noRulerCount,
      suspended_count: suspendedCount,
      limit_down_excluded_count: limitDownExcludedCount,
      matched_unique_count: rows.length,
      buckets: bucketCounts,
    },
    rows,
  };

  parseSpaceScanDocument(document);

  const payloadBytes = Buffer.from(JSON.stringify(document), 'utf8');
  const sha256 = createHash('sha256').update(payloadBytes).digest('hex');
  await writeFile(outPath, payloadBytes);

  return {
    dataset_id: datasetId,
    as_of: asOf,
    rule_version: SPACE_SCAN_RULE_VERSION,
    payload_sha256: sha256,
    bytes: payloadBytes.length,
    duration_ms: Date.now() - started,
    counts: document.counts,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (!args['frames-dir'] || !args.manifest || !args.screening || !args.out) {
    console.error(
      'Usage: node --experimental-strip-types tooling/build-space-scan-daily.mjs --frames-dir <dir> --manifest <manifest.json> --screening <screening.json> --out <out.json>',
    );
    process.exit(2);
  }
  const summary = await buildSpaceScan({
    framesDir: args['frames-dir'],
    manifestPath: args.manifest,
    screeningPath: args.screening,
    outPath: args.out,
  });
  console.log(JSON.stringify(summary));
}
