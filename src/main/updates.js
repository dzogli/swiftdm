'use strict';
// "Is there a newer release on GitHub?" Only notifies: apps are unsigned, so they cannot
// replace themselves safely; the user downloads the installer from the release page.
const https = require('https');

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function fetchLatestRelease(repo) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: 'api.github.com', path: `/repos/${repo}/releases/latest`, headers: { 'User-Agent': 'SwiftDM-update-check', Accept: 'application/vnd.github+json' }, timeout: 10000 },
      (res) => {
        let d = '';
        res.on('data', (c) => { d += c; if (d.length > 2e6) req.destroy(); });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
          try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// -> { available: boolean, version, url }
async function checkForUpdate({ repo, currentVersion, fetchRelease = fetchLatestRelease }) {
  const rel = await fetchRelease(repo);
  const version = String((rel && rel.tag_name) || '').replace(/^v/i, '');
  const url = (rel && rel.html_url) || `https://github.com/${repo}/releases/latest`;
  const ok = /^https:\/\/github\.com\//.test(url);
  return { available: !!version && !rel.draft && !rel.prerelease && compareVersions(version, currentVersion) > 0, version, url: ok ? url : `https://github.com/${repo}/releases/latest` };
}

module.exports = { compareVersions, checkForUpdate };
