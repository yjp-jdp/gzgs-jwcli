# gzgs-jwcli

广州工商学院教务系统（KINGOSOFT + CAS 统一身份认证）的 **MCP 服务器 + 命令行工具**。

登录一次，之后**纯 HTTP** 访问：查课表、查成绩、算加权平均分、看考试安排、查调课通知，还能一键同步到飞书日历。

> ⚠️ **免责声明**
> 本项目为个人学习与自用工具，与广州工商学院及任何教务系统厂商无关。
> 它通过自动化方式访问你**本人**的账号数据，可能不符合学校信息系统的使用条款，请自行判断风险。
> 请勿用于批量爬取他人数据、冲击服务或任何违规用途。**一切后果由使用者自行承担。**

---

## 为什么只能"登录一次"

统一身份认证（CAS）的登录页有**图形验证码**，纯程序过不去。所以「登录」这一步留给人做一次。

登录成功后浏览器拿到的那枚 **TGC cookie** 是长期凭证。本工具：让你登录一次 → 自动抓走 TGC **和当时的 User-Agent** → 之后用它们自动换短期会话，再也不打扰你。

### ⚠️ 最关键的坑：TGC 是 JWT，并且**绑定 User-Agent**

这所学校的 CAS 把 TGC 做成了 JWT（`eyJhbGciOiJIUzUxMiJ9...`），验证时要求 **UA 与登录时完全一致**。

用普通 UA 去续期会被静默踢回登录页（不报错，就是拿不到 ticket）。所以工具会把 UA 一起存进凭证文件，之后每次请求都原样带上。**不要手改这个 UA。**

---

## 安装

**零第三方依赖**，只要有 Node.js 18+，不需要 `npm install`：

```bash
git clone https://github.com/yjp-jdp/gzgs-jwcli.git
cd gzgs-jwcli
```

配置：没写 `config.json` 时会自动回退到 `config.example.json`。想改学期/学号就复制一份：

```bash
cp config.example.json config.json     # Windows: copy config.example.json config.json
```

---

## 一次性：登录

```bash
node jwcli.mjs login
```

弹出浏览器 → 你输账号密码 + 验证码 → 脚本自动抓凭证并验证 → 窗口可以关掉。

三种登录方式：

| 方式 | 用法 | 适用 |
| --- | --- | --- |
| 弹浏览器 | `node jwcli.mjs login` | 常规 |
| **复用已开着的浏览器** | `node jwcli.mjs login --attach=9344` | 你已经用调试端口开着一个登录好的浏览器 |
| 手动粘贴 | `node jwcli.mjs login --paste` | 脚本抓不到时兜底 |

> ⚠️ `~/.jwcli/credentials.json` 等同于你的登录态（含 UA），**别提交 git、别发给别人**。

---

## 日常命令

```bash
node jwcli.mjs status          # 凭证还有效吗？今天第几周？
node jwcli.mjs menu            # 列出这个身份能用的全部功能（本账号 217 项）
node jwcli.mjs kb              # 打印课表
node jwcli.mjs kb --json       # 输出 JSON
node jwcli.mjs cj --all        # 全部学期学业成绩
node jwcli.mjs cj --term=2025-2
node jwcli.mjs xf              # 学业总览（已修学分 / 加权平均分）
node jwcli.mjs ks              # 考试安排（学校发布后才有数据）
node jwcli.mjs tk              # 调课/停课/补课通知
node jwcli.mjs sync --dry-run  # 只看差异，不动日历
node jwcli.mjs sync            # 真正同步到飞书日历
```

`sync` 是**幂等**的：只增删本工具建的日程（靠描述里的 `jwcli-key:` 标记识别），你自己的日程一律不碰；课表没变化 → 新增 0 条、删除 0 条；已经过去的课不创建。

---

## 作为 MCP 服务器

```bash
node mcp-server.mjs      # stdio 传输，换行分隔 JSON-RPC 2.0
```

### 8 个工具

