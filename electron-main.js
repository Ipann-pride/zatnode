const { app, BrowserWindow } = require('electron');

// Jalankan server.js secara automatik di latar belakang
require('./server.js');

function ciptaTetingkapAplikasi() {
  const win = new BrowserWindow({
    width: 540,
    height: 820,
    autoHideMenuBar: true,
    title: 'AI Daily Health Assistant',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  setTimeout(() => {
    win.loadURL('http://localhost:3000');
  }, 800);
}

app.whenReady().then(ciptaTetingkapAplikasi);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});