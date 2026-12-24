import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/** Visor con los ejes de SketchUp: Z arriba, X rojo, Y verde, Z azul. Dibuja solo cuando algo cambia. */
export class Viewer {
  /** Avisa cada vez que cambian los puntos marcados sobre el modelo. */
  onPick: (points: THREE.Vector3[]) => void = () => {};

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(50, 1, 0.05, 500);
  private readonly controls: OrbitControls;
  private readonly helpers = new THREE.Group();
  private readonly marks = new THREE.Group();
  private content: THREE.Object3D | null = null;
  private points: THREE.Vector3[] = [];
  private pickCount = 0;
  private seeThrough = true;
  private pending = false;
  private outline: THREE.Box3Helper | null = null;
  private readonly center = new THREE.Vector3();
  private radius = 1;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    container.append(this.renderer.domElement);
    this.scene.background = new THREE.Color('#e9ecea');
    this.scene.add(new THREE.HemisphereLight('#ffffff', '#b9b4aa', 2.4), this.helpers, this.marks);
    const sun = new THREE.DirectionalLight('#ffffff', 1.2);
    sun.position.set(-3, -5, 8);
    this.scene.add(sun);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.addEventListener('change', () => this.render());
    new ResizeObserver(() => this.resize()).observe(container);
    this.listenForTaps();
  }

  /**
   * @param cell lado de cada cuadro de la grilla, en unidades del objeto; 0 muestra el escaneo solo, sin
   * grilla ni ejes, y lo encuadra sin contar los pedazos sueltos
   */
  show(object: THREE.Object3D, reframe: boolean, cell: number) {
    if (this.content) this.scene.remove(this.content);
    this.content = object;
    this.scene.add(object);
    this.highlight(null);
    this.applySides();
    this.clearPoints();
    const box = cell ? new THREE.Box3().setFromObject(object) : mainBox(object);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const extent = Math.max(size.x, size.y, size.z, cell / 100);

    this.helpers.clear();
    if (cell) {
      const divisions = Math.ceil((extent * 2) / cell);
      const grid = new THREE.GridHelper(divisions * cell, Math.min(divisions, 100), '#b4bab6', '#d3d8d5');
      grid.rotation.x = Math.PI / 2;
      grid.position.set(Math.round(center.x / cell) * cell, Math.round(center.y / cell) * cell, box.min.z - extent / 500);
      const axes = new THREE.AxesHelper(extent);
      axes.position.set(box.min.x, box.min.y, box.min.z);
      this.helpers.add(grid, axes);
    }

    if (reframe) {
      this.camera.near = extent / 200;
      this.camera.far = extent * 50;
      this.center.copy(center);
      this.radius = (size.length() / 2) * (cell === 1 ? 1.1 : 0.9);
      this.controls.target.copy(center);
      this.camera.position.copy(center).add(new THREE.Vector3(-0.75, -1.1, 0.95));
      this.fit();
    }
    this.render();
  }

  /** Aleja o acerca la cámara, sin girarla, hasta que el modelo entre completo en la pantalla. */
  fit() {
    this.resize();
    const vertical = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const half = Math.atan(vertical * Math.min(1, this.camera.aspect));
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(this.center);
    this.camera.position.copy(this.center).addScaledVector(direction, this.radius / Math.sin(half));
    this.controls.update();
    this.render();
  }

  /** Oculta las caras vistas de atrás, para mirar adentro de la habitación desde afuera. */
  setSeeThrough(enabled: boolean) {
    this.seeThrough = enabled;
    this.applySides();
    this.render();
  }

  /** Permite marcar hasta esa cantidad de puntos; 0 lo desactiva. */
  setPicking(count: number) {
    this.pickCount = count;
    this.renderer.domElement.style.cursor = count ? 'crosshair' : '';
    this.clearPoints();
  }

  /** Pinta un elemento de naranja para ubicarlo; null lo quita. */
  highlight(name: string | null) {
    if (this.outline) this.scene.remove(this.outline);
    const target = name ? this.content?.getObjectByName(name) : undefined;
    this.outline = target ? new THREE.Box3Helper(new THREE.Box3().setFromObject(target).expandByScalar(0.03), '#d6451b') : null;
    if (this.outline) {
      (this.outline.material as THREE.LineBasicMaterial).depthTest = false;
      this.scene.add(this.outline);
    }
    this.render();
  }

  /** En la habitación limpia, oculta las paredes y el techo que quedan entre la cámara y el interior. */
  private hideObstacles() {
    for (const child of this.content?.children ?? []) {
      const outward: THREE.Vector3 | undefined = child.userData.outward;
      if (!outward) continue;
      const center = new THREE.Box3().setFromObject(child, false).getCenter(new THREE.Vector3());
      child.visible = !this.seeThrough || this.camera.position.clone().sub(center).dot(outward) < 0;
    }
  }

  private applySides() {
    this.content?.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      for (const material of [child.material].flat()) {
        material.side = this.seeThrough ? THREE.FrontSide : THREE.DoubleSide;
        material.needsUpdate = true;
      }
    });
  }

  private clearPoints() {
    this.points = [];
    this.marks.clear();
    this.onPick([]);
    this.render();
  }

  /** Distingue un toque de un arrastre para girar la cámara. */
  private listenForTaps() {
    const canvas = this.renderer.domElement;
    let start: PointerEvent | null = null;
    canvas.addEventListener('pointerdown', (event) => (start = event.isPrimary ? event : null));
    canvas.addEventListener('pointerup', (event) => {
      if (this.pickCount && start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) {
        this.addPoint(event);
      }
      start = null;
    });
  }

  private addPoint(event: PointerEvent) {
    if (!this.content) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((event.clientY - rect.top) / rect.height) * 2,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(pointer, this.camera);
    const hit = raycaster.intersectObjects(this.content.children.length ? this.content.children.filter((c) => c.visible) : [this.content], true)
      .find(({ object }) => object instanceof THREE.Mesh);
    if (!hit) return;
    if (this.points.length === this.pickCount) this.clearPoints();
    this.points.push(hit.point);
    const radius = this.camera.position.distanceTo(hit.point) * 0.008;
    const material = new THREE.MeshBasicMaterial({ color: '#d6451b', depthTest: false });
    const dot = new THREE.Mesh(new THREE.SphereGeometry(radius, 16, 12), material);
    dot.position.copy(hit.point);
    dot.renderOrder = 1;
    this.marks.add(dot);
    if (this.points.length > 1) {
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(this.points.slice(-2)),
        new THREE.LineBasicMaterial({ color: '#d6451b', depthTest: false }),
      );
      line.renderOrder = 1;
      this.marks.add(line);
    }
    this.render();
    this.onPick([...this.points]);
  }

  private resize() {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (!width || !height) return;
    this.renderer.setSize(width, height);
    this.camera.aspect = width / height;
    // En pantallas verticales se amplía el campo para que el modelo entre a lo ancho.
    this.camera.fov = width < height ? 75 : 50;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  private render() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.hideObstacles();
      this.renderer.render(this.scene, this.camera);
    });
  }
}

/** Caja que contiene la parte principal: descarta en cada eje el 3 % de los vértices de cada extremo. */
function mainBox(object: THREE.Object3D) {
  object.updateMatrixWorld(true);
  const axes: number[][] = [[], [], []];
  const point = new THREE.Vector3();
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    const { position } = child.geometry.attributes;
    const step = Math.ceil(position.count / 20_000);
    for (let i = 0; i < position.count; i += step) {
      point.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld);
      point.toArray().forEach((value, axis) => axes[axis].push(value));
    }
  });
  for (const values of axes) values.sort((a, b) => a - b);
  const at = (fraction: number) => axes.map((values) => values[Math.floor((values.length - 1) * fraction)]);
  return new THREE.Box3(new THREE.Vector3(...at(0.03)), new THREE.Vector3(...at(0.97)));
}
