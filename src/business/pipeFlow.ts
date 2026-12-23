/**
 * 工况管线水流：根据 MODEL_UPDATE 判定工况，按 Lines GLB「主管/支管/热水」分组生成流光
 * - 主管（组「主管」）：mesh 名 PL_主管_<工况名>，仅当前工况匹配时流动
 * - 支管（组「支管」）/ 热水（组「热水」）：与工况解耦，仅按 extras.shebei / shebei_and / shebei_or（设备名用 / 分隔）
 * - 流光形态由 FLOW_STYLE 切换，默认 water：等间距流动的定长水团（前沿陡、尾部缓、头部高光），模拟水管里的水流；
 *   可选 comet：亮彗头 + 由粗到细的拖尾。
 * - 流光颜色 = 线材质本色（纯色），不掺白。团内接近不透明盖住管壁，团间几乎透明，明暗对比拉开。
 *   每条路径两根管、同一份 shader：本体（alpha 混合，盖在管壁上）+ 辉光（叠加，按视线弦长做体积感衰减）
 * - 流光路径：line 顶点经 mesh 世界矩阵 → 建筑 pivot 局部，兼容节点任意层级 T/R/S
 */
import '@babylonjs/loaders/glTF'
import { LoadAssetContainerAsync } from '@babylonjs/core/Loading/sceneLoader'
import { Color3 } from '@babylonjs/core/Maths/math.color'
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector'
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer'
import { CreateTube } from '@babylonjs/core/Meshes/Builders/tubeBuilder'
import { Effect } from '@babylonjs/core/Materials/effect'
import { ShaderMaterial } from '@babylonjs/core/Materials/shaderMaterial'
import { Material } from '@babylonjs/core/Materials/material'
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial'
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial'
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial'
import { Constants } from '@babylonjs/core/Engines/constants'
import { Mesh } from '@babylonjs/core/Meshes/mesh'
import { TransformNode } from '@babylonjs/core/Meshes/transformNode'
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh'
import type { AssetContainer } from '@babylonjs/core/assetContainer'
import type { Scene } from '@babylonjs/core/scene'
import { withBase } from '../config/baseUrl'
import type { AppOrchestrator } from '../core/app'
import { getDeviceMetrics, normalizeDeviceName } from './deviceMetrics'
import type { ModelUpdateObject } from '../message/types'

const LINES_MODEL_URL = '/models/广医三院_20261223_Lines.glb'

/** 主管网 GLB 里管壳所在的顶层节点名：流光管半径按这组 mesh 的实际管径自适应 */
const PIPE_SHELL_GROUP_NAME = '管线'
/** 量不到管壳（主管网未加载 / 该段没有管壳）时假定的管壳半径 */
const SHELL_RADIUS_FALLBACK = 0.15
/**
 * 本体管在管壳外留的间隙。管壳不透明且写深度，流光管一旦埋进管壁就会被深度测试整段裁掉。
 * 管壳半径实测有 0.1 / 0.15 / 0.2 / 0.25 / 0.3 好几种，固定半径要么埋住粗管、要么撑粗细管，
 * 所以建管时沿路径逐环量当地管壳半径，再在它外面留这个间隙。
 * 间隙只为躲开深度测试，不宜再加大，否则流光会明显粗过管壳、相邻管叠在一起显得乱
 */
const FLOW_BODY_CLEARANCE = 0.03
/** 量管壳半径时每环发射的射线数（在管截面内均匀分布） */
const SHELL_PROBE_RAYS = 8
/** 管壳半径的合理范围：小于下限视为线贴在管壁上，大于上限视为阀门 / 法兰等管件，都不采用 */
const SHELL_RADIUS_MIN = 0.08
const SHELL_RADIUS_MAX = 0.4
/** 管壳三角面网格哈希的格子边长 */
const SHELL_GRID_CELL = 0.5
/**
 * 辉光管半径 = 本体管半径 × 本值：叠加混合的外发光。
 * 流光是纯色叠加，相邻管的辉光叠在一起只会饱和成本色、不会发白。
 * 截面亮度不是常数，而是按「视线穿过发光气体柱的弦长」从中心向轮廓衰减，
 * 边缘自然透明，看起来是有体积的光而不是贴色的管子。
 * 倍率只比本体略大一圈，避免外发光把管径撑粗
 */
const FLOW_GLOW_RADIUS_SCALE = 1.2
/**
 * 辉光最小屏幕半径（像素）。默认视角下相机距离约 220，零点几的管半径投影不足 1 像素，
 * 所以远处由顶点着色器把辉光管沿法线撑大，让辉光在任何距离都至少有这么大。
 * 取值贴近管壳在远处的投影宽度，避免远景被撑成粗光带
 */
const GLOW_MIN_PX_RADIUS = 2
/**
 * 流光渲染组：晚于管道外壳（组 1），且保留组 0 实体深度
 * → 不被管道遮挡，仍被厂房/设备等实体遮挡
 */
const FLOW_RENDERING_GROUP = 2
/** 管道截面边数 */
const PIPE_TESSELLATION = 12
/** 路径重采样间距（保证 UV 均匀） */
const PATH_RESAMPLE_SPACING = 1.0
/**
 * 流光形态（改这里切换，shader 按 define 编译成对应剖面）：
 * - water：模拟水管里的水流——等间距流动的定长「水团」，团间几乎透明（默认）
 * - comet：彗星拖尾——亮彗头 + 由粗到细的尾巴，管段之间是空的
 * 两种形态的流光长度都是固定的世界长度，与管线长短无关。
 * 颜色规则（两种形态通用）：流光一律用线材质的本色（纯色），只在亮度上起伏，任何地方都不掺白
 */
type FlowStyle = 'water' | 'comet'
const FLOW_STYLE: FlowStyle = 'water'
/**
 * 间距 = 波长（场景单位）：water 为相邻两个水团的弧长距离，comet 为相邻两个彗头的距离，所有管子统一。
 * 多数支管只有 3~20 单位长，这个值要比它们短，否则短管整根同相位、看起来是一个撑满整根管的大流光
 * 原项目为 length/200 段 → 波长约 200
 */
const FLOW_SEGMENT_SPACING = 4.5
/**
 * 流速（场景单位 / 秒）：水团 / 彗头的移动速度。
 * 用户对速度敏感：22 和 7 都被反馈太快，现为一半 3.5，再调以这里的注释为准
 */
const FLOW_SPEED = 2.4
/**
 * 灌入速度（场景单位 / 秒）：工况激活后，水 / 彗星从管线起点涌向终点的速度。
 * 比流速快，几百单位长的主管不用等十几秒才流到末端
 */
const FILL_SPEED = 24
/**
 * water 细纹：空间频率（每个波长几道）与相对流速。
 * 细纹相位 = 频率 × (相对流速 × uHead − 弧长)，uHead 回绕时会整体跳「频率 × 相对流速 × HEAD_WRAP」个周期，
 * 须为整数才能无缝，所以这两个数和 HEAD_WRAP 要一起看
 */
const RIPPLE_FREQ = 3
const RIPPLE_SPEED_RATIO = 2 / 3
/**
 * 水团 / 彗头相位回绕周期（单位：波长，须为整数）。
 * 片元里只取 fract，减掉整数个波长后图案完全不变，但 float 精度不再随时间劣化；
 * 须远大于单根管的最大弧长（主管 541 / 波长 4.5 ≈ 121），否则回绕时「灌入」会重来；
 * water 细纹还要求 RIPPLE_FREQ × RIPPLE_SPEED_RATIO × 本值为整数
 */
const HEAD_WRAP = 256
/** 流光整体强度 */
const FLOW_OPACITY = 1
/** 流光默认色（读不到 line 材质时回退） */
const FLOW_COLOR_FALLBACK = new Color3(0.0235, 0.9647, 0.9333)
/** 线色的最大通道低于它视为近黑（GLB 里的黑线是 #1A1A1A）：这些线的流光走「黑亮」亮面着色 */
const DARK_LINE_LUMA = 0.25

function isUsableColor(c: Color3 | null | undefined): c is Color3 {
  return !!c && c.r + c.g + c.b > 1e-4
}

/** 近黑色的线：黑色在叠加混合下不发光、alpha 混合又只是把管子盖黑，流光改渲染成深色亮面管，高光保持暗灰 */
function isDarkLineColor(c: Color3): boolean {
  return Math.max(c.r, c.g, c.b) < DARK_LINE_LUMA
}

/** 从 line mesh 材质取色：优先 emissive，其次 albedo/diffuse（对齐 GLB 管线黄/绿/青/红/近黑） */
function readLineMeshColor(mesh: AbstractMesh): Color3 {
  const pickFromMaterial = (mat: Material | null | undefined): Color3 | null => {
    if (!mat) return null
    if (mat instanceof MultiMaterial) {
      for (const sub of mat.subMaterials) {
        const c = pickFromMaterial(sub)
        if (c) return c
      }
      return null
    }
    if (mat instanceof PBRMaterial) {
      if (isUsableColor(mat.emissiveColor)) return mat.emissiveColor.clone()
      if (isUsableColor(mat.albedoColor)) return mat.albedoColor.clone()
      return null
    }
    if (mat instanceof StandardMaterial) {
      if (isUsableColor(mat.emissiveColor)) return mat.emissiveColor.clone()
      if (isUsableColor(mat.diffuseColor)) return mat.diffuseColor.clone()
      return null
    }
    return null
  }
  return pickFromMaterial(mesh.material) ?? FLOW_COLOR_FALLBACK.clone()
}

