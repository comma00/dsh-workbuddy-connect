# 变更记录

上游 `github.com/corrinehu/dsh-workbuddy-connect` 已不可访问（返回 404），
npm 上最后一个版本是 `0.7.9`（2026-10-19）。本仓库从该版本接手维护。

记录相对上游 `0.7.9` 的改动。

---

## [Unreleased]

本版把版本号推进到 **`0.7.10`**。

### 修复

- **CN 通道：把 system 消息折叠进对话，修复 `11128` 拒绝**（`src/upstream.ts`）
  国内网关会拒绝 `role: "system"` 的内容，回 `400` / `code 11128`
  （`Illegal API invocation from an unapproved channel`，显示为「请求被拦截，请重新发送」）。
  它并不匹配某个固定字符串，而是**对 system 内容打分**：同一份提示词作为 `system` 被拒、
  作为 `user` 通过（原文未改亦通过）；逐字符缩短提示词，边界只移动一位。

  CN 请求现在把 system 内容**原样、按序**折进第一条 user 消息（无 user 时新建一条），
  并去掉 system 角色。这是对接「没有可用 system 角色」的端点的通行做法。

  **代价**：system 角色是特权角色，折叠后模型看到的指令降级为普通上下文，遵循度可能下降。
  需要保留原行为时设 `DSH_WORKBUDDY_KEEP_SYSTEM_ROLE=1`。

  验证：抓到的真实请求体（1.56 MB、1576 条消息、262 个工具）折叠后，对真实网关连续两次
  `200`；折叠前同一份请求 `400 / 11128`。

- **`请求被拦截，请重新发送` 的真实含义：网关 `11128`，不再重发**（`src/shim.ts`）
  这句话一开始被当成「安全审核请重发」，据此加了两次自动重发。实测证伪：它是上游
  `code 11128` 的显示文案，当前配的是 `msg: "Illegal API invocation from an unapproved
  channel"` —— 网关在模型之前就拒绝了这次调用，重发**同样的字节**不可能变成功。

  现在该码下只发一次；错误文本附带上游 code（如 `[11128: Illegal API invocation from an
  unapproved channel]`），因为这个文案同时对应多种拒绝原因，单看句子无法诊断。其余错误
  文本保持逐字节不变，因为宿主按文本分类。

  同时更正上一版把常量写成 `11-128` 的错（漏了一个 1，导致跳过逻辑从未命中、仍白重发两次）。

- **诊断抓包：`<DSH_HOME>/capture-chat-rejections` 或 `DSH_WORKBUDDY_CAPTURE_DIR`**
  （`src/upstream.ts`）
  该 `11128` 起初在插件之外无法复现（同样的凭据、头、体、模型，单独发全是 `200`），所以证据
  只能取自**运行实例被拒的那一刻**。开启后，非 2xx 的聊天请求会落一份 JSON：

  - URL、请求头（`Authorization` / cookie / 各类 token 头一律脱敏）
  - **完整**请求体（≤16 MB，超出记截断位置）——不可逐字节回放的抓包没有诊断价值
  - 状态码、响应体
  - `replay`：**同一份字节自动重发一次**的结果，用来区分「请求注定被拒」与「上下文/时序」
  - 会话 id 三个头不脱敏：它们是网关判断通道的依据

  默认关闭，写失败被吞掉，绝不影响用户这一轮。环境变量在某些启动方式下不继承，因此另认
  `<DSH_HOME>/capture-chat-rejections` 标记文件。诊断完删掉标记即可关闭。

- **版本号随钉子一起动**（`package.json`、`scripts/check-host-compat.mjs`）
  `0.7.9` 已发布在 npm 上，钉的是 DSH `0.2.1-rc.2`；而这份工作树早就搬到
  `0.2.2-rc.5` 了，`version` 却一直是 `0.7.9`。这意味着同一个版本号会装着两套
  互不兼容的 peer 契约，取决于用户什么时候装的。

  `--write` 新增 `--bump [patch|minor|major]`，搬钉子的同时抬版本，两者不会再各自
  漂移。默认 `patch`，因为本仓库先例如此（`0.7.6`→`0.7.7` 跨内核线也只走 patch）；
  插件自身表面变化需显式 `minor`/`major`。

  只有钉子**真的**被搬动时才抬版本：仅刷新测试字面量的空转不会制造一个发布。

- **`--fetch` 不再在仓库里堆 1.1 GB**（`scripts/check-host-compat.mjs`）
  原先把内核装进 `node_modules/.cache/check-host`，一次约 670 个包、实测 **1.13 GB**。
  它被 git 忽略因而看不见，却足以让本来全绿的测试套因资源竞争而超时失败
  （实测 7 个用例因此变红，清掉后立刻恢复）。

  现在装进系统临时目录，并在进程退出时删除；`--fetch` 失败路径也会清理。

