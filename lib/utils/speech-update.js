/**
 * CONSIG: SPEECH-UPDATE (consigai/outbound#1422). This whole file is Consig's. It implements the feature-server
 * side of "update recognizer hints during a call" (consigai/outbound docs/architecture/speech-events-contract-v1.md,
 * section 16, parts A and B): the application sends the websocket command `speech:update`, and this module
 * forwards the hint list as a text frame on the background speech listen's own audio fork, where the audio
 * analyzer picks it up. Why a separate file: lib/session/call-session.js has one call site in _onCommand.
 * Called by: lib/session/call-session.js. Tests: test/speech-events-unit-test.js ("speech update:" tests).
 * Invariants: never throws; never awaits on the hot path (the send is fire and forget with a .catch); never logs
 * hint content, the listen url or its metadata (counts and reason codes only, see lib/utils/listen-redact.js);
 * nothing in the frame can contain a single quote, because drachtio-fsmrf wraps the JSON in single quotes for
 * the FreeSWITCH api command (endpoint.forkAudioSendText), and `|`, `\`, `"` and control characters are removed too.
 */

const MAX_HINTS = 100;
const MAX_HINT_CHARS = 100;
/* ' | \ " plus C0 and C1 control characters, DEL, and the line and paragraph separators */
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /['|\\"\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const DROP_NO_SPEECH_LISTEN = 'no_speech_listen';
const DROP_STALE_LISTEN = 'stale_listen';
const DROP_INVALID = 'invalid';

/**
 * @param {*} hints
 * @returns {string[]|null} the sanitised list (empty strings dropped), or null when the input is invalid:
 *   not an array, more than 100 entries, a non-string entry, or an entry over 100 characters after stripping
 */
function sanitizeHints(hints) {
  if (!Array.isArray(hints) || hints.length > MAX_HINTS) return null;
  const out = [];
  for (const hint of hints) {
    if (typeof hint !== 'string') return null;
    const clean = hint.replace(UNSAFE_CHARS, '').trim();
    /* characters as the application counts them (code points), not UTF-16 units: an emoji counts once */
    const chars = [...clean].length;
    if (chars > MAX_HINT_CHARS) return null;
    if (chars > 0) out.push(clean);
  }
  return out;
}

/**
 * @param {object} data - the command's data: {listen_id, update_id?, after_turn?, hints}
 * @returns {{update_id: number|null, after_turn: number|null, hints: string[]}|null} null when invalid
 */
function parseSpeechUpdate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const hints = sanitizeHints(data.hints);
  if (!hints) return null;
  const {update_id, after_turn} = data;
  if (update_id !== undefined && update_id !== null && !Number.isInteger(update_id)) return null;
  if (after_turn !== undefined && after_turn !== null && !Number.isInteger(after_turn)) return null;
  return {
    update_id: update_id === undefined ? null : update_id,
    after_turn: after_turn === undefined ? null : after_turn,
    hints
  };
}

/**
 * The frame sent on the listen's fork (contract section 16).
 */
function buildSpeechUpdateFrame({update_id, after_turn, hints}) {
  return {type: 'speech_update', v: 1, update_id, after_turn, hints};
}

/**
 * Handle the `speech:update` command. Forwards only to a live background speech listen whose listen_id matches.
 * @param {object} cs - the call session (backgroundTaskManager, logger)
 * @param {object} data - the command's data
 * @returns {string|null} 'forwarded' or the drop reason, for tests; callers ignore it
 */
function handleSpeechUpdate(cs, data) {
  let logger;
  try {
    logger = cs.logger;
    const drop = (reason) => {
      logger.info(`CallSession: speech update dropped reason=${reason}`);
      return reason;
    };
    if (!data || typeof data !== 'object' || Array.isArray(data)) return drop(DROP_INVALID);
    const task = cs.backgroundTaskManager?.getTask('listen');
    if (!task || !task.speechMode || task.killed || task._streamClosedSent || !task.ep || !task.ep.connected) {
      return drop(DROP_NO_SPEECH_LISTEN);
    }
    if (typeof data.listen_id !== 'string' || data.listen_id !== task.listenId) return drop(DROP_STALE_LISTEN);
    const update = parseSpeechUpdate(data);
    if (!update) return drop(DROP_INVALID);

    const frame = buildSpeechUpdateFrame(update);
    task.ep.forkAudioSendText(task._bugname, frame)
      .catch((err) => task.logger.info({err}, 'TaskListen: speech update send failed, dropped'));
    task.logger.info(
      `TaskListen: speech update forwarded update_id=${update.update_id} hints=${update.hints.length}`);
    return 'forwarded';
  } catch (err) {
    try {
      logger.info({err}, 'CallSession: speech update error, dropped');
    } catch (e) { /* nothing more to do */ }
    return 'error';
  }
}

/**
 * What _onCommand's debug line logs as a command's data: unchanged for every command but `speech:update`, whose
 * hints are replaced by their count (the feature server runs at debug level, and hints can hold names).
 */
function commandDataForLog(command, data) {
  if (command !== 'speech:update') return data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {invalid: true};
  return {
    listen_id: data.listen_id,
    update_id: data.update_id,
    after_turn: data.after_turn,
    hints: Array.isArray(data.hints) ? data.hints.length : null
  };
}

module.exports = {
  handleSpeechUpdate, commandDataForLog, sanitizeHints, parseSpeechUpdate, buildSpeechUpdateFrame,
  MAX_HINTS, MAX_HINT_CHARS
};