const FLOW_LIGHT_SHADER = 'pipeFlowLight'
/** 自定义顶点属性：xyz = 路径切线（mesh 局部），w = 该环的流光管半径 */
const FLOW_TANGENT_KIND = 'flowTangent'

let flowLightShaderRegistered = false

function ensureFlowLightShader(): void {
  if (flowLightShaderRegistered) return
  flowLightShaderRegistered = true

  Effect.ShadersStore[`${FLOW_LIGHT_SHADER}VertexShader`] = `
precision highp float;
attribute vec3 position;
attribute vec3 normal;
attribute vec2 uv;
attribute vec4 flowTangent;
uniform mat4 world;
uniform mat4 viewProjection;
uniform vec3 cameraPosition;
#ifdef FLOW_PASS_GLOW
uniform float uGlowMinRadiusPerDist;
#endif
varying vec2 vUV;
varying vec3 vPosW;
varying vec3 vNormalW;
varying vec3 vTangentW;
varying vec3 vAxisW;
void main(void) {
  vUV = uv;
  vec4 wp = world * vec4(position, 1.0);
  vNormalW = vec3(world * vec4(normal, 0.0));
  // 本环的管轴点：position 往回退一个管半径（normal 是从轴心指向外的精确法线），片元里用来求精确法线
  vAxisW = vec3(world * vec4(position - normal * flowTangent.w, 1.0));
#ifdef FLOW_PASS_GLOW
  // 远处沿法线撑大：半径不小于 uGlowMinRadiusPerDist * 相机距离（屏幕上恒为若干像素）。
  // flowTangent.w 是本环的管半径（逐环随管壳粗细变化）
  float dist = length(cameraPosition - wp.xyz);
  wp.xyz += normalize(vNormalW) * max(0.0, uGlowMinRadiusPerDist * dist - flowTangent.w);
#endif
  vPosW = wp.xyz;
  vTangentW = vec3(world * vec4(flowTangent.xyz, 0.0));
  gl_Position = viewProjection * wp;
}`

  // 模板里只能嵌字符串：细纹频率 / 相对流速以 GLSL float 字面量注入，和顶部常量保持同源
  const rippleFreq = RIPPLE_FREQ.toFixed(1)
  const rippleSpeed = RIPPLE_SPEED_RATIO.toFixed(6)

  // CreateTube：uv.y 经弧长烘焙后为「弧长 / 波长」，各管水团 / 彗星间距、速度一致
  Effect.ShadersStore[`${FLOW_LIGHT_SHADER}FragmentShader`] = `
precision highp float;
uniform vec3 cameraPosition;
uniform float uHead;
uniform float uReveal;
uniform vec3 uColor1;
uniform float uOpacity;
varying vec2 vUV;
varying vec3 vPosW;
varying vec3 vNormalW;
varying vec3 vTangentW;
varying vec3 vAxisW;

// 彗星剖面（仅 comet 形态使用）：x 为到最近彗头的有向距离（单位波长，正 = 头后方拖尾，负 = 头前方）。
// 头前是圆润的鼻尖，头后按 tau 指数衰减；扣掉半波长处的底值，周期边界恒为 0，无接缝。
float comet(float x, float tailTau, float leadTau) {
  float tau = x > 0.0 ? tailTau : leadTau;
  float floorV = exp(-0.5 / tau);
  return max(0.0, exp(-abs(x) / tau) - floorV) / (1.0 - floorV);
}

void main(void) {
  // 视线投到管截面平面：f = cos(截面内夹角) ∝ 视线穿过发光柱的弦长
  // 正面 1→0（轴线→轮廓），背面 ≤ 0 → 整个剖面为 0，所以只画朝向相机的一半
  vec3 N = normalize(vNormalW);
  vec3 T = normalize(vTangentW);
  vec3 V = normalize(cameraPosition - vPosW);
  vec3 dPerp = V - T * dot(V, T);
  float f = clamp(dot(dPerp, N) / max(length(dPerp), 1e-5), 0.0, 1.0);

  float arc = vUV.y;
  float p = fract(uHead - arc);
#ifdef FLOW_STYLE_COMET
  float x = p < 0.5 ? p : p - 1.0;
  // 首个彗头还没流到的管段不显示：工况激活时彗星从起点依次灌入（+0.25 留出鼻尖）
  if (arc > uReveal + 0.25) discard;

#ifdef FLOW_PASS_GLOW
  // 叠加辉光，全部用线的本色、不掺白：彗头周围的光晕 + 一条细亮芯线拖到尾巴。
  // 峰值不到 1：密集管束处相邻辉光相加也不会整片过曝
  float glow = comet(x, 0.13, 0.07) * pow(f, 2.0) * 0.32
             + comet(x, 0.3, 0.03) * pow(f, 30.0) * 0.48
             + comet(x, 0.035, 0.03) * pow(f, 5.0) * 0.9;
  vec3 add = uColor1 * (glow * uOpacity);
  // ALPHA_ADD = src * srcAlpha + dst：把强度放进 alpha，颜色归一化，等价于叠加 add
  float a = min(max(max(add.r, add.g), add.b), 1.0);
  gl_FragColor = vec4(add / max(a, 1e-4), a);
#else
  // 彗星本体：alpha 混合盖在管壁上（纯叠加在同色的亮管上看不出变化）。
  // 截面从彗头的「整个管径」过渡到拖尾的「中轴细线」→ 尾巴由粗到细；颜色就是线的本色
  float tail = comet(x, 0.16, 0.04);
  float hot = comet(x, 0.045, 0.03);
  float headness = clamp(hot * 1.5, 0.0, 1.0);
  float section = mix(pow(f, 14.0), pow(f, 1.5), headness);
  gl_FragColor = vec4(uColor1, min(tail * section * 1.0 * uOpacity, 1.0));
#endif

#else
  // 灌入：水涌到哪显示到哪。前沿是软边，并带一道略亮的水头；再往后的管段直接剔除
  if (arc > uReveal + 0.1) discard;
  float reveal = 1.0 - smoothstep(uReveal - 0.03, uReveal + 0.08, arc);
  float front = exp(-max(uReveal - arc, 0.0) * 6.0);
  // x：到最近一个水团头部的有向距离（单位波长，正 = 头后方，负 = 头前方）
  float x = p < 0.5 ? p : p - 1.0;
  // 水团：定长包络——前沿在 0.06 波长内起亮，尾部在 0.42 波长内消散，头圆尾长。
  // 团长固定（约 0.48 个波长），与管线长短无关；团间留出更长空隙，明暗对比更强
  float pulse = (1.0 - smoothstep(0.0, 0.42, max(x, 0.0))) * (1.0 - smoothstep(0.0, 0.06, max(-x, 0.0)));
  // 团头高光权重：只提亮，不改色
  float gloss = exp(-abs(x) * 22.0);
  // 细纹：RIPPLE_FREQ 倍频、按 RIPPLE_SPEED_RATIO 倍流速滑行，团内有起伏，画面不呆板
  float rp = 0.5 + 0.5 * sin(6.2831853 * (${rippleFreq} * (${rippleSpeed} * uHead - arc)));
  // 水体亮度：团间几乎透明，团内接近满亮，水团从管壁上跳出来
  float body = 0.02 + pulse * (0.93 + 0.07 * rp);

#ifdef FLOW_DARK_GLOSS
  // ===== 黑亮（近黑色的线）=====
  // 黑色在叠加混合下不发光，所以不走「发光的水」那套，改成一团团深色的亮面水团：
  // 本体仍是线的本色，透明度和普通水团完全一致——团间几乎透明，管道保持模型里本来的样子，不被染黑；
  // 亮度全来自团内的中性高光：宽而软的反光 + 一道细亮的高光条 + 团头一团反光斑
  // 精确法线：由片元到管轴的方向求出，不受截面边数（12 边形）插值棱角的影响，高光条才顺滑
  vec3 Na = normalize(vPosW - vAxisW);
  // 亮面的「光源」取截面上偏上、偏向相机：高光条始终落在朝向相机的上半侧（像映着天光）。
  // 竖管的"上"退化成侧向
  vec3 refUp = vec3(0.0, 1.0, 0.0) - T * T.y;
  refUp = length(refUp) > 0.35 ? normalize(refUp) : normalize(cross(T, V));
  float ndh = clamp(dot(Na, normalize(normalize(refUp * 0.8 + V * 0.45) + V)), 0.0, 1.0);
  float sheen = pow(ndh, 12.0);
  float streak = pow(ndh, 70.0);
  float fill = pow(f, 1.35);
  float core = pow(f, 6.0);
#ifdef FLOW_PASS_GLOW
  // 叠加：高光条的光晕 + 团头反光斑的光晕，都只跟着水团走。
  // 黑管本身不发光，高光只留一层淡灰，避免看起来像银白亮管
  vec3 add = (vec3(0.45, 0.47, 0.5) * streak * pulse * 0.14
            + vec3(0.55) * gloss * pow(ndh, 26.0) * pulse * 0.18) * reveal * uOpacity;
  float a = min(max(max(add.r, add.g), add.b), 1.0);
  gl_FragColor = vec4(add / max(a, 1e-4), a);
#else
  // 本体：深黑打底，高光只出现在团内；alpha 低于彩色水团，避免把黑管盖成一条亮灰带
  vec3 col = uColor1 * 0.28
           + vec3(0.025, 0.027, 0.03) * sheen * pulse
           + vec3(0.38, 0.4, 0.43) * streak * (0.35 * pulse + 0.65 * gloss) * (0.8 + 0.2 * rp)
           + vec3(0.42) * gloss * pow(ndh, 26.0) * 0.2 * pulse;
  gl_FragColor = vec4(col, min(body * (0.7 * fill + 0.1 * core) * reveal * uOpacity, 1.0));
#endif
#else
#ifdef FLOW_PASS_GLOW
  // 叠加辉光跟着水团走，全部用线的本色、不掺白：
  // 团周柔光 + 中轴亮线 + 团头一道更亮的同色高光 + 灌入水头
  float glow = pulse * pow(f, 2.0) * 0.28
             + pulse * pow(f, 24.0) * 0.42
             + gloss * pow(f, 6.0) * 0.7
             + front * pow(f, 3.0) * 0.65;
  vec3 add = uColor1 * (glow * reveal * uOpacity);
  // ALPHA_ADD = src * srcAlpha + dst：把强度放进 alpha，颜色归一化，等价于叠加 add
  float a = min(max(max(add.r, add.g), add.b), 1.0);
  gl_FragColor = vec4(add / max(a, 1e-4), a);
#else
  // 水体：alpha 混合盖在管壁上（纯叠加在同色的亮管上看不出变化）。
  // 截面大部分不透明盖住管壁本色，只在轮廓留一点衰减；颜色就是线的本色，不掺白
  float fill = pow(f, 1.05);
  float core = pow(f, 5.0);
  gl_FragColor = vec4(uColor1, min(body * (0.94 * fill + 0.06 * core) * reveal * uOpacity, 1.0));
#endif
#endif
#endif
}`
}