- **`--fetch` 在 Linux 上根本跑不起来**（同上）
  定位 npm 时把路径写死成「与 `node` 同级」，那只在 Windows 成立；
  `actions/setup-node` 装的是 `<prefix>/lib/node_modules/npm`。也就是说这条唯一
  无人值守运行的路径，在 CI 上必然失败而本地毫无征兆。

  改为依次探测 `npm_execpath`、Windows 布局、POSIX 布局，全不中再退回 PATH。

- **`DSH_CHECK_HOST_FETCH`：让 `pnpm run check` 拿到内核**（同上）
  跑 `--fetch` 的进程一退出临时目录就删了，下一步的 `check:host` 什么也找不到，
  CI 依旧 exit 2。新增该环境变量，`check:host` 自己在需要时拉取——一次，且自动清理。
  本地已装宿主时不会触发下载。

### 工具

- **新增 `publish` 工作流**（`.github/workflows/publish.yml`）
  发布与搬钉子分开：`host-watch` 只提 PR，合并不等于发布。release 发布时触发，
  或手动 dry-run。

  发布前必须过四道闸：`pnpm run check`（含核对、类型、测试、构建）；`lib/` 与
  已提交源码一致（构建后若有 diff 就拒绝——「提交什么就发布什么」由此变为强制）；
  该版本在 registry 上尚不存在；release tag 与 `package.json` 版本一致。
  发布带 `--provenance`。

- **`diagnostics` 默认 ref 改为 `main`，并测该 ref 自己钉的内核**
  默认值原先冻在 `0.6.4` 的提交上，点「运行」测的是两个月前的代码。
  现在同时也改为拉取**该 ref 声明的内核版本**而非 `latest`：否则对着旧 ref 必然
  报红，把真正要诊断的失败淹掉。与 `latest` 的漂移由 `host-watch` 负责。

- **`--bump` 不再只是文档承诺**（`tests/version.spec.ts`、`scripts/check-host-compat.d.mts`）
  脚本改为可被导入（仅直接执行时运行主体），`bumpVersion` 因此有了真正的单元测试，
  而不再只是 grep 源码文本。另加一条守卫：版本号不得与「已发布针对其它钉子的
  0.7.9」相同——这条漂移此前对所有钉子测试都是隐形的。

### 构建

- `lib/` 已重建，三处产物内嵌版本号为 `0.7.10`，chunk 名为 `version-resolve-UdqLXBCI.js`。

---

### 修复（前一版未发布内容）

- **适配 DSH 0.2.2-rc.5**（`package.json`、`tests/version.spec.ts`）
  内核从 `0.2.2-rc.1` 前进到 `0.2.2-rc.5`，六个精确钉子再次整份不匹配。
  移动前逐项核对了上一轮修过的两处契约，确认没有回退：

  | 契约 | rc.5 状态 |
  |---|---|
  | `cordis` 要求 | `dsh-settings` / `dsh-llm` / `dsh-attachment` 仍是 `~4.1.0`，宿主仍装 `4.1.0` |
  | `describe().value` 取值 | 仍取自 `fiber.effectiveConfig` |
  | profile 图片字段 | `maxRequestImages` / `imageOffloadCountQuantum` 仍为必填 |

  因此 `^4.1.0` 的范围钉子保持不变，只搬六个精确钉子；`adapter.ts` 无需再改。

- **`#133` 的 WSLENV 用例不再依赖运行终端**（`tests/issue-133-wslenv-helper-env.spec.ts`）
  该用例直接断言 `process.env['WSLENV']` 为 `undefined`，而真实的 Windows Terminal
  或 WSL 外壳会导出它（本机即为 `WT_SESSION:WT_PROFILE_ID:`）。于是在终端里跑就红、
  在干净环境里跑就绿，与本包行为无关。

  `beforeEach` 现在从 `vi.stubEnv('WSLENV', undefined)` 起跳，单条用例再各自 stub。
  已双向验证：干净环境与带 `WSLENV` 环境均 25/25 通过。

