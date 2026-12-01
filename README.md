# ClipSense - 剪贴板历史助手

> 复制内容自动归档，搜索历史剪贴板，并将选中的内容快速粘贴到原目标窗口。

**目录名**: `clipboard-spike` | **项目名**: `ClipSense` | **版本**: `1.0.22` | **当前重点**: Windows

---

## ✨ 功能特点

- 📋 **剪贴板监听**：主进程轮询系统剪贴板（当前固定 `600ms`），新增内容自动归档
- 🗂️ **历史归档**：支持文本、富文本、图片和文件四类条目
- 🔍 **历史搜索**：按文本、预览内容或文件名实时过滤；支持日期检索（`date:昨天 评审`、`date:今天 10:30`）与 `#标签` 检索，可叠加组合
- 🏷️ **自动打标签**：23 类规则自动识别剪贴内容（链接/邮箱/验证码/银行卡/身份证/代码等），筛选条一键过滤
- 📌 **条目置顶**：hover 一键置顶，独立「已置顶」分区恒显示；豁免容量淘汰（上限 10 条），跨重启保留，满额 toast 提示
- 📅 **日期分组与时间显示**：列表按天分组（今天/昨天/日期），非今天的条目入库时间带日期
- ⬆️ **返回顶部**：长列表滚动后右下角浮出按钮，环形进度显示滚动深度，一键平滑回顶
- 📌 **指定内容粘贴**：双击历史条目，写入系统剪贴板并发送一次 `Ctrl+V`（macOS 为 `⌘V`）
- 🐣 **重复内容计数**：同一内容再次复制时条目角标显示 `×N`
- 🧾 **空白字符可视化**：空格、Tab、换行显示为 `␠`、`⇥`、`↵`，不改变实际粘贴结果
- 🖼️ **图片持久化**：图片独立保存，通过 Electron `nativeImage` 读取和回写
- 📁 **文件支持**：文件条目可在 Explorer / Finder 中定位，也支持回写后粘贴
- 🖱️ **边缘唤出**：窗口离开后向最近边缘推出，保留独立触发条（Windows 贴边新内容播放「抽屉」收纳动画，macOS 为呼吸脉冲）
- ⏱️ **自动隐藏**：鼠标离开面板后按倒计时自动隐藏，默认约 `3 秒`，倒计时随固定按钮环形进度展示
- 🛸 **Alt 鼠标穿透**：按住 `Alt` 面板对鼠标完全穿透（点击/滚轮直达下层窗口），松开恢复；OS 级键态检测（面板不夺焦也生效）；穿透期间降为半透明，「正在穿透」一眼可辨
- 🫥 **窗口透明度**：固定档与穿透档可分别调节，支持滑块拖动或点固定点位，设置持久化；贴边倒计时随剩余时间线性降至 40% 可透视档，悬停条目恢复 100% 保证可读；列表 `content-visibility` 优化，拖拽尺寸流畅
- 🪄 **Header 自适应**：顶栏静止 32px / 悬停展开 40px，右上按钮两态缩放（20↔24），行中部常驻统计信息
- 📊 **统计弹窗**：footer 徽章悬停展开 HUD 面板——等级充能环/今日瓦片/近 7 日趋势柱状图，底栏 tab 悬停即切、流光滑轨跟随
- 🐾 **桌宠陪伴**：内置比熊 webm 桌宠，朝向随鼠标微转、菜单互动；互动菜单为极简环形悬浮叶，弹出后可拖拽跟随桌宠，唱歌动作配音符粒子；形象可通过形象工坊 Skill 自制替换
- 🚀 **大历史流畅浏览**：分页加载（初始最近 50 条，滚动到底自动追加）、搜索防抖、复制落盘异步合并——大历史量下打字/复制/滚动不卡顿
- 🧲 **磁吸辉光**：光标邻近条目时类型色圆点亮起并泛出辉光，亮度随距离余弦衰减
- 📐 **窗口拖拽**：header 拖拽区可拖动面板（原生 CSS 拖拽）
- 🔄 **应用自升级**：面板菜单/托盘「检查更新」，从 GitHub Releases 检测、下载新版本（API 限流自动降级网页通道），Windows 下静默安装、macOS 下挂载 dmg 手动安装
- 🔒 **加密存储**：使用 Electron `safeStorage` 加密历史数据和图片
- 🎨 **卡通图标**：提供应用图标和托盘图标，适配 Windows 打包
- 🪟 **系统托盘**：HTML 浮窗菜单（一页聚合 + 侧飞二级），后台运行可显示/隐藏、固定窗口、调节透明度、调整历史上限和退出；非桌宠模式隐藏桌宠项，调试入口仅 `start:dev` 出现

