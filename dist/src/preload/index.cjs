const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('lubanai', {
    getGatewayStatus: () => ipcRenderer.invoke('get-gateway-status'),
    openDashboard: () => ipcRenderer.invoke('open-dashboard'),
    openConfig: () => ipcRenderer.invoke('open-config'),
});
//# sourceMappingURL=index.js.map