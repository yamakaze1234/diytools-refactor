import {cp, readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import {csp} from './server.mjs';

const web = new URL('./web/', import.meta.url);
const output = new URL('./dist/web/', import.meta.url);
const desktop = new URL('../desktop/', import.meta.url);

export default defineConfig({
  root: fileURLToPath(web),
  publicDir: false,
  resolve: {alias: {'@': fileURLToPath(new URL('src', desktop))}, dedupe: ['react', 'react-dom']},
  build: {outDir: fileURLToPath(output), emptyOutDir: true},
  plugins: [{
    name: 'scan-desktop-workbench-classes',
    enforce: 'pre',
    transform(source, id) {
      // Tailwind 从 Web 入口构建时也扫描桌面组件及其动态生成的 DOM。
      if (/\/desktop\/src\/reui\.css(?:\?|$)/.test(id.replaceAll('\\', '/'))) {
        return source.replace('@import "tailwindcss" important;', '@import "tailwindcss" important source("../");');
      }
    },
  }, react(), tailwindcss(), {
    name: 'copy-desktop-workbench',
    transformIndexHtml: {
      order: 'post',
      handler: () => [
        {tag: 'script', attrs: {src: '/workbench/endfield-init.js'}, injectTo: 'head-prepend'},
        ...['endfield/endfield.css', 'endfield-workbench.css'].map(file => ({
          tag: 'link', attrs: {rel: 'stylesheet', href: '/workbench/' + file}, injectTo: 'head-prepend' as const,
        })),
        {tag: 'script', attrs: {type: 'module', src: '/workbench/endfield-theme.js'}, injectTo: 'head'},
      ],
    },
    async closeBundle() {
      // Web 构建产物使用同一份静态前端，只替换浏览器 CSP。
      const copied = new URL('workbench/', output);
      await cp(new URL('public/workbench/', desktop), copied, {recursive: true});
      const index = new URL('index.html', copied);
      const html = await readFile(index, 'utf8');
      const originalCsp = /(<meta http-equiv="Content-Security-Policy" content=")[^"]*(")/;
      if (!originalCsp.test(html)) throw Error('桌面工作台入口缺少 CSP');
      // frame-ancestors 由 BFF 响应头设置，浏览器不支持在 meta 中声明。
      await writeFile(index, html.replace(originalCsp, (_, start, end) =>
        start + csp.replace("; frame-ancestors 'self'", '').replace("frame-src 'self'", "frame-src 'none'") + end));
    },
  }],
});