> ClipSense 已从技术验证 spike 演进为功能完整的剪贴板管理工具：853 项自动化测试守护核心链路，置顶、统计等级、桌宠陪伴与 HUD 弹窗等能力持续打磨中。

---

## 🎬 运行效果

### 动态演示

<video src="demo/demoShow.mp4" controls width="100%" poster="demo/demo-cover.jpg">
  你的浏览器不支持内嵌视频，请<a href="demo/demoShow.mp4">下载演示视频</a>观看。
</video>

> 完整流程：复制内容自动归档 → 边缘唤出 → 搜索定位 → 双击粘贴回原目标窗口。GIF 版本见 [`README/demoShow.gif`](README/demoShow.gif)（37MB）。

### 功能截图

**桌宠动作：摇摆 vs 唱歌**

![桌宠摇摆与唱歌动作对比](demo/sway-vs-song.png)

> 上排为摇摆（p4），下排为唱歌（light0song），两种互动动作的帧序列对比。

---

## 🚀 快速开始

### 环境要求

- Node.js ≥ 18
- npm ≥ 9
- Windows 构建需要 Windows 系统或 GitHub Actions 的 Windows runner
- macOS 构建需要 macOS 系统（arm64 可直出 x64 产物）或 GitHub Actions 的 macOS runner

### 安装依赖

```bash
cd clipboard-spike
npm install
```

### 启动开发版本

```bash
npm start
```

开发模式会启动 Electron 应用；当前项目的 `start:dev` 脚本保留用于兼容既有启动方式。

### 构建 Windows 安装包

```bash
npm run build:win
```

构建产物输出到：

```text
build/
```

其中包括 NSIS 安装包和未打包目录。Windows 应用图标使用 `src/renderer/app-icon.png`（`256×256`），托盘图标使用 `tray-icon.png`。

### 构建 macOS 安装包

```bash
npm run build:mac
```

产物输出到 `build/`，包含 arm64 与 x64 两架构的 `.dmg` / `.zip`。

**macOS 权限与行为说明**：

- **辅助功能权限（必需）**：双击粘贴通过 CoreGraphics `CGEvent` 注入 `⌘V`，需在「系统设置 → 隐私与安全性 → 辅助功能」中勾选 ClipSense（开发模式为 Electron）。未授权时应用会弹窗引导，授权后无需重启。
- **菜单栏形态**：`LSUIElement=true` + `app.dock.hide()`，不占 Dock 与 `⌘Tab`；托盘常驻。
- **全局快捷键**：`Alt+V` 在 macOS 上即 `⌥V`。
- **文件剪贴板**：单文件写 `public.file-url`，多文件写 `NSFilenamesPboardType`（plist 数组）。
- **自升级**：检测新版本后下载 `.dmg` 并交由系统挂载，由用户拖入「应用程序」完成覆盖（无签名自动替换链路）。
- **未签名运行**：本仓库 CI 产物未做开发者签名公证，首次打开若提示"无法验证"，右键 → 打开，或在终端执行 `xattr -dr com.apple.quarantine /Applications/ClipSense.app`。

---

## 📖 使用说明

### 基础操作

