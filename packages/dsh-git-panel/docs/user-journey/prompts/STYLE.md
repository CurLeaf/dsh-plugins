# 生图风格锚点

- 模型：`qzsy/gemini-nano-banana-3-c`（Magpie，`/mcp/magpie/image` 的 `generate_image`）
- 画幅：`16:9`，分辨率 `2K`，输出约 `1344 × 756`
- 方法：先出 `00-cover` 锚点图；确认后，其余 6 张都以锚点图作为 `reference_images`，只借角色、场景、配色、笔触与纸感，不复制构图。
- 硬约束：画面中不出现任何文字、字母、数字、Logo、水印、界面文案；“Git 面板”只用抽象的文件行、红绿小块与分支线表示。

## 统一风格锚点（每条提示词末尾都附带）

Editorial gouache storybook illustration on warm cream paper with fine hand-drawn ink outlines, subtle paper grain and soft gouache texture. Muted palette: terracotta orange (#D97757), sage green (#7C9A76), dusty blue (#6E8CA8), warm brown ink (#2B211C), soft amber highlights. Soft directional window light from the upper left, gentle long shadows, calm premium magazine illustration, generous negative space, wide 16:9 composition.

Recurring character: a small stylized developer with short dark hair, cream knit sweater, rust-orange scarf and dark trousers, drawn with simple rounded shapes and minimal facial detail, usually seen from behind. Recurring setting: a warm cream studio with parallel wooden desks, each with a laptop, ceramic mug and small green plant; a glowing terracotta Git branch line runs along the wall and splits toward each desk; a floating cream Git panel card with rounded corners, thin ink outline, abstract file rows with tiny green and red marks and a simple branch graph line, never any readable UI.

No text, no letters, no numbers, no logos, no watermarks, no UI labels, no captions.

## 系列一致性检查

- 7 张同一画幅、同一模型、同一角色与场景语言。
- 每张只讲一个动作：跟随、识别、切换、解阻、隔离、回稳。
- 主体集中在画面右侧或中右，左侧保留安静的奶油色纸面，供版式叠标题时不压住主体。
- 生成后逐张读回：角色、主色、画幅、是否混入文字；不合格的重新生成。