/** Lines GLB 顶层分组 */
const MAIN_GROUP_NAME = '主管'
const BRANCH_GROUP_NAME = '支管'
const HOT_WATER_GROUP_NAME = '热水'

/** 工况判定设备（与图4 / guangyi_model-update.json objectName 对齐） */
const CV_1 = 'BIM_调节阀_1_双工况'
const CV_2 = 'BIM_调节阀_2_双工况'
const CV_3 = 'BIM_调节阀_3_双工况'
const CV_4 = 'BIM_调节阀_4_双工况'
const CV_5 = 'BIM_调节阀_5_双工况'
const CV_6 = 'BIM_调节阀_6_双工况'
const SV_7 = 'BIM_开关阀_7_双工况'
const SV_8 = 'BIM_开关阀_8_双工况'
const SV_9 = 'BIM_开关阀_9_双工况'
const HOST_BASE = 'BIM_主机_1_基载'
const HOST_ICE_1 = 'BIM_主机_2_双工况1'
const HOST_ICE_2 = 'BIM_主机_3_双工况2'
/** 供热列「反冷冻泵」→ 数据源为风冷热泵主机 */
const HOST_HEAT_4 = 'BIM_主机_4_风冷热泵'
const HOST_HEAT_5 = 'BIM_主机_5_风冷热泵'
const HOST_HEAT_6 = 'BIM_主机_6_风冷热泵'
const PUMP_BASE = 'BIM_冷冻泵_1_基载'
const PUMP_ICE_6 = 'BIM_冷冻泵_6_乙二醇'
const PUMP_ICE_7 = 'BIM_冷冻泵_7_乙二醇'

type DeviceKind = 'pump' | 'switchValve' | 'controlValve' | 'host'

type RuleCheck =
  | { type: 'allClosed'; devices: string[]; kind: DeviceKind }
  | { type: 'atLeastOneOpen'; devices: string[]; kind: DeviceKind }
  | { type: 'open'; device: string; kind: DeviceKind }
  | { type: 'closed'; device: string; kind: DeviceKind }

interface WorkingConditionRule {
  lineName: string
  checks: RuleCheck[]
}

/** 主管 mesh 后缀 / 工况名（与 PL_主管_<name> 一致） */
export const WORKING_CONDITION_LINE_NAMES = [
  '蓄冰+基载供冷',
  '蓄冰机组单独供冷',
  '蓄冰槽单独供冷',
  '联合供冷',
  '供热',
] as const

type WorkingConditionLineName = (typeof WORKING_CONDITION_LINE_NAMES)[number]

/**
 * 图4 工况矩阵：
 * - 开 / 工作 → open / atLeastOneOpen
 * - 空单元格 → closed / allClosed
 * - 调节 → 不校验
 * 顺序：约束更严的工况优先
 */
const WORKING_CONDITION_RULES: WorkingConditionRule[] = [
  {
    lineName: '蓄冰+基载供冷',
    checks: [
      { type: 'atLeastOneOpen', devices: [CV_1, CV_2], kind: 'controlValve' },
      { type: 'allClosed', devices: [CV_3, CV_4], kind: 'controlValve' },
      { type: 'closed', device: CV_5, kind: 'controlValve' },
      { type: 'open', device: CV_6, kind: 'controlValve' },
      { type: 'atLeastOneOpen', devices: [SV_8, SV_9], kind: 'switchValve' },
      { type: 'closed', device: SV_7, kind: 'switchValve' },
      { type: 'allClosed', devices: [HOST_HEAT_4, HOST_HEAT_5, HOST_HEAT_6], kind: 'host' },
      { type: 'atLeastOneOpen', devices: [HOST_ICE_1, HOST_ICE_2], kind: 'host' },
      { type: 'open', device: HOST_BASE, kind: 'host' },
      { type: 'atLeastOneOpen', devices: [PUMP_ICE_6, PUMP_ICE_7], kind: 'pump' },
      { type: 'open', device: PUMP_BASE, kind: 'pump' },
    ],
  },
  {
    lineName: '蓄冰机组单独供冷',
    checks: [
      { type: 'allClosed', devices: [CV_1, CV_2], kind: 'controlValve' },
      { type: 'atLeastOneOpen', devices: [CV_3, CV_4], kind: 'controlValve' },
      { type: 'open', device: CV_5, kind: 'controlValve' },
      { type: 'closed', device: CV_6, kind: 'controlValve' },
      { type: 'atLeastOneOpen', devices: [SV_8, SV_9], kind: 'switchValve' },
      { type: 'closed', device: SV_7, kind: 'switchValve' },
      { type: 'allClosed', devices: [HOST_HEAT_4, HOST_HEAT_5, HOST_HEAT_6], kind: 'host' },
      { type: 'atLeastOneOpen', devices: [HOST_ICE_1, HOST_ICE_2], kind: 'host' },
      { type: 'closed', device: HOST_BASE, kind: 'host' },
      { type: 'atLeastOneOpen', devices: [PUMP_ICE_6, PUMP_ICE_7], kind: 'pump' },
      { type: 'closed', device: PUMP_BASE, kind: 'pump' },
    ],
  },
  {
    lineName: '蓄冰槽单独供冷',
    checks: [
      // Vg1 / Vg2 / 蓄冰水泵 = 调节 → 不校验
      { type: 'open', device: CV_5, kind: 'controlValve' },
      { type: 'closed', device: CV_6, kind: 'controlValve' },
      { type: 'allClosed', devices: [SV_8, SV_9], kind: 'switchValve' },
      { type: 'open', device: SV_7, kind: 'switchValve' },
      { type: 'allClosed', devices: [HOST_HEAT_4, HOST_HEAT_5, HOST_HEAT_6], kind: 'host' },
      { type: 'allClosed', devices: [HOST_ICE_1, HOST_ICE_2], kind: 'host' },
      { type: 'closed', device: HOST_BASE, kind: 'host' },
      { type: 'closed', device: PUMP_BASE, kind: 'pump' },
    ],
  },
  {
    lineName: '联合供冷',
    checks: [
      // Vg1~Vg4 = 调节 → 不校验
      { type: 'atLeastOneOpen', devices: [SV_8, SV_9], kind: 'switchValve' },
      { type: 'closed', device: SV_7, kind: 'switchValve' },
      { type: 'allClosed', devices: [HOST_HEAT_4, HOST_HEAT_5, HOST_HEAT_6], kind: 'host' },
      { type: 'atLeastOneOpen', devices: [HOST_ICE_1, HOST_ICE_2], kind: 'host' },
      { type: 'open', device: HOST_BASE, kind: 'host' },
      { type: 'atLeastOneOpen', devices: [PUMP_ICE_6, PUMP_ICE_7], kind: 'pump' },
      { type: 'open', device: PUMP_BASE, kind: 'pump' },
    ],
  },
  {
    lineName: '供热',
    checks: [
      { type: 'allClosed', devices: [CV_1, CV_2, CV_3, CV_4, CV_5, CV_6], kind: 'controlValve' },
      { type: 'allClosed', devices: [SV_7, SV_8, SV_9], kind: 'switchValve' },
      { type: 'atLeastOneOpen', devices: [HOST_HEAT_4, HOST_HEAT_5, HOST_HEAT_6], kind: 'host' },
      { type: 'allClosed', devices: [HOST_ICE_1, HOST_ICE_2], kind: 'host' },
      { type: 'closed', device: HOST_BASE, kind: 'host' },
      { type: 'allClosed', devices: [PUMP_ICE_6, PUMP_ICE_7], kind: 'pump' },
      { type: 'closed', device: PUMP_BASE, kind: 'pump' },
    ],
  },
]