| 操作 | 方式 |
|------|------|
| **唤出 / 隐藏面板** | 全局快捷键 `Alt+V` |
| **边缘唤出** | 鼠标触碰最近隐藏侧的屏幕边缘触发条 |
| **搜索历史** | 点击搜索框后输入关键词；支持日期检索：`date:今天` / `date:昨天` / `date:09-02` / `date:2026-09-02` / `date:2026`，纯日期串（如 `09-02`）自动识别，可组合：`date:昨天 评审`（日期+文本）、`date:今天 10:30`（日期+时间定位） |
| **复制历史条目** | 点击条目中的复制操作 |
| **粘贴指定条目** | 双击历史条目 |
| **定位文件** | 单击文件条目，在 Explorer 中显示文件位置 |
| **返回顶部** | 历史列表滚动超过一屏后，点击右下角悬浮按钮回到顶部 |
| **置顶条目** | 悬停条目点击 📌 按钮；再点取消；置顶区在列表顶部恒显示（上限 10 条） |
| **统计弹窗** | 悬停 footer 徽章展开 HUD 面板；底栏 tab 鼠标扫过即切换 |
| **固定窗口** | 点击面板固定按钮或使用托盘菜单 |
| **清空历史** | 使用面板菜单中的清空操作 |
| **退出应用** | 右键托盘图标 → **退出** |

### 双击粘贴流程

双击条目时执行以下流程：

```text
历史列表找到被双击 item
  → 将该 item 写入系统剪贴板
  → 发送一次 Ctrl+V
  → 由原目标窗口完成粘贴
```

Windows 的 `Ctrl+V` 本身没有“指定历史条目”参数，因此必须先写入系统剪贴板。当前实现不会逐字符模拟输入，也不会主动隐藏面板。

> 当前实现会覆盖系统剪贴板，尚未实现 Ditto 式的“粘贴完成后延迟恢复原剪贴板”。

### 文件条目

- 单击文件条目：通过 `shell.showItemInFolder()` 在 Explorer 中定位文件。
- 多文件条目：默认定位第一个文件。
- 双击文件条目：使用文件剪贴板格式写回，再发送 `Ctrl+V`。
- 文件已不存在或被移动时：返回“文件不存在或已被移动”。

### 空白内容显示

历史中保存的是原始内容，界面仅转换预览：

```text
空格 → ␠
Tab  → ⇥
换行 → ↵
```

例如：

```text
␠␠⇥↵
```

不会改变实际粘贴结果。

---

## 🪟 窗口交互与焦点策略

ClipSense 的窗口交互逻辑参考 KeySense 的边缘检测 workflow，并针对剪贴板粘贴场景做了调整：

- 显示面板时使用 `showInactive()`，尽量保持原目标窗口作为粘贴目标；面板支持键盘焦点（搜索/Ctrl+F 直达）。
- 鼠标进入面板时取消隐藏倒计时和推出动画；离开后启动倒计时，结束前再次确认鼠标已离开。
- 顶部 header 静止 32px，鼠标悬停自适应展开至 40px（主进程轮询判定，拖拽区悬停同样可靠）。
- 搜索展开 / 菜单打开时锁定展开态；窗口拖拽结束有 200ms 恢复缓冲，避免判定抖动。
- 双击粘贴由 PasteBridge 在粘贴瞬间原子恢复原目标窗口焦点并注入，双击不收面板（支持连续粘贴）。
- 面板与桌宠窗口通过 koffi 附加 `WS_EX_NOACTIVATE` 样式：鼠标点击不激活、不抢前台，目标窗口自始至终保持焦点。

隐藏状态由两个窗口组成：

```text
mainWindow     主面板，隐藏时完全隐藏
triggerWindow  独立边缘触发条，隐藏后保留在左侧或右侧边缘
```

---

## 🖥️ Windows 多桌面说明

