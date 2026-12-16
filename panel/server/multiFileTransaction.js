'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeResult } = require('./fileTransaction');

function message(error) {
  return String(error && (error.error || error.message) || error || 'unknown error').trim();
}

function remove(file, io) {
  try { if (io.existsSync(file)) io.unlinkSync(file); } catch {}
}

function applyMultiFileTransaction({ items, io = fs }) {
  if (!Array.isArray(items) || items.length < 2) throw new Error('at least two transaction items are required');
  const states = items.map((item, index) => {
    if (!item || !item.targetPath) throw new Error(`targetPath is required for item ${index}`);
    const target = item.targetPath;
    const hadOriginal = io.existsSync(target);
    return { item, target, tmp: `${target}.new`, backup: `${target}.last-good`, hadOriginal,
      original: hadOriginal ? io.readFileSync(target) : null, mode: item.mode == null ? 0o600 : item.mode };
  });

  try {
    for (const state of states) {
      io.mkdirSync(path.dirname(state.target), { recursive: true });
      remove(state.tmp, io);
      io.writeFileSync(state.tmp, state.item.content, { mode: state.mode });
      // Creation modes are filtered by umask. The services need the declared group access.
      if (typeof io.chmodSync === 'function') io.chmodSync(state.tmp, state.mode);
      const checked = normalizeResult((state.item.validate || (() => true))(state.tmp), 'validation failed');
      if (!checked.ok) throw Object.assign(new Error(checked.error), { phase: 'validate' });
    }
  } catch (error) {
    for (const state of states) remove(state.tmp, io);
    return { ok: false, phase: error.phase || 'validate', error: message(error), rolledBack: false };
  }

  try {
    for (const state of states) {
      if (state.hadOriginal) {
        io.copyFileSync(state.target, state.backup);
        if (typeof io.chmodSync === 'function') io.chmodSync(state.backup, state.mode);
      }
      io.renameSync(state.tmp, state.target);
      state.written = true;
      if (typeof state.item.afterWrite === 'function') state.item.afterWrite(state.target);
    }
    for (const state of states) {
      const applied = normalizeResult((state.item.apply || (() => true))(state.target), 'apply failed');
      if (!applied.ok) throw new Error(applied.error);
      const healthy = normalizeResult((state.item.health || (() => true))(state.target), 'health check failed');
      if (!healthy.ok) throw new Error(healthy.error);
    }
    return { ok: true, phase: 'complete', error: '', rolledBack: false,
      backups: states.map(state => state.hadOriginal ? state.backup : null) };
  } catch (error) {
    const errors = [];
    for (const state of states.filter(state => state.written)) {
      try {
        if (state.hadOriginal) {
          remove(state.tmp, io);
          io.writeFileSync(state.tmp, state.original, { mode: state.mode });
          if (typeof io.chmodSync === 'function') io.chmodSync(state.tmp, state.mode);
          io.renameSync(state.tmp, state.target);
        } else io.unlinkSync(state.target);
        if (typeof state.item.afterWrite === 'function') state.item.afterWrite(state.target);
        state.restored = true;
      } catch (rollback) { errors.push(message(rollback)); }
    }
    for (const state of [...states].reverse()) {
      if (!state.hadOriginal || !state.restored) continue;
      try {
        const restored = normalizeResult((state.item.rollbackApply || state.item.apply || (() => true))(state.target),
          'rollback apply failed');
        if (!restored.ok) errors.push(restored.error);
      } catch (rollback) { errors.push(message(rollback)); }
    }
    const rollbackError = errors.join('; ');
    for (const state of states) remove(state.tmp, io);
    return { ok: false, phase: rollbackError ? 'rollback-failed' : 'rolled-back', error: message(error),
      rollbackError, rolledBack: !rollbackError,
      backups: states.map(state => state.hadOriginal ? state.backup : null) };
  }
}

module.exports = { applyMultiFileTransaction };
