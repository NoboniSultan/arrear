// Entry point: starts the HTTP server. The app itself is built in app.js so
// tests can import it without opening a port.
const app = require('./app');

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Arrear server listening on http://localhost:${PORT}`);
});