function isKnownCondition(name: string): name is WorkingConditionLineName {
  return (WORKING_CONDITION_LINE_NAMES as readonly string[]).includes(name)
}

/** 从主管 mesh 名解析工况：PL_主管_<工况名> */
function conditionKeyFromMainMeshName(meshName: string): string | null {
  const marker = 'PL_主管_'
  const idx = meshName.indexOf(marker)
  if (idx >= 0) {
    const key = meshName.slice(idx + marker.length).trim()
    if (isKnownCondition(key)) return key
  }
  for (const key of WORKING_CONDITION_LINE_NAMES) {
    if (meshName.includes(key)) return key
  }
  return null
}

export interface PipeFlowApi {
  applyFromUpdate: (objects: ModelUpdateObject[]) => void
  refreshAll: () => void
  getActiveLineName: () => string | null
  setDebugLine: (lineName: string | null) => void
  getLineNames: () => string[]
  setMainModelVisible: (visible: boolean) => void
  /** 设备模式等场景：强制隐藏/恢复流光（隐藏时忽略工况匹配） */
  setFlowVisible: (visible: boolean) => void
  isFlowVisible: () => boolean
  dispose: () => void
}

function readMetric(metrics: Record<string, string | number>, name: string): number | null {
  if (name in metrics) return Number(metrics[name])
  for (const [key, value] of Object.entries(metrics)) {
    if (key.startsWith(name)) return Number(value)
  }
  return null
}

/**
 * 设备开/运行判定字段（工况与支管共用）
 * - eq1：任一字段 === 1
 * - anyNonZero：任一字段 !== 0
 * - gt0First：按 fields 顺序取第一个有值的字段，判定 > 0
 */
type DeviceOpenMetricRule =
  | { match: RegExp; mode: 'eq1'; fields: string[] }
  | { match: RegExp; mode: 'anyNonZero'; fields: string[] }
  | { match: RegExp; mode: 'gt0First'; fields: string[] }

const DEVICE_OPEN_METRIC_RULES: DeviceOpenMetricRule[] = [
  { match: /加药装置/, mode: 'anyNonZero', fields: ['加药泵1运行', '加药泵2运行'] },
  { match: /开关阀|压差旁通阀/, mode: 'eq1', fields: ['开到位状态'] },
  { match: /卧式风柜|调节阀/, mode: 'gt0First', fields: ['阀门开度', '阀门开度反馈'] },
  { match: /主机/, mode: 'eq1', fields: ['运行状态', '整机组运行状态'] },
  { match: /射流风机/, mode: 'eq1', fields: ['运行状态'] },
  { match: /冷却泵|冷却塔|冷冻泵|放冷泵|热水泵|二次泵/, mode: 'eq1', fields: ['运行信号'] },
]

function evalDeviceOpenRule(
  metrics: Record<string, string | number>,
  rule: DeviceOpenMetricRule,
): boolean {
  if (rule.mode === 'eq1') {
    return rule.fields.some((f) => readMetric(metrics, f) === 1)
  }
  if (rule.mode === 'anyNonZero') {
    return rule.fields.some((f) => Number(readMetric(metrics, f) ?? 0) !== 0)
  }
  for (const f of rule.fields) {
    const v = readMetric(metrics, f)
    if (v !== null) return v > 0
  }
  return false
}

/** 按设备名匹配开/运行字段（工况判定与支管联通共用） */
function isDeviceOpen(deviceName: string): boolean {
  const metrics = getDeviceMetrics(deviceName)
  if (!metrics) return false
  const name = normalizeDeviceName(deviceName)
  for (const rule of DEVICE_OPEN_METRIC_RULES) {
    if (rule.match.test(name)) return evalDeviceOpenRule(metrics, rule)
  }
  return false
}

/** 工况判定：与支管共用 DEVICE_OPEN_METRIC_RULES */
function passesCheck(check: RuleCheck): boolean {
  if (check.type === 'open') return isDeviceOpen(check.device)
  if (check.type === 'closed') return !isDeviceOpen(check.device)
  if (check.type === 'allClosed') {
    return check.devices.every((name) => !isDeviceOpen(name))
  }
  return check.devices.some((name) => isDeviceOpen(name))
}

export function resolveWorkingConditionLineName(): string | null {
  for (const rule of WORKING_CONDITION_RULES) {
    if (rule.checks.every(passesCheck)) return rule.lineName
  }
  return null
}

type BranchMode = 'and' | 'or'

interface BranchBinding {
  mode: BranchMode
  devices: string[]
}

/** 支管绑定设备联通判断（与工况共用判定字段） */
function isBoundDeviceConnected(deviceName: string): boolean {
  return isDeviceOpen(deviceName)
}

function parseDeviceList(raw: string): string[] {
  return String(raw)
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseBranchBinding(extras: Record<string, unknown> | null | undefined): BranchBinding | null {
  if (!extras) return null
  const orRaw = extras.shebei_or
  if (typeof orRaw === 'string' && orRaw.trim()) {
    return { mode: 'or', devices: parseDeviceList(orRaw) }
  }
  const andRaw = extras.shebei_and ?? extras.shebei
  if (typeof andRaw === 'string' && andRaw.trim()) {
    return { mode: 'and', devices: parseDeviceList(andRaw) }
  }
  return null
}

function isBranchBindingConnected(binding: BranchBinding | null): boolean {
  if (!binding || !binding.devices.length) return false
  if (binding.mode === 'or') return binding.devices.some(isBoundDeviceConnected)
  return binding.devices.every(isBoundDeviceConnected)
}

function hasBranchExtras(obj: Record<string, unknown> | null | undefined): boolean {
  if (!obj) return false
  return !!(obj.shebei || obj.shebei_and || obj.shebei_or)
}

function getNodeExtras(node: { metadata?: unknown; name?: string }): Record<string, unknown> {
  const md = node.metadata as Record<string, unknown> | undefined
  if (!md) return {}
  if (hasBranchExtras(md)) return md
  const gltf = md.gltf as { extras?: Record<string, unknown> } | undefined
  if (gltf?.extras) return gltf.extras
  if (md.extras && typeof md.extras === 'object') return md.extras as Record<string, unknown>
  return md
}

/** 从 GLB JSON chunk 读取节点 extras（比 runtime metadata 更可靠） */
async function loadGltfNodeExtrasByName(url: string): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>()
  try {
    const res = await fetch(url)
    if (!res.ok) return map
    const buf = new Uint8Array(await res.arrayBuffer())
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const jsonLen = view.getUint32(12, true)
    const jsonText = new TextDecoder().decode(buf.subarray(20, 20 + jsonLen))
    const json = JSON.parse(jsonText) as {
      nodes?: Array<{ name?: string; extras?: Record<string, unknown> }>
    }
    for (const node of json.nodes ?? []) {
      if (!node.name || !node.extras) continue
      map.set(node.name, node.extras)
      // Babylon 偶发把 `.` 变成 `_`
      map.set(node.name.replace(/\./g, '_'), node.extras)
    }
  } catch (err) {
    console.warn('[pipeFlow] failed to parse glTF extras', err)
  }
  return map
}

function resolveLineExtras(
  mesh: AbstractMesh,
  extrasByName: Map<string, Record<string, unknown>>,
): Record<string, unknown> {
  const fromMeta = getNodeExtras(mesh)
  if (hasBranchExtras(fromMeta)) return fromMeta
  const byName =
    extrasByName.get(mesh.name) ||
    extrasByName.get(mesh.name.replace(/_/g, '.')) ||
    extrasByName.get(mesh.name.replace(/\./g, '_'))
  return byName ?? fromMeta
}

function classifyLineKind(name: string): 'main' | 'branch' | null {
  if (name.includes('主管')) return 'main'
  // 支管 / 热水系统线：同一套 shebei_* 联通逻辑
  if (name.includes('支管') || name.includes('热水')) return 'branch'
  return null
}

/**
 * 抽取线段；若传入 localToSpace（通常为 inv(pivotWorld)*meshWorld），
 * 则顶点变到该空间（建筑 pivot 局部），避免丢失节点 translation/rotation/scale。
 */
function extractLinePaths(mesh: AbstractMesh, localToSpace?: Matrix | null): number[][] {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind)
  const indices = mesh.getIndices()
  if (!positions || !indices?.length) return []

  const tmp = new Vector3()
  const mapPoint = (i: number): [number, number, number] => {
    const x = positions[i * 3]!
    const y = positions[i * 3 + 1]!
    const z = positions[i * 3 + 2]!
    if (!localToSpace) return [x, y, z]
    Vector3.TransformCoordinatesFromFloatsToRef(x, y, z, localToSpace, tmp)
    return [tmp.x, tmp.y, tmp.z]
  }

  const paths: number[][] = []
  for (let i = 0; i + 1 < indices.length; i += 2) {
    const a = mapPoint(indices[i]!)
    const b = mapPoint(indices[i + 1]!)
    paths.push([a[0], a[1], a[2], b[0], b[1], b[2]])
  }
  return paths
}

