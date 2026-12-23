import '@babylonjs/loaders/glTF'
import '@babylonjs/core/Culling/ray'
import { LoadAssetContainerAsync } from '@babylonjs/core/Loading/sceneLoader'
import { Vector3 } from '@babylonjs/core/Maths/math.vector'
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh'
import type { AnimationGroup } from '@babylonjs/core/Animations/animationGroup'
import type { AssetContainer } from '@babylonjs/core/assetContainer'
import type { Node } from '@babylonjs/core/node'
import { TransformNode } from '@babylonjs/core/Meshes/transformNode'
import type { ModelAnimationConfig, ModelConfig, Vec3 } from '../config/types'
import { withBase } from '../config/baseUrl'
import type { AppContext, SceneModule } from '../core/types'
import type { CameraModule } from './camera'
import { Material } from '@babylonjs/core/Materials/material'
import { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial'
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial'

export interface ModelBounds {
  center: Vector3
  /** 包围盒半径（AABB 半对角线） */
  radius: number
  /** 包围盒的世界坐标极值 */
  min: Vector3
  max: Vector3
}

/** 「设备_指定名称」下 BIM_* 设备索引项 */
export interface BimDeviceEntry {
  /** 规范化设备名（去掉尾部 _） */
  objectName: string
  /** 设备根节点（TransformNode 或带 mesh 的 Mesh） */
  node: AbstractMesh | TransformNode
  /** 用于拾取与高亮的所有网格 */
  meshes: AbstractMesh[]
}

export class ModelModule implements SceneModule<ModelConfig> {
  readonly name = 'model'
  private ctx: AppContext | null = null
  private container: AssetContainer | null = null
  /** glTF 加载器创建的 __root__（可能含坐标系变换，勿被业务缩放覆盖） */
  private root: TransformNode | null = null
  /** 业务变换用的外层节点（位移/旋转/缩放只改这里） */
  private pivot: TransformNode | null = null
  private lastUrl = ''
  private cameraModule: CameraModule | null = null
  private animationGroups: AnimationGroup[] = []
  /** 加载完成后索引：objectName → 设备 */
  private bimDeviceIndex = new Map<string, BimDeviceEntry>()
  /** mesh → 所属设备，加速拾取 */
  private meshToBimDevice = new Map<AbstractMesh, BimDeviceEntry>()
  /** 设备根节点 → 所属设备 */
  private nodeToBimDevice = new Map<Node, BimDeviceEntry>()
  /** 设备查看模式：BIM 组保持原样，其余模型半透明 */
  private deviceInspectEnabled = false
  private deviceInspectBackup: Array<{
    mesh: AbstractMesh
    material: Material | null
    visibility: number
    renderingGroupId: number
    alphaIndex: number
  }> = []
  /** BIM 网格原渲染组，退出设备模式时还原 */
  private deviceInspectBimBackup: Array<{ mesh: AbstractMesh; renderingGroupId: number }> = []
  private deviceInspectClones: Material[] = []

  setCameraModule(cameraModule: CameraModule): void {
    this.cameraModule = cameraModule
  }

  async create(ctx: AppContext, config: ModelConfig): Promise<void> {
    this.ctx = ctx
    await this.apply(config)
  }

  async apply(config: ModelConfig): Promise<void> {
    const scene = this.ctx?.scene
    if (!scene) return

    if (!config.enabled) {
      for (const group of this.animationGroups) {
        if (group.isPlaying) group.stop()
      }
      this.clearModel()
      return
    }

    let justLoaded = false
    const modelUrl = withBase(config.url)
    if (this.lastUrl !== modelUrl || !this.container) {
      await this.loadModel(modelUrl)
      justLoaded = true
    }

    this.applyTransform(config)
    this.applyShadowFlags(config)

    if (config.autoCenter) {
      this.centerModel()
    }

    if (justLoaded) {
      if (config.fixTransparentDepth) {
        this.fixTransparentMaterials()
      }
      this.syncAnimationsToConfig(config)
      this.bindControlsAndCamera()
      this.buildBimDeviceIndex()
    } else if (config.fixTransparentDepth) {
      // 配置开关从关到开时补一次修复
      this.fixTransparentMaterials()
    }

    this.applyAnimations(config)
  }

  private async loadModel(url: string): Promise<void> {
    const scene = this.ctx!.scene
    this.clearModel()
    try {
      const container = await LoadAssetContainerAsync(url, scene)
      container.addAllToScene()
      this.container = container
      this.root = (container.rootNodes[0] as TransformNode | undefined) ?? null

      // 外层 pivot 承载业务变换，保留 __root__ 的手性/加载器变换
      this.pivot = new TransformNode('modelPivot', scene)
      if (this.root) {
        this.root.parent = this.pivot
      }

      this.animationGroups = [...container.animationGroups]
      this.lastUrl = url
      console.info(
        `[model] loaded "${url}", animationGroups=${this.animationGroups.length}` +
          (this.animationGroups.length
            ? `: ${this.animationGroups.map((g) => g.name).join(', ')}`
            : ''),
      )
    } catch (err) {
      console.error('[model] failed to load', url, err)
      this.clearModel()
    }
  }

  /**
   * 将模型内动画组同步写入配置：
   * - 已有同名条目保留 play/loop/speedRatio
   * - 新条目按 playAnimationsByDefault 初始化（本项目默认全部播放）
   * - 冷却塔扇叶由 MODEL_UPDATE 运行信号驱动，初始默认关闭
   */
  private syncAnimationsToConfig(config: ModelConfig): void {
    const runtimeDriven = new Set(['扇叶Action', '扇叶.001Action'])
    const prevByName = new Map(config.animations.map((a) => [a.name, a]))
    const next: ModelAnimationConfig[] = this.animationGroups.map((group) => {
      const prev = prevByName.get(group.name)
      if (prev) {
        return {
          name: group.name,
          play: prev.play,
          loop: prev.loop,
          speedRatio: prev.speedRatio,
        }
      }
      return {
        name: group.name,
        play: runtimeDriven.has(group.name) ? false : config.playAnimationsByDefault,
        loop: true,
        speedRatio: 1,
      }
    })

    config.animations = next
    if (this.ctx?.config.model) {
      this.ctx.config.model.animations = next
      this.ctx.config.model.playAnimationsByDefault = config.playAnimationsByDefault
    }
  }

  /** 按配置播放 / 停止动画组 */
  applyAnimations(config: ModelConfig): void {
    if (!this.animationGroups.length) return

    const byName = new Map(config.animations.map((a) => [a.name, a]))

    for (const group of this.animationGroups) {
      const entry = byName.get(group.name)
      const shouldPlay = entry?.play ?? config.playAnimationsByDefault
      const loop = entry?.loop ?? true
      const speedRatio = entry?.speedRatio ?? 1

      group.speedRatio = speedRatio

      if (shouldPlay) {
        if (!group.isPlaying) {
          group.start(loop, speedRatio)
        } else {
          group.loopAnimation = loop
          group.speedRatio = speedRatio
        }
      } else if (group.isPlaying) {
        group.stop()
      }
    }
  }

  /** 按动画组名称启停（同步写入 model.animations 配置） */
  setAnimationPlaying(name: string, play: boolean, loop = true): boolean {
    const group = this.animationGroups.find((g) => g.name === name)
    if (!group) {
      console.warn(`[model] animation group not found: "${name}"`)
      return false
    }

    const config = this.ctx?.config.model
    if (config) {
      let entry = config.animations.find((a) => a.name === name)
      if (!entry) {
        entry = { name, play, loop, speedRatio: 1 }
        config.animations.push(entry)
      } else {
        entry.play = play
        entry.loop = loop
      }
    }

    group.speedRatio = 1
    if (play) {
      if (!group.isPlaying) {
        group.start(loop, 1)
      } else {
        group.loopAnimation = loop
      }
    } else if (group.isPlaying) {
      group.stop()
    }
    return true
  }

  playAllAnimations(loop = true): void {
    const config = this.ctx?.config.model
    if (!config) return
    for (const anim of config.animations) {
      anim.play = true
      anim.loop = loop
    }
    config.playAnimationsByDefault = true
    this.applyAnimations(config)
  }

  stopAllAnimations(): void {
    const config = this.ctx?.config.model
    if (config) {
      for (const anim of config.animations) {
        anim.play = false
      }
    }
    for (const group of this.animationGroups) {
      if (group.isPlaying) {
        group.stop()
      }
    }
  }

  getAnimationGroups(): AnimationGroup[] {
    return this.animationGroups
  }

  /**
   * 按名称查找模型部件（精确匹配，含 TransformNode / Mesh 及其子网格）
   */
  findPartNodes(partName: string): Array<AbstractMesh | TransformNode> {
    if (!partName || !this.container) return []

    const candidates: Node[] = [
      ...this.container.rootNodes,
      ...this.container.transformNodes,
      ...this.container.meshes,
    ]

    const matched = candidates.filter((n) => n.name === partName) as Array<
      AbstractMesh | TransformNode
    >

    return matched
  }

  /** 「设备_指定名称」组下的 BIM_* 设备根节点 */
  static readonly DEVICE_GROUP_NAME = 'BIM'
  /** 设备模式下非 BIM 模型的透明度 */
  static readonly DEVICE_INSPECT_ALPHA = 0.22
  /**
   * 设备模式中 BIM 的渲染组。
   * 流光在组 2，BIM 放到组 3，画在流光之后，避免流动效果挡住设备。
   */
  static readonly DEVICE_INSPECT_BIM_GROUP = 3

  /**
   * 规范化设备名：去掉尾部下划线，便于 BIM_主机_1 与 BIM_主机_1_ 互配
   */
  static normalizeDeviceName(name: string): string {
    return String(name || '')
      .trim()
      .replace(/_+$/g, '')
  }

  /** 业务变换根节点（位移/旋转/缩放与 autoCenter 作用于此） */
  getModelPivot(): TransformNode | null {
    return this.pivot
  }

  /** 厂房主体 glTF 根节点（不含额外挂到 pivot 上的工况线等） */
  getModelRoot(): TransformNode | null {
    return this.root
  }

  /** 仅显隐厂房主体模型，不影响 pivot 上挂载的工况线/调试体 */
  setMainModelVisible(visible: boolean): void {
    if (this.root) {
      this.root.setEnabled(visible)
      return
    }
    if (!this.container) return
    for (const mesh of this.container.meshes) {
      mesh.setEnabled(visible)
    }
  }

  /** 已索引的全部 BIM 设备 */
  getBimDeviceEntries(): BimDeviceEntry[] {
    return [...this.bimDeviceIndex.values()]
  }

  getBimDeviceEntry(objectName: string): BimDeviceEntry | null {
    return this.bimDeviceIndex.get(ModelModule.normalizeDeviceName(objectName)) ?? null
  }

  /** 在场景树中按名称查找节点（含深层子级） */
  private findNodesByName(partName: string): Node[] {
    if (!partName || !this.container) return []

    const found: Node[] = []
    const seen = new Set<Node>()
    const visit = (node: Node): void => {
      if (seen.has(node)) return
      seen.add(node)
      if (node.name === partName) found.push(node)
      for (const child of node.getChildren()) visit(child)
    }

    for (const rn of this.container.rootNodes) visit(rn)
    if (this.pivot) visit(this.pivot)
    return found
  }

  private isMeshNode(node: Node): node is AbstractMesh {
    const mesh = node as AbstractMesh
    return typeof mesh.getTotalVertices === 'function' && typeof mesh.isPickable === 'boolean'
  }

  private isInstancedMesh(mesh: AbstractMesh): boolean {
    return typeof mesh.getClassName === 'function' && mesh.getClassName() === 'InstancedMesh'
  }

  private collectDeviceMeshes(node: Node): AbstractMesh[] {
    const meshes: AbstractMesh[] = []
    const seen = new Set<AbstractMesh>()

    const tryAdd = (m: AbstractMesh): void => {
      if (seen.has(m)) return
      seen.add(m)
      meshes.push(m)
    }

    if (this.isMeshNode(node)) tryAdd(node)
    if ('getChildMeshes' in node && typeof node.getChildMeshes === 'function') {
      for (const child of (node as TransformNode).getChildMeshes(true)) {
        tryAdd(child)
      }
    }
    return meshes
  }

  /**
   * 模型加载后索引「设备_指定名称」组下第一层 BIM_* 设备（不递归）
   */
  private buildBimDeviceIndex(): void {
    this.bimDeviceIndex.clear()
    this.meshToBimDevice.clear()
    this.nodeToBimDevice.clear()
    if (!this.container) return

    const groups = this.findNodesByName(ModelModule.DEVICE_GROUP_NAME)
    for (const group of groups) {
      for (const child of group.getChildren()) {
        const rawName = child.name || ''
        if (!rawName.startsWith('BIM_')) continue

        const objectName = ModelModule.normalizeDeviceName(rawName)
        if (this.bimDeviceIndex.has(objectName)) continue

        const meshes = this.collectDeviceMeshes(child)
        if (!meshes.length) continue

        const entry: BimDeviceEntry = {
          objectName,
          node: child as AbstractMesh | TransformNode,
          meshes,
        }
        this.bimDeviceIndex.set(objectName, entry)
        this.nodeToBimDevice.set(child, entry)
        for (const mesh of meshes) {
          mesh.isPickable = true
          this.meshToBimDevice.set(mesh, entry)
          this.nodeToBimDevice.set(mesh, entry)
        }
      }
    }
    console.info(
      `[model] BIM devices indexed: ${this.bimDeviceIndex.size}` +
        (this.bimDeviceIndex.size
          ? ` (e.g. ${[...this.bimDeviceIndex.keys()].slice(0, 4).join(', ')})`
          : ''),
    )
    if (!this.bimDeviceIndex.size) {
      console.warn(`[model] no BIM devices found under "${ModelModule.DEVICE_GROUP_NAME}"`)
    }
  }

  /** 列出已索引的全部 BIM 设备根节点 */
  listBimDeviceNodes(): Array<AbstractMesh | TransformNode> {
    return this.getBimDeviceEntries().map((e) => e.node)
  }

  /**
   * 按 objectName 查找设备锚点（用于信息牌锚定）
   */
  findDeviceByObjectName(objectName: string): AbstractMesh | TransformNode | null {
    return this.getBimDeviceEntry(objectName)?.node ?? null
  }

  /**
   * 从拾取到的 mesh 解析所属 BIM 设备
   */
  resolveDeviceFromPickedMesh(
    mesh: AbstractMesh | null,
  ): { objectName: string; node: AbstractMesh | TransformNode; entry: BimDeviceEntry } | null {
    if (!mesh) return null

    let cur: Node | null = mesh
    while (cur) {
      const entry = this.nodeToBimDevice.get(cur)
      if (entry) {
        return { objectName: entry.objectName, node: entry.node, entry }
      }
      cur = cur.parent
    }
    return null
  }

  /**
   * 在当前指针位置拾取 BIM 设备（穿透前景遮挡，只命中已索引设备 mesh）
   */
  pickDeviceAtPointer(): BimDeviceEntry | null {
    const scene = this.ctx?.scene
    if (!scene || !this.bimDeviceIndex.size) return null

    const isBimMesh = (mesh: AbstractMesh): boolean => this.meshToBimDevice.has(mesh)
    const hits = scene.multiPick(scene.pointerX, scene.pointerY, isBimMesh)
    if (!hits?.length) return null

    const picked = hits[0]?.pickedMesh
    if (!picked) return null
    return this.meshToBimDevice.get(picked) ?? null
  }

  /** 查询部件当前是否可见；未找到返回 null */
  isPartVisible(partName: string): boolean | null {
    const nodes = this.findPartNodes(partName)
    if (!nodes.length) return null

    // 以第一个匹配节点为准；若是父节点则看自身 enabled
    return nodes.some((n) => n.isEnabled())
  }

  /**
   * 设置部件显示/隐藏（匹配节点及其子网格）
   * @returns 是否找到并处理了部件
   */
  setPartVisible(partName: string, visible: boolean): boolean {
    const nodes = this.findPartNodes(partName)
    if (!nodes.length) {
      console.warn(`[model] part "${partName}" not found`)
      return false
    }

    for (const node of nodes) {
      node.setEnabled(visible)
      if ('getChildMeshes' in node && typeof node.getChildMeshes === 'function') {
        for (const child of node.getChildMeshes(false)) {
          child.setEnabled(visible)
        }
      }
    }
    return true
  }

  /** 切换部件显隐，返回切换后的可见状态；未找到返回 null */
  togglePartVisible(partName: string): boolean | null {
    const current = this.isPartVisible(partName)
    if (current === null) {
      console.warn(`[model] part "${partName}" not found`)
      return null
    }
    const next = !current
    this.setPartVisible(partName, next)
    return next
  }

  /** 设备查看模式是否开启 */
  isDeviceInspectMode(): boolean {
    return this.deviceInspectEnabled
  }

  /**
   * 设备查看模式：`DEVICE_GROUP_NAME`（BIM）下模型保持原样，其余模型半透明。
   * @returns 是否成功切换；未找到 BIM 组时返回 false
   */
  setDeviceInspectMode(enabled: boolean): boolean {
    if (!enabled) {
      this.restoreDeviceInspectMode()
      return true
    }
    if (this.deviceInspectEnabled) return true

    const bimMeshes = this.collectBimGroupMeshes()
    if (!bimMeshes.size) {
      console.warn(`[model] device group "${ModelModule.DEVICE_GROUP_NAME}" not found`)
      return false
    }

    const scene = this.ctx?.scene
    if (scene) {
      scene.setRenderingAutoClearDepthStencil(1, false, false, false)
    }

    const cloneCache = new Map<Material, Material>()
    const backup: typeof this.deviceInspectBackup = []
    let count = 0

    for (const mesh of this.container?.meshes ?? []) {
      if (mesh.getTotalVertices() <= 0) continue
      if (bimMeshes.has(mesh)) continue

      backup.push({
        mesh,
        material: mesh.material,
        visibility: mesh.visibility,
        renderingGroupId: mesh.renderingGroupId,
        alphaIndex: mesh.alphaIndex,
      })

      // InstancedMesh 不能改材质；用 visibility 半透明，且不影响 BIM 源网格
      if (this.isInstancedMesh(mesh) || !mesh.material) {
        mesh.visibility = Math.min(mesh.visibility, ModelModule.DEVICE_INSPECT_ALPHA)
      } else {
        mesh.material = this.cloneDeviceInspectMaterial(mesh.material, cloneCache)
      }
      // 半透明外壳放到稍后渲染组，便于 BIM 设备保持清晰
      mesh.renderingGroupId = 1
      count += 1
    }

    this.deviceInspectBackup = backup
    this.deviceInspectClones = [...new Set(cloneCache.values())]
    this.promoteBimAboveFlow(bimMeshes)
    this.deviceInspectEnabled = true
    console.info(
      `[model] device inspect mode on: keep ${bimMeshes.size} BIM meshes, fade ${count} others`,
    )
    return true
  }

  /**
   * 把 BIM 源网格排到流光之后绘制。
   * 组 3 只清深度、保留颜色，设备会盖住已经画好的半透明流光。
   */
  private promoteBimAboveFlow(bimMeshes: Set<AbstractMesh>): void {
    const scene = this.ctx?.scene
    if (scene) {
      scene.setRenderingAutoClearDepthStencil(ModelModule.DEVICE_INSPECT_BIM_GROUP, true, true, true)
    }
    const bimBackup: Array<{ mesh: AbstractMesh; renderingGroupId: number }> = []
    for (const mesh of bimMeshes) {
      // 实例的渲染组跟随源网格，改实例本身无效
      if (this.isInstancedMesh(mesh)) continue
      bimBackup.push({ mesh, renderingGroupId: mesh.renderingGroupId })
      mesh.renderingGroupId = ModelModule.DEVICE_INSPECT_BIM_GROUP
    }
    this.deviceInspectBimBackup = bimBackup
  }

  /** 切换设备查看模式；未找到 BIM 组返回 null */
  toggleDeviceInspectMode(): boolean | null {
    if (this.deviceInspectEnabled) {
      this.restoreDeviceInspectMode()
      return false
    }
    if (!this.setDeviceInspectMode(true)) return null
    return true
  }

  /** 收集 BIM 组自身及全部后代网格（含 primitive 子网格） */
  private collectBimGroupMeshes(): Set<AbstractMesh> {
    const meshes = new Set<AbstractMesh>()
    const groups = this.findPartNodes(ModelModule.DEVICE_GROUP_NAME)
    const visit = (node: Node): void => {
      if (this.isMeshNode(node) && node.getTotalVertices() > 0) {
        meshes.add(node)
      }
      for (const child of node.getChildren()) visit(child)
    }
    for (const group of groups) visit(group)
    return meshes
  }

  private cloneDeviceInspectMaterial(
    mat: Material,
    cloneCache: Map<Material, Material>,
  ): Material {
    const cached = cloneCache.get(mat)
    if (cached) return cached

    if (mat instanceof MultiMaterial) {
      const clone = mat.clone(`${mat.name}_deviceInspect`)
      if (!clone || clone === mat) {
        cloneCache.set(mat, mat)
        return mat
      }
      clone.subMaterials = mat.subMaterials.map((sub) =>
        sub ? this.cloneDeviceInspectMaterial(sub, cloneCache) : sub,
      )
      cloneCache.set(mat, clone)
      return clone
    }

    const clone = mat.clone(`${mat.name}_deviceInspect`)
    if (!clone || clone === mat) {
      cloneCache.set(mat, mat)
      return mat
    }
    clone.alpha = Math.min(clone.alpha, ModelModule.DEVICE_INSPECT_ALPHA)
    clone.transparencyMode = Material.MATERIAL_ALPHABLEND
    clone.needDepthPrePass = false
    clone.forceDepthWrite = false
    clone.disableDepthWrite = true
    if (clone instanceof PBRMaterial) {
      clone.separateCullingPass = true
    }
    cloneCache.set(mat, clone)
    return clone
  }

  private restoreDeviceInspectMode(): void {
    for (const item of this.deviceInspectBackup) {
      item.mesh.material = item.material
      item.mesh.visibility = item.visibility
      item.mesh.renderingGroupId = item.renderingGroupId
      item.mesh.alphaIndex = item.alphaIndex
    }
    this.deviceInspectBackup = []
    for (const item of this.deviceInspectBimBackup) {
      item.mesh.renderingGroupId = item.renderingGroupId
    }
    this.deviceInspectBimBackup = []
    for (const mat of this.deviceInspectClones) {
      mat.dispose(false, false)
    }
    this.deviceInspectClones = []
    this.deviceInspectEnabled = false
  }

  private applyTransform(config: ModelConfig): void {
    const target = this.pivot ?? this.root
    if (!target) return
    target.position = Vector3.FromArray(config.position)
    target.rotation = Vector3.FromArray(config.rotation)
    target.scaling = Vector3.FromArray(config.scaling)
  }

  private applyShadowFlags(config: ModelConfig): void {
    if (!this.container) return
    for (const mesh of this.container.meshes) {
      mesh.receiveShadows = config.receiveShadows
      if ('castShadows' in mesh) {
        ;(mesh as AbstractMesh & { castShadows: boolean }).castShadows = config.castShadows
      }
    }
  }

  /**
   * 修复透明材质因叠加/排序导致旋转时面片消失的问题。
   * - Alpha 混合：depthPrePass + forceDepthWrite
   * - 接近镂空的透明度：改用 AlphaTest，减少排序错误
   * - 透明网格延后到 renderingGroupId=1，且不清理深度缓冲
   */
  fixTransparentMaterials(): void {
    const scene = this.ctx?.scene
    const container = this.container
    if (!scene || !container) return

    // 组 1 渲染时保留组 0 的深度，便于透明片与实体正确遮挡
    scene.setRenderingAutoClearDepthStencil(1, false, false, false)

    const processed = new Set<Material>()
    let fixedCount = 0

    for (const mesh of container.meshes) {
      if (!mesh.material) continue
      const touched = this.fixMaterialTree(mesh.material, processed)
      if (touched > 0) {
        fixedCount += touched
        // 透明物体放到稍后的渲染组，先画不透明再画透明
        if (this.materialNeedsAlpha(mesh.material)) {
          mesh.renderingGroupId = 1
        }
      }
    }

    if (fixedCount > 0) {
      console.info(`[model] fixed transparent materials: ${fixedCount}`)
    }
  }

  private materialNeedsAlpha(mat: Material | null): boolean {
    if (!mat) return false
    if (mat instanceof MultiMaterial) {
      return mat.subMaterials.some((m) => this.materialNeedsAlpha(m))
    }
    if (mat.needAlphaBlending?.() || mat.needAlphaTesting?.()) return true
    const mode = mat.transparencyMode
    if (
      mode === Material.MATERIAL_ALPHABLEND ||
      mode === Material.MATERIAL_ALPHATEST ||
      mode === Material.MATERIAL_ALPHATESTANDBLEND
    ) {
      return true
    }
    if (mat instanceof PBRMaterial) {
      if (mat.alpha < 1) return true
      if (mat.albedoTexture?.hasAlpha && mat.useAlphaFromAlbedoTexture) return true
    }
    return false
  }

  private fixMaterialTree(mat: Material | null, processed: Set<Material>): number {
    if (!mat || processed.has(mat)) return 0
    processed.add(mat)

    if (mat instanceof MultiMaterial) {
      let total = 0
      for (const sub of mat.subMaterials) {
        total += this.fixMaterialTree(sub, processed)
      }
      return total
    }

    if (!this.materialNeedsAlpha(mat)) return 0

    // 接近 0/1 镂空：AlphaTest 比 Blend 更稳，避免半透明排序花屏/消失
    if (mat instanceof PBRMaterial) {
      const alpha = mat.alpha
      const hasTexAlpha = !!(mat.albedoTexture?.hasAlpha && mat.useAlphaFromAlbedoTexture)
      if (
        (alpha < 0.02 || alpha > 0.98) &&
        hasTexAlpha &&
        mat.transparencyMode === Material.MATERIAL_ALPHABLEND
      ) {
        mat.transparencyMode = Material.MATERIAL_ALPHATEST
        mat.alphaCutOff = 0.4
      }
    }

    mat.needDepthPrePass = true
    mat.forceDepthWrite = true
    // 双面透明时减少“背面先写深度导致正面被剔”的情况
    if (mat instanceof PBRMaterial && mat.alpha < 1) {
      mat.separateCullingPass = true
    }

    return 1
  }

  private getMeshes(): AbstractMesh[] {
    return this.container?.meshes.filter((m) => m.getTotalVertices() > 0) ?? []
  }

  /** 按 controlsModelName 查找用于控制器/相机绑定的网格 */
  private resolveControlMeshes(controlsModelName: string): AbstractMesh[] {
    const all = this.getMeshes()
    if (!controlsModelName || !this.container) {
      return all
    }

    const candidates: Node[] = [
      ...this.container.rootNodes,
      ...this.container.transformNodes,
      ...this.container.meshes,
    ]

    const matchedNodes = candidates.filter((n) => {
      const name = n.name ?? ''
      return name === controlsModelName || name.includes(controlsModelName)
    })

    if (!matchedNodes.length) {
      console.warn(
        `[model] controlsModelName "${controlsModelName}" not found in scene nodes, fallback to all meshes`,
      )
      return all
    }

    const meshSet = new Set<AbstractMesh>()
    for (const node of matchedNodes) {
      if ('getTotalVertices' in node) {
        const mesh = node as AbstractMesh
        if (typeof mesh.getTotalVertices === 'function' && mesh.getTotalVertices() > 0) {
          meshSet.add(mesh)
        }
      }
      if ('getChildMeshes' in node && typeof (node as TransformNode).getChildMeshes === 'function') {
        for (const child of (node as TransformNode).getChildMeshes(false)) {
          if (child.getTotalVertices() > 0) {
            meshSet.add(child)
          }
        }
      }
    }

    const meshes = [...meshSet]
    if (!meshes.length) {
      console.warn(
        `[model] controlsModelName "${controlsModelName}" matched nodes but no vertex meshes, fallback to all`,
      )
      return all
    }
    return meshes
  }

  computeBounds(meshes: AbstractMesh[]): ModelBounds | null {
    if (!meshes.length) return null

    for (const mesh of meshes) {
      mesh.computeWorldMatrix(true)
      mesh.refreshBoundingInfo(true, true)
    }

    let min = meshes[0].getBoundingInfo().boundingBox.minimumWorld.clone()
    let max = meshes[0].getBoundingInfo().boundingBox.maximumWorld.clone()
    for (let i = 1; i < meshes.length; i++) {
      const bi = meshes[i].getBoundingInfo().boundingBox
      min = Vector3.Minimize(min, bi.minimumWorld)
      max = Vector3.Maximize(max, bi.maximumWorld)
    }

    const center = min.add(max).scale(0.5)
    const extent = max.subtract(min)
    const radius = Math.max(extent.length() * 0.5, 1)
    return { center, radius, min, max }
  }

  /**
   * 按 controlsModelName：
   * 1) 控制器默认坐标 = 包围盒中心
   * 2) 相机默认位置 = 中心 + 半径 × cameraRadiusFactor（默认 1）
   */
  bindControlsAndCamera(): void {
    const cfg = this.ctx?.config
    if (!cfg || !this.cameraModule) return

    const name = cfg.controlsModelName
    const factor = cfg.cameraRadiusFactor > 0 ? cfg.cameraRadiusFactor : 1
    const meshes = this.resolveControlMeshes(name)
    const bounds = this.computeBounds(meshes)
    if (!bounds) {
      console.warn('[model] cannot compute bounds for controls binding')
      return
    }

    const targetTuple: Vec3 = [bounds.center.x, bounds.center.y, bounds.center.z]
    cfg.controller.target = targetTuple
    cfg.camera.target = targetTuple

    const cameraRadius = bounds.radius * factor
    this.cameraModule.fitToBoundingRadius(bounds.center, cameraRadius)
    // 视角限制（翻不到模型底下、拖不出模型范围）按这同一个包围盒算
    this.cameraModule.setModelBounds(bounds.min, bounds.max)

    console.info(
      `[model] controls bound to "${name || '(all meshes)'}" center=(${targetTuple.map((v) => v.toFixed(2)).join(', ')}) radius=${bounds.radius.toFixed(2)} cameraRadius=${cameraRadius.toFixed(2)} (factor=${factor})`,
    )
  }

  private centerModel(): void {
    const meshes = this.getMeshes()
    const target = this.pivot ?? this.root
    if (!meshes.length || !target) return

    const bounds = this.computeBounds(meshes)
    if (!bounds) return
    target.position.subtractInPlace(bounds.center)
    target.computeWorldMatrix(true)
  }

  private clearModel(): void {
    for (const group of this.animationGroups) {
      if (group.isPlaying) {
        group.stop()
      }
    }
    this.animationGroups = []
    this.restoreDeviceInspectMode()
    this.container?.removeAllFromScene()
    this.container?.dispose()
    this.container = null
    this.bimDeviceIndex.clear()
    this.meshToBimDevice.clear()
    this.nodeToBimDevice.clear()
    // root 随 container dispose；pivot 需单独释放
    this.pivot?.dispose()
    this.pivot = null
    this.root = null
    this.lastUrl = ''
  }

  dispose(): void {
    this.clearModel()
    this.ctx = null
    this.cameraModule = null
  }
}
