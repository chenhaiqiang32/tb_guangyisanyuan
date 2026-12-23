import type { SceneAppConfig } from './types'

export const CONFIG_VERSION = 1

export function createDefaultConfig(): SceneAppConfig {
  return {
    version: CONFIG_VERSION,
    controlsModelName: '广州双叶厂房',
    cameraRadiusFactor: 1,
    engine: {
      antialias: true,
      adaptToDeviceRatio: true,
      hardwareScalingLevel: 1,
    },
    scene: {
      clearColor: [0.05, 0.07, 0.1, 1],
      ambientColor: [0.1, 0.1, 0.1],
      environmentIntensity: 1,
      fog: {
        enabled: false,
        mode: 'exp2',
        color: [0.7, 0.8, 0.9],
        density: 0.01,
        start: 20,
        end: 200,
      },
    },
    camera: {
      type: 'arcRotate',
      name: 'mainCamera',
      alpha: -Math.PI / 2,
      beta: 1.2,
      radius: 80,
      target: [0, 5, 0],
      minZ: 0.5,
      maxZ: 100000,
      lowerRadiusLimit: 1,
      upperRadiusLimit: 50000,
      lowerBetaLimit: 0.01,
      // 最多俯仰到离水平约 4°：再往下就翻到模型底下去了（实际还会按相机高度再收紧，见 limits）
      upperBetaLimit: 1.5,
      fov: 0.8,
      limits: {
        // 相机不低于「包围盒底 + 20% 高」
        minHeightRatio: 0.2,
        // 轨道中心最多拖到包围盒外 25%
        panMargin: 0.25,
      },
    },
    controller: {
      attachControl: true,
      target: [0, 0, 0],
      panningSensibility: 200,
      wheelPrecision: 3,
      wheelDeltaPercentage: 0.01,
      angularSensibilityX: 1000,
      angularSensibilityY: 1000,
      inertia: 0.9,
      pinchPrecision: 12,
      useCtrlForPanning: false,
      panningMouseButton: 2,
      allowPan: true,
      allowZoom: true,
      allowRotate: true,
    },
    lights: [
      {
        id: 'hemi',
        type: 'hemispheric',
        enabled: true,
        intensity: 0.6,
        color: [1, 1, 1],
        direction: [0, 1, 0],
        specular: [1, 1, 1],
      },
      {
        id: 'sun',
        type: 'directional',
        enabled: true,
        intensity: 1.2,
        color: [1, 0.98, 0.95],
        direction: [-0.5, -1, -0.3],
      },
    ],
    skybox: {
      enabled: true,
      // HDR 仅作 IBL 环境贴图；视觉背景用 backgroundUrl
      hdrUrl: '/hdr/rural_evening_road_1k.hdr',
      format: 'hdr',
      size: 10000,
      blur: 0.3,
      asEnvironmentTexture: true,
      showMesh: true,
      backgroundUrl: '/sunny.jpg',
      rotationY: 0,
      level: 1,
      hdrSize: 256,
    },
    model: {
      url: '/models/广州双叶厂房.glb',
      enabled: true,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scaling: [1, 1, 1],
      autoCenter: true,
      autoFitCamera: true,
      receiveShadows: true,
      castShadows: true,
      playAnimationsByDefault: true,
      animations: [],
      fixTransparentDepth: true,
    },
    settings: {
      exposure: 1,
      contrast: 1,
      toneMappingEnabled: true,
      toneMappingType: 'aces',
      shadowsEnabled: false,
      inspectorEnabled: false,
      showFps: true,
    },
  }
}
