/**
 * 场地景观：把「地形/地面」网格按高度分区重新上色（沥青路 / 铺装 / 草坡 / 台地），
 * 叠加运行时绘制的标线覆盖图，并程序化布置外围大地、树木、路灯、车辆与水景。
 * 布置数据来自 sitePlan.ts（纯算法层），坐标用地面网格的局部坐标（= GLB 坐标）。
 *
 * 地面着色走 PBR 材质的着色器注入：按片元局部高度判定分区并改写反照率，
 * 保留原贴图里的烘焙 AO，吃场景统一的曝光 / 色调映射 / 环境光。
 */
import '@babylonjs/core/Meshes/Builders/boxBuilder'
import '@babylonjs/core/Meshes/Builders/cylinderBuilder'
import '@babylonjs/core/Meshes/Builders/icoSphereBuilder'
import '@babylonjs/core/Meshes/Builders/planeBuilder'
import '@babylonjs/core/Meshes/Builders/torusBuilder'
import { Effect } from '@babylonjs/core/Materials/effect'
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial'
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture'
import { Texture } from '@babylonjs/core/Materials/Textures/texture'
import { Color3 } from '@babylonjs/core/Maths/math.color'
import { Constants } from '@babylonjs/core/Engines/constants'
import { Matrix, Quaternion, Vector3, Vector4 } from '@babylonjs/core/Maths/math.vector'
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder'
import { Mesh } from '@babylonjs/core/Meshes/mesh'
import { TransformNode } from '@babylonjs/core/Meshes/transformNode'
import { VertexBuffer } from '@babylonjs/core/Buffers/buffer'
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh'
import type { Scene } from '@babylonjs/core/scene'
import { Material } from '@babylonjs/core/Materials/material'
import type { AppOrchestrator } from '../core/app'
import {
  buildSitePlan,
  DEFAULT_SITE_DESIGN,
  Zone,
  type PlanMesh,
  type Polyline,
  type SitePlan,
} from './sitePlan'

/** 「地形」分组下的地面节点名（GLB 节点名） */
export const TERRAIN_GROUP_NAME = '地形'
export const GROUND_NODE_NAME = '地面'

/** 标线覆盖图边长（像素）。覆盖整个场地，约 8 px / 单位 */
const PAINT_TEXTURE_SIZE = 2048
/** 区域掩码 / 投影边长：低分辨率即可 */
const MASK_TEXTURE_SIZE = 512
/** 底板裙边（场地外沿的斜面）宽度，外沿掩码要向外盖住这么多 */
const APRON_WIDTH = 12
/** 外围大地边长与淡出范围（世界单位）：场地四周一圈实心，再往外渐变到全透明，接在背景上看不出边 */
const TABLE_SIZE = 4000
const TABLE_FADE_NEAR = 190
const TABLE_FADE_FAR = 640
/** 台座（场地外沿）高度：GLB 底板 -7.1；大地再往下压一点避免共面 */
const PEDESTAL_HEIGHT = -7.1
/** 地下室（剖切面）地面高度 */
const PIT_FLOOR_HEIGHT = -6.1
/** 地面注入材质的名称前缀；克隆体会沿用，用来识别并补挂注入 */
const GROUND_MATERIAL_PREFIX = 'ssGround_'
const TABLE_HEIGHT = PEDESTAL_HEIGHT - 0.06

/** sRGB 十六进制 → 线性色（着色器与 PBR 反照率都在线性空间） */
function linear(hex: string): Color3 {
  return Color3.FromHexString(hex).toLinearSpace()
}

function toVec3(c: Color3): Vector3 {
  return new Vector3(c.r, c.g, c.b)
}

/** 配色（sRGB） */
export const SITE_COLORS = {
  asphalt: '#4a4e55',
  paving: '#b3aa99',
  lawn: '#5a9844',
  deck: '#c3b596',
  wall: '#b7b4ac',
  pedestal: '#2f3844',
  /** 外围大地近处（场地四周实心部分）的颜色 */
  tableNear: '#55657a',
  trunk: '#6b5340',
  pole: '#3b3e44',
  planter: '#c2bcb0',
  water: '#2c6c8c',
  stone: '#b3aca0',
  carDark: '#1e2126',
} as const

const TREE_GREENS = ['#4f8f3c', '#63a24a', '#3f7d36', '#76ad4c', '#589a40'] as const

/**
 * 外围大地（模型外面那块大地面）上的着色器效果。量级都很淡，数值写进着色器，改完要刷新页面。
 * - flow：淡淡的流光——把平面切成大格子，每格一条细长的光带沿着同一个方向缓缓滑过，亮头拖尾；
 *   相邻格子错开相位和速度，不排成一列
 * - breath：场地底下那圈柔光缓慢地明暗呼吸
 */
const TABLE_FX = {
  flow: { enabled: true, cell: 150, tail: 55, width: 2.4, speed: 10, strength: 0.1, dir: [0.944, 0.33] as const },
  breath: { enabled: true, period: 9, strength: 0.03 },
} as const

// ---------------------------------------------------------------------------
// PBR 着色器注入
// ---------------------------------------------------------------------------

const COMMON_GLSL = /* glsl */ `
float ssHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float ssNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(ssHash(i), ssHash(i + vec2(1.0, 0.0)), f.x),
    mix(ssHash(i + vec2(0.0, 1.0)), ssHash(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}
`

const GROUND_PRELUDE = /* glsl */ `
uniform mat4 ssWorldInv;
uniform sampler2D ssPaintSampler;
uniform sampler2D ssMaskSampler;
uniform vec4 ssUvRect;
uniform vec3 ssColors[6];
uniform vec3 ssCamPos;
// 本片元的粗糙度；< 0 表示沿用材质设置。BEFORE_LIGHTS 处 microSurface 还没声明，
// 只能先记在这里，等 reflectivityBlock 里再写进 metallicRoughness
float ssRough = -1.0;
${COMMON_GLSL}
`

// 分区码：-1 保持原样；0 沥青；1 铺装；2 草；3 台地；4 立面；5 台座
// 插在 CUSTOM_FRAGMENT_BEFORE_LIGHTS：此时 surfaceAlbedo 已是 基色 × 烘焙 AO，光照还没算
const GROUND_CODE = /* glsl */ `
{
  vec4 ssL = ssWorldInv * vec4(vPositionW, 1.0);
  vec3 ssN = normalize((ssWorldInv * vec4(vNormalW, 0.0)).xyz);
  float ssH = ssL.y;
  float ssUp = abs(ssN.y);
  vec2 ssP = ssL.xz;
  vec2 ssUv = (ssP - ssUvRect.xy) * ssUvRect.zw;
  vec4 ssMask = texture2D(ssMaskSampler, ssUv);
  float ssZone = -1.0;
  if (ssUp < 0.45) {
    // 立面：场地外沿是台座，其余 -0.5~4.6 之间是路缘 / 挡墙；地下室剖切面与体块墙面保持原样
    if (ssMask.g > 0.5 && ssH < 0.2) ssZone = 5.0;
    else if (ssH > -0.5 && ssH <= 4.6) ssZone = 4.0;
  } else if (ssH <= -0.5) {
    // 底板外沿并入台座，地下室台基层量不动
    if (ssMask.g > 0.5 && ssH < -6.8) ssZone = 5.0;
  } else if (ssH < 0.05) {
    ssZone = ssMask.r > 0.5 ? 2.0 : 0.0;
  } else if (ssH < 0.15) {
    ssZone = 1.0;
  } else if (ssH < 3.92) {
    ssZone = 2.0;
  } else if (ssH <= 4.6) {
    ssZone = 3.0;
  }
  if (ssZone >= 0.0) {
    float ssAo = clamp(dot(surfaceAlbedo, vec3(0.3333)), 0.0, 1.0);
    float ssFade = 1.0 - smoothstep(50.0, 130.0, distance(vPositionW, ssCamPos));
    vec3 ssCol;
    float ssR = 0.8;
    int ssCi = 0;
    if (ssZone < 0.5) {
      ssCol = ssColors[0] * (0.9 + 0.2 * ssNoise(ssP * 3.0));
      ssR = 0.92;
    } else if (ssZone < 1.5 || (ssZone > 2.5 && ssZone < 3.5)) {
      // 铺装 / 台地：2 m 方砖，远处淡出接缝避免闪烁
      ssCi = ssZone < 1.5 ? 1 : 3;
      vec2 g = abs(fract(ssP * 0.5 + 0.5) - 0.5) * 2.0;
      float joint = smoothstep(0.9, 0.985, max(g.x, g.y)) * ssFade;
      float tile = 1.0 + 0.1 * (ssHash(floor(ssP * 0.5)) - 0.5) * ssFade;
      ssCol = ssColors[ssCi] * tile * (1.0 - 0.2 * joint) * (1.0 + 0.06 * (ssNoise(ssP * 1.7) - 0.5) * ssFade);
      ssR = 0.78;
    } else if (ssZone < 2.5) {
      float n1 = ssNoise(ssP * 0.3);
      float n2 = (ssNoise(ssP * 2.1 + 7.3) - 0.5) * ssFade;
      ssCol = ssColors[2] * (0.8 + 0.3 * n1 + 0.16 * n2);
      ssR = 0.95;
    } else {
      ssCi = ssZone < 4.5 ? 4 : 5;
      ssCol = ssColors[ssCi] * (0.94 + 0.12 * ssNoise(ssP * 0.8));
      ssR = 0.72;
    }
    // 保留烘焙 AO 的接触阴影
    ssCol *= mix(0.7, 1.0, ssAo);
    // 标线只画在平的硬质铺面上
    if (ssZone < 1.5 || (ssZone > 2.5 && ssZone < 3.5)) {
      vec4 ssPaint = texture2D(ssPaintSampler, ssUv);
      ssCol = mix(ssCol, ssPaint.rgb, ssPaint.a);
    }
    surfaceAlbedo = ssCol;
    ssRough = ssR;
  }
}
`

