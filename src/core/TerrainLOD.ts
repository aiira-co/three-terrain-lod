import * as THREE from 'three';
import {
  TerrainConfig,
  ResolvedTerrainConfig,
  TerrainMaterialProvider,
  TerrainMaterialContext,
  ChunkInstanceData,
  ChunkCollisionData,
  ChunkCollisionCallback,
  CollisionResolution,
  DirtyRegionRect
} from './types';
import { InstancePool } from './InstancePool';
import { QuadtreeNode, setCurrentCamera } from './QuadtreeNode';
import { DefaultTerrainMaterial } from '../materials/DefaultTerrainMaterial';

/**
 * High-performance LOD terrain system using instanced rendering and quadtree chunking.
 * 
 * Extends THREE.Group so it can be added to any scene.
 * Call `update(camera)` each frame for LOD calculations.
 * 
 * @example
 * ```typescript
 * const terrain = new TerrainLOD({
 *   heightMapUrl: 'terrain_heightmap.png',
 *   worldSize: 1024,
 *   maxHeight: 100,
 *   levels: 6
 * });
 * scene.add(terrain);
 * 
 * // In animation loop
 * terrain.update(camera);
 * ```
 */
export class TerrainLOD extends THREE.Group {
  private config: ResolvedTerrainConfig;
  private root: QuadtreeNode | null = null;
  private instancedMesh: THREE.InstancedMesh | null = null;
  private sharedGeometry: THREE.PlaneGeometry | null = null;
  private heightMap: THREE.Texture | null = null;
  private diffuseTexture: THREE.Texture | null = null;
  private isInitialized: boolean = false;
  private initPromise: Promise<void> | null = null;
  private proceduralHeightMap: THREE.Texture | null = null;
  private proceduralDiffuseTexture: THREE.Texture | null = null;

  private instancePool: InstancePool;
  private needsUpdate: boolean = false;
  private visibleInstanceIds: Set<number> = new Set();
  private activeCount: number = 0;

  // Instance attribute arrays
  private instanceUVTransforms: Float32Array;
  private instanceEdgeSkirtMasks: Float32Array;
  private readonly tempMatrix: THREE.Matrix4 = new THREE.Matrix4();
  private readonly tempPosition: THREE.Vector3 = new THREE.Vector3();
  private readonly tempScale: THREE.Vector3 = new THREE.Vector3();
  private readonly tempQuaternion: THREE.Quaternion = new THREE.Quaternion();
  private readonly hiddenMatrix: THREE.Matrix4 = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly frustum: THREE.Frustum = new THREE.Frustum();
  private readonly frustumProjectionMatrix: THREE.Matrix4 = new THREE.Matrix4();
  private readonly chunkBoundsSphere: THREE.Sphere = new THREE.Sphere();
  private readonly _terrainWorldInverse: THREE.Matrix4 = new THREE.Matrix4();
  private readonly _localCameraWorldMatrix: THREE.Matrix4 = new THREE.Matrix4();
  private readonly _localLodCamera: THREE.Camera = new THREE.Camera();

  // Material provider
  private materialProvider: TerrainMaterialProvider;
  private defaultMaterialProvider: DefaultTerrainMaterial;
  private currentMaterial: THREE.Material | null = null;

  // Collision support
  private collisionCache: Map<string, ChunkCollisionData> = new Map();
  private collisionCallback: ChunkCollisionCallback | null = null;
  private collisionResolution: CollisionResolution = 32;
  private heightmapImageData: ImageData | null = null;
  private dirtyRegions: DirtyRegionRect[] = [];
  private dirtyCollisionKeys: Set<string> = new Set();

  constructor(config: TerrainConfig = {}) {
    super();
    const levels = config.levels ?? 6;
    const minChunksForLevels = 4 ** Math.max(0, levels - 1);
    const maxChunks = Math.max(config.maxChunks ?? 500, minChunksForLevels);

    this.config = {
      heightMapUrl: config.heightMapUrl || '',
      textureUrl: config.textureUrl || '',
      worldSize: config.worldSize ?? 2048,
      maxHeight: config.maxHeight ?? 250,
      levels: config.levels ?? 6,
      lodDistanceRatio: config.lodDistanceRatio ?? 2.0,
      lodHysteresis: Math.max(1, config.lodHysteresis ?? 1.2),
      resolution: config.resolution ?? 64,
      wireframe: config.wireframe ?? false,
      showChunkBorders: config.showChunkBorders ?? false,
      skirtDepth: config.skirtDepth ?? 1.0,
      skirtWidth: config.skirtWidth ?? (1 / (config.resolution ?? 64)),
      normalStrength: Math.max(0, config.normalStrength ?? 1.0),
      heightSmoothing: Math.min(1, Math.max(0, config.heightSmoothing ?? 0.0)),
      heightSmoothingSpread: Math.max(0.25, config.heightSmoothingSpread ?? 1.5),
      maxChunks
    };

    this.instancePool = new InstancePool(maxChunks);
    this.instanceUVTransforms = new Float32Array(maxChunks * 3);
    this.instanceEdgeSkirtMasks = new Float32Array(maxChunks * 4);

    // Create default material provider
    this.defaultMaterialProvider = new DefaultTerrainMaterial();
    this.materialProvider = this.defaultMaterialProvider;

    void this.init().catch(() => {
      // Initialization errors are logged in init().
    });
  }

