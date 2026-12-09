# 通风控制器台架取证

设施运维员可以用本项目复核社区养老站和托育点的合成通风控制试次。台架从项目内的样本源码构建一个 Linux ELF 控制器和两个策略库。两种库在整个试次都已加载。试次记录包括实际选中的策略、风机占空比、来源制品及阶段，供验收和复查。站点、工况和阈值仅适用于台架。

## 运行环境

使用 Linux x86-64、Node.js 22.23.4、npm 10.9.9、GCC 12.2.0、GNU Binutils 2.40。项目使用 Node.js 内置模块。测试、构建、运行均可离线执行。当前用户需要能通过 Linux procfs 读取自己创建的直接子进程的映射和内存。工作目录和归档目录使用支持硬链接的本机文件系统。

```sh
npm run build
npm test
npm run acceptance
```

构建同时核对本项目解析的 ELF 标识和符号能与 GNU readelf 对应。每次采集在隔离的临时目录构建和运行项目内的样本，完成后清理。

## 操作

```sh
node src/cli.js inventory
node src/cli.js run --store work --id morning --site nursery --condition normal
node src/cli.js observe --store work --id cold-start --site nursery --condition draft \
  --window 300 --scenario switching
node src/cli.js watch --store work --id cold-start
node src/cli.js watch --store work
node src/cli.js show --store work --id morning
node src/cli.js attest --store work --id morning
node src/cli.js list --store work
node src/cli.js coverage --store work --anchor morning
```

`run` 接收 `nursery` 与 `residence` 两种站点，工况为稳定进风 `normal`、入口冷风 `draft`、风道阻滞 `blocked`。启动阶段和工况稳定后的阶段各记录一次。采集会核对控制器进程身份、执行地址所在映射和函数入口字节。读数中的温度为 0.1 ℃，占空比为百分数。相同 ID 的归档只能提交一次。采集失败通过标准错误返回，试次可以更换 ID 或在无已归档记录时重试。

### 现场主动观察

值班人员可以在控制器持续运行时发起一次现场观察，不必让控制器停下来配合。`observe` 每次请求都有明确的开始、100 至 1000 毫秒的最长等待窗口和返回结果；控制器在窗口期满前必须结束观察，并继续运行以产生后续控制结果。

`--scenario` 指定自建台架要运行的工况，默认为与 `--condition` 同名：

- `normal`、`blocked`：持续稳定的工况，控制器按每个控制节拍重新发布同一个完整控制时刻。
- `draft`：请求恰逢入口冷风切换，稳定读数保持一小段时间后回到原读数与原策略。
- `switching`：控制状态在两个完整时刻之间反复切换。
- `contended`：一次更新在途的时间超过最长允许窗口，窗口内无法取得证据。
- `exiting`：控制器在回答就绪后、发布任何完整时刻前结束。

一次观察只有在能证明当次读数、实际策略和执行映像属于同一个有效观察时刻时才会产生可靠证据。台架中的 `watch_state` 帧用序号标记一个完整控制时刻：写入期间序号为奇数，完成一个时刻后为偶数。观察端只在同一序号、偶数的帧在两次完整读取中逐字节一致，策略指针落在唯一的已加载映像内，且进程身份、映射与函数入口字节都对得上时才接受这个时刻。读数会在冷风切换后短暂跳变再回到原值，但每次发布都会推进序号，因此变化期间的不同事实不会被拼成一次观察。窗口内若没有这样的时刻，返回 `retry`（当前忙而需重试）；控制器已经结束则返回 `ended`。这两类结果都只说明当时没有取得可靠证据，不会作为现场证据使用。

现场观察归档在归档目录的 `observations/` 下，与停点试次文件分开存放。`watch --id ID` 回查一次观察：`evidence` 为 `reliable` 时保留完整时刻、映像与结论，否则显示 `none` 及原因；`watch --store DIR` 按 ID 列出值班时间里取得的观察。相同 ID 在取得可靠证据前可以重试，取得可靠证据后不能再被覆盖。观察结论使用 `vent-observation/1`，以单个完整控制时刻对照同一站点阈值，可用于回查切换事件；日常验收覆盖仍只依据完整的停点试次，已有停点档案不受影响。

试次结论有 `accepted`（通过）、`expected-reserve`（该阻滞工况允许设备使用内置保底策略）和 `review`（待人工复查）。`show` 会核对归档摘要及证据内部一致性。摘要用于检测损坏。`attest` 使用当前台架制品复核历史记录中的映像、符号地址和字节。两种复核的输出各自保留明确的失败原因。

`compare --store DIR --baseline ID --candidate ID` 对同站点、同工况、同制品、同规则两次试次比较可观察差异。动态装载绝对地址用于查证，比较采用映像相对地址和制品身份。`list` 支持 `--after` 游标及 `--limit`。坏记录在列表中可见。`coverage` 基于参照试次的制品和规则版本归集两个站点的验收覆盖。待复查记录继续可见，即使同组另有通过记录。发现无法读取的记录或达到 `--cap` 扫描上限而还有未扫描数据时，覆盖结论为 `undetermined`。

程序的成功结果以 JSON 输出到标准输出，错误输出到标准错误。退出状态 64 表示参数错误，66 表示记录不存在，69 表示控制器已经结束，73 表示编号已占用，75 表示当前忙而需重试，1 表示其他运行错误。通过和待复查均是成功完成并归档的业务结果。`observe` 无论结论如何都会把本次观察归档并输出同一条记录；`retry` 和 `ended` 记录仍以对应的 75 或 69 退出，便于值班脚本区分。
