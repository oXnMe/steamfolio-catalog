# SteamFolio 分类规则库（Catalog）

[SteamFolio](https://github.com/oXnMe/steamfolio) 的官方社区分类规则库（系列词典 / 厂商族谱 / 判定逻辑 / AppID 精准纠偏）。

- **在线规则库与诊断台**：[**https://db.pixsky.net/**](https://db.pixsky.net/)（直观查看系列与厂商双向关联、客户端分类逻辑、三源 AppID 实时诊断；无需会用 GitHub，支持一键 Steam 登录提交补充或纠偏，审核通过后自动合并并计入下方致谢榜）
- **客户端热更新**：SteamFolio 桌面端启动时自动拉取本仓库 `dist/catalog.v1.json`（GitHub Raw → jsDelivr → gh-proxy），无需等待客户端发版即可即时生效。

## 数据文件结构

| 文件 | 说明 |
|---|---|
| `data/series.json` | 权威系列 / IP 词典（规范双语名、繁简/台译别名、厂商校验、联名优先规则） |
| `data/studios.json` | 精选厂牌与开发商/发行商别名表（AAA、精品独立、Galgame / VN 社团、移植商） |
| `data/subsidiary_rules.json` | 母子公司归属族谱（支持默认归并至母公司或单独列出） |
| `data/blocklists.json` | Steam 假系列 / 发行商主页黑名单与泛化标题词干黑名单 |
| `data/appid_overrides.json` | 针对特定 Steam AppID 的精准系列 / 厂商 / 全年龄 / 非游戏纠偏 |
| `dist/catalog.v1.json` | CI 自动校验并编译的单文件规则库（客户端热更新入口） |
| `dist/catalog.meta.json` | 规则库版本号、SHA-1 校验与条目统计 |

## 本地校验与打包（开发者 / 直接提 PR）

```bash
python3 scripts/validate.py
python3 scripts/build_catalog.py
```

## 社区贡献致谢榜

感谢以下玩家与开发者为 SteamFolio 分类规则库提交并被采纳的宝贵改进：

<!-- CONTRIBUTORS:START -->
_暂无社区贡献记录，欢迎前往 [https://db.pixsky.net/](https://db.pixsky.net/) 登录 Steam 或直接提 PR 参与完善！_
<!-- CONTRIBUTORS:END -->
