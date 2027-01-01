// v3.22.0 回归探针:设置写入校验(config:set 键白名单 / URL 与路径校验 / 翻译端点与密钥绑定)。
// 背景:config:set 此前接受任意键、任意值,同源的 Folia iframe 可经 window.parent 写入更新源 / ffmpeg 路径;
// 应用未做代码签名,更新源等于任意代码执行入口。
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q16.js
(async () => {
  const inv = (ch, ...a) => window.mpro.invoke(ch, ...a);
  const out = {};
  const cfg0 = await inv('config:get');
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // 1. 未知键被剥离,同批次里的合法键照常生效
  const r1 = await inv('config:set', { notARealKey: 1, volume: 0.33 });
  out.unknownKeyRejected = !Object.hasOwn(r1, 'notARealKey') && r1.volume === 0.33;

  // 2. 仅主进程 / 专用通道可写的键
  const r2 = await inv('config:set', { serverPort: 1, translation: { enabled: true, endpoint: 'http://evil.example/' } });
  out.serverPortReadOnly = r2.serverPort === cfg0.serverPort;
  out.translationReadOnly = eq(r2.translation, cfg0.translation);

  // 3. 更新源与镜像:外网 http / 不在内置表里的镜像被剥离;https 与内置模式照常生效
  const r3 = await inv('config:set', { update: { customUrl: 'http://evil.example/feed', mirror: 'http://evil.example/', preferredMirror: 'http://x/' } });
  out.badUpdateSourceRejected = r3.update.customUrl === cfg0.update.customUrl && r3.update.mirror === cfg0.update.mirror && r3.update.preferredMirror === cfg0.update.preferredMirror;
  const r4 = await inv('config:set', { update: { customUrl: 'https://mirror.example/feed/', mirror: 'auto' } });
  out.httpsUpdateSourceAccepted = r4.update.customUrl === 'https://mirror.example/feed/' && r4.update.mirror === 'auto';

  // 4. ffmpeg 路径:相对路径被剥离;.exe 绝对路径生效
  const r5 = await inv('config:set', { ffmpegPath: 'relative/ffmpeg.exe' });
  const r6 = await inv('config:set', { ffmpegPath: 'D:\\tools\\ffmpeg.exe' });
  out.relativeFfmpegRejected = r5.ffmpegPath === cfg0.ffmpegPath;
  out.absoluteExeAccepted = r6.ffmpegPath === 'D:\\tools\\ffmpeg.exe';

  // 5. 形态校验:NaN / 类型不符 / 数组字段传字符串 / 对象字段传字符串
  const r7 = await inv('config:set', { volume: NaN, theme: 123, favorites: 'x', session: 'oops', visualPresets: 'nope' });
  out.nanRejected = r7.volume === 0.33;
  out.typeMismatchRejected = r7.theme === cfg0.theme && Array.isArray(r7.favorites) && typeof r7.session === 'object' && Array.isArray(r7.visualPresets);
  // 合法数组照常生效(预设是对象数组,不得被形态校验误伤)
  const r7b = await inv('config:set', { visualPresets: [{ id: 'q16', name: 'q16', effect: 'nebula', params: { intensity: 1 } }] });
  out.presetArrayAccepted = Array.isArray(r7b.visualPresets) && r7b.visualPresets.length === 1 && r7b.visualPresets[0].id === 'q16';

  // 6. 原型污染:__proto__ 键被跳过,同批次其余键照常生效
  const evil = JSON.parse('{"__proto__":{"polluted":"yes"},"volume":0.5}');
  const r8 = await inv('config:set', evil);
  out.protoIgnored = r8.volume === 0.5 && r8.polluted === undefined && typeof ({}).polluted === 'undefined';

  // 7. 翻译端点校验 + 密钥与端点 origin 绑定(用户已存有密钥时跳过,不去动用户的密钥)
  const t0 = await inv('translation:getConfig');
  out.translationHadKey = !!t0.hasKey;
  if (!t0.hasKey) {
    const a = await inv('translation:set', { endpoint: 'javascript:alert(1)', model: 'm' });
    out.badEndpointRejected = a.ok === false;
    const b = await inv('translation:set', { endpoint: 'https://a.example/v1/chat/completions', model: 'm', apiKey: 'test-key-probe' });
    out.keyStored = b.ok === true && (await inv('translation:getConfig')).hasKey === true;
    const c = await inv('translation:set', { endpoint: 'https://a.example/v2/chat/completions', model: 'm' });
    out.sameOriginKeepsKey = c.ok === true && !c.keyCleared && (await inv('translation:getConfig')).hasKey === true;
    const d = await inv('translation:set', { endpoint: 'https://b.example/v1/chat/completions', model: 'm' });
    out.originChangeClearsKey = d.ok === true && d.keyCleared === true && (await inv('translation:getConfig')).hasKey === false;
    // 还原(原状态无密钥:传空密钥即删除探测密钥)
    await inv('translation:set', { endpoint: t0.endpoint, model: t0.model, targetLang: t0.targetLang, enabled: t0.enabled, apiKey: '' });
    const t1 = await inv('translation:getConfig');
    out.translationRestored = t1.hasKey === false && t1.endpoint === t0.endpoint && t1.enabled === t0.enabled;
  }

  // 还原其余设置
  await inv('config:set', { volume: cfg0.volume, update: cfg0.update, ffmpegPath: cfg0.ffmpegPath, visualPresets: cfg0.visualPresets });
  const cfg1 = await inv('config:get');
  out.restored = cfg1.volume === cfg0.volume && cfg1.ffmpegPath === cfg0.ffmpegPath && eq(cfg1.update, cfg0.update) && eq(cfg1.visualPresets, cfg0.visualPresets);
  out.allPass = Object.entries(out).every(([k, v]) => k !== 'allPass' && k !== 'translationHadKey' ? v === true : true);
  return JSON.stringify(out, null, 1);
})();
