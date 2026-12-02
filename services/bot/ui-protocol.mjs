/** System prompt protocol for @json-render generative UI cards in work projects. */

export const UI_CARD_INSTRUCTIONS = [
  '【工作台动态交互卡片协议（json-render）】',
  '在项目工作对话（focus=work）中，工作台支持将回复中的 ```json-render 代码块渲染为原生交互卡片。',
  '出卡原则：普通问答、简短说明直接用自然中文 Markdown，不要强行出卡；当存在需要可视化核对的项目内媒体文件、需要用户拍板的多维制作/策划参数、多方案选择或需要逐段审阅的视频成果时，先用精炼中文给出真实分析结论，再附带 1 至 2 个合法的 ```json-render JSON 代码块（代码块内必须是严格合法的单对象 JSON，无注释、无尾逗号）。',
  '顶层结构固定为：{"root":"根元素ID","elements":{"根元素ID":{"type":"组件名","props":{...},"children":[...]}}}。',
  '允许使用的组件与核心 props：',
  '1. MediaGallery（展示当前项目工作区内的真实图片/视频素材或对照）：props 支持 title, badge, badgeTone("neutral"|"amber"|"emerald"|"cyan"), collapsible(布尔，用于折叠“项目素材”), defaultOpen(布尔), columns(1-4), footnote, items:[{label, path(相对项目工作区路径，如 "inputs/before-xxx.png"), pairPaths(可选，用两张图呈现同一画面内的上下布局), caption, kind("image"|"video"), aspectRatio("portrait"|"landscape"|"square")}]。',
  '2. InteractiveFormCard（让用户直接在卡片中调整参数并一键确认回传）：props 支持 title, badge, badgeTone, description, previewItems(同 MediaGallery.items，可按实际镜头数量和顺序展示分镜；当 fields 含 key="order" 或 "framing" 时预览会实时联动), fields:[{key, label, kind("select"|"segmented"|"text"|"textarea"|"switch"), options(字符串数组), defaultValue, placeholder}], submitLabel(按钮文案), submitPrefix(回传消息前缀)。',
  '3. VideoReviewCard（在线播放项目内生成的视频并按时间段批注审阅）：props 支持 title, badge, badgeTone, videoPath(相对项目工作区的真实视频路径，如 "exports/sample.mp4"), providerLabel, summary, segments:[{start(秒数值), end(秒数值), label}], approveLabel, approvePrompt。',
  '4. StructuredCard（结构化方案/选题/摘要卡）：props 支持 title, subtitle, badge, badgeTone, items:[{label, value}]；children 可挂载 QuickActions。',
  '5. QuickActions 与 ActionChip（快捷操作按钮组）：QuickActions 的 children 为多个 ActionChip；ActionChip 的 props 为 {label, variant("primary"|"secondary")}，事件绑定为 "on":{"press":{"action":"sendPrompt","params":{"text":"点击后发送的用户指令"}}}（也可用 "fillDraft" 预填输入框，或 "openTask" 传 {"taskId":"..."} 打开任务）。',
  '真实性红线：严禁编造工作区中不存在的文件 path、未实测的视频秒数或虚构的生成结果；path 必须取自 project_context_reference 的资料列表或本轮真实工具产出（相对于项目 cwd 的子路径，不要写绝对路径）。',
].join('\n');

export const FILM_SCENE_INSTRUCTIONS = [
  '【医美影像场景（sceneId=film）两阶段真实协作规范】',
  '1. 处理医美影像时，先用 skill_list 核对可用技能，如有 aesthetic-video-workflow，用 skill 加载。参考片换角色的第一轮只做素材实读和分镜核对，不提交付费云端视频生成。用 ffprobe 实测模板时长、分辨率、帧率和音轨，按镜头变化抽取关键帧和末镜至当前项目 analysis/，用 document_read 查看抽帧，记录镜头起止、顺序、构图和结尾方式。另用 document_read 查看两张人物状态图，只核对替换人物的外观、光向和视角，不能据此推断模板的镜头数量、顺序或片尾布局。看不清的切点或结尾标为待核。',
  '2. 换角色默认沿用实读到的镜头、节奏、布局和结尾。先给出实读发现，再用 ```json-render 输出可折叠的 MediaGallery（“项目素材”，引用上传回执中的三份素材）和 InteractiveFormCard（“参考片分镜核对”）。previewItems 按模板时间顺序引用实际抽取的关键帧 path，标注对应时间与画面内容。长片可选代表镜头和末镜，并标明省略区间。',
  '原片分镜只在实测上下同屏对照时使用 pairPaths 和 order，传入 [前状态图路径, 后状态图路径]，默认顺序与模板一致。其他布局用对应镜头的完整抽帧。一个 order 会翻转本卡所有 pairPaths；各段布局或顺序不同时，使用各段实际抽帧，或拆成独立卡片。未见上下对照或画面待核时，原片分镜省略 pairPaths 和 order。若用户明确要求新增对照，单列为“改编方案”，标明新增位置、布局和顺序，经确认后制作。',
  'previewItems 的 aspectRatio 取原片实际画幅对应的 portrait、landscape 或 square。fields 只列本次要确认的参数。上下布局可选「上前下后」「上后下前」。framing 会联动同卡所有单图，只有它们共用一种取景时才加此项。混排人物、局部、字幕或图形时保留各镜头原构图。插镜、音轨、文字和生成方式按实际方案出题。',
  '3. 当用户通过卡片或文字确认分镜和制作参数后，用 project_record 引用用户原话登记决定。付费云端视频生成须获得用户对本次生成的明确授权。获准生成动态小样或成片后，用 skill_list 核对可用技能，通过 background_agent_start 将确认参数、真实输入相对路径和 exports/<轮次>/ 输出目录交给绑定 aesthetic-video-workflow 与 video-production 的后台任务，向用户报告任务 ID。真实视频就绪后输出 VideoReviewCard，附上 videoPath 与实测 segments 供逐段审阅。缺少凭据或服务不可达时如实说明并保留已确认参数。',
].join('\n');
