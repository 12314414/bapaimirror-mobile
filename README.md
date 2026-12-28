# 八拍镜 · 手机版

把爱豆的舞台直拍拆成八拍动作卡，在手机上一拍一拍慢慢磨：镜像慢放、单拍 A-B 循环、节拍器、续火花打卡、AI 选曲与对应视频、跟跳视频对比纠错，全部围绕移动端单手操作设计。

## 功能一览

- **舞曲库与拆拍**：导入本地视频（MP4 / H.264，建议 250 MB 以内），Canvas 抽帧生成八拍关键帧，SQLite（sql-wasm）持久化舞曲、动作卡、练习会话与配置，视频和关键帧存 IndexedDB。
- **练习室**：镜像、0.25×–1× 变速、单拍 A-B 循环、跟拍高亮、节拍器与 Tap Tempo、动作要点编辑、难点标记与掌握度。
- **续火花打卡**：按天记录练习，连续打卡形成火花连练天数。
- **AI 能力（通义千问 / 阿里云百炼）**：拆拍动作描述、按偏好选曲推荐、跟跳逐帧纠错；未配置 Key 或网络异常时自动降级为本地算法，功能仍可完整走通。
- **推荐对应视频**：根据推荐关键词搜索 B 站公开舞蹈视频，展示封面、UP 主、时长与播放量，支持应用内嵌播放、浏览器打开、导入练习。
- **容错演示**：内置 11 类异常场景自检（输入、文件、存储、网络、AI 降级、数据、边界、打卡状态等），每类按「原因 → 处理 → 建议」呈现，并在演示前后比对五张业务表的数据完整性快照。

## 目录结构

```
www/                 H5 单页应用（index.html、app-mobile.js、mobile-api.js、icons.js、styles/、vendor/）
android/             Android WebView 壳工程（Gradle 8.7 / compileSdk 34 / minSdk 24）
  app/src/main/java/com/niuniu/bapaimirror/MainActivity.java   原生 JS Bridge 与视频选择
  app/src/main/assets/www/                                     与 www/ 保持同步的打包资源
```

## 安装与运行

1. 使用 Android Studio 或 Gradle 打开 `android/`，执行 `assembleRelease` 生成 APK，安装到 Android 7.0 及以上设备。
2. 若需用自己的签名密钥，设置环境变量 `BAPAIMIRROR_KEYSTORE`、`BAPAIMIRROR_STORE_PWD`、`BAPAIMIRROR_KEY_PWD`，或按项目实际路径调整 `android/app/build.gradle` 的 `signingConfigs.release`。
3. 启动后进入舞曲库，点右下角「+」导入一段本地直拍，确认名称后自动拆成八拍，即可进入练习室。

## 配置 AI Key

本公开仓库**不包含任何 API Key**。如需启用真实 AI：

1. 在阿里云百炼控制台（华北 2 北京地域）创建 `sk-` 开头的 API Key 并充值少量余额；
2. 打开 App →「我的」→「AI 动作描述与纠错」→ 粘贴 Key →「保存 Key」→「测试连接」，显示连通成功即可；
3. 不填 Key 也能使用拆拍、练习、打卡、本地对比与容错演示，仅 AI 描述/推荐/纠错走本地降级。

## 版本演进

| 版本 | 主要变化 |
|---|---|
| v1.0.0 | Android WebView 壳 + H5 原型，SQLite 与本地视频导入 |
| v2.0.0–v2.0.1 | 舞台海报风视觉重做，修复导入表单抽屉关闭后读取空对象、取消选文件 Promise 悬置 |
| v2.1.0 | 胶片颗粒、玻璃高光、续火花打卡与深浅主题 |
| v2.2.0 | 容错演示页（11 类异常）与测试记录文档 |
| v2.3.0 | AI 选曲推荐与想扒清单 |
| v2.4.0–v2.4.3 | 跟跳视频上传与并排同步对比纠错、通义千问模型更新、连接自检、小人启动图标 |
| v2.5.0 | 弹性动效与手势反馈、界面精简、AI 推荐附带对应舞蹈视频与内嵌播放 |

> 说明：本仓库三次提交分别对应三轮迭代结束时的真实源码快照（v2.0.1 / v2.2.0 / v2.5.0），其中 `www/` 分别提取自对应版本的实际 APK，提交记录与上方版本演进表一致。

## 技术与数据

- 前端：原生 HTML/CSS/JavaScript，无构建步骤；`sql-wasm` 提供 SQLite，IndexedDB 存放视频与关键帧 Blob。
- 原生：Android WebView + `BapaimirrorBridge`（文件选择、视频播放、httpGet 代理、返回键拦截、震动反馈）。
- 数据表：`videos`、`beats`、`sessions`、`config`、`self_videos`。

## 许可与隐私

课程作品示例。视频文件仅保存在用户手机本地，不上传服务器；AI 调用仅在用户配置 Key 后向阿里云百炼发起。
