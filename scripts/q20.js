// v3.25.0 回归探针:设置页「软件更新」状态机 + 标题栏徽标(纯渲染层;真实管线由 scripts/updater-fallback-test.cjs 在独立进程验证)
//   被跳过的版本给出终态 + "仍要更新"入口(空串清除跳过并自动重新检查)/ 其余各状态渲染齐全
//   徽标:新一轮检查归零进度弧;开发模式检查结束(dev-mode)回到 idle(此前无对应分支,永远转圈)
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q20.js
(async () => {
  const out = {};
  const st = window.__state;
  const inv = (c, ...a) => window.mpro.invoke(c, ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cfg0 = await inv('config:get');
  const view0 = st.view;
  try {
    st.navigate('settings'); await sleep(300);
    const { renderUpdateStatus } = await import('./js/settings-view.js');
    const root = document.getElementById('view-root');
    const box = () => root.querySelector('#update-status');
    const render = async (us) => { renderUpdateStatus(root, us); await sleep(60); return box().textContent.replace(/\s+/g, ' ').trim(); };

    // 1. 各状态渲染
    out.renderChecking = /正在检查更新/.test(await render({ type: 'checking' }));
    const avail = await render({ type: 'available', version: '9.9.9', releaseDate: '2026-11-29T00:00:00.000Z', releaseNotes: '<b>x</b> 修复若干问题' });
    out.renderAvailable = /发现新版本 v9\.9\.9/.test(avail) && !!root.querySelector('#upd-download') && !!root.querySelector('#upd-skip')
      && !box().querySelector('b') && /修复若干问题/.test(avail); // release notes 以纯文本呈现
    out.renderProgress = /42\.5%/.test(await render({ type: 'progress', percent: 42.5, transferred: 5 * 1024 * 1024, total: 12 * 1024 * 1024, bytesPerSecond: 1024 * 1024 }));
    out.renderDownloaded = /更新已下载/.test(await render({ type: 'downloaded' })) && !!root.querySelector('#upd-install');
    out.renderNotAvailable = /已是最新版本/.test(await render({ type: 'not-available' }));
    out.renderError = /✕/.test(await render({ type: 'error', message: '网络连接失败' }));
    out.renderIdle = /点击「检查更新」/.test(await render({ type: 'idle' }));

    // 2. 被跳过的版本:终态文案 + "仍要更新"按钮;点击后清除跳过并自动重新检查
    await inv('config:set', { update: { skippedVersion: '9.9.9' } });
    const skippedText = await render({ type: 'skipped', version: '9.9.9' });
    out.renderSkipped = /最新版本为 v9\.9\.9\(已跳过\)/.test(skippedText) && !!root.querySelector('#upd-unskip');
    root.querySelector('#upd-unskip').click();
    await sleep(600);
    out.unskipClearsFlag = (await inv('config:get')).update.skippedVersion === '';
    out.unskipRechecks = /开发模式|正在检查|已是最新|发现新版本/.test(box().textContent); // 开发模式下重新检查以 dev-mode 提示收尾
    out.unskipToasts = [...document.querySelectorAll('#toast-wrap .toast')].some((t) => /已取消跳过/.test(t.textContent));
    await render({ type: 'idle' });

    // 3. 标题栏徽标:新一轮检查先把上一轮残留的进度弧归零;开发模式下检查结束(dev-mode)后回到 idle,不能停在转圈
    const badge = document.getElementById('btn-update-badge');
    const ring = badge.querySelector('.ring-progress');
    ring.style.strokeDashoffset = '57.5';
    await st.checkUpdate(); await sleep(500);
    out.badgeResetsRingOnNewCycle = ring.style.strokeDashoffset === '100';
    out.badgeIdleAfterDevMode = badge.classList.contains('hidden') && !badge.classList.contains('checking') && st.updateState?.type === 'dev-mode';

    // 4. 播放行(未悬停)的操作格不再是一块空的高亮底,行内其余格子照常高亮
    st.navigate('library'); await sleep(400);
    const row = document.querySelector('#view-root .track-table tbody tr:not(.playing)');
    row?.classList.add('playing');
    const act = row?.querySelector('.t-actions');
    const cs = act && getComputedStyle(act);
    out.playingActionsCellUncolored = !!act && cs.backgroundImage === 'none' && cs.backgroundColor === 'rgba(0, 0, 0, 0)';
    out.playingRowStillHighlighted = !!act && getComputedStyle(act.previousElementSibling).backgroundImage.startsWith('linear-gradient');
    row?.classList.remove('playing');
  } catch (error) {
    out.error = String(error?.message || error);
  } finally {
    await inv('config:set', { update: { skippedVersion: cfg0.update?.skippedVersion || '' } });
    st.navigate(view0 === 'settings' ? 'home' : view0);
  }
  out.allPass = Object.entries(out).every(([k, v]) => k === 'allPass' || k === 'error' ? !out.error : v === true);
  return JSON.stringify(out, null, 1);
})();
