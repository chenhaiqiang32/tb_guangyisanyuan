import { ArcRotateCamera, ComputeAlpha, ComputeBeta } from '@babylonjs/core/Cameras/arcRotateCamera'
import '@babylonjs/core/Cameras/Inputs/arcRotateCameraPointersInput'
import '@babylonjs/core/Cameras/Inputs/arcRotateCameraMouseWheelInput'
import '@babylonjs/core/Cameras/Inputs/arcRotateCameraKeyboardMoveInput'
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector'
import type { Observer } from '@babylonjs/core/Misc/observable'
import type { Scene } from '@babylonjs/core/scene'
import type { Camera } from '@babylonjs/core/Cameras/camera'
import type { CameraConfig } from '../config/types'
import type { AppContext, SceneModule } from '../core/types'

/** 视角限制用到的量（世界坐标）：由模型包围盒和 config.camera.limits 算出 */
type ViewLimits = {
  /** 相机最低高度 */
  minY: number
  /** 拖动时轨道中心的水平活动范围 */
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

/** 把 value 夹进 [lo, hi]；上一帧就在范围外的（比如预设视角把中心放到了模型外）只许往范围内走，不硬拉回来 */
function clampAlong(value: number, prev: number, lo: number, hi: number): number {
  if (prev < lo) return Math.min(hi, Math.max(value, prev))
  if (prev > hi) return Math.max(lo, Math.min(value, prev))
  return Math.min(hi, Math.max(lo, value))
}

/** 相机位姿：优先用 position + target；无 target 时用旋转推算 */
export type CameraPose = {
  position: [number, number, number]
  /** 控制器轨道中心（camera target）；有则优先使用 */
  target?: [number, number, number]
  /** Euler XYZ，单位度；仅在无 target 时用于推算视线 */
  rotationDeg?: [number, number, number]
  /** 无 target 时的视线落点距离；默认 80 */
  lookDistance?: number
}

export type SetCameraPoseOptions = {
  /** 过渡时长（毫秒）；0 为立即切换。默认 1800 */
  durationMs?: number
}

/** 默认视角过渡时长：拉长后大范围切视角更稳 */
const DEFAULT_POSE_DURATION_MS = 1800

/** 当前相机 / 控制器位姿快照 */
export type CameraPoseSnapshot = {
  cameraPosition: [number, number, number]
  cameraRotationDeg: [number, number, number]
  /** 控制器轨道中心（camera target） */
  controllerTarget: [number, number, number]
  alpha: number
  beta: number
  radius: number
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

/** 两端速度、加速度均为 0，起停比三次缓动更柔 */
function easeInOutSmoother(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10)
}

/** 半径按对数插值，推拉远近时观感速度更均匀 */
function lerpRadius(from: number, to: number, t: number): number {
  const a = Math.max(from, 0.01)
  const b = Math.max(to, 0.01)
  return a * Math.pow(b / a, t)
}

function clampBeta(camera: ArcRotateCamera, beta: number): number {
  const lower = camera.lowerBetaLimit ?? 0.01
  const upper = camera.upperBetaLimit ?? Math.PI - 0.01
  return Math.min(upper, Math.max(lower, beta))
}

/** 清掉轨道控制器惯性，避免过渡中被拖尾带着抖 */
function clearCameraInertia(camera: ArcRotateCamera): void {
  camera.inertialAlphaOffset = 0
  camera.inertialBetaOffset = 0
  camera.inertialRadiusOffset = 0
  camera.inertialPanningX = 0
  camera.inertialPanningY = 0
}

/** alpha 走最短角路径 */
function shortestAngleDelta(from: number, to: number): number {
  let d = to - from
  while (d > Math.PI) d -= Math.PI * 2
  while (d < -Math.PI) d += Math.PI * 2
  return d
}

function resolvePoseTarget(pose: CameraPose, eye: Vector3): Vector3 | null {
  if (pose.target) return Vector3.FromArray(pose.target)
  if (!pose.rotationDeg) return null

  const lookDistance = pose.lookDistance ?? 80
  const [rx, ry, rz] = pose.rotationDeg.map((d) => (d * Math.PI) / 180)
  const quat = Quaternion.FromEulerAngles(rx, ry, rz)
  const forward = Vector3.Forward().applyRotationQuaternion(quat)
  if (forward.lengthSquared() < 1e-8) return null
  forward.normalize()
  return eye.add(forward.scale(lookDistance))
}

export class CameraModule implements SceneModule<CameraConfig> {
  readonly name = 'camera'
  private ctx: AppContext | null = null
  private poseAnimObserver: Observer<Scene> | null = null
  private poseAnimToken = 0
  private readonly poseAnimTempTarget = new Vector3()
  private modelBounds: { min: Vector3; max: Vector3 } | null = null
  private viewLimits: ViewLimits | null = null
  private limitObserver: Observer<Camera> | null = null
  /** 上一帧结束时的轨道中心：判断这次拖动是不是从范围外开始的 */
  private readonly lastTarget = new Vector3()

  create(ctx: AppContext, config: CameraConfig): void {
    this.ctx = ctx
    const camera = new ArcRotateCamera(
      config.name,
      config.alpha,
      config.beta,
      config.radius,
      Vector3.FromArray(config.target),
      ctx.scene,
    )
    // 控制器绑定交给 ControllerModule，避免重复 attach 参数不一致
    ctx.camera = camera
    ctx.scene.activeCamera = camera
    // 平移只在地面上走：上下拖不改变轨道中心的高度，模型不会被拖到屏幕外面去
    camera.mapPanning = true
    this.limitObserver = camera.onAfterCheckInputsObservable.add(() => this.enforceLimits(camera))
    this.apply(config)
  }

  apply(config: CameraConfig): void {
    const camera = this.ctx?.camera
    if (!camera) return

    camera.name = config.name
    camera.alpha = config.alpha
    camera.beta = config.beta
    camera.radius = config.radius
    camera.setTarget(Vector3.FromArray(config.target))
    camera.minZ = config.minZ
    camera.maxZ = config.maxZ
    camera.fov = config.fov
    camera.lowerRadiusLimit = config.lowerRadiusLimit
    camera.upperRadiusLimit = config.upperRadiusLimit
    camera.lowerBetaLimit = config.lowerBetaLimit
    camera.upperBetaLimit = config.upperBetaLimit
    this.refreshViewLimits()
  }

  /** 模型加载后由 ModelModule 调用：视角限制按这同一个包围盒算 */
  setModelBounds(min: Vector3, max: Vector3): void {
    this.modelBounds = { min: min.clone(), max: max.clone() }
    this.refreshViewLimits()
  }

  private refreshViewLimits(): void {
    const bounds = this.modelBounds
    const limits = this.ctx?.config.camera?.limits
    if (!bounds || !limits) {
      this.viewLimits = null
      return
    }
    const { min, max } = bounds
    this.viewLimits = {
      minY: min.y + (max.y - min.y) * limits.minHeightRatio,
      minX: min.x - (max.x - min.x) * limits.panMargin,
      maxX: max.x + (max.x - min.x) * limits.panMargin,
      minZ: min.z - (max.z - min.z) * limits.panMargin,
      maxZ: max.z + (max.z - min.z) * limits.panMargin,
    }
  }

  /**
   * 每帧输入处理完、相机位置算出来之前调用。camera.update() 里先应用拖动，再触发 onAfterCheckInputsObservable，
   * 而视图矩阵要到渲染时才按 alpha/beta/radius/target 算，所以这里改完当帧就生效，不会跳。
   */
  private enforceLimits(camera: ArcRotateCamera): void {
    const limits = this.viewLimits
    const target = camera.target
    if (limits) {
      // 1) 相机高度。预设视角的轨道中心常在地面以下，只靠固定的俯仰上限挡不住，
      //    所以按「当前轨道中心 + 半径」反推这帧允许的最大俯仰角
      const cosMax = (limits.minY - target.y) / Math.max(camera.radius, 0.01)
      if (cosMax > -1) {
        const betaMax = Math.max(Math.acos(Math.min(1, cosMax)), camera.lowerBetaLimit ?? 0)
        if (camera.beta > betaMax) camera.beta = betaMax
      }
      // 2) 拖动范围。只在真有拖动（含松手后的惯性、方向键）时夹；预设视角、适配包围盒这些程序设置的轨道中心不动
      const pan = camera.movement?.panDeltaCurrentFrame
      const panning =
        (!!pan && (pan.x !== 0 || pan.y !== 0 || pan.z !== 0)) ||
        camera.inertialPanningX !== 0 ||
        camera.inertialPanningY !== 0
      if (panning) {
        target.x = clampAlong(target.x, this.lastTarget.x, limits.minX, limits.maxX)
        target.z = clampAlong(target.z, this.lastTarget.z, limits.minZ, limits.maxZ)
      }
    }
    this.lastTarget.copyFrom(target)
  }

  /**
   * 切换 ArcRotateCamera 视角（默认带过渡动画）。
   * 优先：position + target；否则用旋转推算 target。
   */
  setPose(pose: CameraPose, options?: SetCameraPoseOptions): boolean {
    const camera = this.ctx?.camera
    const scene = this.ctx?.scene
    if (!camera || !scene) return false

    const eye = Vector3.FromArray(pose.position)
    const target = resolvePoseTarget(pose, eye)
    if (!target) return false

    const offset = eye.subtract(target)
    const endRadius = Math.max(offset.length(), 0.01)
    const endAlpha = ComputeAlpha(offset)
    const endBeta = ComputeBeta(offset.y, endRadius)
    const durationMs = options?.durationMs ?? DEFAULT_POSE_DURATION_MS

    if (durationMs <= 0) {
      this.stopPoseAnimation()
      clearCameraInertia(camera)
      this.applyPoseImmediate(camera, eye, target)
      return true
    }

    const startAlpha = camera.alpha
    const startBeta = camera.beta
    const startRadius = camera.radius
    const startTarget = camera.getTarget().clone()
    const alphaDelta = shortestAngleDelta(startAlpha, endAlpha)
    const clampedEndBeta = clampBeta(camera, endBeta)
    const betaDelta = clampedEndBeta - startBeta

    this.stopPoseAnimation()
    clearCameraInertia(camera)
    const token = ++this.poseAnimToken
    const startedAt = performance.now()

    this.poseAnimObserver = scene.onBeforeRenderObservable.add(() => {
      if (token !== this.poseAnimToken || !this.ctx?.camera) return

      const t = Math.min(1, (performance.now() - startedAt) / durationMs)
      const e = easeInOutSmoother(t)

      clearCameraInertia(camera)
      camera.alpha = startAlpha + alphaDelta * e
      camera.beta = clampBeta(camera, startBeta + betaDelta * e)
      camera.radius = lerpRadius(startRadius, endRadius, e)
      Vector3.LerpToRef(startTarget, target, e, this.poseAnimTempTarget)
      camera.setTarget(this.poseAnimTempTarget)

      if (t >= 1) {
        this.stopPoseAnimation()
        clearCameraInertia(camera)
        this.applyPoseImmediate(camera, eye, target)
      }
    })

    return true
  }

  private applyPoseImmediate(camera: ArcRotateCamera, eye: Vector3, target: Vector3): void {
    camera.setTarget(target)
    camera.setPosition(eye)
    camera.rebuildAnglesAndRadius()
    this.syncConfigFromCamera(camera, target)
  }

  private syncConfigFromCamera(camera: ArcRotateCamera, target: Vector3): void {
    const config = this.ctx?.config.camera
    if (!config) return
    config.target = [target.x, target.y, target.z]
    config.alpha = camera.alpha
    config.beta = camera.beta
    config.radius = camera.radius
    if (this.ctx?.config.controller) {
      this.ctx.config.controller.target = [target.x, target.y, target.z]
    }
  }

  stopPoseAnimation(): void {
    if (this.poseAnimObserver && this.ctx?.scene) {
      this.ctx.scene.onBeforeRenderObservable.remove(this.poseAnimObserver)
    }
    this.poseAnimObserver = null
  }

  /** 读取当前相机位置、旋转与控制器（轨道目标）位置 */
  getPoseSnapshot(): CameraPoseSnapshot | null {
    const camera = this.ctx?.camera
    if (!camera) return null

    const pos = camera.position
    const target = camera.getTarget()
    // ArcRotateCamera 朝向由 target 决定；用世界矩阵提取 Euler，便于与 Inspector 对照
    const rot = Quaternion.FromRotationMatrix(camera.getWorldMatrix()).toEulerAngles()
    const toDeg = (r: number) => (r * 180) / Math.PI

    return {
      cameraPosition: [round3(pos.x), round3(pos.y), round3(pos.z)],
      cameraRotationDeg: [round2(toDeg(rot.x)), round2(toDeg(rot.y)), round2(toDeg(rot.z))],
      controllerTarget: [round3(target.x), round3(target.y), round3(target.z)],
      alpha: round4(camera.alpha),
      beta: round4(camera.beta),
      radius: round3(camera.radius),
    }
  }

  /** 控制台打印当前相机 / 控制器位姿 */
  logPose(): CameraPoseSnapshot | null {
    const snap = this.getPoseSnapshot()
    if (!snap) {
      console.warn('[camera] 相机未就绪')
      return null
    }
    console.log(
      '[camera] 相机位置',
      snap.cameraPosition,
      '旋转(°)',
      snap.cameraRotationDeg,
      '\n[camera] 控制器位置(target)',
      snap.controllerTarget,
      '\n[camera] alpha/beta/radius',
      snap.alpha,
      snap.beta,
      snap.radius,
    )
    return snap
  }

  /** 供 ModelModule 自动适配相机时写回运行时参数（不改 JSON 文件） */
  fitToBoundingRadius(target: Vector3, radius: number): void {
    const camera = this.ctx?.camera
    const config = this.ctx?.config.camera
    if (!camera || !config) return
    const safeRadius = Math.max(radius, 5)

    // 缩放范围：允许拉远到约 5 倍适配半径
    const neededUpper = safeRadius * 5
    if (config.upperRadiusLimit == null || config.upperRadiusLimit < neededUpper) {
      config.upperRadiusLimit = neededUpper
      camera.upperRadiusLimit = neededUpper
    }
    if (config.lowerRadiusLimit != null && safeRadius < config.lowerRadiusLimit) {
      config.lowerRadiusLimit = Math.max(0.5, safeRadius * 0.05)
      camera.lowerRadiusLimit = config.lowerRadiusLimit
    }

    // 远裁剪面：覆盖「相机距离 + 模型直径」，避免厂房远端被切掉
    const neededMaxZ = Math.max(safeRadius * 8, config.maxZ)
    if (neededMaxZ > config.maxZ) {
      config.maxZ = neededMaxZ
      camera.maxZ = neededMaxZ
    }

    camera.setTarget(target)
    camera.radius = safeRadius
    config.target = [target.x, target.y, target.z]
    config.radius = safeRadius
  }

  dispose(): void {
    this.stopPoseAnimation()
    if (this.limitObserver && this.ctx?.camera) {
      this.ctx.camera.onAfterCheckInputsObservable.remove(this.limitObserver)
    }
    this.limitObserver = null
    this.ctx?.camera?.dispose()
    if (this.ctx) this.ctx.camera = null
    this.ctx = null
  }
}
