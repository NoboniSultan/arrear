// Low-level helpers for server/services/sqlSandbox.js. Kept separate because
// they work below the SQL level: on the Postgres wire protocol and on raw JSON.

const { Client } = require('pg');

// --- 1. A size limit on every message the server sends -----------------------
//
// sandbox_fetch_json caps result ROWS inside Postgres, but the server can send
// other messages whose size the analyst controls:
//   - an error that echoes a value:  SELECT repeat('x', 600000000)::int
//     ("invalid input syntax for type integer: "xxxx...")
//   - notices, and ParameterStatus reports of settings changed with set_config.
// node-postgres buffers each message whole and turns it into a JS string. A
// 600 MB message throws ERR_STRING_TOO_LONG inside the socket's 'data'
// handler, where nothing can catch it, and the whole server exits; a 100 MB
// one costs hundreds of MB of memory (Render's free instance has 512 MB).
//
// So each sandbox connection reads the 5-byte header (1 type byte + int32
// length) of every backend message as the bytes arrive, and destroys the
// connection as soon as one declares a length over the limit, before its body
// is buffered. This hooks pg's Connection.attachListeners, which pg calls with
// the plaintext stream (after the TLS upgrade on Neon), so it sees the real
// protocol bytes. That is a pg internal: sandbox.test.js has tests that fail
// if a pg upgrade stops calling it.

class MessageTooLargeError extends Error {
  constructor(length, limit) {
    super(`server message of ${length} bytes is over the ${limit}-byte limit`);
    this.name = 'MessageTooLargeError';
    this.messageLength = length;
  }
}

// Returns a function that is fed every chunk in order. It returns null while
// all messages are within the limit, or the error to destroy the stream with.
function createFrameGuard(limit) {
  const header = Buffer.alloc(5);
  let headerBytes = 0;
  let bodyRemaining = 0;

  return function check(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (bodyRemaining > 0) {
        const take = Math.min(bodyRemaining, chunk.length - offset);
        bodyRemaining -= take;
        offset += take;
        continue;
      }
      const take = Math.min(5 - headerBytes, chunk.length - offset);
      chunk.copy(header, headerBytes, offset, offset + take);
      headerBytes += take;
      offset += take;
      if (headerBytes === 5) {
        headerBytes = 0;
        const length = header.readUInt32BE(1); // includes its own 4 bytes
        if (length < 4 || length > limit) return new MessageTooLargeError(length, limit);
        bodyRemaining = length - 4;
      }
    }
    return null;
  };
}

// Wraps the stream pg parses: chunks pass through only while every message is
// within the limit. On the first oversized header the real stream is destroyed
// with MessageTooLargeError, which pg reports as a failed query and an 'error'
// event (sqlSandbox.js listens for both).
function guardStream(stream, limit) {
  const { EventEmitter } = require('node:events');
  const guarded = new EventEmitter();
  const check = createFrameGuard(limit);
  let failed = false;
  stream.on('data', (chunk) => {
    if (failed) return;
    const err = check(chunk);
    if (err) {
      failed = true;
      stream.destroy(err);
      return;
    }
    guarded.emit('data', chunk);
  });
  stream.on('end', () => guarded.emit('end'));
  return guarded;
}

// A pg Client whose connection enforces the message size limit, and which
// always has an 'error' listener. Passed to pg-pool through its documented
// `Client` option.
function guardedClientClass(maxMessageBytes) {
  return class SandboxClient extends Client {
    constructor(config) {
      super(config);
      // A query can kill other sandbox connections (same role), and a killed
      // connection's FATAL error can arrive in the same network chunk as its
      // "ready" message. pg-pool removes its own 'error' listener when it hands
      // the client out, and the error is parsed before the code awaiting
      // pool.connect() runs, so a listener attached after connect is too late:
      // an 'error' event with no listener crashes Node. This one is there from
      // the start and never removed.
      this.on('error', (err) => console.error('[sql sandbox] connection error:', err.message));
      const connection = this.connection;
      if (typeof connection.attachListeners !== 'function') {
        throw new Error('sqlSandbox: this pg version has no Connection.attachListeners; the message size guard cannot be installed');
      }
      const attach = connection.attachListeners.bind(connection);
      connection.attachListeners = (stream) => attach(guardStream(stream, maxMessageBytes));
    }
  };
}

// --- 2. Exact JSON numbers ----------------------------------------------------
//
// Rows arrive as JSON text built by to_json(). JSON.parse would turn a bigint
// such as 9007199254740993 into 9007199254740992, silently. Numbers that a JS
// double holds exactly (safe integers, decimals with up to 15 significant
// digits, floats in exponent form, which were doubles in Postgres too) stay
// numbers; any other number is kept as its exact string.

function isExactAsDouble(token) {
  if (/[eE]/.test(token)) return true;
  if (/^-?\d+$/.test(token)) return Number.isSafeInteger(Number(token));
  const digits = token.replace(/^-/, '').replace('.', '').replace(/^0+/, '');
  return digits.length <= 15;
}

function quoteInexactNumbers(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < text.length && /[0-9eE.+-]/.test(text[j])) j += 1;
      const token = text.slice(i, j);
      out += isExactAsDouble(token) ? token : `"${token}"`;
      i = j;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function parseJsonExact(text) {
  return JSON.parse(quoteInexactNumbers(text));
}

module.exports = {
  MessageTooLargeError,
  createFrameGuard,
  guardedClientClass,
  parseJsonExact,
};