| 工具 | 作用 | 参数 |
| --- | --- | --- |
| `jw_login` | 登录（弹浏览器等用户登录，或直接传 TGC） | `tgc?` / `ua?` / `waitSeconds?` |
| `jw_status` | 凭证是否有效 / 当前第几周 | — |
| `jw_timetable` | 本学期课表（结构化） | `raw?` |
| `jw_grades` | 学业成绩 | `term`（如 `2025-2`）/ `all` |
| `jw_academic_overview` | 每学期加权平均分 + 累计学分 | — |
| `jw_exams` | 考试安排（时间/地点/座位号） | — |
| `jw_schedule_changes` | 调课 / 停课 / 补课通知 | — |
| `jw_sync_calendar` | 同步到飞书日历 | `dryRun?` |

`jw_login` 两种用法：

- **`waitSeconds`（默认 90）**：弹浏览器 → 用户登录 → 自动抓 TGC 和真实 UA。超时不报死，浏览器留着，再调一次立刻成功。
- **传 `tgc`**：从浏览器 F12 复制 `cas.gzgs.edu.cn` 的 TGC 直接写入；建议同时传 `ua`（TGC 绑 UA）。

返回同时给 `content[].text`（人可读）和 `structuredContent`（机器可读）；业务错误走 `isError: true`，协议级错误走 JSON-RPC error。

### 接入任意 MCP 客户端

```json
{
  "mcpServers": {
    "jwcli": {
      "command": "node",
      "args": ["/绝对路径/gzgs-jwcli/mcp-server.mjs"]
    }
  }
}
```

DeepSeek Harness（`~/.dsh/cordis.patch.yml`）：

```yaml
- insert:
    - id: jwcli-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: jwcli
        transport: stdio
        command: 'C:/Program Files/nodejs/node.exe'
        args:
          - '/绝对路径/gzgs-jwcli/mcp-server.mjs'
        toolCallTimeoutMs: 180000
```

### 自测

```bash
node mcp-smoke.mjs jw_status
node mcp-smoke.mjs jw_grades '{"term":"2025-2"}'
```

---

## 新学期要改什么

只改 `config.json`：

| 字段 | 含义 | 从哪查 |
| --- | --- | --- |
| `semester.xn` | 学年起始年（2026 = 2026-2027） | 课表页标题 |
| `semester.xq` | `0`=第一学期，`1`=第二学期 | 同上（**0 起！**） |
| `semester.week1Monday` | 第 1 周周一 | 学校官网 → 综合服务 → 校历 |
| `semester.totalWeeks` | 总周数 | 校历 |
| `holidays` | 停课日期 | 校历 |
| `periods` | 每节起止时间 | 教务处官网「作息时间表」 |
| `studentId` | 你的学号 | 建议填上（见下） |

`periods` 全校统一、几年不变；`week1Monday` 和 `holidays` 每学期更新。

> **关于学号**：留空时会尝试从教务页面自动检测，但那个页面常常返回空（被软限流时更明显），所以**建议直接填**。

---

## 接口清单（全是普通 HTTP）

```
GET  /caslogin?ticket=...                                        # SSO 落地，下发 JSESSIONID
GET  /frame/homes.action                                         # 会话探活（含 KINGOSOFT 即有效）
GET  /student/xkjg.wdkb.jsp                                      # 课表页外壳
GET  /wsxk/xkjg.ckdgxsxdkchj_data10319.jsp?params=<base64>       # 课表数据（GBK HTML 表格）
GET  /student/wsxk.xskcb10319.jsp?params=<base64>                # 周课表二维表
GET  /taglib/PopMenuServlet.jsp?menucode=rongrong&menutype=init  # 菜单树 XML
GET  /student/xscj.stuckcj_data.jsp?<form-serialized>            # 成绩
POST /frame/droplist/getDropLists.action                         # 考试轮次级联下拉
GET  /student/ksap.ksapb_date.jsp                                # 考试安排
GET  /student/jxap.jxaptzxx_rpt.jsp                              # 调课通知
```