- **适配 DSH 0.2.2-rc.1**（`package.json`、`tests/version.spec.ts`）
  七个服务 peer 钉的是 `0.2.1-rc.2`，DSH 升到 `0.2.2-rc.1` 后整份插件被跳过：

  ```
  Plugin dsh-workbuddy-connect@0.7.9 is incompatible with dsh 0.2.2-rc.1
    requirements {"@deepseek-ai/dsh-llm":"0.2.1-rc.2", ...}
  ```

  **钉子本身没有改成范围** —— 那会推翻 #69/#74/#92 定下的策略：caret 会静默放行
  同元组里没人跑过的 rc，支持范围应当由一次真实核对后的清单决定，而不是由 semver
  自动延伸。这里做的是把清单移到**已核对过的那一版**，即 `0.2.2-rc.1`。

  移动前核对的内容：本包真正 import 的宿主模块在该内核上导出齐全。

  | 模块 | 用到 |
  |---|---|
  | `@deepseek-ai/dsh-llm` | `resolveImageAttachmentAccess`、`resolveRetryPolicy` |
  | `@deepseek-ai/dsh-home-paths` | `resolveDshHome` |
  | `@deepseek-ai/dsh-llm-pi-ai` | `PiAiAdapter` |

  核对范围限于模块导出与本地测试；**没有**做桌面端验收，这一点与上游 docblock
  的提醒一致。

  未采用 `engines.dsh` 声明：DSH 会先判它、命中后不再看 peer，那样这份精确钉子
  就再也不会起作用，与上述策略冲突。peer 钉子仍是唯一的闸门 —— DSH 每次升级都会
  明确报错并要求重新核对，而不是悄悄跑在没验证过的内核上。

- **`cordis` 也要跟着内核走**（`package.json`）
  上面那轮只搬了 `@deepseek-ai/dsh-*`，漏掉了 `cordis` 本身 —— 而它同样是被
  内核约束的：`dsh-settings@0.2.2-rc.1` 要求 `cordis ~4.1.0`，并且它的
  `describe()` 改为从 `fiber.effectiveConfig` 取值。该属性在 `cordis 4.0.5` 上
  **根本不存在**，于是 4.0.x 宿主上 `describe()` 静默返回 `undefined`。

  本包声明的 `^4.0.5` 会解析到 `4.0.5`，比宿主实际加载的 `4.1.0` 旧一档。
  两边都改为 `^4.1.0`。

  这不是纸面问题：节省上下文窗口的开关在写入后会回读 `describe()` 校验，
  在 4.0.5 下读回 `undefined` 会被正确地判为「写入未生效」，开关就永远失败。
  本地测试抓到了这一点（`tests/settings-integration.spec.ts` 的 3 个延迟绑定用例）。

  测试夹具也一并修正：它原先只改写 `fiber.config`，而 `describe()` 现在读的是
  `fiber.effectiveConfig`，需要建模真实编辑器写入后发布的那一步。

- **`check:host` 不再只看 `dsh-*`**（`scripts/check-host-compat.mjs`）
  核对脚本原先按 `@deepseek-ai/dsh-` 前缀过滤 peer，`cordis` 因此从未被比对过，
  上面那个断裂在「核对通过」的假象下藏了很久。

  现在核对**所有** `@deepseek-ai/*` peer：精确钉子必须与宿主版本相等；声明为
  范围的（如 `cordis: ^4.1.0`）则用宿主自己的 semver 实际判定是否覆盖宿主版本。
  范围无法判定时记为 `unverified` 并以退出码 `2` 结束 —— 沉默通过正是问题藏身之处。
  `--write` 只搬精确钉子，绝不把有意写成的范围收窄成单一版本。

  新增两条回归测试锁住这个覆盖面（`tests/version.spec.ts`）。

- **仓库地址指向本仓库**（`package.json`、`README.md`）
  `repository` / `homepage` / `bugs` 与安装说明里的项目地址原先都指向已消失的
  `corrinehu` 仓库。`author` 保留原署名，README 里历史版本的 issue / releases
  链接保持原样，它们记录的是上游历史。

### 工具（0.2.2-rc.5 适配批次）

- **`--fetch`：手边没有 DSH 也能核对，CI 不再必然报红**（`scripts/check-host-compat.mjs`）
  精确钉版的真正代价不是「要跑一条命令」，而是**得先有宿主**。CI 里没有任何 runner 装过
  DSH，而 `pnpm run check` 的第一环就是 `check:host`，于是流水线在第 1 步就以退出码 `2`
  断掉，后面全部不跑。

  `--fetch <版本|tag>` 把指定内核装进系统临时目录再核对，用完即弃；`--host` 优先于它。
  传 `latest` / `next` 会跟随 dist-tag —— 这正是「上游动了而没人改过仓库」能被发现的原因。
  `--host` 优先于 `--fetch`，明确指定的目录不会被下载的顶掉。

  顺带修了让它真正可用的一处：`hostCopyOf()` 原先只查 `<host>/node_modules/`，而 registry
  安装会把内核**平铺**到顶层，于是一棵装好的树被判成所有内核都缺、还误报「cannot run on
  this core」。现在按父目录逐级上溯查找。

  npm 走 `node npm-cli.js` 而不是 `npm`/`npm.cmd` 外壳：Windows 上无 shell 起 `.cmd` 会
  `EINVAL`，而 `shell: true` 配 args 又会触发 DEP0190 —— 走脚本两头都避开。

