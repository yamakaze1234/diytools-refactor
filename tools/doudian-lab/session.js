(() => {
  if (window !== window.top || location.protocol !== 'https:' || location.port) return null;
  const {hostname, pathname} = location;
  const route = pathname.replace(/\/+$/, '') || '/';
  const merchant = hostname === 'fxg.jinritemai.com';
  const passport = ['passport.jinritemai.com', 'passport.douyin.com', 'sso.jinritemai.com'].includes(hostname);
  if (!merchant && !passport) return null;

  // 仅信任明确的顶层路径。搜索参数或商品路径里的 verify 不代表验证拦截。
  if (/^\/(?:passport\/)?security\/verify$/.test(route)) return 'security-verification';
  if (merchant && /^\/(?:ffa\/)?session-expired$/.test(route)) return 'expired';

  const visible = el => {
    if (!el || el.closest('[hidden],[inert],[aria-hidden="true"],template')) return false;
    if (!el.checkVisibility({visibilityProperty:true, opacityProperty:true})) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 8 && rect.height >= 8 && rect.bottom > 0 && rect.right > 0 &&
      rect.top < innerHeight && rect.left < innerWidth;
  };
  const label = el => (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
  const exact = (items, pattern) => Array.from(items).some(el => visible(el) && pattern.test(label(el)));
  const markers = 'h1,h2,h3,[role="heading"],[role="alert"]';
  const challenge = /^(?:(?:请(?:先)?(?:完成)?\s*)?(?:安全验证|滑块验证|人机验证)|(?:请)?拖动滑块完成验证|请完成安全验证后继续)[。！!]?$/;

  // 只使用可见的验证控件、可信验证框架或带明确标题的阻断弹窗。
  const frame = el => {
    try {
      const url = new URL(el.src, location.href);
      return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        ['verify.zijieapi.com','verify.snssdk.com','verify.douyin.com'].includes(url.hostname);
    } catch { return false; }
  };
  if (Array.from(document.querySelectorAll('iframe[src]')).some(el => visible(el) && frame(el) && el.offsetWidth >= 100 && el.offsetHeight >= 60) ||
      Array.from(document.querySelectorAll('#secsdk-captcha-drag-wrapper,#captcha-verify-container [role="slider"]')).some(visible) ||
      Array.from(document.querySelectorAll('dialog[open],[role="alertdialog"],[role="dialog"][aria-modal="true"]')).some(el =>
        visible(el) && (challenge.test(label(el)) || exact(el.querySelectorAll(markers), challenge)))) {
    return 'security-verification';
  }
  const signOutRoute = /^(?:\/ffa|\/passport)?\/(?:login|logout|signin)(?:\/|$)/.test(route);
  // 高频轮询只检查上述明确路由和验证码控件。首轮、完成和异常仍完整核查登录提示。
  if (typeof fastSession !== 'undefined' && fastSession) return signOutRoute ? 'signed-out' : null;

  // 登录表单或明确的登录失效提示。普通编辑页的说明文字不会触发。
  const notices = document.querySelectorAll(markers);
  if (exact(notices, /^(?:会话|登录(?:状态|态)?)(?:已)?(?:过期|失效|超时)[，,。 ]*(?:请重新登录)?[。！!]?$/)) return 'expired';
  if (exact(notices, /^(?:您)?已(?:退出登录|登出)[，,。 ]*(?:请重新登录)?[。！!]?$/)) return 'signed-out';
  if (signOutRoute) return 'signed-out';
  const loginTitle = /^(?:扫码登录|验证码登录|登录抖店|抖店登录)$/;
  const signInAreas = document.querySelectorAll('form,[role="form"],dialog[open],[role="dialog"][aria-modal="true"]');
  const signInControls = 'input[type="password"],input[autocomplete="one-time-code"],input[type="tel"],canvas,img[alt*="登录二维码"]';
  if (Array.from(signInAreas).some(el => visible(el) && exact(el.querySelectorAll(markers), loginTitle) &&
      Array.from(el.querySelectorAll(signInControls)).some(visible))) {
    return 'signed-out';
  }
  return null;
})()