// 插在 reflectivityBlock 的 CUSTOM_FRAGMENT_UPDATE_METALLICROUGHNESS（metallicRoughness 是它的局部变量）
const GROUND_ROUGH_CODE = /* glsl */ `
#ifdef METALLICWORKFLOW
if (ssRough >= 0.0) { metallicRoughness = vec2(0.0, ssRough); }
#endif
`

const TABLE_PRELUDE = /* glsl */ `
uniform vec3 ssCenter;
uniform vec3 ssNearColor;
uniform sampler2D ssShadowSampler;
uniform vec4 ssUvRect;
uniform vec3 ssCamPos;
uniform float ssTime;
${COMMON_GLSL}
// 平面网格线强度：离最近一条格线不到 halfWidth 为 1，往外按一个像素的世界尺寸过渡（抗锯齿）。
// 线比像素还细时过渡带自然摊开成淡色，不会时隐时现
float ssGridLine(vec2 p, float stepSize, float halfWidth, vec2 fw) {
  vec2 q = abs(fract(p / stepSize + 0.5) - 0.5) * stepSize;
  float lx = 1.0 - smoothstep(halfWidth, halfWidth + max(fw.x, 1e-4), q.x);
  float lz = 1.0 - smoothstep(halfWidth, halfWidth + max(fw.y, 1e-4), q.y);
  return max(lx, lz);
}
`

// 外围大地：无光照、透明混合。alpha 在这里直接写，场地四周实心、往外淡出到全透明
const TABLE_CODE = /* glsl */ `
{
  vec2 ssP = vPositionW.xz;
  float ssR = distance(ssP, ssCenter.xz);
  float ssFade = 1.0 - smoothstep(${TABLE_FADE_NEAR.toFixed(1)}, ${TABLE_FADE_FAR.toFixed(1)}, ssR);
  ssFade = ssFade * ssFade * (3.0 - 2.0 * ssFade);
  if (ssFade < 0.003) discard;
  vec3 ssCol = ssNearColor;
  // 场地底下一圈微微提亮，像展台打了一层柔光，模型从地面上「浮」出来
  float ssHalo = 1.0 - smoothstep(60.0, 320.0, ssR);
  ssCol *= 1.0 + 0.08 * ssHalo;
  ${
    TABLE_FX.breath.enabled
      ? `ssCol *= 1.0 + ${TABLE_FX.breath.strength.toFixed(3)} * sin(6.28318 * ssTime / ${TABLE_FX.breath.period.toFixed(1)}) * ssHalo;`
      : ''
  }
  ${
    TABLE_FX.flow.enabled
      ? // 流光：位置换算到「沿流向 / 横向」的格子坐标。每格的亮头位置随时间往前走（各格相位、速度不同），
        // 亮头后面按距离指数衰减成尾巴，横向是窄高斯；只在场地外围出现，远处随整体一起淡出
        `vec2 ssDir = vec2(${TABLE_FX.flow.dir.map((v) => v.toFixed(4)).join(', ')});
  vec2 ssGridF = vec2(dot(ssP, ssDir), dot(ssP, vec2(-ssDir.y, ssDir.x))) / ${TABLE_FX.flow.cell.toFixed(1)};
  vec2 ssFlowCell = floor(ssGridF);
  vec2 ssFlowLocal = fract(ssGridF);
  float ssH1 = ssHash(ssFlowCell);
  float ssH2 = ssHash(ssFlowCell + vec2(19.19, 7.7));
  float ssH3 = ssHash(ssFlowCell + vec2(47.7, 3.3));
  float ssHead = fract(ssH1 + ssTime * ${TABLE_FX.flow.speed.toFixed(1)} * (0.75 + 0.5 * ssH2) / ${TABLE_FX.flow.cell.toFixed(1)});
  float ssBehind = fract(ssHead - ssFlowLocal.x);
  float ssLateral = (ssFlowLocal.y - (0.2 + 0.6 * ssH3)) * ${TABLE_FX.flow.cell.toFixed(1)};
  float ssStreak = exp(-ssBehind * ${TABLE_FX.flow.cell.toFixed(1)} / ${TABLE_FX.flow.tail.toFixed(1)}) * exp(-ssLateral * ssLateral / ${(
    TABLE_FX.flow.width * TABLE_FX.flow.width
  ).toFixed(2)}) * (0.5 + 0.5 * ssH3) * step(0.3, ssH2);
  float ssFlowMask = smoothstep(125.0, 150.0, ssR) * (1.0 - smoothstep(400.0, 640.0, ssR));
  ssCol *= 1.0 + ${TABLE_FX.flow.strength.toFixed(3)} * ssStreak * ssFlowMask;`
      : ''
  }
  // 网格：10 m 细线 + 50 m 粗线；离相机越远越淡
  vec2 ssFw = fwidth(ssP);
  float ssGrid = ssGridLine(ssP, 10.0, 0.06, ssFw) + ssGridLine(ssP, 50.0, 0.14, ssFw);
  float ssGf = 1.0 - smoothstep(160.0, 520.0, distance(vPositionW, ssCamPos));
  ssCol *= 1.0 - ssGrid * 0.075 * ssGf;
  ssCol *= 0.985 + 0.03 * ssNoise(ssP * 0.012);
  vec2 ssUv = (ssP - ssUvRect.xy) * ssUvRect.zw;
  // 贴图边缘淡出，避免截断痕迹
  vec2 ssEdge = smoothstep(vec2(0.0), vec2(0.04), ssUv) * (vec2(1.0) - smoothstep(vec2(0.96), vec2(1.0), ssUv));
  float ssShadow = texture2D(ssShadowSampler, ssUv).r * ssEdge.x * ssEdge.y;
  ssCol *= 1.0 - 0.42 * ssShadow;
  surfaceAlbedo = ssCol;
  alpha = ssFade;
}
`

/** 着色器补丁：声明 + 工具函数插在 CUSTOM_FRAGMENT_DEFINITIONS，上色代码插在 CUSTOM_FRAGMENT_BEFORE_LIGHTS */
interface ShaderPatch {
  id: string
  uniforms: string[]
  /** sampler 类型必须走 samplers 列表，否则 Babylon 不会给它们分配纹理单元（全部读 0 号单元） */
  samplers: string[]
  prelude: string
  /** Babylon 预留的空宏 → 替换成的内容（按顺序替换） */
  inserts: Array<{ marker: string; code: string }>
}

/**
 * 给 PBR 材质换一份带注入代码的着色器。
 *
 * Babylon 9 的 pbr 着色器源码是首帧懒加载的（_prepareEffect 里 await import），customShaderNameResolve
 * 执行时仓库里还没有源码，所以不去改写 ShadersStore，而是：
 * - 仍用 Babylon 自己的 pbr 源码，只在 include 展开之后（processCodeAfterIncludes）插入补丁；
 * - 用 vertexToken / fragmentToken 给这份 effect 一个独立的缓存键，避免和普通 pbr 共用已编译结果。
 *
 * 注入点都是 Babylon 预留的空宏：Babylon 9 的各个 block 是 main() 之前的独立函数，
 * 声明必须排在它们前面，所以放在 CUSTOM_FRAGMENT_DEFINITIONS。
 */
const patchedMaterials = new WeakSet<PBRMaterial>()