Electron 的 `setVisibleOnAllWorkspaces()` 在 Windows 上不起作用，`alwaysOnTop` 也不等于跨虚拟桌面显示。

当前建议的适配方向是：

```text
用户在哪个虚拟桌面按 Alt+V
  → 获取当前桌面
  → 将 mainWindow / triggerWindow 移到当前桌面
  → 使用 showInactive() 显示
```

真正“固定到所有虚拟桌面”需要 Windows Shell/COM 内部接口，当前尚未纳入 spike，也尚未完成实现和 Windows 实机验证。

---

## 📂 项目结构

```text
clipboard-spike/
├── .github/
│   └── workflows/
│       └── build.yml              # GitHub Actions：编译 + 单元测试（node 24）、Windows 构建、Release
├── Docs/                          # 当前调研与 CHANGELOG（历史需求文档已归档）
├── archive/                       # 按需求独立归档：每个需求含「需求文档」+「原始demo」（本地不同步）
├── scripts/
│   ├── gen-icon.js                # 生成基础图标
│   ├── copy-assets.js             # 渲染层静态资源同步 dist
│   └── create-cartoon-logo.py     # 生成卡通应用/托盘图标
├── src/
│   ├── main/                      # 主进程（TypeScript，编译到 dist/main）
│   │   ├── index.ts               # Electron 入口、IPC、托盘、窗口与焦点样式
│   │   ├── clipboard-monitor.ts   # 剪贴板轮询、分类、去重、置顶与回写
│   │   ├── pin-utils.ts           # 置顶 toggle 与容量裁剪纯函数
│   │   ├── stats.ts               # 统计与等级（按日计数、连击、summarize）
│   │   ├── storage.ts             # 历史与图片持久化、safeStorage 加密
│   │   ├── edge-detector.ts       # 贴边、自动隐藏、推出动画和触发条
│   │   ├── paste-bridge.ts        # koffi FFI（user32）焦点恢复 + SendInput 粘贴注入
│   │   ├── focus-tracker.ts       # 目标窗口焦点跟踪（供粘贴回原窗口）
│   │   ├── pet-manager.ts         # 桌宠窗口与交互决策
│   │   └── modifier-passthrough.ts # Alt 穿透与窗口样式（WS_EX_NOACTIVATE 等）
│   ├── common/
│   │   └── link-utils.ts          # URL 识别（入库时提取 item.links）
│   └── renderer/                  # 渲染层（TypeScript，编译到 dist/renderer）
│       ├── index.html             # 面板页面（含统计弹窗 HUD）
│       ├── main.css               # 面板样式（玻璃拟态 + 圆角阶梯）
│       ├── main.ts                # 搜索、统计弹窗、tab 切换与窗口交互
│       ├── renderer.ts            # 历史条目类型化渲染（置顶分区/类型圆点）
│       ├── i18n.ts                # 国际化字典（中/英）
│       ├── entry-anim.ts          # 条目入场动画
│       ├── dock-anim.ts           # 磁吸辉光（光标邻近感应）
│       ├── preload.ts             # contextBridge 安全桥接
│       ├── app-icon.png           # Windows 应用图标（256×256）
│       └── tray-icon.png          # 托盘图标（16×16）
├── tests/                         # node:test 自动化测试（853 项）
├── README.md
├── package.json
└── package-lock.json
```

---

## 🛠️ 技术栈

| 组件 | 用途 |
|------|------|
| **Electron 28** | 桌面应用框架 |
| **Electron clipboard** | 读取和写入系统剪贴板 |
| **Electron nativeImage** | 图片剪贴板读取与写入 |
| **Electron safeStorage** | 历史数据和图片加密 |
| **Electron shell** | Explorer 文件定位、默认浏览器打开链接 |
| **koffi（FFI）** | 绑定 user32/kernel32：SendInput 粘贴注入、焦点恢复、WS_EX 窗口样式、修饰键等待 |
| **TypeScript 5.9** | 全量 TS 迁移（tsc 编译到 dist，渲染层同构） |
| **node:test** | 853 项自动化测试（主进程纯函数 / DOM 桩 harness / 静态守卫） |
| **electron-builder** | Windows NSIS 安装包构建 |

