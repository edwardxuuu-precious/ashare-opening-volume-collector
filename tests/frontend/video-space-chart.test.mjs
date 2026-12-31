import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { observeVideoDay } from '../../src/lib/video-space.ts';

const modules = new Map();
function component(path) {
  const url = new URL(`../../src/${path}.tsx`, import.meta.url);
  if (modules.has(url.href)) return modules.get(url.href);
  const code = ts.transpileModule(readFileSync(url, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const nativeRequire = createRequire(url);
  const mod = { exports: {} };
  compileFunction(code, ['require', 'module', 'exports'])(
    (specifier) => {
      if (specifier.endsWith('.css')) return {};
      if (specifier.startsWith('@/components/'))
        return component(specifier.slice(2));
      if (specifier.startsWith('@/lib/'))
        return nativeRequire(
          fileURLToPath(new URL(`../../src/${specifier.slice(2)}.ts`, import.meta.url)),
        );
      return nativeRequire(specifier);
    },
    mod,
    mod.exports,
  );
  modules.set(url.href, mod.exports);
  return mod.exports;
}

const { VideoSpaceChart } = component('components/video-space-chart');

const bar = (date, open, high, low, close, volume = '2000000') => ({
  date,
  open: String(open),
  high: String(high),
  low: String(low),
  close: String(close),
  volume_shares: volume,
  amount_cny: '100000000',
  turnover_percent: '3.2',
});

const history = [
  bar('2026-07-30', 102, 108, 100, 106, '1800000'),
  bar('2026-07-31', 106, 112, 105, 110, '2100000'),
  bar('2026-08-03', 110, 116, 108, 114, '2200000'),
  bar('2026-08-06', 114, 121, 113, 119, '2400000'),
  bar('2026-08-10', 119, 126, 117, 124, '2600000'),
  bar('2026-08-14', 124, 131, 122, 129, '2500000'),
  bar('2026-08-17', 129, 136, 127, 134, '2900000'),
  bar('2026-08-18', 134, 140, 132, 138, '3200000'),
  bar('2026-08-19', 138, 139, 126, 128, '2800000'),
  bar('2026-08-20', 127, 130, 116, 118, '2400000'),
  bar('2026-08-21', 118, 122, 114, 119, '6500000'),
];

const stock = {
  code: '300502',
  asOf: '2026-08-21',
  dataset: 'test-dataset',
  sourceDataset: 'test-dataset',
  provider: 'EASTMONEY_UNADJUSTED',
  frozen: { code: '300502', history },
  history,
};

const obs = observeVideoDay(stock, 'XY_SUPP_PRIMARY', '2026-08-21', {
  kind: 'AUTO_PREVIOUS_CLOSE',
});
assert.equal(obs.kind, 'ready');

const altObs = observeVideoDay(stock, 'XY_SUPP_H0817', '2026-08-21', {
  kind: 'AUTO_PREVIOUS_CLOSE',
});
assert.equal(altObs.kind, 'ready');

test('VideoSpaceChart defaults to pure K-line view with 6 bold orange 50% dots and strictly 3 cell boundaries', () => {
  const html = renderToStaticMarkup(
    createElement(VideoSpaceChart, {
      stock,
      observation: obs,
      expanded: false,
      overlays: [],
    }),
  );

  // Compact mode always renders strictly 3 cell boundaries: 2 integer solid lines + 1 half 6-dot midline
  assert.equal((html.match(/data-boundary-kind="integer"/g) ?? []).length, 2);
  assert.equal((html.match(/data-boundary-kind="half"/g) ?? []).length, 1);
  assert.match(html, /data-half-dots="6"/);
  assert.match(html, /fill="#ea580c" stroke="#ffffff"/);
  assert.match(html, /50% /);

  // Pure defaults hide volume subchart, effective-K dots, and comparison overlays
  assert.equal((html.match(/data-volume-date=/g) ?? []).length, 0);
  assert.equal((html.match(/data-effective-k=/g) ?? []).length, 0);
  assert.equal((html.match(/data-comparison-k=/g) ?? []).length, 0);
  assert.doesNotMatch(html, /vs-overlay-legend/);
  assert.doesNotMatch(html, /成交量（股/);
});

test('VideoSpaceChart keeps strictly 3 boundaries in compact mode even when reference.k is outside the active cell', () => {
  const fixedRefOutside = observeVideoDay(stock, 'XY_SUPP_PRIMARY', '2026-08-21', {
    kind: 'FIXED',
    k: 3,
  });
  assert.equal(fixedRefOutside.kind, 'ready');
  const compactHtml = renderToStaticMarkup(
    createElement(VideoSpaceChart, {
      stock,
      observation: fixedRefOutside,
      expanded: false,
      overlays: [],
    }),
  );
  assert.equal((compactHtml.match(/data-boundary-k=/g) ?? []).length, 3);
  assert.equal((compactHtml.match(/data-boundary-kind="integer"/g) ?? []).length, 2);
  assert.equal((compactHtml.match(/data-boundary-kind="half"/g) ?? []).length, 1);
  assert.doesNotMatch(compactHtml, /data-boundary-k="3"/);

  const expandedHtml = renderToStaticMarkup(
    createElement(VideoSpaceChart, {
      stock,
      observation: fixedRefOutside,
      expanded: true,
      overlays: [],
    }),
  );
  assert.match(expandedHtml, /data-boundary-k="3"/);
});

test('VideoSpaceChart restores volume bars, effective-K dots, and comparison overlays when explicitly enabled', () => {
  const html = renderToStaticMarkup(
    createElement(VideoSpaceChart, {
      stock,
      observation: obs,
      expanded: false,
      overlays: [
        {
          id: 'fixed',
          label: '固定基线对照尺',
          style: 'fixed',
          observation: altObs,
        },
      ],
      showVolume: true,
      showEffectiveDots: true,
    }),
  );

  assert.equal((html.match(/data-volume-date=/g) ?? []).length, history.length);
  assert.ok((html.match(/data-effective-k=/g) ?? []).length > 0);
  assert.ok((html.match(/data-comparison-k=/g) ?? []).length > 0);
  assert.match(html, /vs-overlay-legend/);
  assert.match(html, /成交量（股/);
});
