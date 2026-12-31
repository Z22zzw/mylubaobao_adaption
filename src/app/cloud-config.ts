/**
 * 云服务 publicConfig 占位配置（交付版已剥离原部署环境的取值）。
 *
 * 仅包含可面向终端用户的公开值：endpoint（应用发布域名）、OAuth Relay 地址、
 * 以及仅标识应用、不含权限的 publishableKey。不含环境 id、provider 凭据或任何长期密钥。
 *
 * 部署到自有环境时，由部署方替换为本环境的实际取值；发布到不同域名时必须同步更新
 * endpoint，否则服务端按 Origin 精确匹配会拒绝请求。
 */
export const cloudPublicConfig = {
  endpoint: 'https://example.com',
  oauthRelayBaseUrl: 'https://oauth.example.com/oauth',
  publishableKey: '',
} as const;