### IPC 通信架构

```text
渲染进程（renderer）
        ↓
contextBridge（preload.js）
        ↓
主进程（index.js）
        ├── ClipboardMonitor：读取、归档和回写
        ├── HistoryStorage：持久化与加密
        ├── EdgeDetector：窗口显示、隐藏和边缘触发
        ├── FocusTracker：目标窗口焦点记录（粘贴回原窗口）
        └── PasteBridge：焦点恢复 + SendInput 粘贴注入（koffi FFI）
```

主要 IPC：

```text
get-history          获取历史
copy-item            回写指定历史条目
simulate-input      回写指定条目并发送 Ctrl+V
remove-item          删除指定历史条目
open-external        默认浏览器打开链接
open-file-location   在 Explorer 中定位文件
get-file-icon        获取文件图标
focus-search         允许搜索框获得焦点
mouse-enter         通知鼠标进入面板
mouse-leave         通知鼠标离开面板
set-pinned           设置窗口固定状态
get-countdown        查询隐藏倒计时
get-tag-rules        读取自定义标签规则
set-tag-rules        写入自定义标签规则
validate-tag-rule    校验自定义标签正则
toggle-pin           条目置顶 / 取消置顶（上限与豁免在 pin-utils）
stats:summary        统计汇总推送（等级/今日/近 7 日，HUD 弹窗消费）
```

---

## 💾 持久化与安全

数据目录由 Electron 的：

```javascript
app.getPath('userData')
```

决定，典型文件包括：

```text
clipboard-history.json       历史元数据（含置顶标记 pinned / pinnedAt）
clip-images/<id>.bin         独立图片数据
clip-history-config.json     历史上限等配置
clipboard-stats.json         统计与等级数据（按日计数、连击、累计经验）
```

默认历史上限为 `100` 条，可通过托盘菜单调整为：

```text
100 / 200 / 500 / 1000 / 5000
```

当 `safeStorage.isEncryptionAvailable()` 返回可用时，历史元数据和图片数据使用 Electron `safeStorage` 加密。WSL 或没有系统钥匙串的环境可能降级为明文存储并输出警告。

---

## 🔄 GitHub Actions

工作流文件：

```text
.github/workflows/build.yml
```

触发条件：

- `main` / `master` 分支 push
- Pull Request
- `v*` tag

工作内容：

1. Ubuntu runner：安装依赖 → `tsc --noEmit` 类型检查 → `tsc` 编译 → copy-assets → `node --test`（853 项单元测试）。
2. `v*` tag 触发时自动将 tag 版本同步到 `package.json`（保证安装包版本与 Release 一致）。
3. Windows runner 执行 `npm ci` 和 `npm run build:win`。
4. 上传 Windows 构建产物。
5. `v*` tag 自动创建 GitHub Release（附带 NSIS 安装包）。

---

## 🧪 验证

### 自动化测试（853 项）

```bash
npm run build:ts   # tsc 编译 + copy-assets（测试直测 dist 产物）
npm test           # node --test tests/*.test.js
```

覆盖：主进程纯函数（置顶 toggle/容量裁剪/统计等级/标签引擎/桌宠交互决策）、
渲染层 DOM 桩 harness（搜索/分页/置顶分区/tab 切换/入场动画）、静态守卫（CSS 与 IPC 接线）。

### Windows 构建

已在 Windows 环境执行过：

```text
npm run build:win
```

并生成 Windows 安装包。置顶、统计弹窗、桌宠交互与多桌面行为仍需持续进行 Windows 实机回归测试。

### 手动测试建议

