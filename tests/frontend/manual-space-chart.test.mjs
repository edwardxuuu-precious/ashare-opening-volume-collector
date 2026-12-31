import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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
          fileURLToPath(
            new URL(`../../src/${specifier.slice(2)}.ts`, import.meta.url),
          ),
        );
      return nativeRequire(specifier);
    },
    mod,
    mod.exports,
  );
  modules.set(url.href, mod.exports);
  return mod.exports;
}

const { ManualSpaceChart } = component('components/manual-space-chart');
const { ManualOnboardingModal } = component('components/manual-onboarding');

const history = [
  {
    date: '2026-12-29',
    open: '9.80',
    high: '10.40',
    low: '9.60',
    close: '10.20',
    volume_shares: '1800000',
    turnover_percent: '1.5',
  },
  {
    date: '2026-12-30',
    open: '10.20',
    high: '11.10',
    low: '10.05',
    close: '10.80',
    volume_shares: '2200000',
    turnover_percent: '1.9',
  },
  {
    date: '2026-12-31',
    open: '10.75',
    high: '11.20',
    low: '10.45',
    close: '10.95',
    volume_shares: '1500000',
    turnover_percent: '1.3',
  },
];

const lines = [
  { id: 'l1', price: 11.01, style: 'major', label: '上沿' },
  { id: 'l2', price: 9.7883, style: 'mid', label: '50%' },
  { id: 'l3', price: 8.7021, style: 'accent', label: '下沿' },
];

test('ManualSpaceChart renders explicit manual solid lines, 6 orange dots on 50% midlines, and pure 0-volume default', () => {
  const html = renderToStaticMarkup(
    createElement(ManualSpaceChart, {
      code: '002199',
      name: '东晶电子',
      history,
      asOfDate: '2026-12-31',
      lines,
      expanded: false,
      showVolume: false,
      readOnly: false,
    }),
  );

  assert.equal((html.match(/data-candle-date=/g) ?? []).length, 3);
  assert.equal((html.match(/data-manual-line=/g) ?? []).length, 3);
  assert.match(html, /data-line-style="major"/);
  assert.match(html, /data-line-style="accent"/);
  assert.match(html, /data-line-style="mid"/);
  assert.match(html, /data-half-dots="6"/);
  assert.equal((html.match(/data-volume-date=/g) ?? []).length, 0);
  // Editable mode includes drag hit strips
  assert.match(html, /ns-resize/);
});

test('ManualSpaceChart readOnly presentation mode hides drag handles and shows volume when requested', () => {
  const html = renderToStaticMarkup(
    createElement(ManualSpaceChart, {
      code: '002199',
      name: '东晶电子',
      history,
      asOfDate: '2026-12-31',
      lines,
      expanded: false,
      showVolume: true,
      readOnly: true,
    }),
  );

  assert.doesNotMatch(html, /ns-resize/);
  assert.equal((html.match(/data-volume-date=/g) ?? []).length, 3);
});

test('ManualSpaceChart shows on-chart drag handle and inline action bar when a line is selected', () => {
  const html = renderToStaticMarkup(
    createElement(ManualSpaceChart, {
      code: '002199',
      name: '东晶电子',
      history,
      asOfDate: '2026-12-31',
      lines,
      expanded: false,
      showVolume: false,
      readOnly: false,
      selectedLineId: 'l1',
    }),
  );
  assert.match(html, /data-drag-handle="l1"/);
  assert.match(html, /切线型/);
  assert.match(html, /删除此线/);
});

test('ManualOnboardingModal renders illustrated 3-step guide when open and nothing when closed', () => {
  const closed = renderToStaticMarkup(
    createElement(ManualOnboardingModal, { open: false, onClose() {} }),
  );
  assert.equal(closed, '');

  const opened = renderToStaticMarkup(
    createElement(ManualOnboardingModal, { open: true, onClose() {} }),
  );
  assert.match(opened, /第 1 步 · 建池/);
  assert.match(opened, /第 2 步 · 画线/);
  assert.match(opened, /第 3 步 · 演示/);
  assert.match(opened, /ms-ob-svg/);
});
