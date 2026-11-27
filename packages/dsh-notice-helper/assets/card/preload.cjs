'use strict';

// The renderer has no Node access (contextIsolation + sandbox). This bridge is
// the whole API it gets: four fire-and-forget signals with no parameters, plus
// one subscription for the resident card's re-draw payload.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('card', {
  click: () => ipcRenderer.send('card:click'),
  close: () => ipcRenderer.send('card:close'),
  hoverIn: () => ipcRenderer.send('card:hover-in'),
  hoverOut: () => ipcRenderer.send('card:hover-out'),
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
});