`params` = `base64("xn=2026&xq=0&xh=<学号>")`

---

## 已踩过的坑（都已在代码里处理）

1. **TGC 绑定 UA**，换 UA 续不上（最坑）。
2. **学期编码 0 起**：`xq=0` 才是第一学期。
3. **JSESSIONID 短命**：实测 20 分钟出头失效，每次操作前先探活、必要时自动换票。
4. **页面是 GBK**，不解码全乱码。
5. **会话失效页是 UTF-8**（和业务页 GBK 不一致），所以探活改用 ASCII 特征 `KINGOSOFT`。
6. **cookie 名会撞**：`JSESSIONID` 在 `cas.` 和 `jwc.` 上各有一枚，jar 必须按 `domain+name` 归键。
7. **CAS 续期会跳到 `http://`**，续期后要用 https 显式再探一次。
8. **飞书单次日程删除不能带 `--apply-to`**，按是否重复自动区分。
9. **`--data` 只接受相对路径**，临时 payload 写在 `.tmp/` 跑完即删。
10. **⚠ 数据接口会被软限流**：高频访问 `*_data.jsp` 会返回 **HTTP 200 但 0 字节**（不报错、不封 IP，只是沉默）。等 1~2 分钟自动恢复。工具已内置退避重试（空响应 → 4s/8s）+ 请求间隔 600ms。
11. **下拉列表接口返回 UTF-8**，业务页面是 GBK，混着解会乱码。

### 关于「考试安排」

级联下拉框的参数是一条链，不能只传自己那一段。考试轮次（`Ms_KSSW_FBKSLC`）依赖学年学期：

```
xtdm=jw&zxtdm=7&kgmc=kw_fbksap&xnxq=20251
```

只传 `xnxq=20251`（或只传父级那半段）服务器会一直返回 `[]`，容易误判成「学校没发布考试安排」。**结论错在参数，不在数据。**

---

## 数据覆盖范围

本系统学生身份可见 **217 项功能**（`jwcli menu` 可列出全部）。已接入命令的：

| 命令 | 数据来源 |
| --- | --- |
| `menu` | `/taglib/PopMenuServlet.jsp`（必须带 Referer） |
| `kb` | `/wsxk/xkjg.ckdgxsxdkchj_data10319.jsp` |
| `cj` | `/student/xscj.stuckcj_data.jsp` |
| `xf` | 同上（汇总计算：Σ(学分×综合成绩)/Σ学分） |
| `ks` | `/frame/droplist/getDropLists.action` + `/student/ksap.ksapb_date.jsp` |
| `tk` | `/student/jxap.jxaptzxx_rpt.jsp` |

**还没接的**：毕业学分要求（`tableId=6033`）、学业预警 —— 都卡在通用的 `taglib/DataTable.jsp` 表格组件上，它是前端 JS 渲染的空壳。这套系统的参数约定**逐页不同**（base64 / 表单序列化 / POST / 带 Referer），每加一个功能都要单独逆向一次。

---

## 目录结构

```
gzgs-jwcli/
├── jwcli.mjs           # 核心逻辑 + 命令行入口
├── mcp-server.mjs      # MCP 服务器（复用 jwcli.mjs 的导出）
├── mcp-smoke.mjs       # MCP 冒烟测试
├── config.example.json # 学期/作息配置模板
└── config.json         # 你自己的配置（不进 git）
```

---

## 相关项目

同一套学校系统工具集的其它仓库（各自独立、可单独安装）：

- [gzgs-xgxt-mcp](https://github.com/yjp-jdp/gzgs-xgxt-mcp) — 学工系统：综测明细、五进手册（纯只读）
- [chaoxing-mcp](https://github.com/yjp-jdp/chaoxing-mcp) — 学习通：作业查询、附件上传、存草稿
- [waimaigo-mcp](https://github.com/yjp-jdp/waimaigo-mcp) — 校园外卖：菜单、报价、下单（不含支付）

## 许可

[MIT](LICENSE)