function patchPbrShader(
  mat: PBRMaterial,
  patch: ShaderPatch,
  onBind: (effect: Effect, mesh: AbstractMesh) => void,
): void {
  if (patchedMaterials.has(mat)) return
  patchedMaterials.add(mat)
  const token = `ssPbr_${patch.id}`
  const inject = (src: string): string => {
    let out = src.replace('#define CUSTOM_FRAGMENT_DEFINITIONS', `${patch.prelude}\n#define CUSTOM_FRAGMENT_DEFINITIONS`)
    for (const { marker, code } of patch.inserts) {
      if (!out.includes(marker)) {
        console.warn(`[siteScape] shader hook "${marker}" not found in "${token}"`)
        continue
      }
      out = out.replace(marker, () => code)
    }
    return out
  }
  const eventInfo = (mat as unknown as { _eventInfo: { customCode?: (type: string, code: string) => string } })
    ._eventInfo
  mat.customShaderNameResolve = (shaderName, uniforms, _uniformBuffers, samplers) => {
    eventInfo.customCode = (type, code) => (type === 'fragment' ? inject(code) : code)
    uniforms.push(...patch.uniforms)
    samplers.push(...patch.samplers)
    return { vertex: shaderName, fragment: shaderName, vertexToken: token, fragmentToken: token } as unknown as string
  }
  mat.onBindObservable.add((mesh) => {
    // Babylon 9 的 effect 挂在 subMesh 的 drawWrapper 上；按网格取而不是按材质取
    for (const subMesh of mesh.subMeshes ?? []) {
      const effect = subMesh.effect
      if (effect && effect.isReady()) onBind(effect, mesh)
    }
  })
}


/**
 * 给网格换材质。subMesh 上缓存的 defines / effect 要清掉，
 * 否则 Babylon 认为 defines 没变、不需要重新编译，会一直把这个网格当作「未就绪」跳过。
 */
function swapMaterial(mesh: AbstractMesh, material: Material): void {
  for (const subMesh of mesh.subMeshes ?? []) {
    subMesh.materialDefines = null
    subMesh._drawWrappers = []
  }
  mesh.material = material
  material.markAsDirty(Material.AllDirtyFlag)
}

// ---------------------------------------------------------------------------
// 覆盖图绘制
// ---------------------------------------------------------------------------

/** 局部坐标 → 画布像素 的换算（画布 y 向下 = +z，不翻转上传） */
interface PlanMapper {
  scale: number
  size: number
  minX: number
  minZ: number
  extent: number
}

function createPlanMapper(plan: SitePlan, size: number): PlanMapper {
  // 四周留白要容得下落地阴影的偏移 + 模糊（约 8 个单位），否则阴影会在贴图边缘被切出一条直线
  const pad = 24
  const minX = plan.bounds.minX - pad
  const minZ = plan.bounds.minZ - pad
  const extent = Math.max(plan.bounds.maxX - minX, plan.bounds.maxZ - minZ) + pad
  return { scale: size / extent, minX, minZ, extent, size }
}

function createDynamicCanvas(scene: Scene, name: string, size: number): DynamicTexture {
  const tex = new DynamicTexture(
    name,
    { width: size, height: size },
    scene,
    true,
    Texture.TRILINEAR_SAMPLINGMODE,
    undefined,
    false,
  )
  tex.wrapU = Texture.CLAMP_ADDRESSMODE
  tex.wrapV = Texture.CLAMP_ADDRESSMODE
  return tex
}

function polylineLength(line: Polyline): number {
  let len = 0
  const pts = line.closed ? [...line.pts, line.pts[0]] : line.pts
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
  return len
}

/** 把线性色写成 rgba()（标线颜色按线性值画进画布，着色器直接用） */
function rgba(c: Color3, alpha: number): string {
  return `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${alpha})`
}

