// ============================================================
// 素材库配置：把下面两个值换成你 Supabase 项目的
// Supabase 后台改版后这样找（2026-12-12 核对）：
//   SUPABASE_URL      = Project URL（项目页顶部 Connect 按钮里能复制，
//                       形如 https://xxxx.supabase.co）
//   SUPABASE_ANON_KEY = Settings -> API Keys 里的 Publishable key
//                       （以 sb_publishable_ 开头；老教程叫它 anon public，
//                        是同一把钥匙，找不到 anon 字样是正常的）
// Publishable key 本来就是给网页用的公开钥匙，可以放心放在这里，
// 真正的权限由数据库的 RLS 规则控制。
// 千万不要把 Secret key（sb_secret_ 开头，老名字 service_role）放进来！
// ============================================================
window.SUCAIKU_CONFIG = {
  SUPABASE_URL: "https://ufzzeukqpfrnsyfjahth.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_YSu8HYsUqL7u_HVgpQSnww_rVrqt7MU",
  APP_NAME: "素材库"
};
