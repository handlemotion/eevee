import { contextBridge, ipcRenderer } from 'electron';
import type { ConfirmationRequest } from '@granola/shared';
import type { GranolaBridge } from './bridge.js';

const bridge: GranolaBridge = {
  config: () => ipcRenderer.invoke('granola:config'),
  reportState: (state) => ipcRenderer.send('granola:state', state),
  onConfirmation: (handler) => {
    const listener = (_event: unknown, request: ConfirmationRequest) => handler(request);
    ipcRenderer.on('granola:confirmation', listener);
    return () => ipcRenderer.removeListener('granola:confirmation', listener);
  },
  decide: (confirmationId, decision) => ipcRenderer.invoke('granola:decide', { confirmationId, decision }),
};

contextBridge.exposeInMainWorld('granola', bridge);