/** mesh 局部 → pivot 局部：inv(pivotWorld) * meshWorld */
function meshLocalToPivotMatrix(
  mesh: AbstractMesh,
  pivot: TransformNode | null,
): Matrix {
  mesh.computeWorldMatrix(true)
  const meshWorld = mesh.getWorldMatrix()
  if (!pivot) return meshWorld.clone()
  pivot.computeWorldMatrix(true)
  return Matrix.Invert(pivot.getWorldMatrix()).multiply(meshWorld)
}

function keyPoint(x: number, y: number, z: number): string {
  // 精度过低会把转角两侧点合并，导致折线缺角
  return `${x.toFixed(4)},${y.toFixed(4)},${z.toFixed(4)}`
}

function flatToVectors(flat: number[]): Vector3[] {
  const pts: Vector3[] = []
  for (let i = 0; i + 2 < flat.length; i += 3) {
    pts.push(new Vector3(flat[i], flat[i + 1], flat[i + 2]))
  }
  return pts
}

/** 按 line 索引方向（a→b）拼接折线，保持流向 */
function stitchPolylines(segments: number[][]): number[][] {
  type Pt = [number, number, number]
  const outAdj = new Map<string, { pos: Pt; next: string[] }>()
  const inDegree = new Map<string, number>()

  const ensure = (x: number, y: number, z: number): string => {
    const k = keyPoint(x, y, z)
    if (!outAdj.has(k)) {
      outAdj.set(k, { pos: [x, y, z], next: [] })
      inDegree.set(k, 0)
    }
    return k
  }

  for (const s of segments) {
    const ka = ensure(s[0]!, s[1]!, s[2]!)
    const kb = ensure(s[3]!, s[4]!, s[5]!)
    if (ka === kb) continue
    outAdj.get(ka)!.next.push(kb)
    inDegree.set(kb, (inDegree.get(kb) ?? 0) + 1)
  }

  const usedEdge = new Set<string>()
  const edgeKey = (a: string, b: string): string => `${a}>${b}`
  const polylines: number[][] = []

  const walk = (start: string): void => {
    const line: number[] = []
    let cur = start
    const pushPos = (k: string): void => {
      const p = outAdj.get(k)!.pos
      line.push(p[0], p[1], p[2])
    }
    pushPos(cur)

    while (true) {
      const node = outAdj.get(cur)!
      let nxt: string | null = null
      for (const cand of node.next) {
        if (usedEdge.has(edgeKey(cur, cand))) continue
        nxt = cand
        break
      }
      if (!nxt) break
      usedEdge.add(edgeKey(cur, nxt))
      cur = nxt
      pushPos(cur)
    }

    if (line.length >= 6) polylines.push(line)
  }

  const keys = [...outAdj.keys()]
  for (const k of keys) {
    if ((inDegree.get(k) ?? 0) === 0 && outAdj.get(k)!.next.some((n) => !usedEdge.has(edgeKey(k, n)))) {
      walk(k)
    }
  }
  for (const k of keys) {
    for (const n of outAdj.get(k)!.next) {
      if (!usedEdge.has(edgeKey(k, n))) walk(k)
    }
  }

  return polylines.length ? polylines : segments
}

function cleanPath(pts: Vector3[], minDist = 0.001): Vector3[] {
  if (pts.length < 2) return pts
  const out: Vector3[] = [pts[0]!]
  for (let i = 1; i < pts.length; i++) {
    if (Vector3.Distance(pts[i]!, out[out.length - 1]!) >= minDist) out.push(pts[i]!)
  }
  if (out.length === 1) out.push(pts[pts.length - 1]!)
  return out
}

function pathLength(pts: Vector3[]): number {
  let len = 0
  for (let i = 1; i < pts.length; i++) {
    len += Vector3.Distance(pts[i - 1]!, pts[i]!)
  }
  return len
}

/**
 * 去掉近共线中间点，只保留端点与真实转角。
 * 共线噪声会让 Path3D 切线抖动，CreateTube 截面就会斜切。
 */
function collapseColinear(pts: Vector3[], cosThresh = 0.9995): Vector3[] {
  const cleaned = cleanPath(pts)
  if (cleaned.length <= 2) return cleaned

  const out: Vector3[] = [cleaned[0]!]
  for (let i = 1; i < cleaned.length - 1; i++) {
    const prev = out[out.length - 1]!
    const cur = cleaned[i]!
    const next = cleaned[i + 1]!
    const d0 = cur.subtract(prev)
    const d1 = next.subtract(cur)
    if (d0.lengthSquared() < 1e-12 || d1.lengthSquared() < 1e-12) continue
    d0.normalize()
    d1.normalize()
    // 同向近共线：跳过中间点
    if (Vector3.Dot(d0, d1) >= cosThresh) continue
    out.push(cur)
  }
  out.push(cleaned[cleaned.length - 1]!)
  return cleanPath(out)
}

/**
 * 沿折线分段加密：必须保留全部原顶点（尤其转角），
 * 只在相邻两点之间按 spacing 插点。
 */
function resamplePathEvenly(pts: Vector3[], spacing: number): Vector3[] {
  const cleaned = cleanPath(pts)
  if (cleaned.length < 2) return cleaned

  const step = Math.max(spacing, 1e-4)
  const out: Vector3[] = [cleaned[0]!.clone()]

  for (let i = 1; i < cleaned.length; i++) {
    const a = cleaned[i - 1]!
    const b = cleaned[i]!
    const dist = Vector3.Distance(a, b)
    if (dist < 1e-8) continue
    const divisions = Math.max(1, Math.ceil(dist / step))
    for (let d = 1; d < divisions; d++) {
      out.push(Vector3.Lerp(a, b, d / divisions))
    }
    out.push(b.clone())
  }

  return out
}

/**
 * 重写 CreateTube 顶点数据（Ribbon 默认值不适合流光）：
 * - UV.x：环向 0~1
 * - UV.y：路径弧长 / spacing（同一环恒定）。Ribbon 默认按「相邻环实际边长」算 V，
 *   拐角截面一斜，同一环上 V 就不一致，亮带会被拧成尖头/凹尾
 * - 法线：精确指向管轴外。CreateTube 的法线随三角面绕序，这里与绕序无关，
 *   shader 靠 dot(N, V) 的正负区分朝向相机的一半
 * - flowTangent：xyz = 路径切线，shader 用来把视线投影到管截面平面；w = 本环管半径，辉光管远处撑大时用
 *
 * 顶点排布：CreateTube → CreateRibbon(closePath: true)，按环依次排列，每环 tessellation+1 个顶点
 */
function bakeTubeFlowAttributes(
  tube: Mesh,
  path: Vector3[],
  ringRadii: ArrayLike<number>,
  tessellation: number,
  spacing: number,
): void {
  const positions = tube.getVerticesData(VertexBuffer.PositionKind)
  const uvs = tube.getVerticesData(VertexBuffer.UVKind)
  if (!positions?.length || !uvs?.length || path.length < 2) return

  const pathCount = path.length
  const arc: number[] = [0]
  const pathTangents = new Float32Array(pathCount * 3)
  for (let i = 1; i < pathCount; i++) {
    arc.push(arc[i - 1]! + Vector3.Distance(path[i - 1]!, path[i]!))
  }
  for (let i = 0; i < pathCount; i++) {
    const dir = path[Math.min(i + 1, pathCount - 1)]!.subtract(path[Math.max(i - 1, 0)]!)
    if (dir.lengthSquared() > 1e-12) dir.normalize()
    else dir.set(0, 0, 1)
    pathTangents.set(dir.asArray(), i * 3)
  }

  const ringVerts = tessellation + 1
  const vertCount = Math.floor(positions.length / 3)
  const normals = new Float32Array(vertCount * 3)
  const tangents = new Float32Array(vertCount * 4)
  const invSpacing = 1 / Math.max(spacing, 1e-4)

  for (let v = 0; v < vertCount; v++) {
    const p = Math.min(Math.floor(v / ringVerts), pathCount - 1)
    const c = path[p]!
    const nx = positions[v * 3]! - c.x
    const ny = positions[v * 3 + 1]! - c.y
    const nz = positions[v * 3 + 2]! - c.z
    const len = Math.hypot(nx, ny, nz)
    const o = v * 3
    if (len > 1e-6) {
      normals[o] = nx / len
      normals[o + 1] = ny / len
      normals[o + 2] = nz / len
    } else {
      normals[o] = 0
      normals[o + 1] = 1
      normals[o + 2] = 0
    }
    tangents.set(pathTangents.subarray(p * 3, p * 3 + 3), v * 4)
    tangents[v * 4 + 3] = ringRadii[p]!

    const i = v - p * ringVerts
    const idx = v * 2
    if (idx + 1 < uvs.length) {
      uvs[idx] = i / tessellation
      uvs[idx + 1] = arc[p]! * invSpacing
    }
  }

  tube.setVerticesData(VertexBuffer.UVKind, uvs, false)
  tube.setVerticesData(VertexBuffer.NormalKind, normals, false)
  // 自定义 kind 必须显式给 stride（每顶点浮点数），否则 Babylon 无法推断并抛 Invalid kind
  tube.setVerticesData(FLOW_TANGENT_KIND, tangents, false, 4)
}