  /**
   * Initialize terrain resources.
   * Safe to call multiple times; concurrent calls share the same promise.
   */
  public init(): Promise<void> {
    if (this.isInitialized) {
      return Promise.resolve();
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      try {
        await this.loadTextures();
        this.createSharedGeometry();
        this.createMaterial();
        this.createInstancedMesh();

        this.root = new QuadtreeNode(0, 0, this.config.worldSize, 0, this);
        this.root.update();

        this.isInitialized = true;
      } catch (error) {
        console.error('Failed to initialize TerrainLOD:', error);
        this.initPromise = null;
        throw error;
      }
    })();

    return this.initPromise;
  }

  private async loadTextures(): Promise<void> {
    const loader = new THREE.TextureLoader();

    if (this.config.heightMapUrl) {
      this.heightMap = await loader.loadAsync(this.config.heightMapUrl);
      this.proceduralHeightMap = null;
    } else {
      this.heightMap = this.generateProceduralHeightmap();
      this.proceduralHeightMap = this.heightMap;
    }
    this.heightMap.wrapS = this.heightMap.wrapT = THREE.ClampToEdgeWrapping;
    this.heightMap.magFilter = THREE.LinearFilter;
    this.heightMap.minFilter = THREE.LinearMipMapLinearFilter;

    if (this.config.textureUrl) {
      this.diffuseTexture = await loader.loadAsync(this.config.textureUrl);
      this.proceduralDiffuseTexture = null;
    } else {
      this.diffuseTexture = this.generateProceduralDiffuse();
      this.proceduralDiffuseTexture = this.diffuseTexture;
    }
    this.diffuseTexture.wrapS = this.diffuseTexture.wrapT = THREE.RepeatWrapping;
    this.diffuseTexture.repeat.set(16, 16);
    this.diffuseTexture.anisotropy = 16;
  }

  private generateProceduralHeightmap(): THREE.Texture {
    const size = 2048;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, size, size);

    const numCircles = 600;
    for (let i = 0; i < numCircles; i++) {
      const x = Math.random() * size;
      const y = Math.random() * size;
      const radius = Math.random() * 100 + 50;
      const opacity = Math.random() * 0.1;

      const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
      grad.addColorStop(0, `rgba(255, 255, 255, ${opacity})`);
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }

    const centerGrad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    centerGrad.addColorStop(0, 'rgba(255, 255, 255, 0.5)');
    centerGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = centerGrad;
    ctx.fillRect(0, 0, size, size);

    return new THREE.CanvasTexture(canvas);
  }

  private generateProceduralDiffuse(): THREE.Texture {
    const size = 1024;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#2d4c1e';
    ctx.fillRect(0, 0, size, size);

    ctx.strokeStyle = '#3e6b29';
    ctx.lineWidth = 2;
    const gridSteps = 32;
    const step = size / gridSteps;

    for (let i = 0; i <= size; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(size, i);
      ctx.stroke();
    }

    const imageData = ctx.getImageData(0, 0, size, size);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.random() > 0.5) {
        const val = (Math.random() - 0.5) * 20;
        data[i] = Math.max(0, Math.min(255, data[i] + val));
        data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + val));
        data[i + 2] = Math.max(0, Math.min(255, data[i + 2] + val));
      }
    }
    ctx.putImageData(imageData, 0, 0);

    return new THREE.CanvasTexture(canvas);
  }

  private createSharedGeometry(): void {
    this.sharedGeometry = new THREE.PlaneGeometry(1, 1, this.config.resolution, this.config.resolution);
    this.sharedGeometry.rotateX(-Math.PI / 2);
  }

  private createMaterial(): void {
    const context: TerrainMaterialContext = {
      heightMap: this.heightMap!,
      diffuseTexture: this.diffuseTexture,
      maxHeight: this.config.maxHeight,
      worldSize: this.config.worldSize,
      resolution: this.config.resolution,
      wireframe: this.config.wireframe,
      showChunkBorders: this.config.showChunkBorders,
      skirtDepth: this.config.skirtDepth,
      skirtWidth: this.config.skirtWidth,
      normalStrength: this.config.normalStrength,
      heightSmoothing: this.config.heightSmoothing,
      heightSmoothingSpread: this.config.heightSmoothingSpread
    };

    this.currentMaterial = this.materialProvider.createMaterial(context);
  }

  private createInstancedMesh(): void {
    this.instancedMesh = new THREE.InstancedMesh(
      this.sharedGeometry!,
      this.currentMaterial!,
      this.config.maxChunks
    );

    // Set up instance attributes
    this.instancedMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    // Create instanced buffer attribute for UV transforms
    const uvTransformAttr = new THREE.InstancedBufferAttribute(this.instanceUVTransforms, 3);
    uvTransformAttr.setUsage(THREE.DynamicDrawUsage);
    this.instancedMesh.geometry.setAttribute('instanceUVTransform', uvTransformAttr);

    const edgeSkirtAttr = new THREE.InstancedBufferAttribute(this.instanceEdgeSkirtMasks, 4);
    edgeSkirtAttr.setUsage(THREE.DynamicDrawUsage);
    this.instancedMesh.geometry.setAttribute('instanceEdgeSkirt', edgeSkirtAttr);

    this.instancedMesh.count = this.config.maxChunks;
    // Keep mesh-level culling disabled; per-chunk visibility is handled manually.
    this.instancedMesh.frustumCulled = false;

    this.instancedMesh.onBeforeRender = () => {
      if (this.instancedMesh) {
        this.instancedMesh.count = this.activeCount;
      }
    };
    this.instancedMesh.onAfterRender = () => {
      if (this.instancedMesh) {
        this.instancedMesh.count = this.config.maxChunks;
      }
    };

    this.add(this.instancedMesh);
  }

  // ============================================
  // Instance Management
  // ============================================

  private writeChunkMatrix(id: number, data: ChunkInstanceData): void {
    this.tempPosition.set(data.x, 0, data.z);
    this.tempScale.set(data.size, 1, data.size);
    this.tempMatrix.compose(this.tempPosition, this.tempQuaternion, this.tempScale);
    this.instancedMesh!.setMatrixAt(id, this.tempMatrix);
  }

  private hideChunkMatrix(id: number): void {
    this.instancedMesh!.setMatrixAt(id, this.hiddenMatrix);
  }

  private isChunkVisible(chunk: ChunkInstanceData): boolean {
    const halfSize = chunk.size * 0.5;
    const verticalHalfExtent = this.config.maxHeight * 0.5 + this.config.skirtDepth;
    this.chunkBoundsSphere.center.set(chunk.x, this.config.maxHeight * 0.5, chunk.z);
    this.chunkBoundsSphere.radius = Math.sqrt((halfSize * halfSize * 2) + (verticalHalfExtent * verticalHalfExtent));
    return this.frustum.intersectsSphere(this.chunkBoundsSphere);
  }

  private updateFrustumVisibility(camera: THREE.Camera): void {
    if (!this.instancedMesh) return;

    this.frustumProjectionMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.frustumProjectionMatrix);

    const entries = this.instancePool.getActiveEntries();
    if (entries.length === 0) {
      this.visibleInstanceIds.clear();
      this.activeCount = 0;
      return;
    }

    const forceMatrixRefresh = this.needsUpdate;
    let highestVisibleId = -1;
    let matrixChanged = false;

    for (const [id, chunk] of entries) {
      const visible = this.isChunkVisible(chunk);
      const wasVisible = this.visibleInstanceIds.has(id);

      if (visible) {
        highestVisibleId = Math.max(highestVisibleId, id);
        if (!wasVisible || forceMatrixRefresh) {
          this.writeChunkMatrix(id, chunk);
          matrixChanged = true;
        }
        this.visibleInstanceIds.add(id);
      } else {
        if (wasVisible || forceMatrixRefresh) {
          this.hideChunkMatrix(id);
          matrixChanged = true;
        }
        this.visibleInstanceIds.delete(id);
      }
    }

    this.activeCount = highestVisibleId + 1;
    if (matrixChanged) {
      this.instancedMesh.instanceMatrix.needsUpdate = true;
    }
  }

  /**
   * Add a terrain chunk instance.
   * @internal Called by QuadtreeNode
   */
  public addInstance(data: ChunkInstanceData): number {
    const id = this.instancePool.acquire();
    if (id === null) return -1;

    this.instancePool.setData(id, data);

    // Update instance matrix
    this.writeChunkMatrix(id, data);

    // Update UV transform
    const offset = id * 3;
    this.instanceUVTransforms[offset] = data.uvScale;
    this.instanceUVTransforms[offset + 1] = data.uvOffsetX;
    this.instanceUVTransforms[offset + 2] = data.uvOffsetY;

    const edgeOffset = id * 4;
    this.instanceEdgeSkirtMasks[edgeOffset] = 0;
    this.instanceEdgeSkirtMasks[edgeOffset + 1] = 0;
    this.instanceEdgeSkirtMasks[edgeOffset + 2] = 0;
    this.instanceEdgeSkirtMasks[edgeOffset + 3] = 0;

    this.needsUpdate = true;
    return id;
  }

  /**
   * Remove a terrain chunk instance.
   * @internal Called by QuadtreeNode
   */
  public removeInstance(id: number): void {
    if (id === -1) return;

    this.instancePool.release(id);

    // Hide instance by setting scale to 0
    this.hideChunkMatrix(id);
    this.visibleInstanceIds.delete(id);

    const edgeOffset = id * 4;
    this.instanceEdgeSkirtMasks[edgeOffset] = 0;
    this.instanceEdgeSkirtMasks[edgeOffset + 1] = 0;
    this.instanceEdgeSkirtMasks[edgeOffset + 2] = 0;
    this.instanceEdgeSkirtMasks[edgeOffset + 3] = 0;

    this.needsUpdate = true;
  }

  // ============================================
  // Public API
  // ============================================

  /**
   * Whether the instance pool can satisfy additional chunk registrations.
   * Splitting a leaf releases one instance and creates four children (net +3).
   * @internal Called by QuadtreeNode
   */
  public canAcquireInstances(count: number): boolean {
    return this.instancePool.getAvailableCount() >= count;
  }

  /**
   * Express a world-space camera in terrain-local coordinates for LOD + culling.
   */
  private getTerrainLocalCamera(camera: THREE.Camera): THREE.Camera {
    this.updateWorldMatrix(true, false);
    camera.updateWorldMatrix(true, false);

    this._terrainWorldInverse.copy(this.matrixWorld).invert();
    this._localCameraWorldMatrix.multiplyMatrices(this._terrainWorldInverse, camera.matrixWorld);

    this._localLodCamera.matrixWorld.copy(this._localCameraWorldMatrix);
    this._localLodCamera.matrixWorld.decompose(
      this._localLodCamera.position,
      this._localLodCamera.quaternion,
      this._localLodCamera.scale
    );
    this._localLodCamera.matrixWorldInverse.copy(this._localCameraWorldMatrix).invert();
    this._localLodCamera.projectionMatrix.copy(camera.projectionMatrix);
    this._localLodCamera.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    return this._localLodCamera;
  }

  /**
   * Update the terrain LOD based on camera position.
   * Call this every frame in your render loop.
   * @param camera - World-space camera used for LOD calculations
   */
  public update(camera: THREE.Camera): void {
    if (this.isInitialized && this.root && this.instancedMesh) {
      const localCamera = this.getTerrainLocalCamera(camera);
      setCurrentCamera(localCamera);
      this.root.update();
      this.updateFrustumVisibility(localCamera);

      if (this.needsUpdate) {
        this.updateEdgeSkirtMasks();

        this.instancedMesh.instanceMatrix.needsUpdate = true;
        const uvAttr = this.instancedMesh.geometry.getAttribute('instanceUVTransform');
        if (uvAttr) {
          (uvAttr as THREE.InstancedBufferAttribute).needsUpdate = true;
        }

        const edgeAttr = this.instancedMesh.geometry.getAttribute('instanceEdgeSkirt');
        if (edgeAttr) {
          (edgeAttr as THREE.InstancedBufferAttribute).needsUpdate = true;
        }

        this.needsUpdate = false;
      }
    }
  }

  /**
   * Set a custom material provider.
   * The provider will be used to create the terrain material.
   * @param provider - Custom material provider implementing TerrainMaterialProvider
   */
  public setMaterialProvider(provider: TerrainMaterialProvider): void {
    // Dispose old material if different provider
    if (this.materialProvider !== provider) {
      this.materialProvider.dispose?.();
    }

    this.materialProvider = provider;
    this.recreateMaterial();
  }

  /**
   * Reset to the default built-in material.
   */
  public resetMaterial(): void {
    if (this.materialProvider !== this.defaultMaterialProvider) {
      this.materialProvider.dispose?.();
      this.materialProvider = this.defaultMaterialProvider;
      this.recreateMaterial();
    }
  }

  /**
   * Get the current material.
   * Useful for external modifications.
   */
  public getMaterial(): THREE.Material | null {
    return this.currentMaterial;
  }

  /**
   * Get the heightmap texture.
   * Useful for custom material providers that need height data.
   */
  public getHeightMap(): THREE.Texture | null {
    return this.heightMap;
  }

  /**
   * Get the diffuse texture.
   */
  public getDiffuseTexture(): THREE.Texture | null {
    return this.diffuseTexture;
  }

  /**
   * Get the UV transform attribute for custom shaders.
   * Format: vec3(scale, offsetX, offsetY) per instance.
   */
  public getUVTransformAttribute(): THREE.InstancedBufferAttribute | null {
    return this.instancedMesh?.geometry.getAttribute('instanceUVTransform') as THREE.InstancedBufferAttribute | null;
  }
  public getEdgeSkirtAttribute(): THREE.InstancedBufferAttribute | null {
    return this.instancedMesh?.geometry.getAttribute('instanceEdgeSkirt') as THREE.InstancedBufferAttribute | null;
  }

  private updateEdgeSkirtMasks(): void {
    const entries = this.instancePool.getActiveEntries();
    if (entries.length === 0) return;

    const epsilon = 1e-4;
    const edgeSamples = [0.1, 0.3, 0.5, 0.7, 0.9];
    const maxLevel = this.config.levels - 1;
    const halfWorld = this.config.worldSize * 0.5;
    const levelChunkMaps = new Map<number, Map<string, [number, ChunkInstanceData]>>();

    const toGridKey = (x: number, z: number, level: number): string => {
      const divisions = Math.pow(2, level);
      const cellSize = this.config.worldSize / divisions;
      const normalizedX = (x + halfWorld) / cellSize;
      const normalizedZ = (z + halfWorld) / cellSize;
      const ix = Math.min(divisions - 1, Math.max(0, Math.floor(normalizedX)));
      const iz = Math.min(divisions - 1, Math.max(0, Math.floor(normalizedZ)));
      return `${ix},${iz}`;
    };

    for (const [id, chunk] of entries) {
      const level = Math.max(0, Math.min(maxLevel, chunk.level ?? 0));
      let mapForLevel = levelChunkMaps.get(level);
      if (!mapForLevel) {
        mapForLevel = new Map<string, [number, ChunkInstanceData]>();
        levelChunkMaps.set(level, mapForLevel);
      }
      mapForLevel.set(toGridKey(chunk.x, chunk.z, level), [id, chunk]);
    }

    const findNeighborLevelAt = (x: number, z: number, selfId: number): number | null => {
      const sampleX = Math.min(halfWorld - epsilon, Math.max(-halfWorld + epsilon, x));
      const sampleZ = Math.min(halfWorld - epsilon, Math.max(-halfWorld + epsilon, z));

      for (let level = maxLevel; level >= 0; level--) {
        const mapForLevel = levelChunkMaps.get(level);
        if (!mapForLevel) continue;
        const hit = mapForLevel.get(toGridKey(sampleX, sampleZ, level));
        if (hit && hit[0] !== selfId) {
          return hit[1].level ?? 0;
        }
      }

      return null;
    };

    const findMaxNeighborLevelOnEdge = (
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      selfId: number
    ): number | null => {
      let maxLevel: number | null = null;

      for (const t of edgeSamples) {
        const x = x0 + (x1 - x0) * t;
        const z = z0 + (z1 - z0) * t;
        const level = findNeighborLevelAt(x, z, selfId);
        if (level !== null) {
          maxLevel = maxLevel === null ? level : Math.max(maxLevel, level);
        }
      }

      return maxLevel;
    };

    for (const [id, chunk] of entries) {
      const half = chunk.size * 0.5;
      const chunkLevel = chunk.level ?? 0;

      const leftLevel = findMaxNeighborLevelOnEdge(
        chunk.x - half - epsilon,
        chunk.z - half,
        chunk.x - half - epsilon,
        chunk.z + half,
        id
      );
      const rightLevel = findMaxNeighborLevelOnEdge(
        chunk.x + half + epsilon,
        chunk.z - half,
        chunk.x + half + epsilon,
        chunk.z + half,
        id
      );
      const bottomLevel = findMaxNeighborLevelOnEdge(
        chunk.x - half,
        chunk.z - half - epsilon,
        chunk.x + half,
        chunk.z - half - epsilon,
        id
      );
      const topLevel = findMaxNeighborLevelOnEdge(
        chunk.x - half,
        chunk.z + half + epsilon,
        chunk.x + half,
        chunk.z + half + epsilon,
        id
      );

      const offset = id * 4;
      this.instanceEdgeSkirtMasks[offset] = leftLevel !== null ? Math.max(0, leftLevel - chunkLevel) : 0;
      this.instanceEdgeSkirtMasks[offset + 1] = rightLevel !== null ? Math.max(0, rightLevel - chunkLevel) : 0;
      this.instanceEdgeSkirtMasks[offset + 2] = bottomLevel !== null ? Math.max(0, bottomLevel - chunkLevel) : 0;
      this.instanceEdgeSkirtMasks[offset + 3] = topLevel !== null ? Math.max(0, topLevel - chunkLevel) : 0;
    }
  }

  private recreateMaterial(): void {
    if (!this.isInitialized || !this.heightMap) return;

    const context: TerrainMaterialContext = {
      heightMap: this.heightMap,
      diffuseTexture: this.diffuseTexture,
      maxHeight: this.config.maxHeight,
      worldSize: this.config.worldSize,
      resolution: this.config.resolution,
      wireframe: this.config.wireframe,
      showChunkBorders: this.config.showChunkBorders,
      skirtDepth: this.config.skirtDepth,
      skirtWidth: this.config.skirtWidth,
      normalStrength: this.config.normalStrength,
      heightSmoothing: this.config.heightSmoothing,
      heightSmoothingSpread: this.config.heightSmoothingSpread
    };

    // Dispose old material
    this.currentMaterial?.dispose();

    // Create new material
    this.currentMaterial = this.materialProvider.createMaterial(context);

    // Update instanced mesh
    if (this.instancedMesh) {
      this.instancedMesh.material = this.currentMaterial;
    }
  }

  /**
   * Set wireframe rendering mode.
   */
  public setWireframe(enabled: boolean): void {
    this.config.wireframe = enabled;
    this.materialProvider.setWireframe?.(enabled);
  }

  /**
   * Set maximum terrain height.
   */
  public setMaxHeight(height: number): void {
    this.config.maxHeight = height;
    this.materialProvider.setMaxHeight?.(height);
  }

  /**
   * Set terrain normal intensity multiplier.
   */
  public setNormalStrength(strength: number): void {
    this.config.normalStrength = Math.max(0, strength);
    this.materialProvider.setNormalStrength?.(this.config.normalStrength);
  }

  /**
   * Set displacement smoothing blend.
   * 0 = raw heightmap, 1 = filtered heightmap.
   */
  public setHeightSmoothing(amount: number): void {
    this.config.heightSmoothing = Math.min(1, Math.max(0, amount));
    this.materialProvider.setHeightSmoothing?.(this.config.heightSmoothing);
  }

  /**
   * Set displacement smoothing spread in texels.
   */
  public setHeightSmoothingSpread(spread: number): void {
    this.config.heightSmoothingSpread = Math.max(0.25, spread);
    this.materialProvider.setHeightSmoothingSpread?.(this.config.heightSmoothingSpread);
  }

  /**
   * Set chunk border visibility (debug).
   */
  public setShowChunkBorders(enabled: boolean): void {
    this.config.showChunkBorders = enabled;
    this.materialProvider.setShowChunkBorders?.(enabled);
  }

  /**
   * Set LOD distance ratio.
   * Higher values split chunks sooner (more detail).
   */
  public setLODDistanceRatio(ratio: number): void {
    this.config.lodDistanceRatio = ratio;
  }

  /**
   * Set LOD merge hysteresis multiplier.
   * Values greater than 1 reduce split/merge thrashing near threshold boundaries.
   */
  public setLODHysteresis(multiplier: number): void {
    this.config.lodHysteresis = Math.max(1, multiplier);
  }

  /**
   * Get the current configuration.
   */
  public getConfig(): ResolvedTerrainConfig {
    return this.config;
  }

  /**
   * Get terrain statistics.
   */
  public getStats(): {
    instances: { active: number; available: number; total: number };
    drawCalls: number;
    materials: number;
    geometries: number;
    collision: { cached: number; dirty: number; dirtyRegions: number };
  } {
    return {
      instances: this.instancePool.getStats(),
      drawCalls: 1,
      materials: 1,
      geometries: 1,
      collision: {
        cached: this.collisionCache.size,
        dirty: this.dirtyCollisionKeys.size,
        dirtyRegions: this.dirtyRegions.length,
      }
    };
  }

  // ============================================
  // Heightmap Streaming API
  // ============================================

  /**
   * Set/replace the heightmap texture.
   * Use this when you have a pre-built THREE.Texture.
   * @param texture - The new heightmap texture
   * @param invalidateCollision - Whether to clear collision cache (default: true)
   */
  public setHeightMap(texture: THREE.Texture, invalidateCollision = true): void {
    if (this.heightMap && this.heightMap !== texture) {
      if (this.heightMap === this.proceduralHeightMap) {
        this.proceduralHeightMap = null;
      }
      this.heightMap.dispose();
    }

    this.heightMap = texture;
    if (texture !== this.proceduralHeightMap) {
      this.proceduralHeightMap = null;
    }
    const shouldUseMipmaps = texture.generateMipmaps !== false;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = shouldUseMipmaps ? THREE.LinearMipMapLinearFilter : THREE.LinearFilter;
    texture.needsUpdate = true;

    // Notify material provider
    this.materialProvider.onHeightMapUpdate?.(texture);

    // Recreate material with new heightmap
    this.recreateMaterial();

    // Invalidate collision cache
    if (invalidateCollision) {
      this.collisionCache.clear();
      this.heightmapImageData = null;
      this.dirtyRegions = [];
      this.dirtyCollisionKeys.clear();
    }
  }

  /**
   * Update the heightmap from an HTMLCanvasElement.
   * This is the primary method for real-time terrain painting.
   * @param canvas - Canvas containing heightmap data (grayscale)
   * @param invalidateCollision - Whether to clear collision cache (default: false for performance during painting)
   */
  public updateHeightMapFromCanvas(
    canvas: HTMLCanvasElement,
    invalidateCollision = false,
    dirtyRegion?: DirtyRegionRect | null
  ): void {
    if (!this.heightMap) {
      // Create new canvas texture
      this.heightMap = new THREE.CanvasTexture(canvas);
      this.proceduralHeightMap = null;
      this.heightMap.wrapS = this.heightMap.wrapT = THREE.ClampToEdgeWrapping;
      this.heightMap.magFilter = THREE.LinearFilter;
      this.heightMap.minFilter = THREE.LinearMipMapLinearFilter;

      // Recreate material with new texture
      this.recreateMaterial();
    } else if (this.heightMap instanceof THREE.CanvasTexture) {
      // Update existing canvas texture
      (this.heightMap as THREE.CanvasTexture).image = canvas;
      this.heightMap.needsUpdate = true;
    } else {
      // Replace with canvas texture
      if (this.heightMap === this.proceduralHeightMap) {
        this.proceduralHeightMap = null;
      }
      this.heightMap.dispose();
      this.heightMap = new THREE.CanvasTexture(canvas);
      this.proceduralHeightMap = null;
      this.heightMap.wrapS = this.heightMap.wrapT = THREE.ClampToEdgeWrapping;
      this.heightMap.needsUpdate = true;
      this.recreateMaterial();
    }

    // Invalidate collision cache if requested
    if (dirtyRegion) {
      this.invalidateDirtyRegion(dirtyRegion);
      this._copyCanvasRegionToHeightmapImageData(canvas, dirtyRegion);
    } else if (invalidateCollision) {
      this.collisionCache.clear();
      this.heightmapImageData = null;
      this.dirtyRegions = [];
      this.dirtyCollisionKeys.clear();
    }
  }

  /**
   * Set raw height data (CPU side) directly.
   * Use this when heightmap is not a canvas/image (e.g. GPU render target).
   * @param data - Float32Array of height values (0-1) or Uint8ClampedArray (0-255)
   * @param width - Data width
   * @param height - Data height
   * @param invalidateCollision - Whether to clear collision cache (default: true)
   */
  public setRawHeightData(
    data: Float32Array | Uint8ClampedArray,
    width: number,
    height: number,
    invalidateCollision = true,
    dirtyRegion?: DirtyRegionRect | null
  ): void {
    // Convert to ImageData compatible format if needed
    if (data instanceof Float32Array) {
      // Convert float 0-1 to byte 0-255
      const buffer = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        const val = Math.floor(data[i] * 255);
        const idx = i * 4;
        buffer[idx] = val;     // R
        buffer[idx + 1] = val; // G
        buffer[idx + 2] = val; // B
        buffer[idx + 3] = 255; // A
      }
      this.heightmapImageData = new ImageData(buffer, width, height);
    } else {
      this.heightmapImageData = new ImageData(data as any, width, height);
    }

    if (dirtyRegion) {
      this.invalidateDirtyRegion(dirtyRegion);
    } else if (invalidateCollision) {
      this.collisionCache.clear();
      this.dirtyRegions = [];
      this.dirtyCollisionKeys.clear();
    }
  }

  /**
   * Mark a heightmap region as dirty and invalidate overlapping collision chunks.
   */
  public invalidateDirtyRegion(rect: DirtyRegionRect): DirtyRegionRect | null {
    const normalized = this._normalizeDirtyRegion(rect);
    if (!normalized) {
      return null;
    }

    this.dirtyRegions.push(normalized);
    for (const key of this._getOverlappingCollisionKeys(normalized)) {
      this.dirtyCollisionKeys.add(key);
      this.collisionCache.delete(key);
    }

    return normalized;
  }

  public getDirtyRegions(): DirtyRegionRect[] {
    return this.dirtyRegions.map((region) => ({ ...region }));
  }

  public getDirtyCollisionChunkKeys(): string[] {
    return Array.from(this.dirtyCollisionKeys.values());
  }

  public clearDirtyRegions(): void {
    this.dirtyRegions = [];
    this.dirtyCollisionKeys.clear();
  }

  /**
   * Load a new heightmap from URL.
   * @param url - URL to heightmap image
   * @param invalidateCollision - Whether to clear collision cache (default: true)
   */
  public async loadHeightMap(url: string, invalidateCollision = true): Promise<void> {
    const loader = new THREE.TextureLoader();
    const texture = await loader.loadAsync(url);
    this.setHeightMap(texture, invalidateCollision);
    this.config.heightMapUrl = url;
  }

  /**
   * Get the internal heightmap canvas for direct manipulation.
   * Returns null if heightmap is not a CanvasTexture.
   * For painting workflows, use this to get the canvas, paint on it,
   * then call updateHeightMapFromCanvas() to apply changes.
   */
  public getHeightMapCanvas(): HTMLCanvasElement | null {
    if (this.heightMap instanceof THREE.CanvasTexture) {
      return this.heightMap.image as HTMLCanvasElement;
    }
    return null;
  }

  /**
   * Create a writable heightmap canvas from current heightmap.
   * Use this when you need to convert a loaded texture to an editable canvas.
   * @param resolution - Canvas resolution (default: 1024)
   */
  public createEditableHeightMap(resolution = 1024): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const ctx = canvas.getContext('2d')!;

    // Copy existing heightmap if available
    if (this.heightMap?.image) {
      ctx.drawImage(this.heightMap.image as HTMLImageElement | HTMLCanvasElement, 0, 0, resolution, resolution);
    } else {
      // Fill with black (zero height)
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, resolution, resolution);
    }

    // Set this as the new heightmap
    this.updateHeightMapFromCanvas(canvas);

    return canvas;
  }

  /**
   * Mark the heightmap as needing update (call after painting).
   * This is more efficient than updateHeightMapFromCanvas when you've
   * already painted directly to the canvas.
   */
  public markHeightMapDirty(): void {
    if (this.heightMap) {
      this.heightMap.needsUpdate = true;
    }
  }

  // ============================================
  // Collision API
  // ============================================

  /**
   * Set the collision resolution for heightfield generation.
   * @param resolution - 32, 64, or 128 subdivisions per chunk
   */
  public setCollisionResolution(resolution: CollisionResolution): void {
    this.collisionResolution = resolution;
    // Clear cache when resolution changes
    this.collisionCache.clear();
    this.dirtyRegions = [];
    this.dirtyCollisionKeys.clear();
  }

  /**
   * Get the current collision resolution.
   */
  public getCollisionResolution(): CollisionResolution {
    return this.collisionResolution;
  }

  /**
   * Set a callback for chunk LOD changes (for dynamic collision).
   * @param callback - Callback object with onChunkEnterLOD0/onChunkExitLOD0 methods
   */
  public setCollisionCallback(callback: ChunkCollisionCallback | null): void {
    this.collisionCallback = callback;
  }

  /**
   * Pre-compute collision data for all chunks and cache it.
   * Call this after terrain init before starting gameplay.
   * @returns Map of chunk keys to collision data
   */
  public async computeAllCollisionData(): Promise<Map<string, ChunkCollisionData>> {
    if (!this.heightMap) {
      throw new Error('Heightmap not loaded yet');
    }

    // Extract heightmap image data for sampling
    await this._extractHeightmapImageData();

    // Calculate number of chunks at highest LOD
    const numChunks = Math.pow(2, this.config.levels - 1);
    const chunkSize = this.config.worldSize / numChunks;
    const halfWorld = this.config.worldSize / 2;

    this.collisionCache.clear();

    for (let z = 0; z < numChunks; z++) {
      for (let x = 0; x < numChunks; x++) {
        const data = this._generateChunkCollisionData(x, z, chunkSize, halfWorld);
        const key = `${x}_${z}`;
        this.collisionCache.set(key, data);
      }
    }

    return this.collisionCache;
  }

  /**
   * Get cached collision data for a specific chunk.
   * @param x - Chunk X index
   * @param z - Chunk Z index
   * @returns Collision data or null if not in cache
   */
  public getChunkCollisionData(x: number, z: number): ChunkCollisionData | null {
    const key = `${x}_${z}`;
    return this.collisionCache.get(key) ?? null;
  }

  /**
   * Get all cached collision data.
   */
  public getAllCollisionData(): Map<string, ChunkCollisionData> {
    return this.collisionCache;
  }

  /**
   * Sample height at a world position.
   * @param worldX - World X coordinate
   * @param worldZ - World Z coordinate
   * @returns Height value, or 0 if heightmap not available
   */
  public getHeightAt(worldX: number, worldZ: number): number {
    if (!this.heightmapImageData) return 0;

    const halfWorld = this.config.worldSize / 2;
    const u = (worldX + halfWorld) / this.config.worldSize;
    const v = (worldZ + halfWorld) / this.config.worldSize;

    if (u < 0 || u > 1 || v < 0 || v > 1) return 0;

    const imgX = Math.floor(u * (this.heightmapImageData.width - 1));
    const imgY = Math.floor(v * (this.heightmapImageData.height - 1));
    const idx = (imgY * this.heightmapImageData.width + imgX) * 4;

    const heightNormalized = this.heightmapImageData.data[idx] / 255;
    return heightNormalized * this.config.maxHeight;
  }

  /**
   * Emit chunk enter LOD0 event (called by QuadtreeNode).
   * @internal
   */
  public _emitChunkEnterLOD0(x: number, z: number): void {
    const data = this.getChunkCollisionData(x, z);
    if (data && this.collisionCallback?.onChunkEnterLOD0) {
      this.collisionCallback.onChunkEnterLOD0(data);
    }
  }

  /**
   * Emit chunk exit LOD0 event (called by QuadtreeNode).
   * @internal
   */
  public _emitChunkExitLOD0(x: number, z: number): void {
    if (this.collisionCallback?.onChunkExitLOD0) {
      this.collisionCallback.onChunkExitLOD0({ x, z });
    }
  }

  /**
   * Extract heightmap image data for CPU sampling.
   * @internal
   */
  private async _extractHeightmapImageData(): Promise<void> {
    if (this.heightmapImageData) return;
    if (!this.heightMap) return;

    // Get image from texture
    const image = this.heightMap.image as HTMLImageElement | HTMLCanvasElement;
    if (!image) return;

    // Create canvas to extract image data
    const canvas = document.createElement('canvas');
    canvas.width = image.width || 1024;
    canvas.height = image.height || 1024;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    this.heightmapImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  /**
   * Generate collision data for a single chunk.
   * @internal
   */
  private _generateChunkCollisionData(
    chunkX: number,
    chunkZ: number,
    chunkSize: number,
    halfWorld: number
  ): ChunkCollisionData {
    const resolution = this.collisionResolution;
    const rows = resolution + 1;
    const cols = resolution + 1;
    const heights = new Float32Array(rows * cols);

    // World position of chunk center
    const centerX = chunkX * chunkSize - halfWorld + chunkSize / 2;
    const centerZ = chunkZ * chunkSize - halfWorld + chunkSize / 2;

    // Sample heights
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const localX = (col / resolution - 0.5) * chunkSize;
        const localZ = (row / resolution - 0.5) * chunkSize;

        const worldX = centerX + localX;
        const worldZ = centerZ + localZ;

        const height = this.getHeightAt(worldX, worldZ);
        heights[row * cols + col] = height;
      }
    }

    return {
      position: { x: centerX, y: 0, z: centerZ },
      size: chunkSize,
      index: { x: chunkX, z: chunkZ },
      lodLevel: 0,
      rows,
      cols,
      heights,
      maxHeight: this.config.maxHeight,
      scale: { x: chunkSize, y: 1, z: chunkSize }
    };
  }

  /**
   * Dispose the terrain and all resources.
   */
  public dispose(): void {
    if (this.root) {
      this.root.dispose();
      this.root = null;
    }
    if (this.instancedMesh) {
      this.remove(this.instancedMesh);
      this.instancedMesh.dispose();
      this.instancedMesh = null;
    }
    this.instancePool.clear();
    this.visibleInstanceIds.clear();
    this.collisionCache.clear();
    this.dirtyCollisionKeys.clear();
    this.dirtyRegions = [];
    this.collisionCallback = null;
    this.heightmapImageData = null;
    this.sharedGeometry?.dispose();
    this.sharedGeometry = null;
    this.materialProvider.dispose?.();
    this.currentMaterial?.dispose();
    this.currentMaterial = null;
    if (this.proceduralHeightMap && this.proceduralHeightMap !== this.heightMap) {
      this.proceduralHeightMap.dispose();
    }
    if (this.proceduralDiffuseTexture && this.proceduralDiffuseTexture !== this.diffuseTexture) {
      this.proceduralDiffuseTexture.dispose();
    }
    this.heightMap?.dispose();
    this.diffuseTexture?.dispose();
    this.heightMap = null;
    this.diffuseTexture = null;
    this.proceduralHeightMap = null;
    this.proceduralDiffuseTexture = null;
    this.initPromise = null;
    this.isInitialized = false;
  }

  private _normalizeDirtyRegion(rect: DirtyRegionRect): DirtyRegionRect | null {
    const dimensions = this._getHeightMapDimensions();
    const width = dimensions?.width ?? 0;
    const height = dimensions?.height ?? 0;
    if (width <= 0 || height <= 0) {
      return null;
    }

    const x = Math.max(0, Math.min(width, Math.floor(rect.x)));
    const y = Math.max(0, Math.min(height, Math.floor(rect.y)));
    const regionWidth = Math.max(0, Math.min(width - x, Math.ceil(rect.width)));
    const regionHeight = Math.max(0, Math.min(height - y, Math.ceil(rect.height)));
    if (regionWidth === 0 || regionHeight === 0) {
      return null;
    }

    return { x, y, width: regionWidth, height: regionHeight };
  }

  private _getOverlappingCollisionKeys(rect: DirtyRegionRect): string[] {
    const dimensions = this._getHeightMapDimensions();
    const width = dimensions?.width ?? 0;
    const height = dimensions?.height ?? 0;
    if (width <= 0 || height <= 0) {
      return [];
    }

    const divisions = Math.max(1, Math.pow(2, this.config.levels - 1));
    const pixelsPerChunkX = width / divisions;
    const pixelsPerChunkY = height / divisions;
    const startX = Math.max(0, Math.floor(rect.x / pixelsPerChunkX));
    const endX = Math.max(0, Math.min(divisions - 1, Math.floor((rect.x + rect.width - 1) / pixelsPerChunkX)));
    const startZ = Math.max(0, Math.floor(rect.y / pixelsPerChunkY));
    const endZ = Math.max(0, Math.min(divisions - 1, Math.floor((rect.y + rect.height - 1) / pixelsPerChunkY)));
    const keys: string[] = [];

    for (let z = startZ; z <= endZ; z++) {
      for (let x = startX; x <= endX; x++) {
        keys.push(`${x}_${z}`);
      }
    }

    return keys;
  }

  private _copyCanvasRegionToHeightmapImageData(canvas: HTMLCanvasElement, rect: DirtyRegionRect): void {
    if (!this.heightmapImageData) {
      return;
    }

    const normalized = this._normalizeDirtyRegion(rect);
    if (!normalized) {
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    const region = ctx.getImageData(normalized.x, normalized.y, normalized.width, normalized.height);
    for (let row = 0; row < normalized.height; row++) {
      const srcStart = row * normalized.width * 4;
      const dstStart = ((normalized.y + row) * this.heightmapImageData.width + normalized.x) * 4;
      this.heightmapImageData.data.set(
        region.data.subarray(srcStart, srcStart + normalized.width * 4),
        dstStart
      );
    }
  }

  private _getHeightMapDimensions(): { width: number; height: number } | null {
    if (this.heightmapImageData) {
      return {
        width: this.heightmapImageData.width,
        height: this.heightmapImageData.height,
      };
    }

    const image = this.heightMap?.image;
    if (!image || typeof image !== 'object') {
      return null;
    }

    const width = 'width' in image && typeof image.width === 'number' ? image.width : 0;
    const height = 'height' in image && typeof image.height === 'number' ? image.height : 0;
    if (width <= 0 || height <= 0) {
      return null;
    }

    return { width, height };
  }
}


