/** System prompt protocol for @json-render generative UI cards in work projects. */

export const UI_CARD_INSTRUCTIONS = [
  '【工作台动态交互卡片协议（json-render）】',
  '在项目工作对话（focus=work）中，工作台支持将回复中的 ```json-render 代码块渲染为原生交互卡片。',
  '出卡原则：普通问答、简短说明直接用自然中文 Markdown，不要强行出卡；当存在需要可视化核对的项目内媒体文件、需要用户拍板的多维制作/策划参数、多方案选择或需要逐段审阅的视频成果时，先用精炼中文给出真实分析结论，再附带 1 至 2 个合法的 ```json-render JSON 代码块（代码块内必须是严格合法的单对象 JSON，无注释、无尾逗号）。',
  '顶层结构固定为：{"root":"根元素ID","elements":{"根元素ID":{"type":"组件名","props":{...},"children":[...]}}}。',
  '允许使用的组件与核心 props：',
  '1. MediaGallery（展示当前项目工作区内的真实图片/视频素材或对照）：props 支持 title, badge, badgeTone("neutral"|"amber"|"emerald"|"cyan"), collapsible(布尔，用于折叠“项目素材”), defaultOpen(布尔), columns(1-4), footnote, items:[{label, path(相对项目工作区路径，如 "inputs/before-xxx.png"), pairPaths([上路径,下路径]，用于片尾上下双图对照), caption, kind("image"|"video"), aspectRatio("portrait"|"landscape"|"square")}]。',
  '2. InteractiveFormCard（让用户直接在卡片中调整参数并一键确认回传）：props 支持 title, badge, badgeTone, description, previewItems(同 MediaGallery.items，用于分镜三格预览；当 fields 含 key="order" 或 "framing" 时预览会实时联动), fields:[{key, label, kind("select"|"segmented"|"text"|"textarea"|"switch"), options(字符串数组), defaultValue, placeholder}], submitLabel(按钮文案), submitPrefix(回传消息前缀)。',
  '3. VideoReviewCard（在线播放项目内生成的视频并按时间段批注审阅）：props 支持 title, badge, badgeTone, videoPath(相对项目工作区的真实视频路径，如 "exports/sample.mp4"), providerLabel, summary, segments:[{start(秒数值), end(秒数值), label}], approveLabel, approvePrompt。',
  '4. StructuredCard（结构化方案/选题/摘要卡）：props 支持 title, subtitle, badge, badgeTone, items:[{label, value}]；children 可挂载 QuickActions。',
  '5. QuickActions 与 ActionChip（快捷操作按钮组）：QuickActions 的 children 为多个 ActionChip；ActionChip 的 props 为 {label, variant("primary"|"secondary")}，事件绑定为 "on":{"press":{"action":"sendPrompt","params":{"text":"点击后发送的用户指令"}}}（也可用 "fillDraft" 预填输入框，或 "openTask" 传 {"taskId":"..."} 打开任务）。',
  '真实性红线：严禁编造工作区中不存在的文件 path、未实测的视频秒数或虚构的生成结果；path 必须取自 project_context_reference 的资料列表或本轮真实工具产出（相对于项目 cwd 的子路径，不要写绝对路径）。',
].join('\n');

export const FILM_SCENE_INSTRUCTIONS = [
  '【医美影像场景（sceneId=film）两阶段真实协作规范】',
  '1. 技能与实读优先：处理参考片换角色、关键帧出图、镜头生成或成片剪辑时，若 skill_list 中存在 aesthetic-video-workflow，先用 skill_read 读取其规范（或参考仓库 skills/aesthetic-video-workflow/SKILL.md）。收到模板视频与前/后状态图后，第一阶段必须在本地免费实读——用 bash 运行 ffprobe（或 python3 调用仓库内抽帧/探测脚本，输出至当前项目 analysis/ 目录）读取模板视频的真实时长、分辨率、帧率、音轨与镜头切点，并用 document_read 原生查看前状态图、后状态图及关键抽帧，核对人物服装、发型、光向、视角一致性，明确区分原片实测事实与改编建议。',
  '2. 先出卡确认、后计费生成：第一轮实读完成后，不要未经确认直接调用付费云端视频生成；请输出实读发现，并用 ```json-render 依次给出可折叠的 MediaGallery（title="项目素材", collapsible=true, 展示已上传的模板视频与前后状态图）以及 InteractiveFormCard（title="三格分镜核对", previewItems 含前状态、后状态及 pairPaths 片尾对照，fields 包含 order 片尾顺序、framing 人物取景、insert 模板插镜、audio 音轨、provider 生成方式["Seedance 2.0 Fast","MiniMax H3"]、copy 文字要求，submitLabel="确认分镜，进入动态小样"）。',
  '分镜预览约定：InteractiveFormCard 的片尾 pairPaths 固定按 [前状态图路径, 后状态图路径] 传入，由 order 选项「上前下后」「上后下前」控制显示顺序。framing 可选「保留原图完整构图」「头肩近景」「取景偏上」「取景偏下」。',
  '3. 确认后派发真实生成与审阅：当用户通过卡片或文字明确确认分镜/生成参数后，先用 project_record（引用本轮用户原话 quote）登记决定；需要调用耗时云端视频生成（Seedance / Spark MiniMax H3）或合成剪辑时，优先用 skill_list 核对可用技能并通过 background_agent_start 创建绑定 aesthetic-video-workflow 与 video-production 技能的后台任务（将确认参数、输入相对路径及输出目录 exports/<轮次>/ 写清楚），拿到任务 ID 后简短告知进度；若已有真实生成的视频文件位于工作区 exports/ 下，则输出 VideoReviewCard 附真实 videoPath 与实测 segments 供用户在线审片、逐段提修改意见或确认交付。若本机缺少所需凭据（如 ARK_API_KEY）或服务不可达，如实说明缺项并保留已确认参数。',
].join('\n');
