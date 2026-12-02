'use strict';

// The renderer has no Node access (contextIsolation + sandbox). This bridge is
// the whole API it gets: five fire-and-forget signals, one subscription for the
// resident card's re-draw payload, and one for the host's answer ack.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('card', {
  click: () => ipcRenderer.send('card:click'),
  close: () => ipcRenderer.send('card:close'),
  hoverIn: () => ipcRenderer.send('card:hover-in'),
  hoverOut: () => ipcRenderer.send('card:hover-out'),
  // 0.13.0: answer a whitelisted interactive card. The choice string must be
  // one of the host's `interactive.actions`-backed verbs; main.cjs validates it
  // again and turns it into the `answered choice=<...>` stdout line.
  answer: (choice) => {
    try {
      ipcRenderer.send('card:answer', String(choice));
    } catch {
      // a broken bridge must never break the renderer
    }
  },
  // Resident mode only: the window outlives one card, so new content arrives as
  // a message. Returns an unsubscribe function; never throws on a bad argument.
  onPayload: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('card:payload', listener);
    return () => {
      ipcRenderer.removeListener('card:payload', listener);
    };
  },
  // 0.13.0: host ack for a sent answer (main.cjs echoes it back after writing
  // the stdout line). Used by the renderer's sending→failure state machine.
  onAnswerAck: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('card:answer-ack', listener);
    return () => {
      ipcRenderer.removeListener('card:answer-ack', listener);
    };
  },
});
