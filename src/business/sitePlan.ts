/**
 * 场地景观 · 纯数据层（不依赖 Babylon，可在 Node 里直接跑）。
 *
 * 职责：
 * 1. 把「地面」网格的顶面按高度分区光栅到方格（路 / 铺装 / 草坡 / 台地 / 建筑 / 地下室）；
 * 2. 叠加设计区域（停车场、边界绿化带）；
 * 3. 从路面提取中心线（距离变换 + 山脊追踪），供标线绘制；
 * 4. 布置树木、路灯、车位与车辆。
 *
 * 坐标一律是地面网格的局部坐标（= GLB 坐标），y 向上，单位与模型一致。
 * 高度分层取自 GLB：路面 0、人行/广场 0.1、草坡 0.2~3.9、台地 4、地下室台基 -6.1。
 */

export const Zone = {
  /** 场地外 */
  Outside: 0,
  /** 地下室剖切台基及底板（保持原样，不放任何东西） */
  Pit: 1,
  /** 道路 / 停车场（沥青） */
  Road: 2,
  /** 人行道 / 广场（铺装） */
  Pave: 3,
  /** 草坡 / 绿地 */
  Lawn: 4,
  /** 4 m 台地（铺装） */
  Deck: 5,
  /** 体块建筑（保持原样） */
  Building: 6,
} as const

export type Zone = (typeof Zone)[keyof typeof Zone]

export interface PlanMesh {
  positions: ArrayLike<number>
  indices: ArrayLike<number>
}

export interface Polyline {
  /** 局部坐标 [x, z] 序列 */
  pts: Array<[number, number]>
  /** 所在路面宽度（中心线最高点到路缘距离的两倍） */
  width: number
  closed: boolean
}

export interface Crosswalk {
  /** 中心 */
  x: number
  z: number
  /** 斑马线横跨道路的方向：沿 x 还是沿 z 铺条纹 */
  axis: 'x' | 'z'
  /** 横跨道路方向的跨度 */
  length: number
  /** 沿道路方向的宽度 */
  width: number
}

export interface GroundLabel {
  x: number
  z: number
  text: string
  /** 字高（模型单位） */
  size: number
  /** 旋转角（弧度），0 表示沿 +x 阅读 */
  angle: number
  color: string
}

export interface Bay {
  x0: number
  z0: number
  x1: number
  z1: number
}

export type TreeKind = 'street' | 'lawn' | 'deck' | 'plaza'

export interface TreeInstance {
  x: number
  z: number
  y: number
  rot: number
  scale: number
  kind: TreeKind
}

export interface PropInstance {
  x: number
  z: number
  y: number
  rot: number
}

export interface CarInstance {
  x: number
  z: number
  y: number
  rot: number
  color: string
}

export interface Pond {
  x: number
  z: number
  y: number
  radius: number
}

/**
 * 楼栋名称牌。定位楼栋靠 label 或 at（至少给一个）：
 * - label：GLB「标注」组里贴在立面上的文字网格名（文字本身是网格，读不出字符串，按实际内容对应）
 * - at：楼栋锚点（地面网格局部坐标 x/z），按它找最近的楼栋体块。模型一更新文字网格常常就没了，所以要有这个兜底
 */
export interface BuildingSign {
  /** 牌子上显示的文字 */
  name: string
  label?: string
  at?: [number, number]
}

export interface SiteDesign {
  /** 光栅单元边长（模型单位） */
  cell: number
  /** 停车场矩形 [x0, z0, x1, z1]，只占用其中的路面单元 */
  parking: [number, number, number, number]
  /** 沿场地边界留给绿化带的宽度 */
  vergeWidth: number
  /** 水景：圆心与半径；落点不是草地时忽略 */
  pond: { x: number; z: number; radius: number }
  /** 住院楼北侧入口广场的树列 */
  plazaRow: { x0: number; x1: number; z: number; step: number }
  crosswalks: Crosswalk[]
  labels: GroundLabel[]
  /** 楼栋上方的名称牌；文字网格和锚点都对不上楼栋体块的不显示 */
  buildings: BuildingSign[]
  seed: number
}

