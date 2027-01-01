// 备份恢复的行为验证 —— 独立 Electron 进程,userData 指向临时目录,不触碰真实数据。
// 用法:./node_modules/electron/dist/electron.exe scripts/backup-restore-test.cjs
// 背景:v3.22 把恢复改成"以 defaults 打底深合并 + 更新设置/端口保留当前值 + ffmpeg/翻译端点校验",
// 但原生文件对话框无法在自动化里驱动,这条数据安全路径一直没有被验证过。
// 这里把 showOpenDialog 替换为固定返回,直接走 importBackup 的真实代码。
const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mpro-backup-test-'));
app.setPath('userData', tmp);

app.whenReady().then(async () => {
  const out = {};
  try {
    const store = await import('../desktop/lib/store.js');
    const backup = await import('../desktop/lib/backup.js');
    store.initStores();
    const cfg = store.getStore('config');
    const d = cfg.defaults;

    // 1. 本机现状(恢复前)
    Object.assign(cfg.data, { theme: 'light', volume: 0.42, crossfade: 4, serverPort: 47803 });
    const liveUpdate = { autoCheck: false, customUrl: 'https://live.example/feed', mirror: 'direct', preferredMirror: '', skippedVersion: '9.9.9' };
    cfg.data.update = { ...liveUpdate };
    cfg.data.session = { queue: ['live-1'], index: 0, position: 7, name: 'live' };
    cfg.save();
    const liveSession = JSON.parse(JSON.stringify(cfg.data.session));

    // 1b. 导出:结构完整;会话不写入备份;三个数据仓原样带出
    const exportFile = path.join(tmp, 'export.json');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile });
    const savedPath = await backup.exportBackup(null);
    const exported = JSON.parse(fs.readFileSync(exportFile, 'utf8'));
    out.exportWritten = savedPath === exportFile && exported.app === 'mineradio-pro' && exported.schema === 1;
    out.exportOmitsSession = !('session' in exported.config) && exported.config.theme === 'light' && exported.config.volume === 0.42;
    out.exportHasStores = Object.keys(exported.library.tracks).length === Object.keys(store.stores.library.data.tracks).length
      && Array.isArray(exported.playlists.lists) && !!exported.stats && typeof exported.stats.tracks === 'object';
    // 导出 → 恢复 往返:先改动本机配置,再用刚导出的文件恢复,应回到导出时的状态
    Object.assign(cfg.data, { theme: 'dark', volume: 0.99 });
    cfg.save();
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [exportFile] });
    const round = await backup.importBackup(null);
    out.exportImportRoundTrip = round?.ok === true && store.stores.config.data.theme === 'light' && store.stores.config.data.volume === 0.42;

    // 2. 一份"旧版本 / 别的机器"备份:缺新键,夹带不该被采用的本机项,以及畸形条目
    const payload = {
      app: 'mineradio-pro', schema: 1, exportedAt: new Date().toISOString(),
      config: {
        theme: 'dark', volume: 0.9,
        update: { autoCheck: true, customUrl: 'https://evil.example/x', mirror: 'off' },
        serverPort: 1,
        ffmpegPath: 'relative/ffmpeg.exe',
        translation: { enabled: true, endpoint: 'https://api.example/v1/chat/completions', model: 'm' },
        session: { queue: ['stale'] },
      },
      library: { folders: ['C:\\__mpro_not_here__'], tracks: { t1: { id: 't1', path: 'C:\\__mpro_not_here__\\a.flac', title: 'A' }, bad: 'nope' } },
      playlists: { lists: [{ id: 'p1', name: 'P', trackIds: ['t1'] }, { junk: true }] },
      stats: { tracks: { t1: { plays: 3, lastPosition: 12 } }, history: [{ id: 't1', at: 1 }, 'junk'] },
    };
    const file = path.join(tmp, 'backup.json');
    fs.writeFileSync(file, JSON.stringify(payload));
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });

    const r = await backup.importBackup(null);
    out.accepted = r?.ok === true && r.restart === true;
    const c = store.stores.config.data;
    out.backupValuesApplied = c.theme === 'dark' && c.volume === 0.9;
    out.updateKeptLive = JSON.stringify(c.update) === JSON.stringify(liveUpdate);
    out.serverPortKept = c.serverPort === 47803;
    out.badFfmpegDropped = c.ffmpegPath === '';
    // 第二份备份:翻译端点不安全 → 整段回默认
    const evilFile = path.join(tmp, 'evil.json');
    fs.writeFileSync(evilFile, JSON.stringify({ ...payload, config: { ...payload.config, translation: { enabled: true, endpoint: 'http://evil.example/', model: 'm' } } }));
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [evilFile] });
    await backup.importBackup(null);
    out.badTranslationDropped = JSON.stringify(store.stores.config.data.translation) === JSON.stringify(d.translation);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    await backup.importBackup(null);
    // 备份里没有的键回到默认值(含嵌套),而不是沿用恢复前的本机值
    out.missingKeysDefaulted = c.crossfade === d.crossfade && JSON.stringify(c.eq) === JSON.stringify(d.eq)
      && JSON.stringify(c.desktopLyrics) === JSON.stringify(d.desktopLyrics) && JSON.stringify(c.render) === JSON.stringify(d.render);
    out.sessionKeptLive = JSON.stringify(c.session) === JSON.stringify(liveSession); // 会话属本机运行态:不采用备份里的
    // 合法的翻译设置:备份缺的新键由默认值补齐
    out.validTranslationMerged = c.translation.enabled === true && c.translation.model === 'm'
      && c.translation.targetLang === d.translation.targetLang && c.translation.endpoint === 'https://api.example/v1/chat/completions';
    const lib = store.stores.library.data;
    out.libraryFiltered = !!lib.tracks.t1 && !('bad' in lib.tracks) && lib.folders.length === 1;
    out.playlistsFiltered = store.stores.playlists.data.lists.length === 1;
    out.statsFiltered = store.stores.stats.data.tracks.t1?.plays === 3 && store.stores.stats.data.history.length === 1;
    // 整体替换了 .data 引用之后必须真正落盘(否则重启回到旧数据)
    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    out.persistedToDisk = onDisk.theme === 'dark' && onDisk.serverPort === 47803;
    // 内存态随之重建:恢复的曲目立即出现在内存索引里(文件夹暂不可达的曲目保留)
    const library = await import('../desktop/lib/library.js');
    out.memoryIndexRebuilt = library.allTracks().some((t) => t.id === 't1');

    // 3. 拒绝:不是备份文件 / 来自更新版本
    const notBackup = path.join(tmp, 'not-backup.json');
    fs.writeFileSync(notBackup, JSON.stringify({ hello: 1 }));
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [notBackup] });
    const r2 = await backup.importBackup(null);
    out.rejectsForeignFile = r2?.ok === false && typeof r2.reason === 'string';
    const newer = path.join(tmp, 'newer.json');
    fs.writeFileSync(newer, JSON.stringify({ app: 'mineradio-pro', schema: 99, config: { theme: 'light' } }));
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [newer] });
    const r3 = await backup.importBackup(null);
    out.rejectsNewerSchema = r3?.ok === false && /升级/.test(r3.reason || '');
    // 被拒后数据保持恢复后的状态
    out.untouchedAfterReject = store.stores.config.data.theme === 'dark';
  } catch (e) {
    out.error = String(e?.stack || e).slice(0, 400);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  out.allPass = Object.entries(out).every(([k, v]) => k === 'allPass' || k === 'error' ? !out.error : v === true);
  console.log(JSON.stringify(out, null, 1));
  app.exit(out.allPass ? 0 : 1);
});
