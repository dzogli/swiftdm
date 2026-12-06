'use strict';
// File type -> folder name (same groups as the sidebar of the app).
const GROUPS = {
  'Видео': ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'ts', 'mpg', 'mpeg', '3gp'],
  'Музыка': ['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'opus', 'wma', 'weba'],
  'Архивы': ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'tgz'],
  'Документы': ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'odt', 'epub', 'fb2', 'csv', 'djvu'],
  'Программы': ['exe', 'msi', 'dmg', 'pkg', 'apk', 'deb', 'rpm', 'appimage'],
};
const BY_EXT = new Map();
for (const [name, exts] of Object.entries(GROUPS)) for (const e of exts) BY_EXT.set(e, name);

function categoryFor(filename) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(filename || ''));
  return (m && BY_EXT.get(m[1].toLowerCase())) || 'Прочее';
}

module.exports = { categoryFor, GROUPS };