/**
 * 流光材质；同一份 shader 通过 defines 分成两遍：
 * - 本体（alpha 混合）：uOpacity 乘在 alpha 上
 * - 辉光（叠加）：uOpacity 乘在叠加量上；uGlowMinRadiusPerDist 用于远处撑大
 * 近黑色的线（darkGloss）再加 FLOW_DARK_GLOSS：渲染成深色亮面管，见片元着色器
 */
function createFlowLightMaterial(
  scene: Scene,
  name: string,
  options: { color: Color3; glow: boolean; darkGloss?: boolean },
): ShaderMaterial {
  ensureFlowLightShader()
  const mat = new ShaderMaterial(
    name,
    scene,
    { vertex: FLOW_LIGHT_SHADER, fragment: FLOW_LIGHT_SHADER },
    {
      attributes: ['position', 'normal', 'uv', FLOW_TANGENT_KIND],
      uniforms: [
        'world',
        'viewProjection',
        'cameraPosition',
        'uHead',
        'uReveal',
        'uColor1',
        'uOpacity',
        'uGlowMinRadiusPerDist',
      ],
      defines: [
        ...(options.glow ? ['FLOW_PASS_GLOW'] : []),
        ...(FLOW_STYLE === 'comet' ? ['FLOW_STYLE_COMET'] : []),
        ...(options.darkGloss ? ['FLOW_DARK_GLOSS'] : []),
      ],
      needAlphaBlending: true,
    },
  )
  mat.backFaceCulling = false
  // 深度测试保留：被厂房/设备遮挡；不写深度以免干扰其它透明物
  mat.disableDepthWrite = true
  mat.transparencyMode = Material.MATERIAL_ALPHABLEND
  // 辉光叠加，本体按 alpha 盖在管壁上
  mat.alphaMode = options.glow ? Constants.ALPHA_ADD : Constants.ALPHA_COMBINE
  mat.setFloat('uHead', 0)
  mat.setFloat('uReveal', 0)
  mat.setColor3('uColor1', options.color)
  mat.setFloat('uOpacity', FLOW_OPACITY)
  mat.setFloat('uGlowMinRadiusPerDist', 0)
  return mat
}

/**
 * 管壳三角面的均匀网格哈希（建筑 pivot 局部坐标，与流光路径同空间）。
 * 建流光管时要沿路径逐环量管壳半径，上万条射线若用 Babylon 拾取会各自扫一遍全部 5 万多个三角面；
 * 射线只有零点几长，只查它经过的两三个格子就够了
 */
interface ShellGrid {
  /** 每 9 个数一个三角面：xyz × 3 */
  tris: number[]
  /** 格子 key → 该格内的三角面序号 */
  cells: Map<number, number[]>
}

/** 格子坐标可能为负，整体偏移到正数后再合成单个整数 key */
const SHELL_GRID_OFFSET = 4096
const SHELL_GRID_SPAN = 8192

function shellGridKey(ix: number, iy: number, iz: number): number {
  const x = ix + SHELL_GRID_OFFSET
  const y = iy + SHELL_GRID_OFFSET
  const z = iz + SHELL_GRID_OFFSET
  return x + y * SHELL_GRID_SPAN + z * SHELL_GRID_SPAN * SHELL_GRID_SPAN
}

/**
 * 收集主管网里管壳的三角面，变换到 pivot 局部坐标后按格子归档。
 * 找不到管壳分组（主管网未加载 / 命名不同）时返回 null，调用方回退到固定半径
 */
function buildShellGrid(
  model: ReturnType<AppOrchestrator['getModelModule']>,
  pivot: TransformNode | null,
): ShellGrid | null {
  const meshes: AbstractMesh[] = []
  for (const node of model.findPartNodes(PIPE_SHELL_GROUP_NAME)) {
    const self = node as AbstractMesh
    if (typeof self.getTotalVertices === 'function' && self.getTotalVertices() > 0) {
      meshes.push(self)
    }
    if (node instanceof TransformNode) {
      for (const child of node.getChildMeshes(false)) {
        if (child.getTotalVertices() > 0) meshes.push(child)
      }
    }
  }
  if (!meshes.length) {
    console.warn(
      `[pipeFlow] pipe shell group "${PIPE_SHELL_GROUP_NAME}" not found, flow tube radius falls back to ${SHELL_RADIUS_FALLBACK}`,
    )
    return null
  }

  const grid: ShellGrid = { tris: [], cells: new Map() }
  const invCell = 1 / SHELL_GRID_CELL
  const a = new Vector3()
  const b = new Vector3()
  const c = new Vector3()
  let triCount = 0

  for (const mesh of meshes) {
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind)
    const indices = mesh.getIndices()
    if (!positions?.length || !indices?.length) continue
    const toPivot = meshLocalToPivotMatrix(mesh, pivot)

    for (let i = 0; i + 2 < indices.length; i += 3) {
      const ia = indices[i]! * 3
      const ib = indices[i + 1]! * 3
      const ic = indices[i + 2]! * 3
      Vector3.TransformCoordinatesFromFloatsToRef(positions[ia]!, positions[ia + 1]!, positions[ia + 2]!, toPivot, a)
      Vector3.TransformCoordinatesFromFloatsToRef(positions[ib]!, positions[ib + 1]!, positions[ib + 2]!, toPivot, b)
      Vector3.TransformCoordinatesFromFloatsToRef(positions[ic]!, positions[ic + 1]!, positions[ic + 2]!, toPivot, c)

      const tri = triCount++
      grid.tris.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)

      const ix0 = Math.floor(Math.min(a.x, b.x, c.x) * invCell)
      const ix1 = Math.floor(Math.max(a.x, b.x, c.x) * invCell)
      const iy0 = Math.floor(Math.min(a.y, b.y, c.y) * invCell)
      const iy1 = Math.floor(Math.max(a.y, b.y, c.y) * invCell)
      const iz0 = Math.floor(Math.min(a.z, b.z, c.z) * invCell)
      const iz1 = Math.floor(Math.max(a.z, b.z, c.z) * invCell)
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          for (let iz = iz0; iz <= iz1; iz++) {
            const key = shellGridKey(ix, iy, iz)
            let cell = grid.cells.get(key)
            if (!cell) {
              cell = []
              grid.cells.set(key, cell)
            }
            cell.push(tri)
          }
        }
      }
    }
  }

  console.info(
    `[pipeFlow] pipe shell grid: ${meshes.length} meshes, ${triCount} triangles, ${grid.cells.size} cells`,
  )
  return triCount > 0 ? grid : null
}

/** 射线与三角面求交（Möller–Trumbore，双面），返回沿射线方向的距离；不相交返回 -1 */
function rayTriangleDistance(
  o: Vector3,
  d: Vector3,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number {
  const e1x = bx - ax
  const e1y = by - ay
  const e1z = bz - az
  const e2x = cx - ax
  const e2y = cy - ay
  const e2z = cz - az
  // p = d × e2
  const px = d.y * e2z - d.z * e2y
  const py = d.z * e2x - d.x * e2z
  const pz = d.x * e2y - d.y * e2x
  const det = e1x * px + e1y * py + e1z * pz
  if (Math.abs(det) < 1e-10) return -1
  const inv = 1 / det
  const tx = o.x - ax
  const ty = o.y - ay
  const tz = o.z - az
  const u = (tx * px + ty * py + tz * pz) * inv
  if (u < 0 || u > 1) return -1
  // q = t × e1
  const qx = ty * e1z - tz * e1y
  const qy = tz * e1x - tx * e1z
  const qz = tx * e1y - ty * e1x
  const v = (d.x * qx + d.y * qy + d.z * qz) * inv
  if (v < 0 || u + v > 1) return -1
  return (e2x * qx + e2y * qy + e2z * qz) * inv
}

/** 从 origin 沿单位方向 dir 发射一条长度不超过 maxT 的射线，返回最近的命中距离；没有命中返回 -1 */
function castShellRay(grid: ShellGrid, origin: Vector3, dir: Vector3, maxT: number): number {
  const invCell = 1 / SHELL_GRID_CELL
  const ex = origin.x + dir.x * maxT
  const ey = origin.y + dir.y * maxT
  const ez = origin.z + dir.z * maxT
  const ix0 = Math.floor(Math.min(origin.x, ex) * invCell)
  const ix1 = Math.floor(Math.max(origin.x, ex) * invCell)
  const iy0 = Math.floor(Math.min(origin.y, ey) * invCell)
  const iy1 = Math.floor(Math.max(origin.y, ey) * invCell)
  const iz0 = Math.floor(Math.min(origin.z, ez) * invCell)
  const iz1 = Math.floor(Math.max(origin.z, ez) * invCell)

  const tris = grid.tris
  let best = -1
  for (let ix = ix0; ix <= ix1; ix++) {
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const cell = grid.cells.get(shellGridKey(ix, iy, iz))
        if (!cell) continue
        for (let k = 0; k < cell.length; k++) {
          const o = cell[k]! * 9
          const t = rayTriangleDistance(
            origin, dir,
            tris[o]!, tris[o + 1]!, tris[o + 2]!,
            tris[o + 3]!, tris[o + 4]!, tris[o + 5]!,
            tris[o + 6]!, tris[o + 7]!, tris[o + 8]!,
          )
          if (t > 0 && t <= maxT && (best < 0 || t < best)) best = t
        }
      }
    }
  }
  return best
}

