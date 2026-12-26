# Edge 浏览记录工具

把 Microsoft Edge（Stable）本月浏览记录整理为分组样式。

## 功能
- **每日结束时间**：悬浮栏右侧“每日结束”可设置（默认 04:00）。所选时刻之前的访问归入前一天。
- **间隔连续**：同一网站相邻两次访问的间隔不超过设定值即归为一组；默认 **30 分钟**。
- **并列视图**：时间窗口交叠的组并列展示；
- **站点统一**：同域名、同logo视为一个站点。


![](img/view1.webp)
![](img/view2.webp)

## 一键生成
1. 双击 **generate.bat**。
2. 脚本会依次：
   - 从 `%LOCALAPPDATA%\Microsoft\Edge\User Data` 只读复制 `History` 与 `Favicons` 数据库到 `snapshot`；
   - 生成当月的 `edge-history-YYYY-MM.html`；
   - 用默认浏览器打开生成的 HTML。


## 命令行选项

```text
python generate.py [--open]
                   [--no-refresh]
                   [--edge-user-data 路径]
                   [--snapshot 路径]
                   [--output 路径]
```

| 选项 | 作用 |
| --- | --- |
| `--open` | 生成成功后用默认浏览器打开 HTML |
| `--no-refresh` | 不复制 Edge 数据，直接用现有快照重建 HTML |
| `--edge-user-data` | 指定 Edge 的 `User Data` 目录|
| `--snapshot` | 快照工作目录，默认 `snapshot` |
| `--output` | HTML 输出路径，默认工作区根目录 |

## 文件说明

```text
edge-history-report/
├─ generate.cmd              # 双击入口：刷新快照 → 生成 HTML → 打开
├─ generate.py               # 一键入口的 Python 实现
├─ build_report.py           # 从快照生成 HTML
├─ public_suffix_list.dat    # Public Suffix List（可注册域名判断）
├─ src/
│  ├─ shell.html             # 页面骨架
│  ├─ report.css             # 样式
│  └─ app.js                 # 日历、设置、分组与并列视图逻辑
```

