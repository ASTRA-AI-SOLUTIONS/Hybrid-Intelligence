'use strict';
// The app bundle holds only this file. The real code lives in
//   ~/Library/Application Support/Aside/app
// and is refreshed by `npm run app`. Keeping the bundle byte-for-byte unchanged between updates is what
// lets macOS remember the permissions you granted: it ties them to the exact signed bundle.
const { app, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const entry = path.join(app.getPath('appData'), 'Aside', 'app', 'main', 'main.js');
if (fs.existsSync(entry)) {
  require(entry);
} else {
  app.whenReady().then(() => {
    dialog.showErrorBox('Aside is not installed yet', `Run "npm run app" in the project folder.\n\nMissing: ${entry}`);
    app.quit();
  });
}