const probeU = new Vector3()
const probeV = new Vector3()
const probeDir = new Vector3()
const probeTmp = new Vector3()

/**
 * 量一个环处的管壳半径：在管截面内均匀发射若干条短射线，取命中距离里偏大的中位数。
 * 取中位数是为了不被个别方向干扰——线略偏离管轴时各方向命中距离有大有小，
 * 法兰 / 阀体只出现在路径上孤立的几环（交给 measureShellRadii 沿路径再做一次中值滤波）
 */
function probeShellRadius(grid: ShellGrid, center: Vector3, tangent: Vector3): number {
  const ref = Math.abs(tangent.y) < 0.9 ? Vector3.Up() : Vector3.Right()
  Vector3.CrossToRef(tangent, ref, probeU)
  if (probeU.lengthSquared() < 1e-12) probeU.set(1, 0, 0)
  probeU.normalize()
  Vector3.CrossToRef(tangent, probeU, probeV)
  probeV.normalize()

  const hits: number[] = []
  for (let k = 0; k < SHELL_PROBE_RAYS; k++) {
    const ang = (k / SHELL_PROBE_RAYS) * Math.PI * 2
    probeDir.copyFrom(probeU).scaleInPlace(Math.cos(ang))
    probeTmp.copyFrom(probeV).scaleInPlace(Math.sin(ang))
    probeDir.addInPlace(probeTmp)
    const t = castShellRay(grid, center, probeDir, SHELL_RADIUS_MAX)
    if (t >= SHELL_RADIUS_MIN && t <= SHELL_RADIUS_MAX) hits.push(t)
  }
  if (hits.length < 2) return 0
  hits.sort((x, y) => x - y)
  return hits[Math.ceil((hits.length - 1) * 0.6)]!
}

/**
 * 沿路径逐环量管壳半径。返回值 0 表示该环没量到。
 * 先做 3 点中值滤波去掉法兰 / 阀体造成的单环凸起，再把没量到的环沿用邻近的有效值
 */
function measureShellRadii(grid: ShellGrid | null, pts: Vector3[]): Float32Array {
  const n = pts.length
  const out = new Float32Array(n)
  if (!grid) {
    out.fill(SHELL_RADIUS_FALLBACK)
    return out
  }

  const raw = new Float32Array(n)
  const tangent = new Vector3()
  for (let i = 0; i < n; i++) {
    tangent.copyFrom(pts[Math.min(i + 1, n - 1)]!).subtractInPlace(pts[Math.max(i - 1, 0)]!)
    if (tangent.lengthSquared() < 1e-12) tangent.set(0, 0, 1)
    tangent.normalize()
    raw[i] = probeShellRadius(grid, pts[i]!, tangent)
  }

  // 3 点中值滤波（忽略没量到的 0 值）
  const window: number[] = []
  for (let i = 0; i < n; i++) {
    window.length = 0
    for (let j = Math.max(i - 1, 0); j <= Math.min(i + 1, n - 1); j++) {
      if (raw[j]! > 0) window.push(raw[j]!)
    }
    if (!window.length) continue
    window.sort((x, y) => x - y)
    out[i] = window[Math.floor((window.length - 1) / 2)]!
  }

  // 没量到的环：沿用前一个有效值；开头的无效环沿用第一个有效值；全无效则回退
  let first = 0
  for (let i = 0; i < n; i++) {
    if (out[i]! > 0) {
      first = out[i]!
      break
    }
  }
  if (!first) {
    out.fill(SHELL_RADIUS_FALLBACK)
    return out
  }
  let last = first
  for (let i = 0; i < n; i++) {
    if (out[i]! > 0) last = out[i]!
    else out[i] = last
  }
  return out
}

interface FlowSegment {
  id: string
  /** 主管：对应工况名；支管：null（与工况解耦） */
  conditionKey: string | null
  kind: 'main' | 'branch'
  binding: BranchBinding | null
  root: TransformNode
  flowTubes: Mesh[]
  flowMats: ShaderMaterial[]
}

function buildTubesForPath(
  scene: Scene,
  parent: TransformNode,
  id: string,
  ptsIn: Vector3[],
  color: Color3,
  shellGrid: ShellGrid | null,
): { flowTubes: Mesh[]; flowMats: ShaderMaterial[] } | null {
  // 清共线噪声后整条连续建管；UV 按环重写，避免 Ribbon 边长 UV 把亮带拧歪
  const pts = resamplePathEvenly(collapseColinear(ptsIn), PATH_RESAMPLE_SPACING)
  const len = pathLength(pts)
  if (pts.length < 2 || len < 0.05) return null

  // 逐环的本体管半径：按当地管壳半径自适应，粗管不被管壳埋住、细管不被撑粗
  const shellRadii = measureShellRadii(shellGrid, pts)
  // 近黑色的线渲染成黑亮的亮面管
  const darkGloss = isDarkLineColor(color)

  const flowTubes: Mesh[] = []
  const flowMats: ShaderMaterial[] = []

  try {
    // 单面几何 + 不剔背面：三角面两侧都会光栅化，由 shader 只保留朝向相机的一半，
    // 这样不依赖 CreateTube 的绕序，也不用 DOUBLESIDE 把顶点翻倍
    const build = (name: string, radiusScale: number, glow: boolean, alphaIndex: number): void => {
      const mat = createFlowLightMaterial(scene, `${name}_mat`, { color, glow, darkGloss })
      flowMats.push(mat)
      const ringRadii = new Float32Array(pts.length)
      for (let i = 0; i < ringRadii.length; i++) {
        ringRadii[i] = (shellRadii[i]! + FLOW_BODY_CLEARANCE) * radiusScale
      }
      const tube = CreateTube(
        name,
        {
          path: pts,
          radius: ringRadii[0]!,
          radiusFunction: (i: number) => ringRadii[i] ?? ringRadii[0]!,
          tessellation: PIPE_TESSELLATION,
          cap: Mesh.NO_CAP,
          updatable: false,
          sideOrientation: Mesh.FRONTSIDE,
        },
        scene,
      )
      // 建好就登记：后面任何一步抛错都会被 catch 统一释放，不留无材质的孤儿网格
      flowTubes.push(tube)
      bakeTubeFlowAttributes(tube, pts, ringRadii, PIPE_TESSELLATION, FLOW_SEGMENT_SPACING)
      tube.material = mat
      tube.isPickable = false
      tube.parent = parent
      tube.renderingGroupId = FLOW_RENDERING_GROUP
      tube.alphaIndex = alphaIndex
    }

    // 本体先画（盖在管壁上），辉光后画（叠在本体上）
    build(`flow_light_${id}`, 1, false, 1)
    build(`flow_glow_${id}`, FLOW_GLOW_RADIUS_SCALE, true, 2)
  } catch (err) {
    console.warn(`[pipeFlow] tube create failed ${id}`, err)
    for (const m of flowMats) m.dispose()
    for (const t of flowTubes) t.dispose()
    return null
  }

  return { flowTubes, flowMats }
}

