// Docker / CLI 网页版：把 Token Bank 账号令牌放进 Cookie，同源的 /api 请求和事件流都自动带上。
// 从别的机器打开后端时，后端凭它认出是不是主人的账号（cli/remote-auth.js）。桌面版和 iOS App 不用。
// 不用 tb_auth：以前密码登录留下的同名 HttpOnly Cookie 脚本改不了
const COOKIE = 'tb_account';

export function syncWebAuthCookie(token) {
  try {
    document.cookie = token
      ? `${COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Strict; Max-Age=${30 * 24 * 3600}`
      : `${COOKIE}=; Path=/; SameSite=Strict; Max-Age=0`;
  } catch { /* 没有 document 时不管 */ }
}
