// "One preview running at a time per user."
//
// A slot is held for as long as the preview's DATABASE work runs, not for as
// long as the HTTP request is open. If the browser aborts a request, the
// response closes at once but the query keeps running for up to its time
// limit; releasing on response close would let someone abort and resend in a
// loop and have many queries running while the limit says "1".
// middleware/previewLimits.js takes the slot; the controller releases it in a
// `finally` once the database work ends, so it is always freed.
//
// State lives in this process's memory: it resets on restart, and separate
// server instances would each count separately (fine for one Render instance).

function createSlots(maxPerUser = 1) {
  const running = new Map(); // user id -> number of previews running

  return {
    isFull(userId) {
      return (running.get(userId) || 0) >= maxPerUser;
    },
    // Returns a release function, or null when the user has no free slot.
    acquire(userId) {
      const count = running.get(userId) || 0;
      if (count >= maxPerUser) return null;
      running.set(userId, count + 1);
      let released = false;
      return function release() {
        if (released) return;
        released = true;
        const left = (running.get(userId) || 1) - 1;
        if (left > 0) running.set(userId, left);
        else running.delete(userId);
      };
    },
  };
}

const previewSlots = createSlots(1);
const PREVIEW_ALREADY_RUNNING = 'A preview is already running. Wait for it to finish, then try again.';

module.exports = { createSlots, previewSlots, PREVIEW_ALREADY_RUNNING };