export const DEFAULT_SITE_DESIGN: SiteDesign = {
  cell: 1,
  // 西南角原本是一整片 38 宽的空硬地，划成地面停车场
  parking: [-108, 122, -72, 172],
  vergeWidth: 3,
  // 中心花园里的圆形水景
  pond: { x: 27, z: 92, radius: 7.5 },
  plazaRow: { x0: -22, x1: 58, z: 0, step: 12 },
  crosswalks: [
    // 门诊楼东侧人行道 ↔ 中央草坡，横跨环路西段
    { x: -24, z: 91, axis: 'x', length: 13, width: 4 },
    // 环路北段
    { x: 20, z: 60, axis: 'z', length: 10, width: 4 },
    // 东侧道路
    { x: 70, z: 63, axis: 'z', length: 10, width: 4 },
    // 停车场 ↔ 门诊楼西侧
    { x: -92, z: 100, axis: 'x', length: 14, width: 4 },
  ],
  labels: [
    { x: -4, z: 118, text: '消防通道  严禁占用', size: 2.2, angle: -Math.PI / 2, color: '#f2c21b' },
    { x: 62, z: 86, text: '消防通道  严禁占用', size: 2.2, angle: Math.PI / 2.6, color: '#f2c21b' },
    { x: -90, z: 146, text: 'P', size: 9, angle: 0, color: '#f4f6f8' },
  ],
  // label 是早期模型（广医三院_20261221）立面上的文字网格名：Text.003 在住院楼，Text.002 在门诊楼，Text.001 在行政楼。
  // 广医三院_20261223 起模型里没有这些文字了，靠 at 定位：取三栋楼屋面包围盒的中心（楼栋挪了位置要跟着改）
  buildings: [
    { name: '住院楼', label: 'Text.003', at: [7, 25] },
    { name: '门诊楼', label: 'Text.002', at: [-52, 124] },
    { name: '行政楼', label: 'Text.001', at: [26, 165] },
  ],
  seed: 20261222,
}

export interface SitePlan {
  cell: number
  /** 网格原点（局部坐标）与列数 / 行数 */
  x0: number
  z0: number
  cols: number
  rows: number
  /** 每格分区（Zone） */
  zone: Uint8Array
  /** 每格顶面高度（场地外为 NaN） */
  height: Float32Array
  /** 被其它网格（周边建筑等）占据的格子，布置时避开 */
  blocked: Uint8Array
  /** 边界绿化带（由路面改成的草地） */
  verge: Uint8Array
  /** 覆盖图应覆盖的局部坐标范围 */
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  /** 道路中心线 */
  roads: Polyline[]
  trees: TreeInstance[]
  lamps: PropInstance[]
  bays: Bay[]
  cars: CarInstance[]
  pond: Pond | null
}

// ---------------------------------------------------------------------------
// 高度分层
// ---------------------------------------------------------------------------

const H_ROAD = 0
const H_PAVE = 0.1
const H_DECK = 4
const LEVEL_EPS = 0.06

/** 顶面高度 → 分区（与着色器里的判定保持一致） */
export function zoneOfHeight(h: number): Zone {
  if (h <= -0.5) return Zone.Pit
  if (Math.abs(h - H_ROAD) <= LEVEL_EPS) return Zone.Road
  if (Math.abs(h - H_PAVE) <= LEVEL_EPS) return Zone.Pave
  if (h > H_PAVE + LEVEL_EPS && h < H_DECK - 0.08) return Zone.Lawn
  if (h <= H_DECK + 0.6) return Zone.Deck
  return Zone.Building
}

// ---------------------------------------------------------------------------
// 随机数（可复现）
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------
// 光栅化与距离变换
// ---------------------------------------------------------------------------

/** 把网格的朝上三角形逐格回调（cx, cz 为格心，height 为该点的插值高度） */
function rasterTopFaces(
  mesh: PlanMesh,
  cell: number,
  x0: number,
  z0: number,
  cols: number,
  rows: number,
  onCell: (index: number, cx: number, cz: number, height: number) => void,
): void {
  const { positions, indices } = mesh
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3
    const ib = indices[i + 1] * 3
    const ic = indices[i + 2] * 3
    const ax = positions[ia]
    const ay = positions[ia + 1]
    const az = positions[ia + 2]
    const bx = positions[ib]
    const by = positions[ib + 1]
    const bz = positions[ib + 2]
    const cx = positions[ic]
    const cy = positions[ic + 1]
    const cz = positions[ic + 2]
    // 法线 y 分量符号：只取朝上的面
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
    if (ny <= 1e-6) continue
    const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
    if (Math.abs(det) < 1e-9) continue

    const gx0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - x0) / cell))
    const gx1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx, cx) - x0) / cell))
    const gz0 = Math.max(0, Math.floor((Math.min(az, bz, cz) - z0) / cell))
    const gz1 = Math.min(rows - 1, Math.floor((Math.max(az, bz, cz) - z0) / cell))
    for (let gz = gz0; gz <= gz1; gz++) {
      const pz = z0 + (gz + 0.5) * cell
      for (let gx = gx0; gx <= gx1; gx++) {
        const px = x0 + (gx + 0.5) * cell
        const d1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz)
        const d2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz)
        const d3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az)
        if ((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0)) continue
        const l1 = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) / det
        const l2 = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) / det
        onCell(gz * cols + gx, px, pz, l1 * ay + l2 * by + (1 - l1 - l2) * cy)
      }
    }
  }
}