export async function createPipeFlow(app: AppOrchestrator): Promise<PipeFlowApi | null> {
  const ctx = app.getContext()
  if (!ctx?.scene) return null

  const scene = ctx.scene
  const model = app.getModelModule()
  const parent = model.getModelPivot()
  const url = withBase(LINES_MODEL_URL)

  // 组 2 不清理深度：沿用组 0 实体深度，流光仍被厂房/设备遮挡
  scene.setRenderingAutoClearDepthStencil(FLOW_RENDERING_GROUP, false, false, false)

  let container: AssetContainer | null = null
  try {
    container = await LoadAssetContainerAsync(url, scene)
    container.addAllToScene()
  } catch (err) {
    console.error('[pipeFlow] failed to load lines model', url, err)
    return null
  }

  const root = (container.rootNodes[0] as TransformNode | undefined) ?? null
  if (root && parent) {
    root.parent = parent
  }
  // 先挂到建筑 pivot，再算世界矩阵，后续路径烘焙才与主体对齐
  parent?.computeWorldMatrix(true)
  root?.computeWorldMatrix(true)

  const extrasByName = await loadGltfNodeExtrasByName(url)
  const segments: FlowSegment[] = []
  /** 流光挂在建筑 pivot 下，路径已是 pivot 局部坐标 */
  const flowRoot = parent ?? root

  // 管壳三角面哈希：建流光管时逐环量当地管壳半径用
  const shellGrid = buildShellGrid(model, parent)

  const findGroupNode = (groupName: string): TransformNode | null => {
    for (const node of container!.rootNodes) {
      const stack: TransformNode[] = [node as TransformNode]
      while (stack.length) {
        const cur = stack.pop()!
        if (cur.name === groupName) return cur
        for (const child of cur.getChildren()) {
          if (child instanceof TransformNode) stack.push(child)
        }
      }
    }
    return null
  }

  const collectLineMeshes = (groupNode: TransformNode): AbstractMesh[] => {
    const out: AbstractMesh[] = []
    for (const child of groupNode.getChildren()) {
      if (child instanceof Mesh || (child as AbstractMesh).getTotalVertices) {
        const m = child as AbstractMesh
        if (typeof m.getTotalVertices === 'function' && m.getTotalVertices() > 0) {
          out.push(m)
          continue
        }
      }
      if (child instanceof TransformNode) {
        for (const n of child.getChildMeshes(false)) {
          if (n.getTotalVertices() > 0) out.push(n)
        }
      }
    }
    return out
  }

  const buildSegmentsFromGroup = (
    groupName: string,
    kind: 'main' | 'branch',
  ): { ok: number; skipped: number } => {
    const groupNode = findGroupNode(groupName)
    if (!groupNode) {
      console.warn(`[pipeFlow] group "${groupName}" not found`)
      return { ok: 0, skipped: 0 }
    }

    const lineMeshes = collectLineMeshes(groupNode)
    let ok = 0
    let skipped = 0

    for (let li = 0; li < lineMeshes.length; li++) {
      const mesh = lineMeshes[li]!
      const nameKind = classifyLineKind(mesh.name)
      // 组内要求：主管组 ↔ 名含主管；支管/热水组 ↔ 名含支管或热水
      if (nameKind !== kind) {
        mesh.setEnabled(false)
        mesh.isVisible = false
        skipped++
        continue
      }

      const toPivot = meshLocalToPivotMatrix(mesh, parent)
      const rawSegments = extractLinePaths(mesh, toPivot)
      mesh.setEnabled(false)
      mesh.isVisible = false
      if (!rawSegments.length) {
        console.warn(`[pipeFlow] line "${mesh.name}" has no segments`)
        skipped++
        continue
      }

      let conditionKey: string | null = null
      let binding: BranchBinding | null = null
      if (kind === 'main') {
        conditionKey = conditionKeyFromMainMeshName(mesh.name)
        if (!conditionKey) {
          console.warn(`[pipeFlow] main "${mesh.name}" cannot map to a working condition`)
          skipped++
          continue
        }
      } else {
        const extras = resolveLineExtras(mesh, extrasByName)
        binding = parseBranchBinding(extras)
        if (!binding) {
          console.warn(`[pipeFlow] branch "${mesh.name}" missing shebei/shebei_and/shebei_or`)
        }
      }

      const paths = stitchPolylines(rawSegments)
      const flowColor = readLineMeshColor(mesh)
      const segRoot = new TransformNode(`flow_seg_${mesh.name}`, scene)
      if (flowRoot) segRoot.parent = flowRoot
      segRoot.setEnabled(false)

      const flowTubes: Mesh[] = []
      const flowMats: ShaderMaterial[] = []

      for (let pi = 0; pi < paths.length; pi++) {
        const pts = flatToVectors(paths[pi]!)
        if (pts.length < 2) continue
        const built = buildTubesForPath(scene, segRoot, `${mesh.name}_${pi}`, pts, flowColor, shellGrid)
        if (!built) continue
        flowTubes.push(...built.flowTubes)
        flowMats.push(...built.flowMats)
      }

      if (!flowTubes.length) {
        segRoot.dispose()
        skipped++
        continue
      }

      segments.push({
        id: mesh.name,
        conditionKey,
        kind,
        binding,
        root: segRoot,
        flowTubes,
        flowMats,
      })
      ok++
    }

    console.info(`[pipeFlow] group ${groupName}: ${kind}=${ok} skipped=${skipped}`)
    return { ok, skipped }
  }

  buildSegmentsFromGroup(MAIN_GROUP_NAME, 'main')
  buildSegmentsFromGroup(BRANCH_GROUP_NAME, 'branch')
  buildSegmentsFromGroup(HOT_WATER_GROUP_NAME, 'branch')

  if (!segments.length) {
    console.warn('[pipeFlow] no working-condition lines found in', url)
  } else {
    console.info(`[pipeFlow] segments ready: ${segments.length}`)
  }

  let activeName: string | null = null
  let debugLineOverride: string | null | undefined = undefined
  /** 水团 / 彗头相位（单位：波长，按 HEAD_WRAP 回绕） */
  let headPos = 0
  /** 灌入前沿（单位：波长）：水 / 彗星已经从起点流到的位置，到达 HEAD_WRAP 后不再变化 */
  let revealPos = 0
  /** 辉光最小屏幕半径 / 相机距离：随相机 fov、画布高度变化，每帧更新 */
  let glowMinRadiusPerDist = 0
  /** false 时强制隐藏全部流光（如设备模式） */
  let flowVisible = true

  const shouldSegmentFlow = (seg: FlowSegment, conditionKey: string | null): boolean => {
    if (!flowVisible) return false
    if (seg.kind === 'branch') return isBranchBindingConnected(seg.binding)
    return !!conditionKey && seg.conditionKey === conditionKey
  }

  const pushTimeUniforms = (mat: ShaderMaterial): void => {
    mat.setFloat('uHead', headPos)
    mat.setFloat('uReveal', revealPos)
    mat.setFloat('uGlowMinRadiusPerDist', glowMinRadiusPerDist)
  }

  const updateGlowMinRadius = (): void => {
    // 半径 r 在距离 d 处占 r / (d · tan(fov/2)) · H/2 个像素，反解出每单位距离的半径
    const fov = scene.activeCamera?.fov ?? Math.PI / 4
    const halfHeight = Math.max(scene.getEngine().getRenderHeight() * 0.5, 1)
    glowMinRadiusPerDist = (GLOW_MIN_PX_RADIUS * Math.tan(fov * 0.5)) / halfHeight
  }

  const applyVisibility = (conditionKey: string | null, reset: boolean): void => {
    activeName = conditionKey
    updateGlowMinRadius()
    if (reset) {
      headPos = 0
      revealPos = 0
    }
    let mainOn = 0
    let branchOn = 0
    for (const seg of segments) {
      const on = shouldSegmentFlow(seg, conditionKey)
      seg.root.setEnabled(on)
      if (on) {
        if (seg.kind === 'main') mainOn++
        else branchOn++
        if (reset) {
          for (const mat of seg.flowMats) pushTimeUniforms(mat)
        }
      }
    }
    console.info(
      `[pipeFlow] active=${conditionKey ?? '(none)'} mainOn=${mainOn} branchOn=${branchOn}` +
        (flowVisible ? '' : ' (hidden)') +
        (debugLineOverride !== undefined ? ' (debug)' : ''),
    )
  }

  const refreshAll = (): void => {
    if (debugLineOverride !== undefined) {
      applyVisibility(debugLineOverride, debugLineOverride !== activeName)
      return
    }
    const next = resolveWorkingConditionLineName()
    applyVisibility(next, next !== activeName)
  }

  const setMainModelVisible = (visible: boolean): void => {
    model.setMainModelVisible(visible)
    console.info(`[pipeFlow] main model visible=${visible}`)
  }

  const renderObserver = scene.onBeforeRenderObservable.add(() => {
    const anyFlowing = segments.some((seg) => seg.root.isEnabled())
    if (!anyFlowing) return
    const dt = scene.getEngine().getDeltaTime() * 0.001
    const advance = (dt * FLOW_SPEED) / FLOW_SEGMENT_SPACING
    // 回绕只减整数个波长，图案周期正好是 1，画面无跳变
    headPos += advance
    if (headPos >= HEAD_WRAP) headPos -= HEAD_WRAP
    if (revealPos < HEAD_WRAP) {
      revealPos = Math.min(HEAD_WRAP, revealPos + (dt * FILL_SPEED) / FLOW_SEGMENT_SPACING)
    }
    updateGlowMinRadius()
    for (const seg of segments) {
      if (!seg.root.isEnabled()) continue
      for (const mat of seg.flowMats) pushTimeUniforms(mat)
    }
  })

  refreshAll()

  return {
    applyFromUpdate(_objects) {
      refreshAll()
    },
    refreshAll,
    getActiveLineName: () => activeName,
    setDebugLine(lineName) {
      if (lineName === null) {
        debugLineOverride = undefined
        refreshAll()
        return
      }
      if (!isKnownCondition(lineName)) {
        console.warn(`[pipeFlow] unknown debug line "${lineName}"`)
        return
      }
      debugLineOverride = lineName
      applyVisibility(lineName, true)
    },
    getLineNames: () => [...WORKING_CONDITION_LINE_NAMES],
    setMainModelVisible,
    setFlowVisible(visible: boolean) {
      if (flowVisible === visible) return
      flowVisible = visible
      applyVisibility(activeName, false)
      console.info(`[pipeFlow] flow visible=${visible}`)
    },
    isFlowVisible: () => flowVisible,
    dispose() {
      scene.onBeforeRenderObservable.remove(renderObserver)
      for (const seg of segments) {
        for (const tube of seg.flowTubes) tube.dispose()
        for (const mat of seg.flowMats) mat.dispose()
        seg.root.dispose()
      }
      segments.length = 0
      container?.removeAllFromScene()
      container?.dispose()
      container = null
      activeName = null
      debugLineOverride = undefined
    },
  }
}
