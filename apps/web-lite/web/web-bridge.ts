const unavailable = /^\/(?:api\/(?:native-nas\/(?:upload|erp-read)|native-cloud|sql-sync)|uploads|images|case-gallery)(?:\/|$)/;
const nas = /^\/api\/(?:native-nas\/|native-nas-identity\/logout$)/;
const placeholder = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

/** 浏览器只携带同源 Cookie，原生接口、图片及其他源不会通过桥接。 */
export function installWorkbenchBridge(frame: Window) {
  const fetch = frame.fetch.bind(frame);
  const bridge = frame as Window & {resolveWorkbenchAsset?: (value: string) => string};
  bridge.resolveWorkbenchAsset = () => placeholder;
  frame.fetch = (input, init) => {
    const value = typeof input === 'string' ? input : 'url' in input ? input.url : input.href;
    const url = new URL(value, frame.location.href);
    if (url.origin !== frame.location.origin || unavailable.test(url.pathname)) {
      return Promise.resolve(Response.json({ok: false, error: 'NAS_FEATURE_UNAVAILABLE'}, {status: 403}));
    }
    return nas.test(url.pathname) ? fetch(input, {...init, credentials: 'same-origin', redirect: 'error'}) : fetch(input, init);
  };
}
