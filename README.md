# Magpie DeCache Hook

这是一个 Magpie 网关中间件和插件设置页面。它会在供应商选择后检查客户端协议、供应商 ID 和路由后的模型 ID，并按每家供应商保存的设置修改生成请求。

插件提供三种可以独立启用的策略。显式缓存控制设置 prompt_cache_options.mode 为 explicit，并清除请求中的缓存断点。在支持该模式的 OpenAI 路由上，没有显式断点的请求不会读取或写入提示词缓存。随机缓存键每个逻辑请求生成一个新值，同一次请求的 Magpie 重试会复用它。随机文本标记会改变提示词内容，可能降低前缀复用，也会增加输入 token 并影响回答。

随机缓存键和文本标记都依赖上游处理方式，单独启用时不能保证缓存读写为零。Magpie 的协议转换和上游兼容重试也可能移除相关字段。缓存效果需要结合最终出站请求和上游用量核对。[OpenAI Prompt Caching 指南](https://developers.openai.com/api/docs/guides/prompt-caching/) · [Magpie 网关中间件说明](https://github.com/yetone/magpie/blob/v0.1.7457/docs/subsystems/gateway-middleware.md)

## 安装

在插件目录中执行以下命令。

~~~sh
magpie plugin add .
~~~

也可以从上级目录安装。

~~~sh
magpie plugin add "./Magpie DeCache Hook"
~~~

安装后在 Magpie 的插件页面打开「去缓存」。设置页只申请 `providers:list` 权限，并通过官方 `magpie.read("providers:list")`、`magpie.options.get()` 和 `magpie.options.set()` 接口读取供应商列表及插件设置。页面只展示当前 `providers:list` 返回的供应商，不会把已经保存但宿主当前没有返回的 ID 补到列表中。供应商列表不可用时，已有规则仍保存在 Options 中，页面不会新增离线 ID。[Magpie 官方插件页面实现](https://github.com/magpie-community/plugins/tree/main/packages/day-card)

## 设置

页面采用 Magpie 原生设置页的列表和行布局。左侧列出当前宿主返回的供应商，右侧编辑选中供应商的策略和匹配范围。设置按供应商独立保存。已保存但当前宿主没有返回的供应商规则会保留在 Options 中，页面不显示这些离线或移除的 ID。

新安装的默认值只选择 `openai`，启用显式缓存控制，并对自动识别出的 GPT-5.6 及以上模型生效。随机键和文本标记默认关闭。订阅账号不会通过自动模型识别启用显式缓存控制。

设置项的作用如下。

- **总开关** 控制整个插件。关闭后所有请求原样通过。
- **供应商开关** 控制单个 Magpie 供应商。供应商 ID 会忽略大小写和首尾空格。
- **请求协议** 选择 `responses` 或 `chat`。这里匹配客户端协议。
- **路由后模型** 默认按模型 ID 自动识别。也可以选择指定 ID，按完整名称匹配，忽略大小写。手动列表应填 Magpie 选路后传给 Hook 的模型 ID，可用逗号或换行分隔。Hook 运行后，Magpie 的模型名映射或推理强度变体可能改变最终上游模型 ID。模型白名单会让显式缓存控制尝试匹配这些 ID，包括自定义别名。请先确认上游支持该参数。
- **显式缓存控制** 重建 `prompt_cache_options`，移除输入中的 `prompt_cache_breakpoint`。保留协议可用的 `ttl` 和 Responses 诊断选项。Chat 仅保留 `ttl: "30m"`。
- **随机缓存键** 覆盖请求体的 `prompt_cache_key`。该字段不等同于 Magpie 管理的 HTTP 会话头。
- **随机文本标记** 从本次请求的 UUID 生成随机标记。默认作为独立消息放在输入开头。用户文本前缀模式会尝试识别 JSON、XML、YAML、SQL、CSV 和代码围栏，对疑似结构化输入改用独立消息。识别依赖文本特征，要求逐字保留输入时请选择独立消息。已有用户或助手历史、工具调用、持久 ID、项目引用和服务端会话续接均使用独立消息。
- **也标记服务端会话** 允许对携带 `conversation` 或 `previous_response_id` 的 Responses 请求，以及启用服务端存储的 Responses 请求添加标记。Responses 的 `store` 未设为 `false` 时按启用服务端存储处理。服务端可能保留这些标记，并在后续对话中累积。
- **调试日志** 记录供应商、协议、模型、策略、跳过原因、清理的断点数量，以及所选供应商单独上报的缓存用量。日志省略提示词正文、账号和密钥名称。

自动识别模式仅对名称可识别的 GPT-5.6 及以上模型启用显式控制。新版规则开启的随机键和文本标记适用于所有模型。指定 ID 时，三种策略都受名单限制。可手动添加已确认支持显式控制的别名，Codex 订阅仍跳过显式控制。

每个供应商覆盖项是一份完整规则。它不会继承其他供应商覆盖项中的协议、模型或策略。没有覆盖项的已启用供应商沿用插件的顶层默认值。页面上的「恢复推荐设置」会清除此供应商的协议和模型限制，并将策略设为显式控制开启、随机键和文本标记关闭。

旧版本中出现 `prefixLength` 或 `separateMarker` 且没有 `strategies` 的配置沿用旧组合。编辑策略或标记长度时，设置页会写入 `skipLegacyModels: true`，自动模式继续跳过已知早期模型。可取消勾选「沿用旧版范围」来扩大范围。指定模型名单优先于这项过滤。重新安装时 Magpie 可能保留 Options，清空插件 Options 可以恢复包内默认值。

切换模型模式或供应商时，设置页会暂存未保存的模型名单。保存自动模式后会移除该供应商的名单。保存前会检查宿主配置，写入后会核对回执和读回值。发现冲突时保留本地草稿，重新加载会放弃草稿。宿主接口未提供原子版本检查。手工编辑时请避免仅大小写或首尾空格不同的重复覆盖项，冲突的供应商会跳过处理，设置页会提示修复。

## 请求处理范围

插件只处理匹配的 Responses 和 Chat Completions 生成请求。压缩、计数、其他协议、未选中的供应商和未通过模型筛选的请求都会跳过。`prompt_cache_options.prewarm = true` 和 `generate = false` 的请求也会原样通过。

显式缓存控制会清理请求中的顶层断点、消息内容块、Responses 模板变量输入块、Chat `prediction.content` 和支持断点的工具输出。工具定义、参数字符串及其他业务元数据里的同名字段保持不变。`prompt_cache_retention` 通常会移除。值为 `in_memory` 时会保留，以兼容 Magpie 转换到 Anthropic 时的缓存处理。

当上游拒绝可选字段时，Magpie 可能去除字段后重试，并按供应商和协议记住拒绝结果。订阅后端也可能清除 `prompt_cache_options`。因此本地 Hook 已设置字段，并不能证明字段最终到达第三方，也不能证明缓存读写为零。

## 核验

调试模式输出两类日志。

- `decache` 来自 `onProvider`，说明本次供应商尝试在 Hook 阶段做了哪些修改。
- `decache-usage` 来自异步 `onUsage`，范围是已选供应商的用量记录，包含未命中模型或协议规则的请求。正数表示 Magpie 记录到的读取或写入 token，零值和缺失值显示为 `null`。任一计数为正时 `activity` 为 `observed`，否则为 `unknown`。用量行缺少请求 ID 和客户端协议，无法通过日志顺序关联单次请求。

在 Magpie v0.1.7457 网关中，使用本地模拟上游、三种策略全部开启、独立文本消息并允许服务端标记，观察到以下出站结果。

| 路径 | 显式缓存参数 | 随机键 | 文本标记 |
| --- | --- | --- | --- |
| Responses 或 Chat 同协议转发 | 保留 | 保留 | 保留 |
| Responses 转 Chat | 移除 | 保留 | 转为 system 消息 |
| Chat 转 Responses | 移除 | 保留 | 转入 instructions |
| 同协议上游拒绝显式字段，去掉后重试成功 | 本次重试和下一请求均移除 | 保留 | 保留 |

可以先用启用调试日志的非生产供应商检查规则是否命中，再检查该供应商最终发出的请求。测试缓存效果时要使用目标模型的缓存阈值和同一组足够长的输入。

Responses 用量中可查看 `usage.input_tokens_details.cached_tokens` 和同级 `cache_write_tokens`。Chat Completions 可查看 `usage.prompt_tokens_details.cached_tokens` 和供应商提供的写入计数。字段缺失表示未知。最终结果还应与 Magpie 的用量记录对照。

## 开发检查

~~~sh
npm test
npm pack --dry-run
~~~

插件运行时不需要第三方 Node.js 依赖。`npm test` 使用 Node.js 内置测试运行器。设置页回归测试用 Playwright 启动 Chromium，以本地模拟的 Magpie 页面接口验证配置写入、冲突处理和不同窗口下的布局。

~~~sh
npm ci
npx playwright install chromium
npm run test:ui
~~~

## 许可证

本项目采用 GNU Affero 通用公共许可证第三版，具体条款见 [LICENSE](LICENSE)。
