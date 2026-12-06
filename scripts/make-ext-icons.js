'use strict';
// npx electron scripts/make-ext-icons.js -> extension/icon{16,48,128}.png
const { app, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
app.whenReady().then(() => {
  const src = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png'));
  for (const s of [16, 48, 128]) {
    fs.writeFileSync(path.join(__dirname, '..', 'extension', `icon${s}.png`), src.resize({ width: s, height: s, quality: 'best' }).toPNG());
  }
  app.exit(0);
});
