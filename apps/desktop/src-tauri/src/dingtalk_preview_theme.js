((dark, company) => {
  if (self !== top || location.origin !== 'https://login.dingtalk.com'
      || location.pathname !== '/oauth2/challenge.htm') return;
  // 钉钉登录页目前未响应首选配色。仅调整扫码和授权同意页的表面、文字配色，
  // 不触及二维码、失效蒙层、账号表单、操作、网络或认证结果。
  const applyInitialTheme = () => {
    document.documentElement.dataset.workbenchPreviewTheme ??= dark ? 'dark' : 'light';
  };
  if (document.documentElement) applyInitialTheme();
  else document.addEventListener('DOMContentLoaded', applyInitialTheme, {once:true});
  const scope = ':root[data-workbench-preview-theme="dark"]:has(.app-qr-login-page.app-page-curr .module-qrcode-code)';
  const pane = ':root:has(.app-qr-login-page.app-page-curr .module-qrcode-code)';
  const darkConsent = ':root[data-workbench-preview-theme="dark"] .app-page-consent .module-consent';
  const surface=company?'#1b1b1a':'#191919';
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
      ${scope}, ${scope} :is(body, #root, .page-wrapper, .app-box) {
        background-color:${surface} !important;
      }
      ${scope} .app-loading { background-color:rgb(25 25 25 / 60%) !important; }
      ${scope} .app-loading-bar, ${scope} .dtm-segment { background-color:#292929 !important; }
      ${scope} .dtm-segment-indicator { background-color:#393939 !important; }
      ${scope} :is(.module-qrcode-login-title, .dtm-segment-item-selected) { color:#f1f1ed !important; }
      ${scope} :is(.module-qrcode-login-desc, .module-qrcode-op-item, .module-footer-item,
        .dtm-segment-item:not(.dtm-segment-item-selected), .dt_login_flex_setting,
        .dt-login-flex-setting-item-title, .app-cpright-bar) { color:#b8b8b3 !important; }
      ${company ? `
        :root[data-workbench-preview-theme="dark"],
        :root[data-workbench-preview-theme="dark"] :is(body,.root-wrapper,.page-wrapper,.app-area,.app-box,.app-box-content,.app-page) {
          color-scheme:dark;background-color:#1b1b1a !important;
        }
        ${pane} :is(.app-box,.app-area,.app-box-content,.root-wrapper,.page-wrapper) {
          width:100% !important;min-width:0 !important;max-width:none !important;height:100% !important;min-height:0 !important;
        }
        ${pane} .app-qr-login-page.app-page-curr {inset:0 !important;width:100% !important;
          max-width:none !important;min-width:0 !important;min-height:0 !important;box-sizing:border-box;padding:46px 10px 0 !important;}
        ${pane} .app-qr-login-page .app-content {width:min(360px,100%) !important;min-width:0 !important;height:auto !important;margin:0 auto !important;}
        ${pane} .module-qrcode {width:100% !important;height:auto !important;min-height:0 !important;}
        ${pane} .module-qrcode-login-logo {width:26px !important;height:26px !important;margin-bottom:4px !important;}
        ${pane} .module-qrcode-login-title {line-height:24px !important;margin-top:3px !important;}
        ${pane} .module-qrcode-login-desc {line-height:18px !important;margin-top:2px !important;}
        ${pane} .module-footer {top:auto !important;bottom:2px !important;}
        ${pane} .module-qrcode-area {position:relative !important;inset:auto !important;transform:none !important;
          width:250px !important;height:226px !important;margin:8px auto 0 !important;}
        /* 原生 Canvas 不缩放或重绘。外层 224px 保护实际码周围至少 18px 的白边。 */
        ${pane} .module-qrcode-code {box-sizing:border-box;position:absolute !important;left:50% !important;top:50% !important;
          margin:0 !important;transform:translate(-50%,-50%) !important;
          width:224px !important;height:224px !important;background:#fff !important;
          border:0 !important;border-radius:0 !important;box-shadow:none !important;}
        ${pane} .module-qrcode-code canvas {position:absolute !important;left:50% !important;top:50% !important;
          margin:0 !important;transform:translate(-50%,-50%) !important;}
        :root[data-workbench-preview-theme="dark"] :is(.module-qrcode-login-title,.dtm-segment-item-selected) {color:#f4f4f2 !important;}
        :root[data-workbench-preview-theme="dark"] :is(.module-qrcode-login-desc,.module-qrcode-op-item,.module-footer-item,.app-cpright-bar) {color:#b4b4ae !important;}
        /* 官方同意页的深色背景沿用工作台配色，同时提高说明文字和协议链接的对比度。 */
        ${darkConsent} :is(.module-consent-title,.module-consent-userinfo,.module-consent-auth-list-item) {color:#f4f4f2 !important;}
        ${darkConsent} .module-consent-subtitle {color:#b8b8b3 !important;}
        ${darkConsent} .module-consent-subtitle-link {color:#89b9ff !important;}
        /* 官方未选中图标和语言箭头仍使用浅色页的半透明墨色。只调整图标前景色，保留官方状态与点击行为。 */
        ${scope} .module-qrcode-op-item .dingtalk-login-icon-checkbox-undone,
        ${scope} .dt_login_flex_setting > svg.dingicon {color:#b4b4ae !important;}
        :root[data-workbench-preview-theme="dark"] .module-qrcode-expired-new-action {background:#fffa00 !important;color:#161616 !important;}
      ` : ''}
  `);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
})