/** 把网格所有三角形的投影逐格回调（用于占用掩码） */
function rasterFootprint(
  mesh: PlanMesh,
  cell: number,
  x0: number,
  z0: number,
  cols: number,
  rows: number,
  onCell: (index: number) => void,
): void {
  const { positions, indices } = mesh
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3
    const ib = indices[i + 1] * 3
    const ic = indices[i + 2] * 3
    const ax = positions[ia]
    const az = positions[ia + 2]
    const bx = positions[ib]
    const bz = positions[ib + 2]
    const cx = positions[ic]
    const cz = positions[ic + 2]
    const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
    if (Math.abs(det) < 1e-9) continue
    const gx0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - x0) / cell))
    const gx1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx, cx) - x0) / cell))
    const gz0 = Math.max(0, Math.floor((Math.min(az, bz, cz) - z0) / cell))
    const gz1 = Math.min(rows - 1, Math.floor((Math.max(az, bz, cz) - z0) / cell))
    for (let gz = gz0; gz <= gz1; gz++) {
      const pz = z0 + (gz + 0.5) * cell
      for (let gx = gx0; gx <= gx1; gx++) {
        const px = x0 + (gx + 0.5) * cell
        const d1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz)
        const d2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz)
        const d3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az)
        if ((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0)) continue
        onCell(gz * cols + gx)
      }
    }
  }
}

/**
 * 欧氏距离变换：每个格子到最近「源格」（source=1）格心的距离（格数）。
 * 源格自身为 0；没有源格时为 Infinity。
 */
function edt(source: Uint8Array, cols: number, rows: number): Float32Array {
  const n = cols * rows
  // 远大于任何可能的平方距离，又能与 q*q 相加不丢精度
  const INF = 1e9
  const f = new Float64Array(Math.max(cols, rows))
  const d = new Float64Array(f.length)
  const v = new Int32Array(f.length)
  const z = new Float64Array(f.length + 1)
  const g = new Float64Array(n)
  for (let i = 0; i < n; i++) g[i] = source[i] ? 0 : INF

  const edt1d = (m: number) => {
    let k = 0
    v[0] = 0
    z[0] = -Infinity
    z[1] = Infinity
    for (let q = 1; q < m; q++) {
      let s: number
      for (;;) {
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
        if (s <= z[k]) k--
        else break
      }
      k++
      v[k] = q
      z[k] = s
      z[k + 1] = Infinity
    }
    k = 0
    for (let q = 0; q < m; q++) {
      while (z[k + 1] < q) k++
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]
    }
  }

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) f[x] = g[y * cols + x]
    edt1d(cols)
    for (let x = 0; x < cols; x++) g[y * cols + x] = d[x]
  }
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) f[y] = g[y * cols + x]
    edt1d(rows)
    for (let y = 0; y < rows; y++) g[y * cols + x] = d[y]
  }
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = g[i] >= INF ? Infinity : Math.sqrt(g[i])
  return out
}

// ---------------------------------------------------------------------------
// 路面中心线
// ---------------------------------------------------------------------------

const N8: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
]

function simplifyRdp(pts: Array<[number, number]>, eps: number): Array<[number, number]> {
  if (pts.length < 3) return pts.slice()
  const a = pts[0]
  const b = pts[pts.length - 1]
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const len = Math.hypot(dx, dz) || 1e-9
  let idx = 0
  let dm = 0
  for (let i = 1; i < pts.length - 1; i++) {
    const dist = Math.abs((pts[i][0] - a[0]) * dz - (pts[i][1] - a[1]) * dx) / len
    if (dist > dm) {
      dm = dist
      idx = i
    }
  }
  if (dm > eps) {
    return [...simplifyRdp(pts.slice(0, idx + 1), eps).slice(0, -1), ...simplifyRdp(pts.slice(idx), eps)]
  }
  return [a, b]
}

/** RDP 简化；闭合折线先从离起点最远处劈成两半，避免首尾重合退化成一个点 */
function simplifyClosed(
  pts: Array<[number, number]>,
  eps: number,
  closed: boolean,
): Array<[number, number]> {
  if (!closed || pts.length < 4) return simplifyRdp(pts, eps)
  let far = 1
  let dm = -1
  for (let i = 1; i < pts.length; i++) {
    const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2
    if (d > dm) {
      dm = d
      far = i
    }
  }
  const a = simplifyRdp(pts.slice(0, far + 1), eps)
  const b = simplifyRdp([...pts.slice(far), pts[0]], eps)
  return [...a.slice(0, -1), ...b.slice(0, -1)]
}

/**
 * 从路面掩码提取中心线。
 * 先对路面做距离变换（每个路面格到最近路缘的距离），距离场的山脊就是路面中线；
 * 再从最宽处出发，沿山脊连续追踪：以上一步的方向预测、沿梯度横向校正回山脊、
 * 再用实际位移更新方向。相比逐格贪心，这种走法在等宽路面（并列的山脊）和路口处不会来回打结。
 */
