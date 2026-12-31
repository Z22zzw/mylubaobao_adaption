import { defineConfig, type Plugin } from 'vite';

// 读取静态资源 CDN 基准地址（支持 VITE_CDN_BASE 或 ASSET_BASE），未配置时回退本地根路径。
function resolveCdnBase(): string {
  const raw = (process.env.VITE_CDN_BASE || process.env.ASSET_BASE || '').trim();
  return raw.replace(/\/+$/, '');
}

// 仅在配置了 CDN 地址时改写 index.html 中的字体外链与 CSP img-src；未配置时原样输出。
function cdnHtmlPlugin(cdnBase: string): Plugin {
  return {
    name: 'mylubaobao-cdn-html',
    transformIndexHtml(html) {
      if (!cdnBase) return html;
      let origin = '';
      try {
        origin = new URL(cdnBase).origin;
      } catch {
        origin = '';
      }
      let out = html.replace('href="/fonts/fonts.css"', `href="${cdnBase}/fonts/fonts.css"`);
      if (origin) {
        out = out.replace("img-src 'self' blob: data:;", `img-src 'self' ${origin} blob: data:;`);
      }
      return out;
    },
  };
}

// dev.js 每次从当前源码新启 API，并把临时内部端口注入这里。
// build 不需要代理，不能因为缺少该变量而阻断生产构建。
export default defineConfig(({ command }) => {
  const apiPort = process.env.MYLUBAOBAO_PORT?.trim();
  if (command === 'serve' && (!apiPort || !/^\d{1,5}$/.test(apiPort))) {
    throw new Error('请通过 npm run dev 启动本地预览：API 内部端口由 dev.js 自动分配。');
  }
  const cdnBase = command === 'build' ? resolveCdnBase() : '';
  return {
    base: cdnBase ? `${cdnBase}/` : '/',
    define: {
      'import.meta.env.VITE_CDN_BASE': JSON.stringify(cdnBase),
    },
    plugins: [cdnHtmlPlugin(cdnBase)],
    build: { rollupOptions: { input: { main: 'index.html', 'participant-ppt': 'src/features/participant/participant-ppt.ts' },
      output: { entryFileNames: chunk => chunk.name === 'participant-ppt' ? 'assets/participant-ppt.js' : 'assets/[name]-[hash].js' } } },
    server: {
      host: '127.0.0.1',
      strictPort: true,
      ...(apiPort ? { proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } } } : {}),
    },
  };
});
