const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width:420, height:560, show:false, focusable:false, skipTaskbar:true,
    webPreferences:{backgroundThrottling:false, sandbox:true, nodeIntegration:false}
  });
  win.loadURL('data:text/html,<meta name="viewport" content="width=device-width"><button style="width:250px;height:240px">Hold</button>');
});
