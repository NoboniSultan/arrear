// Lists every route the app registers, as 'METHOD /path' strings, so a
// meta-test can fail when a route is added without a test case.
//
// ROUTERS maps each mount path to its router module. A mounted router that
// isn't listed throws, so a new router can't slip past the meta-tests.

const app = require('../../server/app');

const ROUTERS = {
  '/api/auth': require('../../server/routes/auth.js'),
  '/api/flagged-items': require('../../server/routes/flaggedItems.js'),
  '/api/programs': require('../../server/routes/programs.js'),
  '/api/reports': require('../../server/routes/reports.js'),
  '/api/rules': require('../../server/routes/rules.js'),
};

function registeredRoutes() {
  const routes = [];
  const add = (prefix, route) => {
    for (const method of Object.keys(route.methods).filter((m) => m !== '_all')) {
      routes.push(`${method.toUpperCase()} ${prefix}${route.path === '/' && prefix ? '' : route.path}`);
    }
  };
  for (const layer of app._router.stack) {
    if (layer.route) {
      add('', layer.route);
    } else if (layer.name === 'router') {
      const entry = Object.entries(ROUTERS).find(([, router]) => router === layer.handle);
      if (!entry) throw new Error('A router is mounted that test/helpers/routes.cjs does not know: add it to ROUTERS');
      for (const sub of layer.handle.stack) {
        if (sub.route) add(entry[0], sub.route);
      }
    }
  }
  return routes;
}

module.exports = { registeredRoutes };
