# web-admin：8-forge-ai 管理后台（纯 Web）

独立于 Electron 客户端的管理后台，用来维护客户端「插件市场」里的**技能**与 **MCP**。

- 与客户端零耦合：不参与 Electron 打包，不依赖 preload / bridge，产物是一份静态文件。
- 登录用统一 SSO（标准 `redirectUrl` + `token` 回跳协议），登录后校验用户 `role === '1'`（超级管理员）。
- 目前只有一个页面：`/plugin-market`（技能 / MCP 两个 tab）。

## 快速开始

```bash
cd web-admin
pnpm install

# 想先看界面、没有可用的管理员账号时：
VITE_ADMIN_MOCK=true pnpm dev        # http://127.0.0.1:5300
VITE_ADMIN_MOCK=true VITE_ADMIN_MOCK_ROLE=2 pnpm dev   # 预览「非超管」的拦截页

# 正常开发（会真的走 SSO 与线上接口）：
pnpm dev
```

其它命令：

```bash
pnpm type-check   # vue-tsc --noEmit
pnpm build        # 产物在 web-admin/dist
pnpm preview      # 本地预览构建产物
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VITE_PUBLIC_PATH` | `/` | 部署在子路径时填写，如 `/8ForgeAiAdmin/`。同时作为 vite `base` 与 vue-router 的 history base |
| `VITE_API_BASE` | `https://api.your-domain.example.com` | 业务接口的根地址 |
| `VITE_SSO_LOGIN_URL` | `https://your-domain.example.com/sso/login` | 统一登录页 |
| `VITE_SSO_SYSTEM_NAME` | `8-forge-ai 管理后台` | 登录页上显示的系统名 |
| `VITE_ADMIN_MOCK` | `false` | `true` 时全部走内存 mock，不发任何请求 |
| `VITE_ADMIN_MOCK_ROLE` | `1` | mock 模式下的角色，`2` 可预览无权限页 |

## 登录与权限流程

1. 打开任意页面 → 本地没有 token → 跳 `<SSO_LOGIN_URL>?redirectUrl=<当前地址>&systemName=<系统名>`。
2. SSO 登录成功后回跳到 `<当前地址>?token=xxx`；`src/service/token.ts` 接住 token 存进 `localStorage` 并立刻把它从地址栏抹掉。
3. `GET /tpCli/user/getUserInfo`（带 `header.token`）确认 token 有效并拿到 `role`：
   - `role === '1'` → 放行；
   - 其它角色 → 跳 `/403`（**不跳登录页**，否则会形成「登录 → 无权限 → 再登录」的死循环）；
   - 接口异常 → 页面显示「获取登录信息失败 + 重试」，也不跳登录页。

> 权限是**前端拦截 + 服务端二次校验**：前端只决定「页面给不给看」，真正的数据权限仍由 服务端的 `tokenParse` 保证。所以如果要让这个后台真正做到「只有超管能改」，服务端的写接口还需要校验 `role === '1'`（见下节「服务端待办」）。

## 目录结构

```
web-admin/
├── src/
│   ├── api/                    # 接口层：skill-market / mcp-market / user / mock
│   ├── components/
│   │   ├── common/             # MarkdownView / StringListEditor / KeyValueEditor
│   │   └── layout/AppHeader.vue
│   ├── composables/            # useClientTable（前端搜索 + 分页）
│   ├── config/                 # 环境变量统一出口
│   ├── router/                 # 路由 + 权限守卫
│   ├── service/                # http（axios 封装）/ token / sso
│   ├── stores/session.ts       # 登录态状态机
│   ├── styles/                 # 设计令牌 + Markdown 排版
│   ├── types/market.ts         # 与服务端字段一一对应的类型
│   └── views/
│       ├── plugin-market/      # 唯一业务页
│       ├── ForbiddenView.vue
│       └── LoginRedirectView.vue
└── vite.config.ts
```

## 接口约定（对齐服务端）

| 用途 | 接口 |
| --- | --- |
| 技能列表 | `GET /8ForgeAi/skillMarket/get?limit=500&page=1` |
| 技能新增 / 更新 / 删除 | `POST /8ForgeAi/skillMarket/{add,update,remove}` |
| MCP 列表 | `GET /8ForgeAi/mcpMarket/get?limit=500&page=1` |
| MCP 新增 / 更新 / 删除 | `POST /8ForgeAi/mcpMarket/{add,update,remove}` |
| 当前用户 | `GET /tpCli/user/getUserInfo` |

两个接口的 `get` 都只支持 `id / key / status` 等**精确匹配**条件，没有关键词搜索，
所以列表的搜索、排序、分页全部在前端完成（数据量是「运营手工维护」级别）。

## 部署

线上站点通常挂在子路径（`VITE_PUBLIC_PATH=/8ForgeAiAdmin/`），**必须先构建再上传**：

```bash
pnpm deploy:admin:build     # = pnpm --dir web-admin build + 校验 + 上传
```

或分步：

```bash
pnpm build:admin            # 走 .env.production（VITE_PUBLIC_PATH=/8ForgeAiAdmin/）
pnpm deploy:admin           # 只上传现有 dist，仍会做资源前缀校验
```

### 为什么 `VITE_PUBLIC_PATH` 不能是 `/`

vite 的 `base` 只决定产物 `index.html` 里 js/css 的引用前缀：

| `VITE_PUBLIC_PATH` | 产物引用 | 挂在 `/8ForgeAiAdmin/` 下的结果 |
| --- | --- | --- |
| `/` | `/assets/index-xxx.js` | 请求域名根目录下的 `/assets/...` → **404** |
| `/8ForgeAiAdmin/` | `/8ForgeAiAdmin/assets/index-xxx.js` | 200 |

`index.html` 本身能打开（nginx 的 alias 正常），所以现象是「页面白屏 + Network 里一堆 404」。

`vite.config.ts` 会把这个值规范成首尾带 `/`，生产构建若仍是 `/` 会打印警告；
`scripts/deploy-admin.js` 在上传前直接读 `dist/index.html` 校验每个 `/assets/` 引用的前缀，
不一致就中止（exit 1），不会再推一次坏产物上去。

Nginx 侧（已配置）需要 `alias` + history 回落：

```nginx
location ^~ /8ForgeAiAdmin {
    alias /var/www/8-forge-ai-admin/dist/;
    try_files $uri $uri/ /8ForgeAiAdmin/index.html;
    index index.html;
}
```

## 服务端待办（建议）

当前后台依赖 `header.token` 做身份识别，但 服务端的插件市场写接口
（`skillMarket/add|update|remove`、`mcpMarket/add|update|remove`）**只校验 token 是否存在**，
不校验 `role`。也就是说：任何登录用户拿着自己的 token 直接调接口都能改数据。

要让「只有 role=1 能操作」成为真正的事实，需要在服务端加一道校验，例如在
`服务端的 tokenParse 中间件` 之后再加一个 `requireSuperAdmin` 中间件：

```js
// 用 ctx.query.mid（tokenParse 已解出 uid）查 user.role，非 '1' 直接 403
```

后台这边不用改：前端已经按 role 拦好了，服务端补上校验后前后端才真正一致。