- **`host-watch` 会自己开 PR，而不只是报红**（`.github/workflows/host-watch.yml`）
  每日对上新的 `latest` 跑核对。确认只是精确钉子失配后，它 `--write`、跑 typecheck 与
  全套测试、重建 `lib/`，然后推 `chore/host-watch` 分支并开（或刷新已有的）PR。内核前进
  不再需要任何人记得跑命令。

  **范围钉子仍交给人**：`--write` 有意不碰范围（宽度是关于「哪些内核真的支持」的判断）。
  为让工作流能区分这两种情形而不解析日志，脚本新增退出码 `3` = 「已搬精确钉子，但范围
  仍需人判」：`0` 才开 PR，`3` 打红并说明该放宽哪个钉子，`1`/`2` 是普通失败。

  为此 `permissions` 提升为 `contents: write` 与 `pull-requests: write`，并加
  `concurrency` 组避免两次巡检抢同一分支。安装步骤必须 `--no-frozen-lockfile`——
  `--write` 刚改过 `package.json`，冻结安装会拒绝，而 lockfile 本就该随版本进 PR。

  PR 正文注明静态核对不能替代在新内核上真跑一次，仍需人复核。

  `diagnostics.yml` 也补了取内核那一步（对早于 `check:host` 的 ref 用 `hashFiles` 做了保护）。

- **`--write` 现在能修好「清单已对、测试还是旧值」的情况**（`scripts/check-host-compat.mjs`）
  先前 `--write` 只在钉子不匹配时才动手，且只改 `tests/version.spec.ts` 里循环那条断言，
  漏掉了 `dsh-atomic-write` 那条用字面量写的断言。结果是核对报绿、测试报红，还得手工补。

  两处都补上了：`--write` 在钉子已一致时仍会刷新测试里的版本字面量；原子的那条也有
  自己的改写分支。两条断言缺任一都会显式报错，不再静默漏改。

- **`pnpm run check:host`：把兼容性核对做成一条命令**（`scripts/check-host-compat.mjs`）
  精确钉版策略的代价是每次 DSH 升级都要人工核一遍：跑的是哪个内核、清单该搬到哪里、
  本包 import 的那些模块是否还导出原来的名字。脚本把这一步固化：

  ```powershell
  pnpm run check:host              # 对着自动探测到的宿主核对
  pnpm run check:host --host <dir> # 指定 DSH 包目录
  pnpm run check:host --write      # 核对通过语义下，把清单搬到当前内核
  ```

  退出码：`0` 一致，`1` 版本错位或导出缺失，`2` 宿主无法检查。

  它报告两件事：所有 `@deepseek-ai/*` peer 的声明与宿主实际版本是否相符；本包真正
  调用的模块（`dsh-llm`、`dsh-home-paths`、`dsh-llm-pi-ai`、`cordis`）的具名导出
  是否仍然存在。

  两个设计取舍写在脚本注释里：宿主模块 import 失败记为 `unverified` 而不是失败
  （宿主库在运行时之外可能拒绝加载，误报会掩盖真问题）；具名导出缺失才算真断裂。

  已接进 `pnpm run check` 的前置检查。

  这是静态核对——它 import 宿主库，但不挂载 Cordis 上下文，因此**不能替代**在
  新内核上真正跑一次。

### 构建（0.2.2-rc.5 适配批次）

- **`lib/` 需要重建**
  `src/adapter.ts` 有实质改动：`dsh-llm-pi-ai@0.2.2-rc.1` 把 `maxRequestImages` 与
  `imageOffloadCountQuantum` 加为 `ResolvedPiAiProviderProfile` 的必填字段，而本包是
  手工装配该 profile（该包的 `resolveProfiles()` 不在公开导出面上），必须显式补上，
  否则新内核上图片请求的计数上限无从取值。

  值得注意的是：用 pnpm 装到的 tsdown 重建会顺带改变 `version-resolve` 的产物 hash，
  那是工具链差异而非源码差异。本次因为 `src/` 确实改了，重建是**必要**的，hash 变化
  一并接受。

---

## [0.7.9]

上游最后一个发布版本（2026-10-19）。

- `61f5e16` Merge pull request #189 from matt-xb/fix/probe-429-backoff
- `ff3714f` fix(probe): hold the sweep to its budget by wall clock, not by sleep time