export function traceRoadCenterlines(
  isRoad: Uint8Array,
  cols: number,
  rows: number,
  x0: number,
  z0: number,
  cell: number,
): Polyline[] {
  const n = cols * rows
  const curb = new Uint8Array(n)
  for (let i = 0; i < n; i++) curb[i] = isRoad[i] ? 0 : 1
  // 格点距离场有毛刺，先做两次 [1,2,1] 分离模糊，梯度才稳定
  const raw = edt(curb, cols, rows)
  const exact = raw.slice()
  const dist = new Float32Array(n)
  const tmp = new Float32Array(n)
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const l = x > 0 ? raw[y * cols + x - 1] : raw[y * cols + x]
        const r = x < cols - 1 ? raw[y * cols + x + 1] : raw[y * cols + x]
        tmp[y * cols + x] = (l + raw[y * cols + x] * 2 + r) * 0.25
      }
    }
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const u = y > 0 ? tmp[(y - 1) * cols + x] : tmp[y * cols + x]
        const d = y < rows - 1 ? tmp[(y + 1) * cols + x] : tmp[y * cols + x]
        raw[y * cols + x] = (u + tmp[y * cols + x] * 2 + d) * 0.25
      }
    }
  }
  dist.set(raw)
  for (let i = 0; i < n; i++) if (!isFinite(dist[i])) dist[i] = 0

  // 格坐标：整数坐标即格心。双线性采样 + 中心差分梯度
  const at = (ix: number, iy: number): number =>
    ix < 0 || iy < 0 || ix >= cols || iy >= rows ? 0 : dist[iy * cols + ix]
  const sample = (gx: number, gy: number): number => {
    const ix = Math.floor(gx)
    const iy = Math.floor(gy)
    const tx = gx - ix
    const ty = gy - iy
    return (
      (at(ix, iy) * (1 - tx) + at(ix + 1, iy) * tx) * (1 - ty) +
      (at(ix, iy + 1) * (1 - tx) + at(ix + 1, iy + 1) * tx) * ty
    )
  }
  const grad = (gx: number, gy: number): [number, number] => {
    const h = 0.5
    return [
      (sample(gx + h, gy) - sample(gx - h, gy)) / (2 * h),
      (sample(gx, gy + h) - sample(gx, gy - h)) / (2 * h),
    ]
  }
  const isRoadAt = (gx: number, gy: number): boolean => {
    const ix = Math.round(gx)
    const iy = Math.round(gy)
    return ix >= 0 && iy >= 0 && ix < cols && iy < rows && isRoad[iy * cols + ix] === 1
  }

  // 山脊种子：5x5 邻域内的局部极大，按宽度从大到小处理
  const seeds: number[] = []
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x
      if (!isRoad[i] || dist[i] < 2.0) continue
      let mx = 0
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx || dy) mx = Math.max(mx, at(x + dx, y + dy))
        }
      }
      if (dist[i] >= mx - 0.05) seeds.push(i)
    }
  }
  seeds.sort((a, b) => dist[b] - dist[a])

  const visited = new Uint8Array(n)
  const STEP = 0.6
  const MIN_D = 1.5

  /**
   * 种子点周围的山脊方向：在半径 r 的圆上采样距离场，局部极大值的方向就是山脊。
   * 普通路面中线得到一对相反方向；路口（距离场的峰）得到各条分支的方向。
   */
  const ridgeDirections = (sx: number, sy: number): Array<[number, number]> => {
    const K = 24
    const r = 2.0
    const vals: number[] = []
    for (let k = 0; k < K; k++) {
      const a = (k / K) * Math.PI * 2
      vals.push(sample(sx + Math.cos(a) * r, sy + Math.sin(a) * r))
    }
    const dirs: Array<[number, number]> = []
    for (let k = 0; k < K; k++) {
      const v = vals[k]
      const prev = vals[(k + K - 1) % K]
      const next = vals[(k + 1) % K]
      if (v < MIN_D || v < prev || v < next) continue
      // 平台上的相邻采样会并列，只取偶数位那个
      if (v === prev && k % 2 === 1) continue
      const a = (k / K) * Math.PI * 2
      const dir: [number, number] = [Math.cos(a), Math.sin(a)]
      if (dirs.some((d) => d[0] * dir[0] + d[1] * dir[1] > 0.85)) continue
      dirs.push(dir)
    }
    return dirs
  }

  /** 从 (sx, sy) 朝 (dx, dy) 方向沿山脊追踪，返回途径的格坐标序列 */
  const walk = (
    sx: number,
    sy: number,
    dx: number,
    dy: number,
  ): { pts: Array<[number, number]>; reachedStart: boolean } => {
    let px = sx
    let py = sy
    let tx = dx
    let ty = dy
    let far = 0
    const pts: Array<[number, number]> = []
    const recent: number[] = []
    for (let step = 0; step < 6000; step++) {
      // 预测：沿当前方向走一步
      let qx = px + tx * STEP
      let qy = py + ty * STEP
      // 校正：沿梯度方向做一维搜索，把点横向拉回距离场的极大（山脊）
      for (let k = 0; k < 2; k++) {
        const [gx, gy] = grad(qx, qy)
        const gl = Math.hypot(gx, gy)
        if (gl < 0.02) break
        let bestS = 0
        let bestV = sample(qx, qy)
        for (let s = -1.5; s <= 1.5; s += 0.25) {
          const v = sample(qx + (gx / gl) * s, qy + (gy / gl) * s)
          if (v > bestV) {
            bestV = v
            bestS = s
          }
        }
        qx += (gx / gl) * bestS
        qy += (gy / gl) * bestS
      }
      const mx = qx - px
      const my = qy - py
      const ml = Math.hypot(mx, my)
      if (ml < STEP * 0.25) break // 被拉回原地：峰顶没有这个方向的分支
      // 方向以实际位移为主做平滑
      let nx = (mx / ml) * 0.7 + tx * 0.3
      let ny = (my / ml) * 0.7 + ty * 0.3
      const nl = Math.hypot(nx, ny) || 1
      tx = nx / nl
      ty = ny / nl
      px = qx
      py = qy
      far = Math.max(far, Math.hypot(px - sx, py - sy))
      if (sample(px, py) < MIN_D || !isRoadAt(px, py)) break
      // 绕回起点 → 闭合环路
      if (step > 10 && far > 6 && Math.hypot(px - sx, py - sy) < STEP * 1.5) {
        return { pts, reachedStart: true }
      }
      const ci = Math.round(py) * cols + Math.round(px)
      if (visited[ci] && !recent.includes(ci)) break
      recent.push(ci)
      if (recent.length > 6) recent.shift()
      pts.push([px, py])
    }
    return { pts: far > 3 ? pts : [], reachedStart: false }
  }

  const lines: Polyline[] = []
  const emit = (cells: Array<[number, number]>, closed: boolean) => {
    if (cells.length < 6) return
    // 路径两侧 1 格内的山脊不再单独追踪（偶数宽度的路有两条等距山脊）
    for (const [cx, cy] of cells) {
      const ix = Math.round(cx)
      const iy = Math.round(cy)
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const nx = ix + ox
          const ny = iy + oy
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue
          visited[ny * cols + nx] = 1
        }
      }
    }
    let maxD = 0
    const rawPts: Array<[number, number]> = cells.map(([cx, cy]) => {
      maxD = Math.max(maxD, exact[Math.round(cy) * cols + Math.round(cx)] ?? 0)
      return [x0 + (cx + 0.5) * cell, z0 + (cy + 0.5) * cell]
    })
    const pts = simplifyClosed(rawPts, 0.4, closed)
    if (pts.length >= 2) lines.push({ pts, width: maxD * 2 * cell, closed })
  }

  for (const seed of seeds) {
    if (visited[seed]) continue
    const sx = seed % cols
    const sy = (seed - sx) / cols
    const dirs = ridgeDirections(sx, sy)
    if (!dirs.length) {
      visited[seed] = 1
      continue
    }
    // 一对相反方向：是同一条路，从种子向两边追踪后接起来
    if (dirs.length === 2 && dirs[0][0] * dirs[1][0] + dirs[0][1] * dirs[1][1] < -0.85) {
      const a = walk(sx, sy, dirs[0][0], dirs[0][1])
      const closed = a.reachedStart
      const b = closed ? [] : walk(sx, sy, dirs[1][0], dirs[1][1]).pts
      emit(closed ? [...a.pts, [sx, sy]] : [...a.pts.slice().reverse(), [sx, sy], ...b], closed)
      continue
    }
    // 路口 / 拐角：每条分支各是一条从种子出发的线
    for (const [dx, dy] of dirs) {
      const r = walk(sx, sy, dx, dy)
      emit([[sx, sy], ...r.pts], false)
    }
  }
  return lines
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export function buildSitePlan(ground: PlanMesh, design: SiteDesign, blockers: PlanMesh[] = []): SitePlan {
  const cell = design.cell
  const { positions } = ground
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    minX = Math.min(minX, positions[i])
    maxX = Math.max(maxX, positions[i])
    minZ = Math.min(minZ, positions[i + 2])
    maxZ = Math.max(maxZ, positions[i + 2])
  }
  // 四周留 4 格，保证场地边界外侧有「场地外」格子可用
  const pad = 4
  const x0 = Math.floor(minX / cell) * cell - pad * cell
  const z0 = Math.floor(minZ / cell) * cell - pad * cell
  const cols = Math.ceil((maxX - x0) / cell) + pad
  const rows = Math.ceil((maxZ - z0) / cell) + pad
  const n = cols * rows
  const height = new Float32Array(n).fill(NaN)
  const blocked = new Uint8Array(n)

  rasterTopFaces(ground, cell, x0, z0, cols, rows, (i, _cx, _cz, h) => {
    if (isNaN(height[i]) || h > height[i]) height[i] = h
  })
  for (const m of blockers) {
    rasterFootprint(m, cell, x0, z0, cols, rows, (i) => {
      blocked[i] = 1
    })
  }

  const zone = new Uint8Array(n)
  for (let i = 0; i < n; i++) zone[i] = isNaN(height[i]) ? Zone.Outside : zoneOfHeight(height[i])
  const vergeMask = new Uint8Array(n)

  // 边界绿化带：贴着场地外沿的路面改成草地
  const verge = Math.max(0, Math.round(design.vergeWidth / cell))
  if (verge > 0) {
    const changes: number[] = []
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x
        if (zone[i] !== Zone.Road) continue
        let nearEdge = false
        for (let dy = -verge; dy <= verge && !nearEdge; dy++) {
          for (let dx = -verge; dx <= verge; dx++) {
            if (dx * dx + dy * dy > verge * verge) continue
            const nx = x + dx
            const ny = y + dy
            if (nx < 0 || ny < 0 || nx >= cols || ny >= rows || zone[ny * cols + nx] === Zone.Outside) {
              nearEdge = true
              break
            }
          }
        }
        if (nearEdge) changes.push(i)
      }
    }
    for (const i of changes) {
      zone[i] = Zone.Lawn
      vergeMask[i] = 1
    }
  }

  // 距离场（格数）：到路面 / 到非路面同类 / 到地下室 / 到场地外
  const roadMask = new Uint8Array(n)
  for (let i = 0; i < n; i++) roadMask[i] = zone[i] === Zone.Road ? 1 : 0
  const distRoad = edt(roadMask, cols, rows)
  const nonLawn = new Uint8Array(n)
  const nonDeck = new Uint8Array(n)
  const pit = new Uint8Array(n)
  const outside = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    nonLawn[i] = zone[i] === Zone.Lawn ? 0 : 1
    nonDeck[i] = zone[i] === Zone.Deck ? 0 : 1
    pit[i] = zone[i] === Zone.Pit ? 1 : 0
    outside[i] = zone[i] === Zone.Outside ? 1 : 0
  }
  const distNonLawn = edt(nonLawn, cols, rows)
  const distNonDeck = edt(nonDeck, cols, rows)
  const distPit = edt(pit, cols, rows)
  const distOutside = edt(outside, cols, rows)

  // 停车场矩形内的路面不参与中心线提取
  const inParking = (x: number, z: number): boolean => {
    const [px0, pz0, px1, pz1] = design.parking
    return x >= px0 && x <= px1 && z >= pz0 && z <= pz1
  }
  for (let i = 0; i < n; i++) {
    if (roadMask[i] && inParking(x0 + ((i % cols) + 0.5) * cell, z0 + (Math.floor(i / cols) + 0.5) * cell)) {
      roadMask[i] = 0
    }
  }
  const roads = traceRoadCenterlines(roadMask, cols, rows, x0, z0, cell)

  const rand = mulberry32(design.seed)
  const cellX = (i: number) => x0 + ((i % cols) + 0.5) * cell
  const cellZ = (i: number) => z0 + (Math.floor(i / cols) + 0.5) * cell
  const idx = (x: number, z: number) => {
    const gx = Math.floor((x - x0) / cell)
    const gz = Math.floor((z - z0) / cell)
    return gx < 0 || gz < 0 || gx >= cols || gz >= rows ? -1 : gz * cols + gx
  }
  const zoneAt = (x: number, z: number): Zone => {
    const i = idx(x, z)
    return i < 0 ? Zone.Outside : (zone[i] as Zone)
  }

  /** 双线性插值地面高度；落在场地外返回 null */
  const heightAt = (x: number, z: number): number | null => {
    const fx = (x - x0) / cell - 0.5
    const fz = (z - z0) / cell - 0.5
    const gx = Math.floor(fx)
    const gz = Math.floor(fz)
    const tx = fx - gx
    const tz = fz - gz
    let sum = 0
    let weight = 0
    for (let dy = 0; dy <= 1; dy++) {
      for (let dx = 0; dx <= 1; dx++) {
        const cx = gx + dx
        const cz = gz + dy
        if (cx < 0 || cz < 0 || cx >= cols || cz >= rows) continue
        const h = height[cz * cols + cx]
        if (isNaN(h)) continue
        const w = (dx ? tx : 1 - tx) * (dy ? tz : 1 - tz)
        sum += h * w
        weight += w
      }
    }
    return weight > 1e-6 ? sum / weight : null
  }

  const farFromAll = (list: Array<{ x: number; z: number }>, x: number, z: number, r: number): boolean => {
    const r2 = r * r
    for (const p of list) {
      const dx = p.x - x
      const dz = p.z - z
      if (dx * dx + dz * dz < r2) return false
    }
    return true
  }

  // ---- 水景 ----
  let pond: Pond | null = null
  {
    const { x, z, radius } = design.pond
    const y = heightAt(x, z)
    let ok = y !== null && Math.abs(y - 3) < 0.2
    for (let a = 0; a < 16 && ok; a++) {
      const px = x + Math.cos((a / 16) * Math.PI * 2) * radius
      const pz = z + Math.sin((a / 16) * Math.PI * 2) * radius
      const i = idx(px, pz)
      ok = i >= 0 && zone[i] === Zone.Lawn && !blocked[i]
    }
    if (ok && y !== null) pond = { x, z, y, radius }
  }

  // ---- 路灯：人行道上贴路缘，间隔均匀 ----
  const lamps: PropInstance[] = []
  const lampCells: number[] = []
  for (let i = 0; i < n; i++) {
    if (zone[i] !== Zone.Pave || blocked[i]) continue
    if (distRoad[i] * cell < 1.2 || distRoad[i] * cell > 2.6) continue
    if (distOutside[i] * cell < 4 || distPit[i] * cell < 4) continue
    lampCells.push(i)
  }
  // 没有人行道的西侧道路：路灯立在停车场一侧
  const [pkX0, pkZ0, pkX1] = design.parking
  for (let i = 0; i < n; i++) {
    if (zone[i] !== Zone.Road || blocked[i]) continue
    const cx = cellX(i)
    const cz = cellZ(i)
    if (!inParking(cx, cz)) continue
    let edge = false
    const x = i % cols
    const y = (i - x) / cols
    for (const [dx, dy] of N8) {
      if (dx !== 0 && dy !== 0) continue
      const nx = x + dx
      const ny = y + dy
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue
      const j = ny * cols + nx
      if (zone[j] === Zone.Road && !inParking(cellX(j), cellZ(j))) edge = true
    }
    if (edge) lampCells.push(i)
  }
  const LAMP_SPACING = 18
  for (const i of lampCells) {
    const x = cellX(i) + (rand() - 0.5) * 0.6
    const z = cellZ(i) + (rand() - 0.5) * 0.6
    if (!farFromAll(lamps, x, z, LAMP_SPACING)) continue
    const y = heightAt(x, z)
    if (y === null) continue
    // 朝向：背向最近的路面格 → 灯臂伸向路面
    let bx = 0
    let bz = 0
    let best = Infinity
    const gx = i % cols
    const gz = (i - gx) / cols
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const nx = gx + dx
        const ny = gz + dy
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue
        if (zone[ny * cols + nx] !== Zone.Road) continue
        const d = dx * dx + dy * dy
        if (d < best) {
          best = d
          bx = dx
          bz = dy
        }
      }
    }
    if (best === Infinity) continue
    lamps.push({ x, z, y, rot: Math.atan2(bx, bz) })
  }

  // ---- 树木 ----
  const trees: TreeInstance[] = []
  const canopy: Array<{ x: number; z: number }> = [...lamps]

  // 行道树：人行道上离路缘 1.6~3.4
  const STREET_SPACING = 9
  for (let i = 0; i < n; i++) {
    if (zone[i] !== Zone.Pave || blocked[i]) continue
    const d = distRoad[i] * cell
    if (d < 1.6 || d > 3.4) continue
    if (distOutside[i] * cell < 4 || distPit[i] * cell < 5) continue
    const x = cellX(i) + (rand() - 0.5) * 1.2
    const z = cellZ(i) + (rand() - 0.5) * 1.2
    if (!farFromAll(canopy, x, z, STREET_SPACING)) continue
    const y = heightAt(x, z)
    if (y === null) continue
    trees.push({ x, z, y, rot: rand() * Math.PI * 2, scale: 0.85 + rand() * 0.3, kind: 'street' })
    canopy.push(trees[trees.length - 1])
  }

  // 边界绿化带只有 3 宽，单独按固定间距排一行
  const VERGE_SPACING = 10
  for (let i = 0; i < n; i++) {
    if (!vergeMask[i] || blocked[i]) continue
    const x = cellX(i) + (rand() - 0.5) * 0.8
    const z = cellZ(i) + (rand() - 0.5) * 0.8
    if (!farFromAll(canopy, x, z, VERGE_SPACING)) continue
    const y = heightAt(x, z)
    if (y === null) continue
    trees.push({ x, z, y, rot: rand() * Math.PI * 2, scale: 0.85 + rand() * 0.3, kind: 'street' })
    canopy.push(trees[trees.length - 1])
  }

  // 草地上的树：离任何非草地 2.5 以上，随机分布
  const LAWN_SPACING = 7.5
  const lawnCells: number[] = []
  for (let i = 0; i < n; i++) {
    if (zone[i] !== Zone.Lawn || blocked[i]) continue
    if (distNonLawn[i] * cell < 2.5) continue
    lawnCells.push(i)
  }
  for (let i = lawnCells.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[lawnCells[i], lawnCells[j]] = [lawnCells[j], lawnCells[i]]
  }
  for (const i of lawnCells) {
    const x = cellX(i) + (rand() - 0.5) * 1.5
    const z = cellZ(i) + (rand() - 0.5) * 1.5
    if (pond && Math.hypot(x - pond.x, z - pond.z) < pond.radius + 3.5) continue
    if (!farFromAll(canopy, x, z, LAWN_SPACING)) continue
    const y = heightAt(x, z)
    if (y === null) continue
    trees.push({ x, z, y, rot: rand() * Math.PI * 2, scale: 0.8 + rand() * 0.45, kind: 'lawn' })
    canopy.push(trees[trees.length - 1])
  }

  // 台地上的树
  const DECK_SPACING = 15
  for (let i = 0; i < n; i++) {
    if (zone[i] !== Zone.Deck || blocked[i]) continue
    if (distNonDeck[i] * cell < 4.5) continue
    const x = cellX(i) + (rand() - 0.5) * 2
    const z = cellZ(i) + (rand() - 0.5) * 2
    if (!farFromAll(canopy, x, z, DECK_SPACING)) continue
    const y = heightAt(x, z)
    if (y === null) continue
    trees.push({ x, z, y, rot: rand() * Math.PI * 2, scale: 0.9 + rand() * 0.25, kind: 'deck' })
    canopy.push(trees[trees.length - 1])
  }

  // 入口广场树列
  const row = design.plazaRow
  for (let x = row.x0; x <= row.x1 + 1e-6; x += row.step) {
    if (zoneAt(x, row.z) !== Zone.Pave) continue
    const i = idx(x, row.z)
    if (i < 0 || blocked[i]) continue
    if (!farFromAll(canopy, x, row.z, 6)) continue
    const y = heightAt(x, row.z)
    if (y === null) continue
    trees.push({ x, z: row.z, y, rot: rand() * Math.PI * 2, scale: 0.8, kind: 'plaza' })
    canopy.push(trees[trees.length - 1])
  }

  // ---- 停车位与车辆 ----
  const BAY_W = 2.6
  const BAY_L = 5.3
  const AISLE = 6
  const bays: Bay[] = []
  const bayCx = pkX0 + 4
  // 通道 → 两排背靠背车位 → 通道 …（最后一排只有一列车位）
  const rowStarts: number[] = []
  let cursor = pkZ0
  for (let r = 0; r < 3; r++) {
    cursor += AISLE
    rowStarts.push(cursor)
    cursor += BAY_L
    if (r < 2) {
      rowStarts.push(cursor)
      cursor += BAY_L
    }
  }
  for (const zA of rowStarts) {
    for (let x = bayCx; x + BAY_W <= pkX1 - 2 + 1e-6; x += BAY_W) {
      const corners: Array<[number, number]> = [
        [x + 0.2, zA + 0.2],
        [x + BAY_W - 0.2, zA + 0.2],
        [x + 0.2, zA + BAY_L - 0.2],
        [x + BAY_W - 0.2, zA + BAY_L - 0.2],
      ]
      let ok = true
      for (const [cx, cz] of corners) {
        const i = idx(cx, cz)
        if (i < 0 || zone[i] !== Zone.Road || blocked[i]) ok = false
      }
      if (!ok) continue
      bays.push({ x0: x, z0: zA, x1: x + BAY_W, z1: zA + BAY_L })
    }
  }
  const CAR_COLORS = ['#e9ecef', '#2b2f33', '#8d949b', '#b32a2a', '#2a5ea8', '#d9dde1', '#f0f2f4', '#4a5158']
  const cars: CarInstance[] = []
  for (const bay of bays) {
    if (rand() > 0.55) continue
    const x = (bay.x0 + bay.x1) / 2 + (rand() - 0.5) * 0.3
    const z = (bay.z0 + bay.z1) / 2 + (rand() - 0.5) * 0.5
    const y = heightAt(x, z)
    if (y === null) continue
    cars.push({ x, z, y, rot: rand() < 0.5 ? 0 : Math.PI, color: CAR_COLORS[Math.floor(rand() * CAR_COLORS.length)] })
  }

  return {
    cell,
    x0,
    z0,
    cols,
    rows,
    zone,
    height,
    blocked,
    verge: vergeMask,
    bounds: { minX, maxX, minZ, maxZ },
    roads,
    trees,
    lamps,
    bays,
    cars,
    pond,
  }
}