/** 标线覆盖图：RGBA 画布，A 为覆盖度 */
function createPaintTexture(plan: SitePlan, mapper: PlanMapper, scene: Scene): DynamicTexture {
  const tex = createDynamicCanvas(scene, 'ssPaint', mapper.size)
  tex.anisotropicFilteringLevel = 8
  const ctx = tex.getContext() as CanvasRenderingContext2D
  ctx.save()
  ctx.clearRect(0, 0, mapper.size, mapper.size)
  ctx.scale(mapper.scale, mapper.scale)
  ctx.translate(-mapper.minX, -mapper.minZ)
  ctx.lineCap = 'butt'
  ctx.lineJoin = 'round'

  // 中线：宽路黄色，窄路白色虚线；太短或太窄的路段不画
  for (const road of plan.roads) {
    if (road.width < 6.5 || polylineLength(road) < 10) continue
    const wide = road.width >= 12
    const pts = road.closed ? [...road.pts, road.pts[0]] : road.pts
    ctx.strokeStyle = rgba(linear(wide ? '#e8b422' : '#eef0f2'), 0.9)
    ctx.lineWidth = wide ? 0.22 : 0.18
    ctx.setLineDash(wide ? [4, 5] : [3, 4])
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.stroke()
  }
  ctx.setLineDash([])

  // 斑马线：条纹沿 axis 方向，铺满 width
  ctx.fillStyle = rgba(linear('#f2f4f5'), 0.88)
  for (const cw of DEFAULT_SITE_DESIGN.crosswalks) {
    const stripe = 0.45
    const step = 0.9
    for (let s = -cw.width / 2; s + stripe <= cw.width / 2 + 1e-6; s += step) {
      if (cw.axis === 'x') ctx.fillRect(cw.x - cw.length / 2, cw.z + s, cw.length, stripe)
      else ctx.fillRect(cw.x + s, cw.z - cw.length / 2, stripe, cw.length)
    }
  }

  // 停车位
  ctx.strokeStyle = rgba(linear('#eef0f2'), 0.85)
  ctx.lineWidth = 0.12
  for (const bay of plan.bays) ctx.strokeRect(bay.x0, bay.z0, bay.x1 - bay.x0, bay.z1 - bay.z0)

  // 地面文字
  for (const label of DEFAULT_SITE_DESIGN.labels) {
    ctx.save()
    ctx.translate(label.x, label.z)
    ctx.rotate(label.angle)
    ctx.fillStyle = rgba(linear(label.color), 0.9)
    ctx.font = `bold ${label.size}px "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(label.text, 0, 0)
    ctx.restore()
  }
  ctx.restore()
  tex.update(false)
  return tex
}

/**
 * 区域掩码：R 边界绿化带，G 台座。
 * G = 延伸到底板底面的裙边三角形在平面上的投影 + 场地外沿一圈。
 * 不靠格线判定外沿：规划网格的「场地外」是按朝上面栅格化出来的，裙边斜面有的被记成场地内、有的没有，
 * 竖直墙离格线也有远有近；直接用网格自身的裙边三角形最准。
 * 地下室剖切墙同样是从地面落到 -7.1，靠「墙外侧是不是场地外」排除（见下）；内部 -6.1 → -7.1 的台阶上沿太低，也进不来。
 */
function createMaskTexture(plan: SitePlan, ground: PlanMesh, mapper: PlanMapper, scene: Scene): DynamicTexture {
  const tex = createDynamicCanvas(scene, 'ssMask', mapper.size)
  const ctx = tex.getContext() as CanvasRenderingContext2D
  ctx.clearRect(0, 0, mapper.size, mapper.size)
  const { cols, rows, zone, verge } = plan
  const ox = (plan.x0 - mapper.minX) * mapper.scale
  const oz = (plan.z0 - mapper.minZ) * mapper.scale
  const cell = plan.cell * mapper.scale
  const nearEdge = new Uint8Array(cols * rows)
  const insideAt = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < cols && y < rows && zone[y * cols + x] !== Zone.Outside
  /** 以某格为中心的 r 格范围内有「场地外」（含网格补边之外） */
  const withinOfOutside = (x: number, y: number, r: number): boolean => {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (!insideAt(x + dx, y + dy)) return true
      }
    }
    return false
  }
  // 场地外沿内侧 2 格：外沿立面片元的 xz 压在边界上，只标一侧会来回跳
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (!insideAt(x, y)) continue
      let near = false
      for (let dy = -2; dy <= 2 && !near; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (!insideAt(x + dx, y + dy)) {
            near = true
            break
          }
        }
      }
      nearEdge[y * cols + x] = near ? 1 : 0
    }
  }
  // 外侧要盖住整圈裙边：底板外沿不是竖直的墙，而是一圈约 10 个单位宽的斜面，
  // 只扩 2 格的话斜面下半段会露出原色，低角度下掩码的像素阶梯还会被拉成锯齿。
  // 网格四周只补了 4 格，这里连网格之外的格子一起标（只往外扩，不往里，免得染到地下室剖切面的墙）
  const rowExtent: Array<[number, number]> = []
  for (let y = 0; y < rows; y++) {
    let minX = Infinity
    let maxX = -Infinity
    for (let x = 0; x < cols; x++) {
      if (!insideAt(x, y)) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
    }
    rowExtent.push([minX, maxX])
  }
  const apronCells: Array<[number, number]> = []
  for (let y = -APRON_WIDTH; y < rows + APRON_WIDTH; y++) {
    for (let x = -APRON_WIDTH; x < cols + APRON_WIDTH; x++) {
      if (insideAt(x, y)) continue
      let possible = false
      for (let dy = -APRON_WIDTH; dy <= APRON_WIDTH && !possible; dy++) {
        const row = rowExtent[y + dy]
        if (row && x >= row[0] - APRON_WIDTH && x <= row[1] + APRON_WIDTH) possible = true
      }
      if (!possible) continue
      let near = false
      for (let dy = -APRON_WIDTH; dy <= APRON_WIDTH && !near; dy++) {
        for (let dx = -APRON_WIDTH; dx <= APRON_WIDTH; dx++) {
          if (insideAt(x + dx, y + dy)) {
            near = true
            break
          }
        }
      }
      if (near) apronCells.push([x, y])
    }
  }
  // 通道叠加（绿化带同时也在外沿上，不能互相盖掉）
  ctx.globalCompositeOperation = 'lighter'
  ctx.fillStyle = 'rgb(255, 0, 0)'
  for (let i = 0; i < verge.length; i++) {
    if (verge[i]) ctx.fillRect(ox + (i % cols) * cell, oz + Math.floor(i / cols) * cell, cell + 0.6, cell + 0.6)
  }
  ctx.fillStyle = 'rgb(0, 255, 0)'
  for (let i = 0; i < nearEdge.length; i++) {
    if (nearEdge[i]) {
      ctx.fillRect(ox + (i % cols) * cell, oz + Math.floor(i / cols) * cell, cell + 0.6, cell + 0.6)
    }
  }
  for (const [x, y] of apronCells) ctx.fillRect(ox + x * cell, oz + y * cell, cell + 0.6, cell + 0.6)
  // 裙边三角形：斜面在平面上有面积，直接填充；竖直墙在平面上只是一条线，要描粗。
  // 取「伸到底板底面、且上沿高过地下室地面」的：地下室内部 -6.1 → -7.1 的台阶也是这个深度，但上沿在 -6.1，不算
  ctx.strokeStyle = 'rgb(0, 255, 0)'
  ctx.lineWidth = Math.max(3, plan.cell * 1.5 * mapper.scale)
  ctx.lineJoin = 'round'
  const { positions, indices } = ground
  const skirtLimit = PEDESTAL_HEIGHT + 0.8
  for (let i = 0; i < indices.length; i += 3) {
    const p = [0, 1, 2].map((k) => {
      const v = indices[i + k] * 3
      return [positions[v], positions[v + 1], positions[v + 2]]
    })
    if (Math.max(p[0][1], p[1][1], p[2][1]) < PIT_FLOOR_HEIGHT + 0.5) continue
    if (Math.min(p[0][1], p[1][1], p[2][1]) >= skirtLimit) continue
    const cx = (p[0][0] + p[1][0] + p[2][0]) / 3
    const cz = (p[0][2] + p[1][2] + p[2][2]) / 3
    // 还得真是外沿：地下室剖切墙也是从地面一直落到 -7.1。竖直墙看法线朝外 3 个单位处——外沿墙外面是场地外，
    // 剖切墙外面是坑底或楼栋；斜面在平面上有面积，重心压在场地外沿上，用离「场地外」的格数判。
    // 按格数判竖直墙不行：地下室南墙的西端离场地西边界只有 7 格，会落进环形范围
    const ux = p[1][0] - p[0][0]
    const uy = p[1][1] - p[0][1]
    const uz = p[1][2] - p[0][2]
    const vx = p[2][0] - p[0][0]
    const vy = p[2][1] - p[0][1]
    const vz = p[2][2] - p[0][2]
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    const nHoriz = Math.hypot(nx, nz)
    if (nHoriz < 1e-6) continue
    if (Math.abs(ny) > 0.3 * Math.hypot(nx, ny, nz)) {
      if (!withinOfOutside(Math.floor(cx - plan.x0), Math.floor(cz - plan.z0), 4)) continue
    } else if (insideAt(Math.floor(cx + (nx / nHoriz) * 3 - plan.x0), Math.floor(cz + (nz / nHoriz) * 3 - plan.z0))) {
      continue
    }
    ctx.beginPath()
    for (const q of p) {
      const px = (q[0] - mapper.minX) * mapper.scale
      const py = (q[2] - mapper.minZ) * mapper.scale
      if (q === p[0]) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()
    ctx.fill()
    ctx.stroke()
  }
  tex.update(false)
  return tex
}

/** 场地轮廓沿阳光方向的投影，给外围大地做柔和的落地阴影（R 通道） */
function createShadowTexture(plan: SitePlan, mapper: PlanMapper, scene: Scene): DynamicTexture {
  const tex = createDynamicCanvas(scene, 'ssShadow', mapper.size)
  const ctx = tex.getContext() as CanvasRenderingContext2D
  ctx.clearRect(0, 0, mapper.size, mapper.size)
  // 太阳方向 (-0.5, -1, -0.3)：影子落向 -x / -z，偏移按台座高度估算
  const offsetX = -0.5 * Math.abs(PEDESTAL_HEIGHT) * mapper.scale
  const offsetY = -0.3 * Math.abs(PEDESTAL_HEIGHT) * mapper.scale
  const { cols, rows, zone } = plan
  const ox = (plan.x0 - mapper.minX) * mapper.scale
  const oz = (plan.z0 - mapper.minZ) * mapper.scale
  const cell = plan.cell * mapper.scale
  ctx.filter = `blur(${Math.round(5 * mapper.scale)}px)`
  ctx.fillStyle = 'rgb(255, 255, 255)'
  // 逐行连成横条，减少 fillRect 次数
  for (let y = 0; y < rows; y++) {
    let start = -1
    for (let x = 0; x <= cols; x++) {
      const inside = x < cols && zone[y * cols + x] !== Zone.Outside
      if (inside && start < 0) start = x
      if (!inside && start >= 0) {
        ctx.fillRect(ox + start * cell + offsetX, oz + y * cell + offsetY, (x - start) * cell, cell + 0.5)
        start = -1
      }
    }
  }
  ctx.filter = 'none'
  tex.update(false)
  return tex
}

// ---------------------------------------------------------------------------
// 程序化道具
// ---------------------------------------------------------------------------

function makePbr(
  scene: Scene,
  name: string,
  albedo: string | null,
  options: { roughness?: number; metallic?: number; emissive?: string | null; emissiveIntensity?: number } = {},
): PBRMaterial {
  const mat = new PBRMaterial(name, scene)
  if (albedo) mat.albedoColor = linear(albedo)
  mat.metallic = options.metallic ?? 0
  mat.roughness = options.roughness ?? 0.9
  if (options.emissive) {
    mat.emissiveColor = linear(options.emissive).scale(options.emissiveIntensity ?? 1)
  }
  return mat
}

/** 按位置哈希做径向抖动，让低模树冠不那么规则（同一位置的重复顶点位移一致，平面着色不裂） */
function jitterVertices(mesh: Mesh, amount: number, seed: number): void {
  const positions = mesh.getVerticesData(VertexBuffer.PositionKind)
  if (!positions) return
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]
    const y = positions[i + 1]
    const z = positions[i + 2]
    const h = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed) * 43758.5453
    const k = 1 + (h - Math.floor(h) - 0.5) * 2 * amount
    positions[i] = x * k
    positions[i + 1] = y * k
    positions[i + 2] = z * k
  }
  mesh.updateVerticesData(VertexBuffer.PositionKind, positions)
  mesh.refreshBoundingInfo()
}

/** 局部坐标的平移 / 旋转 / 缩放 → 世界矩阵（叠加地面网格的世界变换） */
const instanceLocal = Matrix.Identity()
function instanceMatrix(
  groundWorld: Matrix,
  x: number,
  y: number,
  z: number,
  rotY: number,
  scale: number,
  out: Matrix,
): void {
  Matrix.ComposeToRef(
    new Vector3(scale, scale, scale),
    Quaternion.RotationYawPitchRoll(rotY, 0, 0),
    new Vector3(x, y, z),
    instanceLocal,
  )
  instanceLocal.multiplyToRef(groundWorld, out)
}

/** 把实例矩阵（及实例颜色）写进 thin instance 缓冲 */
function applyThinInstances(mesh: Mesh, matrices: Matrix[], colors: Float32Array | null): void {
  const buffer = new Float32Array(matrices.length * 16)
  matrices.forEach((m, i) => m.copyToArray(buffer, i * 16))
  // Babylon 9：世界矩阵缓冲的 kind 是 matrix（旧版是 world）
  mesh.thinInstanceSetBuffer('matrix', buffer, 16, true)
  if (colors) mesh.thinInstanceSetBuffer('color', colors, 4, true)
  mesh.thinInstanceRefreshBoundingInfo()
}

function attach(mesh: Mesh, root: TransformNode, material: Material, tracked: Material[]): Mesh {
  mesh.parent = root
  mesh.isPickable = false
  mesh.material = material
  tracked.push(material)
  return mesh
}

/** 树：树干 + 三种树冠（圆冠 / 高冠 / 针叶），原点在树根 */
function createTreeMeshes(scene: Scene, root: TransformNode, tracked: Material[]): { trunk: Mesh; crowns: Mesh[] } {
  const trunk = MeshBuilder.CreateCylinder(
    'ssTrunk',
    { height: 3.4, diameterTop: 0.22, diameterBottom: 0.42, tessellation: 7 },
    scene,
  )
  trunk.bakeTransformIntoVertices(Matrix.Translation(0, 1.7, 0))
  attach(trunk, root, makePbr(scene, 'ssTrunk', SITE_COLORS.trunk, { roughness: 0.95 }), tracked)

  const crownMat = makePbr(scene, 'ssCrown', null, { roughness: 0.95 })
  const round = MeshBuilder.CreateIcoSphere(
    'ssCrownRound',
    { radius: 2.5, subdivisions: 2, flat: true, updatable: true },
    scene,
  )
  jitterVertices(round, 0.09, 1)
  round.bakeTransformIntoVertices(Matrix.Scaling(1, 0.84, 1))
  round.bakeTransformIntoVertices(Matrix.Translation(0, 5.1, 0))

  const tall = MeshBuilder.CreateIcoSphere(
    'ssCrownTall',
    { radius: 2.3, subdivisions: 2, flat: true, updatable: true },
    scene,
  )
  jitterVertices(tall, 0.09, 2)
  tall.bakeTransformIntoVertices(Matrix.Scaling(0.86, 1.18, 0.86))
  tall.bakeTransformIntoVertices(Matrix.Translation(0, 5.7, 0))

  const coneA = MeshBuilder.CreateCylinder(
    'ssConeA',
    { height: 5.2, diameterTop: 0.5, diameterBottom: 3.8, tessellation: 8 },
    scene,
  )
  coneA.position.y = 4.2
  const coneB = MeshBuilder.CreateCylinder(
    'ssConeB',
    { height: 2.8, diameterTop: 0.1, diameterBottom: 2.4, tessellation: 8 },
    scene,
  )
  coneB.position.y = 7.0
  const conifer = Mesh.MergeMeshes([coneA, coneB], true, true) as Mesh
  conifer.name = 'ssCrownConifer'

  const crowns = [round, tall, conifer]
  for (const crown of crowns) attach(crown, root, crownMat, tracked)
  return { trunk, crowns }
}

/** 路灯：灯杆 + 悬臂（+z 方向）+ 发光灯头，原点在灯杆脚 */
function createLampMeshes(
  scene: Scene,
  root: TransformNode,
  tracked: Material[],
): { pole: Mesh; head: Mesh } {
  const pole = MeshBuilder.CreateCylinder('ssLampPole', { height: 6.2, diameter: 0.14, tessellation: 8 }, scene)
  pole.position.y = 3.1
  const arm = MeshBuilder.CreateBox('ssLampArm', { width: 0.1, height: 0.1, depth: 1.7 }, scene)
  arm.position.set(0, 6.15, 0.85)
  const merged = Mesh.MergeMeshes([pole, arm], true, true) as Mesh
  merged.name = 'ssLampPole'
  attach(merged, root, makePbr(scene, 'ssLampPole', SITE_COLORS.pole, { roughness: 0.45, metallic: 0.6 }), tracked)

  const head = MeshBuilder.CreateBox('ssLampHead', { width: 0.26, height: 0.14, depth: 0.8 }, scene)
  head.position.set(0, 6.05, 1.45)
  attach(
    head,
    root,
    makePbr(scene, 'ssLampHead', '#dfe3e6', {
      roughness: 0.3,
      emissive: '#fff2c8',
      emissiveIntensity: 1.6,
    }),
    tracked,
  )
  return { pole: merged, head }
}

/** 汽车：车身（实例颜色）+ 座舱与车轮（深色），车长沿 z，原点在车底中心 */
function createCarMeshes(scene: Scene, root: TransformNode, tracked: Material[]): { body: Mesh; dark: Mesh } {
  const body = MeshBuilder.CreateBox('ssCarBody', { width: 1.9, height: 0.72, depth: 4.4 }, scene)
  body.position.y = 0.74
  attach(body, root, makePbr(scene, 'ssCarBody', null, { roughness: 0.35, metallic: 0.2 }), tracked)

  const parts: Mesh[] = []
  const cabin = MeshBuilder.CreateBox('ssCarCabin', { width: 1.7, height: 0.6, depth: 2.2 }, scene)
  cabin.position.set(0, 1.38, -0.25)
  parts.push(cabin)
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const wheel = MeshBuilder.CreateCylinder('ssCarWheel', { height: 0.24, diameter: 0.66, tessellation: 12 }, scene)
      wheel.rotation.z = Math.PI / 2
      wheel.position.set(sx * 0.82, 0.33, sz * 1.45)
      parts.push(wheel)
    }
  }
  const dark = Mesh.MergeMeshes(parts, true, true) as Mesh
  dark.name = 'ssCarDark'
  attach(dark, root, makePbr(scene, 'ssCarDark', SITE_COLORS.carDark, { roughness: 0.5 }), tracked)
  return { body, dark }
}

// ---------------------------------------------------------------------------
// 楼栋名称牌
// ---------------------------------------------------------------------------

/** 牌面贴图尺寸（像素），宽高比就是牌子的宽高比 */
const SIGN_TEXTURE_WIDTH = 512
const SIGN_TEXTURE_HEIGHT = 176
/** 参考距离下的牌子宽度（模型单位）；按距离缩放，屏幕上大小基本不变 */
const SIGN_WIDTH = 20
const SIGN_REF_DISTANCE = 260
const SIGN_SCALE_MIN = 0.5
const SIGN_SCALE_MAX = 2.4
/** 牌子底边离楼顶（含屋顶设备）的净空：楼顶包围盒上方一点，俯视时不压屋顶 */
const SIGN_CLEARANCE = 4
/** 屋面板聚成体块的最小面积，再小的是楼层线脚一类的窄条 */
const MIN_BLOCK_AREA = 400
/** 立面文字离最近体块的最大水平距离，超过说明对不上楼，不挂牌 */
const MAX_LABEL_TO_BLOCK = 30
const SIGN_COLORS = { bg: '#0c2140', border: '#4ba6ff', accent: '#35d0ff', text: '#ffffff' } as const
/** 牌子永远画在模型和管线之上：放到第 2 组、排在同组最后画，并且不做深度测试（转到楼背面时也不被挡住） */
const SIGN_RENDER_GROUP = 2
const SIGN_ALPHA_INDEX = 990

interface BuildingBlock {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  /** 屋面板面积加权重心（落在屋面上） */
  cx: number
  cz: number
  /** 屋面板高度 */
  roofY: number
  /** 体块范围内的最高点（含屋顶设备、出屋面结构） */
  topY: number
}

/**
 * 楼栋体块：roofMeshes 里朝上、高度 ≥ 6 的大面积面板按「同高 + 顶点相连」聚成一块。
 * 这个模型的屋面板在 地面 网格里；建筑 网格里的楼层线脚面积小，会被过滤掉，只用来量最高点。
 */
function findBuildingBlocks(
  roofMeshes: AbstractMesh[],
  detailMeshes: AbstractMesh[],
  groundInv: Matrix,
): BuildingBlock[] {
  interface Face {
    y: number
    pts: Vector3[]
    area: number
  }
  const faces: Face[] = []
  const toGround = new Matrix()
  const a = new Vector3()
  const b = new Vector3()
  const c = new Vector3()
  const ab = new Vector3()
  const ac = new Vector3()
  const n = new Vector3()
  for (const mesh of roofMeshes) {
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind)
    const indices = mesh.getIndices()
    if (!positions || !indices) continue
    mesh.computeWorldMatrix(true).multiplyToRef(groundInv, toGround)
    for (let i = 0; i < indices.length; i += 3) {
      const corner = (k: number, out: Vector3): void => {
        const v = indices[i + k] * 3
        Vector3.TransformCoordinatesFromFloatsToRef(positions[v], positions[v + 1], positions[v + 2], toGround, out)
      }
      corner(0, a)
      corner(1, b)
      corner(2, c)
      b.subtractToRef(a, ab)
      c.subtractToRef(a, ac)
      Vector3.CrossToRef(ab, ac, n)
      const len = n.length()
      if (len === 0 || n.y / len < 0.9) continue
      const y = (a.y + b.y + c.y) / 3
      if (y < 6) continue
      faces.push({ y, pts: [a.clone(), b.clone(), c.clone()], area: len / 2 })
    }
  }

  // 并查集：高度相同且共享顶点的面属于同一块屋面
  const parent = faces.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const byVertex = new Map<string, number[]>()
  faces.forEach((face, i) => {
    for (const p of face.pts) {
      const key = `${Math.round(face.y * 20)}|${Math.round(p.x * 20)},${Math.round(p.z * 20)}`
      const list = byVertex.get(key)
      if (list) list.push(i)
      else byVertex.set(key, [i])
    }
  })
  for (const list of byVertex.values()) {
    for (let i = 1; i < list.length; i++) parent[find(list[0])] = find(list[i])
  }
  const clusters = new Map<number, Face[]>()
  faces.forEach((face, i) => {
    const r = find(i)
    const list = clusters.get(r)
    if (list) list.push(face)
    else clusters.set(r, [face])
  })

  const blocks: BuildingBlock[] = []
  const blockFaces: Face[][] = []
  for (const list of clusters.values()) {
    let area = 0
    let minX = Infinity
    let maxX = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    let cx = 0
    let cz = 0
    for (const face of list) {
      area += face.area
      // 面积加权：面心按面积累加
      const fx = (face.pts[0].x + face.pts[1].x + face.pts[2].x) / 3
      const fz = (face.pts[0].z + face.pts[1].z + face.pts[2].z) / 3
      cx += fx * face.area
      cz += fz * face.area
      for (const p of face.pts) {
        if (p.x < minX) minX = p.x
        if (p.x > maxX) maxX = p.x
        if (p.z < minZ) minZ = p.z
        if (p.z > maxZ) maxZ = p.z
      }
    }
    if (area < MIN_BLOCK_AREA) continue
    blocks.push({ minX, maxX, minZ, maxZ, cx: cx / area, cz: cz / area, roofY: list[0].y, topY: list[0].y })
    blockFaces.push(list)
  }

  // 最高点：出屋面机房、冷却塔基础等。按屋面实际覆盖范围归属而不是包围盒——
  // 弧形楼和相邻楼的包围盒会互相套住，用包围盒会把别家的屋顶高度算进来。
  // 做法：把每块屋面的三角形栅格化到 1 单位的格子，再查每个顶点落在谁的屋面上。
  let gridMinX = Infinity
  let gridMinZ = Infinity
  let gridMaxX = -Infinity
  let gridMaxZ = -Infinity
  for (const block of blocks) {
    gridMinX = Math.min(gridMinX, block.minX)
    gridMinZ = Math.min(gridMinZ, block.minZ)
    gridMaxX = Math.max(gridMaxX, block.maxX)
    gridMaxZ = Math.max(gridMaxZ, block.maxZ)
  }
  const cols = Math.ceil(gridMaxX - gridMinX) + 2
  const rows = Math.ceil(gridMaxZ - gridMinZ) + 2
  const owner = new Int16Array(cols * rows).fill(-1)
  const cellRoof = new Float32Array(cols * rows)
  const inTriangle = (px: number, pz: number, [a, b, c]: Vector3[]): boolean => {
    const d1 = (px - b.x) * (a.z - b.z) - (a.x - b.x) * (pz - b.z)
    const d2 = (px - c.x) * (b.z - c.z) - (b.x - c.x) * (pz - c.z)
    const d3 = (px - a.x) * (c.z - a.z) - (c.x - a.x) * (pz - a.z)
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0
    return !(hasNeg && hasPos)
  }
  blockFaces.forEach((list, index) => {
    for (const face of list) {
      const fx0 = Math.max(0, Math.floor(Math.min(face.pts[0].x, face.pts[1].x, face.pts[2].x) - gridMinX))
      const fz0 = Math.max(0, Math.floor(Math.min(face.pts[0].z, face.pts[1].z, face.pts[2].z) - gridMinZ))
      const fx1 = Math.min(cols - 1, Math.floor(Math.max(face.pts[0].x, face.pts[1].x, face.pts[2].x) - gridMinX))
      const fz1 = Math.min(rows - 1, Math.floor(Math.max(face.pts[0].z, face.pts[1].z, face.pts[2].z) - gridMinZ))
      for (let gz = fz0; gz <= fz1; gz++) {
        for (let gx = fx0; gx <= fx1; gx++) {
          if (!inTriangle(gx + gridMinX + 0.5, gz + gridMinZ + 0.5, face.pts)) continue
          // 两块屋面在平面上有重叠时，格子归更高的那块（高处的构件属于高楼）
          const cell = gz * cols + gx
          if (owner[cell] < 0 || blocks[index].roofY > cellRoof[cell]) {
            owner[cell] = index
            cellRoof[cell] = blocks[index].roofY
          }
        }
      }
    }
  })
  const v = new Vector3()
  for (const mesh of detailMeshes) {
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind)
    if (!positions) continue
    mesh.computeWorldMatrix(true).multiplyToRef(groundInv, toGround)
    for (let i = 0; i < positions.length; i += 3) {
      Vector3.TransformCoordinatesFromFloatsToRef(positions[i], positions[i + 1], positions[i + 2], toGround, v)
      const gx = Math.floor(v.x - gridMinX)
      const gz = Math.floor(v.z - gridMinZ)
      if (gx < 0 || gz < 0 || gx >= cols || gz >= rows) continue
      const index = owner[gz * cols + gx]
      // 只算高出本层屋面的点；屋面以下的楼层线脚不算
      if (index >= 0 && v.y > blocks[index].topY) blocks[index].topY = v.y
    }
  }
  return blocks
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.arcTo(x + w, y, x + w, y + r, r)
  ctx.lineTo(x + w, y + h - r)
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r)
  ctx.lineTo(x + r, y + h)
  ctx.arcTo(x, y + h, x, y + h - r, r)
  ctx.lineTo(x, y + r)
  ctx.arcTo(x, y, x + r, y, r)
  ctx.closePath()
}

/** 牌面：深色圆角底板 + 下指的小三角 + 蓝色描边，颜色按线性值画（贴图不做 sRGB 解码） */
function createSignTexture(name: string, scene: Scene): DynamicTexture {
  // 走标准材质的 UV，贴图要按 Babylon 默认翻转 Y（和自定义着色器里自己算 uv 的覆盖图相反）
  const tex = new DynamicTexture(
    `ssSignTex_${name}`,
    { width: SIGN_TEXTURE_WIDTH, height: SIGN_TEXTURE_HEIGHT },
    scene,
    true,
    Texture.TRILINEAR_SAMPLINGMODE,
    undefined,
    true,
  )
  tex.wrapU = Texture.CLAMP_ADDRESSMODE
  tex.wrapV = Texture.CLAMP_ADDRESSMODE
  const ctx = tex.getContext() as CanvasRenderingContext2D
  const W = SIGN_TEXTURE_WIDTH
  const H = SIGN_TEXTURE_HEIGHT
  const top = 8
  const bottom = H - 34
  const bg = rgba(linear(SIGN_COLORS.bg), 0.9)
  ctx.clearRect(0, 0, W, H)
  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)'
  ctx.shadowBlur = 16
  ctx.shadowOffsetY = 6
  roundRectPath(ctx, 12, top, W - 24, bottom - top, 28)
  ctx.fillStyle = bg
  ctx.fill()
  ctx.restore()
  roundRectPath(ctx, 12, top, W - 24, bottom - top, 28)
  ctx.lineWidth = 5
  ctx.strokeStyle = rgba(linear(SIGN_COLORS.border), 1)
  ctx.stroke()
  roundRectPath(ctx, 34, top + 22, 10, bottom - top - 44, 5)
  ctx.fillStyle = rgba(linear(SIGN_COLORS.accent), 1)
  ctx.fill()
  // 下指的小三角画在描边之后，盖住接缝处的那段边线
  ctx.beginPath()
  ctx.moveTo(W / 2 - 22, bottom - 4)
  ctx.lineTo(W / 2 + 22, bottom - 4)
  ctx.lineTo(W / 2, H - 4)
  ctx.closePath()
  ctx.fillStyle = bg
  ctx.fill()
  ctx.font = 'bold 88px "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = rgba(linear(SIGN_COLORS.text), 1)
  ctx.fillText(name, W / 2 + 10, (top + bottom) / 2 + 4)
  tex.update()
  tex.hasAlpha = true
  return tex
}

function createSignMesh(name: string, tex: DynamicTexture, scene: Scene, tracked: Material[]): Mesh {
  const mesh = MeshBuilder.CreatePlane(
    `ssSign_${name}`,
    { width: SIGN_WIDTH, height: (SIGN_WIDTH * SIGN_TEXTURE_HEIGHT) / SIGN_TEXTURE_WIDTH, sideOrientation: Mesh.DOUBLESIDE },
    scene,
  )
  const mat = new PBRMaterial(`ssSignMat_${name}`, scene)
  mat.albedoTexture = tex
  mat.opacityTexture = tex
  mat.transparencyMode = Material.MATERIAL_ALPHABLEND
  mat.unlit = true
  // 场景曝光是 0.75，再过 ACES，白色文字会发灰；乘回去一点
  mat.albedoColor = new Color3(1.4, 1.4, 1.4)
  mat.backFaceCulling = false
  mat.disableDepthWrite = true
  // 各渲染组共用模型的深度缓冲，不关深度测试的话牌子转到楼背面就会被挡住
  mat.depthFunction = Constants.ALWAYS
  mesh.material = mat
  tracked.push(mat)
  mesh.renderingGroupId = SIGN_RENDER_GROUP
  mesh.alphaIndex = SIGN_ALPHA_INDEX
  mesh.billboardMode = Mesh.BILLBOARDMODE_ALL
  mesh.isPickable = false
  return mesh
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

export interface SiteScapeApi {
  /** 场地数据（地面网格的局部坐标） */
  readonly plan: SitePlan | null
  isEnabled(): boolean
  setEnabled(enabled: boolean): void
  /** 楼栋名称牌（挂在场地景观下，场地景观关掉时一并隐藏） */
  areSignsVisible(): boolean
  setSignsVisible(visible: boolean): void
  dispose(): void
}

/** 节点自身及其直接子级里真正的网格 */
function collectMeshes(node: AbstractMesh | TransformNode): AbstractMesh[] {
  const out: AbstractMesh[] = []
  if (typeof (node as AbstractMesh).getTotalVertices === 'function') {
    const mesh = node as AbstractMesh
    if (mesh.getTotalVertices() > 0) out.push(mesh)
  }
  if ('getChildMeshes' in node && typeof node.getChildMeshes === 'function') {
    for (const child of node.getChildMeshes(true)) {
      if (child.getTotalVertices() > 0) out.push(child)
    }
  }
  return out
}

/** 小型可复现随机数（与 sitePlan 的种子错开） */
function makeRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function createSiteScape(app: AppOrchestrator): SiteScapeApi | null {
  const ctx = app.getContext()
  if (!ctx) return null
  const scene = ctx.scene
  const model = app.getModelModule()

  // --- 地面网格（上色对象）与同组的周边建筑（布置时避让） ---
  const groundMeshes: AbstractMesh[] = []
  const blockerMeshes: AbstractMesh[] = []
  for (const node of model.findPartNodes(TERRAIN_GROUP_NAME)) {
    for (const child of node.getChildren()) {
      const meshes = collectMeshes(child as AbstractMesh | TransformNode)
      if (child.name === GROUND_NODE_NAME) groundMeshes.push(...meshes)
      else blockerMeshes.push(...meshes)
    }
  }
  const toPlanMesh = (mesh: AbstractMesh): PlanMesh | null => {
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind)
    const indices = mesh.getIndices()
    if (!positions || !indices || !positions.length || !indices.length) return null
    return { positions, indices }
  }
  const groundData = groundMeshes.map(toPlanMesh).find((m): m is PlanMesh => !!m)
  if (!groundData) {
    console.warn(`[siteScape] ground "${GROUND_NODE_NAME}" not found under "${TERRAIN_GROUP_NAME}"`)
    return null
  }
  const blockers = blockerMeshes.map(toPlanMesh).filter((m): m is PlanMesh => !!m)
  const plan = buildSitePlan(groundData, DEFAULT_SITE_DESIGN, blockers)

  // 地面网格的世界变换：布置坐标都是它的局部坐标
  const reference = groundMeshes[0]
  reference.computeWorldMatrix(true)
  const groundWorld = reference.getWorldMatrix().clone()
  const translation = groundWorld.getTranslation()

  const root = new TransformNode('siteScape', scene)
  const materials: Material[] = []
  const textures: Texture[] = []

  // --- 覆盖图 ---
  const paintMapper = createPlanMapper(plan, PAINT_TEXTURE_SIZE)
  const lowMapper = createPlanMapper(plan, MASK_TEXTURE_SIZE)
  const paint = createPaintTexture(plan, paintMapper, scene)
  const mask = createMaskTexture(plan, groundData, lowMapper, scene)
  const shadow = createShadowTexture(plan, lowMapper, scene)
  textures.push(paint, mask, shadow)

  const setCamera = (effect: Effect): void => {
    const cam = scene.activeCamera
    if (cam) effect.setVector3('ssCamPos', cam.position)
  }

  // --- 地面：按高度分区上色 ---
  const groundColors: number[] = []
  for (const key of ['asphalt', 'paving', 'lawn', 'deck', 'wall', 'pedestal'] as const) {
    const c = linear(SITE_COLORS[key])
    groundColors.push(c.r, c.g, c.b)
  }
  const worldInvCache = new WeakMap<AbstractMesh, Matrix>()
  const patchGround = (mat: PBRMaterial): void =>
    patchPbrShader(
      mat,
      {
        id: 'ground',
        uniforms: ['ssWorldInv', 'ssUvRect', 'ssColors', 'ssCamPos'],
        samplers: ['ssPaintSampler', 'ssMaskSampler'],
        prelude: GROUND_PRELUDE,
        inserts: [
          { marker: '#define CUSTOM_FRAGMENT_BEFORE_LIGHTS', code: GROUND_CODE },
          { marker: '#define CUSTOM_FRAGMENT_UPDATE_METALLICROUGHNESS', code: GROUND_ROUGH_CODE },
        ],
      },
      (effect, mesh) => {
        let worldInv = worldInvCache.get(mesh)
        if (!worldInv) {
          worldInv = mesh.computeWorldMatrix(true).clone().invert()
          worldInvCache.set(mesh, worldInv)
        }
        effect.setMatrix('ssWorldInv', worldInv)
        effect.setTexture('ssPaintSampler', paint)
        effect.setTexture('ssMaskSampler', mask)
        effect.setVector4('ssUvRect', new Vector4(paintMapper.minX, paintMapper.minZ, 1 / paintMapper.extent, 1 / paintMapper.extent))
        effect.setArray3('ssColors', groundColors)
        setCamera(effect)
      },
    )
  // 设备模式等会把材质 clone 一份；Material.clone 不带 customShaderNameResolve，克隆出来要补上
  scene.onNewMaterialAddedObservable.add((mat) => {
    if (mat instanceof PBRMaterial && mat.name.startsWith(GROUND_MATERIAL_PREFIX)) patchGround(mat)
  })

  const groundMaterials: Array<{ mesh: AbstractMesh; original: Material; patched: Material }> = []
  for (const mesh of groundMeshes) {
    const original = mesh.material
    if (!(original instanceof PBRMaterial)) continue
    const patched = original.clone(`${GROUND_MATERIAL_PREFIX}${mesh.name}`) as PBRMaterial
    patchGround(patched)
    materials.push(patched)
    groundMaterials.push({ mesh, original, patched })
    swapMaterial(mesh, patched)
  }

  // --- 外围大地：无光照、透明混合，近处深灰蓝，往外淡出到全透明（露出天空穹顶的下半部分） ---
  const table = MeshBuilder.CreatePlane('ssTable', { size: TABLE_SIZE, sideOrientation: Mesh.DOUBLESIDE }, scene)
  table.rotation.x = Math.PI / 2
  table.isPickable = false
  table.parent = root
  const centerX = (plan.bounds.minX + plan.bounds.maxX) / 2
  const centerZ = (plan.bounds.minZ + plan.bounds.maxZ) / 2
  table.position.set(centerX + translation.x, TABLE_HEIGHT + translation.y, centerZ + translation.z)
  const tableMat = makePbr(scene, 'ssTable', null)
  tableMat.unlit = true
  tableMat.transparencyMode = Material.MATERIAL_ALPHABLEND
  materials.push(tableMat)
  table.material = tableMat
  const nearColor = toVec3(linear(SITE_COLORS.tableNear))
  patchPbrShader(
    tableMat,
    {
      id: 'table',
      uniforms: ['ssCenter', 'ssNearColor', 'ssUvRect', 'ssCamPos', 'ssTime'],
      samplers: ['ssShadowSampler'],
      prelude: TABLE_PRELUDE,
      inserts: [{ marker: '#define CUSTOM_FRAGMENT_BEFORE_LIGHTS', code: TABLE_CODE }],
    },
    (effect) => {
      effect.setVector3('ssCenter', table.position)
      effect.setVector3('ssNearColor', nearColor)
      // 动画用的时间（秒）；取模免得跑久了浮点精度掉下来
      effect.setFloat('ssTime', (performance.now() / 1000) % 3600)
      effect.setTexture('ssShadowSampler', shadow)
      effect.setVector4(
        'ssUvRect',
        new Vector4(
          lowMapper.minX + translation.x,
          lowMapper.minZ + translation.z,
          1 / lowMapper.extent,
          1 / lowMapper.extent,
        ),
      )
      setCamera(effect)
    },
  )

  // --- 道具 ---
  const rand = makeRandom(DEFAULT_SITE_DESIGN.seed + 7)
  const trees = createTreeMeshes(scene, root, materials)
  const lamps = createLampMeshes(scene, root, materials)
  const cars = createCarMeshes(scene, root, materials)

  const trunkMatrices: Matrix[] = []
  const crownMatrices: Matrix[][] = [[], [], []]
  const crownColors: number[][] = [[], [], []]
  const planterMatrices: Matrix[] = []
  const coniferGreens = ['#356f33', '#3d7a38', '#2f6a3a'] as const
  let streetIndex = 0
  for (const tree of plan.trees) {
    const m = new Matrix()
    instanceMatrix(groundWorld, tree.x, tree.y, tree.z, tree.rot, tree.scale, m)
    trunkMatrices.push(m)
    let variant: number
    if (tree.kind === 'lawn') {
      const r = rand()
      variant = r < 0.42 ? 0 : r < 0.8 ? 1 : 2
    } else {
      variant = streetIndex++ % 3 === 2 ? 1 : 0
    }
    crownMatrices[variant].push(m)
    const palette = variant === 2 ? coniferGreens : TREE_GREENS
    const c = linear(palette[Math.floor(rand() * palette.length)])
    crownColors[variant].push(c.r, c.g, c.b, 1)
    if (tree.kind === 'plaza') {
      const pm = new Matrix()
      instanceMatrix(groundWorld, tree.x, tree.y, tree.z, 0, 1, pm)
      planterMatrices.push(pm)
    }
  }
  applyThinInstances(trees.trunk, trunkMatrices, null)
  trees.crowns.forEach((crown, i) => {
    applyThinInstances(crown, crownMatrices[i], new Float32Array(crownColors[i]))
  })

  const lampMatrices = plan.lamps.map((lamp) => {
    const m = new Matrix()
    instanceMatrix(groundWorld, lamp.x, lamp.y, lamp.z, lamp.rot, 1, m)
    return m
  })
  applyThinInstances(lamps.pole, lampMatrices, null)
  applyThinInstances(lamps.head, lampMatrices, null)

  const carMatrices: Matrix[] = []
  const carColors: number[] = []
  for (const car of plan.cars) {
    const m = new Matrix()
    instanceMatrix(groundWorld, car.x, car.y, car.z, car.rot, 1, m)
    carMatrices.push(m)
    const c = linear(car.color)
    carColors.push(c.r, c.g, c.b, 1)
  }
  applyThinInstances(cars.body, carMatrices, new Float32Array(carColors))
  applyThinInstances(cars.dark, carMatrices, null)

  const planter = MeshBuilder.CreateBox('ssPlanter', { width: 2.6, height: 0.5, depth: 2.6 }, scene)
  planter.position.y = 0.25
  attach(planter, root, makePbr(scene, 'ssPlanter', SITE_COLORS.planter, { roughness: 0.85 }), materials)
  applyThinInstances(planter, planterMatrices, null)

  // --- 水景：石沿（环面）+ 水面，水面低于沿口；之前的实心石台顶面与水面共面，会闪出放射状条纹 ---
  if (plan.pond) {
    const { x, z, y, radius } = plan.pond
    const rim = MeshBuilder.CreateTorus('ssPondRim', { diameter: radius * 2 + 0.5, thickness: 0.7, tessellation: 48 }, scene)
    attach(rim, root, makePbr(scene, 'ssPondRim', SITE_COLORS.stone, { roughness: 0.8 }), materials)
    const water = MeshBuilder.CreateCylinder('ssPondWater', { height: 0.04, diameter: radius * 2 + 0.2, tessellation: 48 }, scene)
    attach(
      water,
      root,
      makePbr(scene, 'ssPondWater', SITE_COLORS.water, { roughness: 0.3, emissive: SITE_COLORS.water, emissiveIntensity: 0.3 }),
      materials,
    )
    for (const [mesh, h] of [
      [rim, 0.14],
      [water, 0.1],
    ] as Array<[Mesh, number]>) {
      const m = new Matrix()
      instanceMatrix(groundWorld, x, y + h, z, 0, 1, m)
      m.decomposeToTransformNode(mesh)
    }
  }

  // --- 楼栋名称牌：按立面文字网格或配置里的锚点找到楼栋体块，牌子挂在体块的正上方 ---
  const signs: Mesh[] = []
  const signRoot = new TransformNode('ssSigns', scene)
  signRoot.parent = root
  const groundInv = groundWorld.clone().invert()
  const blocks = findBuildingBlocks(groundMeshes, blockerMeshes, groundInv)
  const named = new Map<BuildingBlock, string>()
  for (const item of DEFAULT_SITE_DESIGN.buildings) {
    // 定位点：同名文字可能贴了好几个面，全收进来；一个都没有再用配置里的锚点
    const points: Vector3[] = []
    for (const label of scene.meshes) {
      if (label.name !== item.label || label.getTotalVertices() <= 0) continue
      label.computeWorldMatrix(true)
      points.push(Vector3.TransformCoordinates(label.getBoundingInfo().boundingBox.centerWorld, groundInv))
    }
    if (points.length === 0 && item.at) points.push(new Vector3(item.at[0], 0, item.at[1]))
    if (points.length === 0) {
      console.warn(`[siteScape] building "${item.name}": label mesh "${item.label}" not found and no anchor, skipped`)
      continue
    }
    let block: BuildingBlock | null = null
    let best = Infinity
    for (const local of points) {
      for (const candidate of blocks) {
        const dx = local.x < candidate.minX ? candidate.minX - local.x : local.x > candidate.maxX ? local.x - candidate.maxX : 0
        const dz = local.z < candidate.minZ ? candidate.minZ - local.z : local.z > candidate.maxZ ? local.z - candidate.maxZ : 0
        const d = Math.hypot(dx, dz)
        if (d < best) {
          best = d
          block = candidate
        }
      }
    }
    if (!block || best > MAX_LABEL_TO_BLOCK) {
      console.warn(`[siteScape] building "${item.name}" has no block within ${MAX_LABEL_TO_BLOCK}, skipped`)
      continue
    }
    if (named.has(block)) continue
    named.set(block, item.name)
  }
  const signHeight = (SIGN_WIDTH * SIGN_TEXTURE_HEIGHT) / SIGN_TEXTURE_WIDTH
  for (const [block, name] of named) {
    const tex = createSignTexture(name, scene)
    textures.push(tex)
    const sign = createSignMesh(name, tex, scene, materials)
    sign.parent = signRoot
    const anchor = new Vector3(block.cx, block.topY + SIGN_CLEARANCE + signHeight / 2, block.cz)
    sign.position.copyFrom(Vector3.TransformCoordinates(anchor, groundWorld))
    signs.push(sign)
  }
  // 牌子按到相机的距离缩放：远看不糊成一团，近看不糊脸
  const scaleObserver = scene.onBeforeRenderObservable.add(() => {
    const cam = scene.activeCamera
    if (!cam) return
    for (const sign of signs) {
      const d = Vector3.Distance(cam.position, sign.absolutePosition)
      sign.scaling.setAll(Math.min(SIGN_SCALE_MAX, Math.max(SIGN_SCALE_MIN, d / SIGN_REF_DISTANCE)))
    }
  })

  console.info(
    `[siteScape] ground zones painted on ${groundMaterials.length} mesh(es); ` +
      `trees ${plan.trees.length}, lamps ${plan.lamps.length}, cars ${plan.cars.length}, bays ${plan.bays.length}; ` +
      `building blocks ${blocks.length}, signs ${signs.length}`,
  )

  let enabled = true
  let signsVisible = true
  return {
    plan,
    isEnabled: () => enabled,
    setEnabled(on: boolean): void {
      enabled = on
      root.setEnabled(on)
      for (const item of groundMaterials) swapMaterial(item.mesh, on ? item.patched : item.original)
    },
    areSignsVisible: () => signsVisible,
    setSignsVisible(on: boolean): void {
      signsVisible = on
      signRoot.setEnabled(on)
    },
    dispose(): void {
      scene.onBeforeRenderObservable.remove(scaleObserver)
      for (const item of groundMaterials) swapMaterial(item.mesh, item.original)
      root.dispose(false, false)
      for (const mat of materials) mat.dispose(false, false)
      for (const tex of textures) tex.dispose()
    },
  }
}

