export const sensitive = (text: string) => /密码|口令|密钥|验证码|私钥|助记词|访问令牌|api[_ -]?key|bearer\s|(?:token|secret|password)\s*[:=]|sk-[\w-]{12,}/iu.test(text);
export const canonical = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[，。！？、,.!?「」《》“”\s]/gu, '');
