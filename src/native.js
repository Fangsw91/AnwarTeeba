// يربط التطبيق بمشاركة الملفات في أندرويد (حفظ CSV وإرساله عبر واتساب/إيميل/ملفات…)
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

const DIR = 'AnwarTeeba';
const toB64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
// نسخة دائمة في مجلد المستندات: تبقى حتى لو حُذف التطبيق. تفشل بصمت إن لم يسمح النظام.
async function keep(sub, name, data, encoding) {
  try {
    const o = { path: `${DIR}/${sub}/${name}`, data, directory: Directory.Documents, recursive: true };
    if (encoding) o.encoding = encoding;
    await Filesystem.writeFile(o);
    return true;
  } catch (e) { return false; }
}

window.NativeFiles = {
  isNative: () => Capacitor.isNativePlatform(),
  backupFolder: DIR,
  async writeBackup(text) { return keep('Backup', 'jard-backup.json', text, Encoding.UTF8); },
  async readBackup() {
    try {
      const r = await Filesystem.readFile({ path: `${DIR}/Backup/jard-backup.json`, directory: Directory.Documents, encoding: Encoding.UTF8 });
      return typeof r.data === 'string' ? r.data : null;
    } catch (e) { return null; }
  },
  async save(name, text) {
    await keep('Reports', name, '﻿' + text, Encoding.UTF8);
    const w = await Filesystem.writeFile({
      path: name,
      data: '﻿' + text, // BOM ليفتح Excel العربي صح
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await Share.share({ title: name, url: w.uri, dialogTitle: 'حفظ أو إرسال الملف' });
  },
  async saveBinary(name, bytes) {
    const b64 = toB64(bytes);
    await keep('Reports', name, b64);
    const w = await Filesystem.writeFile({ path: name, data: b64, directory: Directory.Cache });
    await Share.share({ title: name, url: w.uri, dialogTitle: 'حفظ أو إرسال الملف' });
  },
};
