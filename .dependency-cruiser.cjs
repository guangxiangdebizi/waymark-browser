const layers = [
  { name: 'core', path: '^src/(?:core/|(?:types|errors|config|i18n|profiles|platform)\\.ts$)' },
  { name: 'audit', path: '^src/audit/' },
  { name: 'capabilities', path: '^src/(?:capabilities|sync/storage)/' },
  { name: 'browser', path: '^src/browser/' },
  { name: 'desktop', path: '^src/desktop/' },
  { name: 'domain', path: '^src/(?:(?:tasks|schedules|challenge|insights|ecosystem|channels|assistant)/|sync/(?!storage/))' },
  { name: 'adapters', path: '^src/(?:(?:mcp|http|web)/|server\\.ts$)' },
  { name: 'entry', path: '^src/(?:app/|index\\.ts$)' },
];

const http = '^src/(?:http/|web/|server\\.ts$)';
const web = '^src/web/';
const src = '^src/';
const mapped = layers.map(layer => layer.path).join('|');

module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: { path: src }, to: { circular: true } },
    { name: 'mapped-source', severity: 'error', from: { path: src, pathNot: mapped }, to: {} },
    { name: 'mapped-target', severity: 'error', from: { path: src }, to: { path: src, pathNot: mapped } },
    ...layers.slice(0, -1).map(({ name, path }, i) => ({
      name: `no-upward-from-${name}`,
      severity: 'error',
      from: { path },
      to: { path: layers.slice(i + 1).map(layer => layer.path).join('|') },
    })),
    {
      name: 'web-only-from-http', severity: 'error',
      from: { path: src, pathNot: http }, to: { path: web },
    },
    {
      name: 'capabilities-no-browser', severity: 'error',
      from: { path: layers[2].path }, to: { path: layers[3].path },
    },
    // Two channels stand side by side (#201); no-upward-from-browser forbids the other direction.
    {
      name: 'desktop-no-browser', severity: 'error',
      from: { path: layers[4].path }, to: { path: layers[3].path },
    },
  ],
  options: {
    includeOnly: src,
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
  },
};

// The scanner uses the same layer mapping without adding keys to the cruiser schema.
Object.defineProperty(module.exports, 'layers', { value: layers });