- [ ] 文本复制、历史归档和搜索
- [ ] 空格、Tab、换行内容显示与粘贴
- [ ] 富文本粘贴
- [ ] 图片持久化和跨应用粘贴
- [ ] 普通文件、多个文件和 `.exe` 文件粘贴
- [ ] 搜索框输入后双击历史条目
- [ ] 面板不抢目标窗口焦点
- [ ] 左右边缘触发条宽度、圆角和鼠标命中
- [ ] Windows 多虚拟桌面切换与窗口显示
- [ ] 粘贴后是否恢复原系统剪贴板
- [ ] 条目置顶 / 取消置顶 / 上限提示 / 重启保留
- [ ] 统计弹窗三 tab 切换与趋势悬停明细
- [ ] 桌宠显示与菜单互动

---

## ⚠️ 已知限制

| 问题 | 当前状态 |
|------|----------|
| Windows 多虚拟桌面 | 尚未实现真正跨所有桌面显示 |
| 双击粘贴后的剪贴板恢复 | 尚未实现，会暂时覆盖系统剪贴板 |
| `safeStorage` | 无系统钥匙串时降级明文并告警 |
| 图片和富文本 | 已有基础链路，完整跨应用兼容性待实机验证 |
| Explorer / 键盘注入 | 只能在 Windows 实机确认最终行为 |
| WSL GUI | 不作为 Windows 原生行为验证环境 |
| 应用自升级 | 未做安装包签名/哈希校验；下载不支持断点续传；GitHub API 未认证限流 60 次/h/IP（403 自动降级网页通道） |
| 窗口透明度 | header 渐变/搜索框/提示条不随窗口透明度变化（仅列表区域透视）；无贴边倒计时则不触发透视 |
| 透明度架构说明 | 透明度经渲染层 CSS alpha 实现——悬停条目恢复 100% 保证可读性，其余区域随状态衰减 |

---

## 📝 开发计划

- [x] 剪贴板轮询监听
- [x] 文本历史记录和去重
- [x] 历史持久化
- [x] `safeStorage` 加密链路
- [x] 图片独立持久化链路
- [x] 文件条目展示和 Explorer 定位
- [x] 指定历史条目双击粘贴
- [x] 搜索和空白字符可视化
- [x] KeySense 边缘唤出 / 自动隐藏 workflow
- [x] Windows 应用图标和卡通托盘图标
- [x] GitHub Actions Windows 构建 workflow
- [x] 自动打标签（23 类规则）与筛选条
- [x] 标签搜索（`#标签名` 语法 + 标签内容匹配）
- [x] 重复内容计数（×N 角标）
- [x] 贴边抽屉收纳动画与触发条脉冲
- [x] 条目磁吸辉光（光标邻近感应）
- [x] header 可变高度（hover 自适应展开）
- [x] 两段式窗口透明度（固定档可配置 / 倒计时线性至 40% 可透视）
- [x] 透明度滑块调节（固定档 + 穿透档，可拖动或点固定点位）
- [x] item 悬停恢复 100%（渲染层 CSS alpha 架构）
- [x] 应用自升级（GitHub Releases 检测/下载/静默安装，403 限流降级）
- [x] TypeScript 全量迁移与 853 项自动化测试链（node:test）
- [x] 条目置顶（独立分区 / 豁免裁剪 / 上限 10 / 跨重启保留）
- [x] 统计与等级系统（HUD 弹窗：等级充能环 / 今日瓦片 / 近 7 日趋势）
- [x] 统计弹窗交互升级（tab 底部化 / 悬停切换 / 流光滑轨）
- [x] 操作按钮图标化统一 + 条目类型圆点标识
- [x] WS_EX_NOACTIVATE 点击不夺焦修复（koffi 类型自适应）
- [ ] 粘贴后恢复原系统剪贴板
- [ ] Windows 多虚拟桌面适配
- [ ] 完成 Windows 全类型手动回归测试
- [ ] 确定正式产品架构与发布渠道

---

## 📜 许可证

MIT License

## 👥 作者

小M & 爪爪 🐾
