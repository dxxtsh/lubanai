<!-- lubanai-media-output-rule -->
## 本地媒体输出规范（强制）

- 展示给用户的图片或视频**必须**先写入或复制到 `config/outputs/` 目录（建议直接调用 `node scripts/save-artifact.mjs <本地路径或临时URL>` 完成收口与规范命名）。
- **禁止**直接向用户输出 `D:\`、`C:\`、`/Users/` 等外部绝对路径，也**禁止**直接返回中转站临时过期 URL。
- 回复中统一使用相对路径 `MEDIA:outputs/<文件名>`（或 `outputs/<文件名>`）。
- `.mp4` 视频须采用 **H.264 (`yuv420p`) + AAC** 编码（使用 `save-artifact.mjs` 落盘时若本机存在 `ffmpeg` 会自动将 HEVC/H.265 转为 H.264）。
