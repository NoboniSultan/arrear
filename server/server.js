// Entry point: starts the HTTP server. The app itself is built in app.js so
// tests can import it without opening a port.
const app = require('./app');
const { sandboxStatus } = require('./services/sqlSandbox');

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Arrear server listening on http://localhost:${PORT}`);

  const sandbox = sandboxStatus();
  if (sandbox.configured) {
    console.log(`Rule preview sandbox: ${sandbox.description}`);
  } else {
    console.warn(`Rule preview sandbox NOT configured (${sandbox.reason}); previews will return 503.`);
  }
});
