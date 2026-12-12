'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pembaruan', {
  cek: () => ipcRenderer.send('pembaruan:cek'),
  unduh: () => ipcRenderer.send('pembaruan:unduh'),
  pasang: () => ipcRenderer.send('pembaruan:pasang'),
  onStatus: (fn) => ipcRenderer.on('pembaruan:status', (_e, x) => fn(x)),
});
