import { defineConfig, type Plugin } from 'vite';

// 七牛测试域名会强制下发 Content-Disposition: attachment 与 X-Kodo-Force-Download: true，
// 导致移动端浏览器/WebView 拒绝执行跨域 ES Module 或样式表而白屏，且限速/30 天回收。
const QINIU_TEST_DOMAIN_RE = /(?:^|\.)(?:clouddn\.com|qiniudn\.com|bkt\.gdipper\.com|qnssl\.com)$/i;

function isUnsafeCdnBase(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    return QINIU_TEST_DOMAIN_RE.test(hostname);
  } catch {
    return true;
  }
}

// 读取静态资源 CDN 基准地址（支持 VITE_CDN_BASE 或 ASSET_BASE），未配置或为七牛测试域名时回退同源根路径。
function resolveCdnBase(): string {
  const raw = (process.env.VITE_CDN_BASE || process.env.ASSET_BASE || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (isUnsafeCdnBase(raw)) {
    console.warn(
      `[mylubaobao] 忽略不安全的静态资源域名 "${raw}"（七牛测试域名强制 attachment 下载且限速，易致移动端白屏），已自动回退同源直出。请绑定已备案自定义域名后再启用 VITE_CDN_BASE。`,
    );
    return '';
  }
  return raw;
}

// 仅在配置了合法自定义 CDN 地址时改写 index.html 中的字体外链、preconnect 与 CSP img-src；未配置时原样输出。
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
      let out = html.replaceAll('href="/fonts/fonts.css"', `href="${cdnBase}/fonts/fonts.css"`);
      if (origin) {
        out = out.replace("img-src 'self' blob: data:;", `img-src 'self' ${origin} blob: data:;`);
        out = out.replace(
          '</head>',
          `    <link rel="preconnect" href="${origin}" crossorigin />\n  </head>`,
        );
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
    build: {
      rollupOptions: {
        input: {
          main: 'index.html',
          'participant-ppt': 'src/features/participant/participant-ppt.ts',
        },
        output: {
          entryFileNames: chunk => (chunk.name === 'participant-ppt' ? 'assets/participant-ppt.js' : 'assets/[name]-[hash].js'),
          manualChunks(id) {
            if (id.includes('node_modules/react-dom/') || id.includes('node_modules/react/') || id.includes('node_modules/scheduler/')) {
              return 'vendor-react';
            }
          },
        },
      },
    },
    server: {
      host: '127.0.0.1',
      strictPort: true,
      ...(apiPort ? { proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } } } : {}),
    },
  };
});
