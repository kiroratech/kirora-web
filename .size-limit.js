/**
 * Bundle sizes against their budgets: `pnpm size`. A budget is fixed; raising one is a
 * decision, not a fix (CONTRIBUTING.md).
 */

/** Leaves the npm build's in-app chunk out: it loads only with the inApp option. */
const withoutInApp = (config) => {
  const external = config.external;
  config.external = (id, ...rest) =>
    /\/chunks\/in-app-[^/]*\.js$/.test(id) ||
    (typeof external === 'function'
      ? external(id, ...rest)
      : external instanceof RegExp
        ? external.test(id)
        : false);
  return config;
};

export default [
  {
    name: 'npm: import { Kirora }',
    path: 'dist/index.js',
    import: '{ Kirora }',
    limit: '20 kB',
    modifyRolldownConfig: withoutInApp,
  },
  {
    name: 'npm: in-app code, loaded with inApp (chunks/in-app-*.js)',
    path: 'dist/chunks/in-app-*.js',
    limit: '45 kB',
  },
  {
    name: 'Script tag (kirora.min.js)',
    path: 'dist/kirora.min.js',
    limit: '20 kB',
  },
  {
    name: 'Script tag: in-app code, loaded with inApp (kirora-in-app.min.js)',
    path: 'dist/kirora-in-app.min.js',
    limit: '45 kB',
  },
  {
    name: 'Service worker (kirora-sw.js)',
    path: 'dist/kirora-sw.js',
    limit: '1.7 kB',
  },
];
